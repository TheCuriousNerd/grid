import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { unzipSync, zipSync } from 'three/examples/jsm/libs/fflate.module.js';

import {
    treeObject,
    commitObject,
    encodeHistoryObject,
    SPACE_COMPONENTS_ATTRIBUTION_ID,
    canonicalize,
    collectAssetHashes,
    compareTrees,
    hashCanonicalText,
    versionSignaturePayload
} from '../src/modules/core/history/History.js';
import {
    diffComponentRecords,
    diffEntityObjects,
    diffPropertyTrees,
    formatDiffValue,
    summarizeObjectDiff
} from '../src/modules/core/history/HistoryDiff.js';
import {
    copiedEntityId,
    matchCopiedEntities,
    COMPONENTS_CONFLICT_ID,
    resolveMerge,
    threeWayMergeTrees
} from '../src/modules/core/history/HistoryMerge.js';
import { TrashManager } from '../src/modules/core/storage/TrashManager.js';
import { historyService } from '../src/modules/core/history/HistoryService.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import {
    LayerHistoryWindow,
    formatCommitTime,
    summarizeChanges
} from '../src/modules/core/ui/LayerHistoryWindow.js';

const OWNER_KEY = 'owner-public-key';
const VISITOR_KEY = 'visitor-public-key';
const LAYER = 2;
const ASSET_HASH = 'a'.repeat(64);
const OTHER_ASSET_HASH = 'b'.repeat(64);

function clone(value) {
    return value === undefined ? undefined : structuredClone(value);
}

function vector(value = {}, fallback = 0) {
    return {
        x: value.x ?? fallback,
        y: value.y ?? fallback,
        z: value.z ?? fallback,
        set(x, y, z) {
            this.x = x;
            this.y = y;
            this.z = z;
        }
    };
}

function makeEntity(id, type = 'core:cube', data = {}) {
    const entityData = clone(data);
    delete entityData.position;
    delete entityData.rotation;
    delete entityData.scale;
    delete entityData.id;
    return {
        id,
        type,
        data: entityData,
        position: vector(data.position),
        rotation: vector(data.rotation),
        scale: vector(data.scale, 1),
        mesh: { visible: true }
    };
}

// A deterministic stand-in for ECDSA: same shape, same failure modes, no key
// material. Verification is a pure function of (signer, data, signature), so
// two harnesses standing in for two profiles agree without sharing state.
function fakeSignature(key, data) {
    return createHash('sha256').update(`${key}|${JSON.stringify(data)}`).digest('hex');
}

function createHarness({
    currentUserKey = OWNER_KEY,
    layerOwner = OWNER_KEY,
    activeLayer = LAYER,
    signing = true
} = {}) {
    let manager;
    const entities = new Map();
    const knownTypes = new Set(['core:cube', 'core:sphere', 'core:file', 'core:avatar']);
    const documents = new Map();
    const blobs = new Map();
    const preferences = new Map();
    const events = [];
    const notifications = [];
    const signedBroadcasts = [];
    const moduleListeners = new Map();
    const hooks = new Map();
    const peers = new Map([['visitor-peer', { id: 'visitor-peer', publicKey: VISITOR_KEY }]]);
    let blobWrites = 0;
    let readFileFails = false;

    const entityModule = {
        api: {
            get: (id) => entities.get(id) || null,
            getAll: () => [...entities.values()],
            getTypes: () => [...knownTypes],
            async spawn(type, data = {}, { replaceExisting = false, canCommit } = {}) {
                if (!knownTypes.has(type)) return null;
                data = await grid.hooks.filter('entity:spawn', data);
                if (data === null || canCommit?.() === false) return null;
                const id = data.id || `generated-${entities.size + 1}`;
                if (entities.has(id)) {
                    if (!replaceExisting) return null;
                    entityModule.api.remove(id);
                }
                const entity = makeEntity(id, type, data);
                entities.set(id, entity);
                return entity;
            },
            remove(id) {
                if (entities.delete(id)) grid.modules.emit('entity:removed', { id });
            }
        }
    };

    const storageApi = {
        get: (key, fallback = null) => (preferences.has(key) ? clone(preferences.get(key)) : fallback),
        set: (key, value) => {
            preferences.set(key, clone(value));
            return true;
        },
        async saveFile(filename, content) {
            documents.set(filename, clone(content));
            return { success: true };
        },
        async readFile(filename) {
            return (await storageApi.readFileResult(filename)).content;
        },
        // Real storage reports a transport failure as ok:false with null
        // content; it does not throw, and an absent document looks the same
        // apart from the flag.
        async readFileResult(filename) {
            if (readFileFails) return { ok: false, content: null };
            return {
                ok: true,
                content: documents.has(filename) ? clone(documents.get(filename)) : null
            };
        },
        async saveBlob(hash, blob) {
            blobWrites++;
            blobs.set(hash, await blob.text());
            return true;
        },
        async loadBlob(hash) {
            return blobs.has(hash) ? new Blob([blobs.get(hash)]) : null;
        },
        async hasBlob(hash) {
            return blobs.has(hash);
        }
    };

    const modulesById = new Map([
        ['core.entities', entityModule],
        ['core.storage', { api: storageApi }],
        ['core.users', {
            api: {
                getCurrentUser: () => ({ publicKey: currentUserKey, name: 'Test User' }),
                getKnownPeer: () => null
            }
        }],
        ['core.permissions', {
            api: {
                can: () => manager?.layerInfo.get(manager.activeLayer)?.owner === currentUserKey,
                canUser: () => true,
                canUserVisitLayer: () => true,
                getLevel: () => 3,
                setLayerPermissions() {},
                removeLayerPermissions() {}
            }
        }],
        ['core.network', {
            api: {
                on() {},
                off() {},
                getConnectionStatus: () => 'connected',
                getPeers: () => [...peers.values()],
                getPeerById: (id) => peers.get(id) || null,
                broadcast() {},
                sendMessage() {},
                async broadcastSigned(type, payload) {
                    signedBroadcasts.push({ type, payload: clone(payload) });
                }
            }
        }],
        ['core.crypto', {
            api: {
                async sign(data) {
                    if (!signing) return null;
                    return {
                        data,
                        signature: fakeSignature(currentUserKey, data),
                        signer: currentUserKey
                    };
                },
                async verify(signed) {
                    return signed?.signature === fakeSignature(signed?.signer, signed?.data);
                }
            }
        }],
        ['core.ui', { api: { showNotification: (message) => notifications.push(message) } }],
        // The history window resolves core.spaces live, the same way it does
        // in the app, so its API has to be reachable here too.
        ['core.spaces', {
            api: {
                getActiveLayer: () => manager.activeLayer,
                getLayerInfo: (id) => manager.getLayerInfo(id),
                getLayerHistory: (id) => manager.getLayerHistory(id),
                listLayerCommits: (id, options) => manager.listLayerCommits(id, options),
                summarizeLayerCommit: (hash) => manager.summarizeLayerCommit(hash),
                diffLayerCommit: (hash, base) => manager.diffLayerCommit(hash, base),
                diffLayerAgainstCommit: (id, hash) => manager.diffLayerAgainstCommit(id, hash),
                commitLayer: (id, options) => manager.commitLayer(id, options),
                revertLayerToCommit: (id, hash) => manager.revertLayerToCommit(id, hash),
                applyLayerCommitObjects: (id, hash, ids) =>
                    manager.applyLayerCommitObjects(id, hash, ids),
                restoreLayerObjectComponent: (id, hash, entityId, componentId) =>
                    manager.restoreLayerObjectComponent(id, hash, entityId, componentId),
                listLayerBranches: (id) => manager.listLayerBranches(id),
                createLayerBranch: (id, name, from) => manager.createLayerBranch(id, name, from),
                deleteLayerBranch: (id, name) => manager.deleteLayerBranch(id, name),
                checkoutLayerHistory: (id, target, options) =>
                    manager.checkoutLayerHistory(id, target, options),
                forkLayer: (id, options) => manager.forkLayer(id, options),
                inspectLayerCommitAccess: (hash) => manager.inspectLayerCommitAccess(hash),
                listLayerCheckpoints: (id) => manager.listLayerCheckpoints(id),
                keepLayerCheckpoint: (id, hash, keep) => manager.keepLayerCheckpoint(id, hash, keep),
                deleteLayerCheckpoint: (id, hash) => manager.deleteLayerCheckpoint(id, hash),
                exportLayerHistoryRepository: (id) => manager.exportLayerHistoryRepository(id),
                listIncomingHistory: () => manager.listIncomingHistory(),
                importLayerHistoryFile: (file) =>
                    manager.importLayerHistoryFile(file)
            }
        }]
    ]);

    const grid = {
        modules: {
            get: (id) => modulesById.get(id) || null,
            on(event, listener) {
                if (!moduleListeners.has(event)) moduleListeners.set(event, new Set());
                moduleListeners.get(event).add(listener);
            },
            off(event, listener) {
                moduleListeners.get(event)?.delete(listener);
            },
            emit(event, payload) {
                events.push({ event, payload });
                for (const listener of moduleListeners.get(event) || []) listener(payload);
            }
        },
        hooks: {
            register(name, handler) {
                if (!hooks.has(name)) hooks.set(name, new Set());
                hooks.get(name).add(handler);
                return () => hooks.get(name)?.delete(handler);
            },
            async filter(name, value) {
                let current = value;
                for (const handler of hooks.get(name) || []) {
                    const result = await handler(current);
                    if (result === null) return null;
                    if (result !== undefined) current = result;
                }
                return current;
            }
        }
    };

    manager = new SpaceManager(grid);
    manager.worldSaves = [];
    manager.worldSavesLoaded = true;
    manager.activeLayer = activeLayer;
    manager.context = { type: 'personal', owner: layerOwner, targetLayer: activeLayer };
    manager.layers.set(activeLayer, 'home');
    manager.layerInfo.set(activeLayer, {
        id: activeLayer,
        name: 'Workshop',
        owner: layerOwner,
        spaceId: 'home',
        created: 12345
    });
    manager.layerEntities.set(activeLayer, new Set());
    manager._schedulePersist = () => {};

    function addEntity(entity, { layerId = activeLayer } = {}) {
        entities.set(entity.id, entity);
        manager.layerEntities.get(layerId)?.add(entity.id)
            ?? manager.layerEntities.set(layerId, new Set([entity.id]));
        return entity;
    }

    return {
        manager,
        grid,
        entities,
        documents,
        blobs,
        events,
        hooks,
        signedBroadcasts,
        addEntity,
        signatureFor: (hash) => fakeSignature(currentUserKey, versionSignaturePayload(hash)),
        blobWriteCount: () => blobWrites,
        failReads: (value = true) => { readFileFails = value; },
        historyDocument: () => documents.get(manager.layerHistory.filename()) || null
    };
}

// --- canonical form ---------------------------------------------------------

test('canonical form sorts object keys, keeps array order, and strips volatile fields', () => {
    const text = canonicalize({
        z: 1,
        a: { d: 4, c: 3 },
        list: [3, 1, 2],
        shareCapability: { signer: 'someone', signature: 'abc' }
    });

    assert.equal(text, '{"a":{"c":3,"d":4},"list":[3,1,2],"z":1}');
    assert.ok(!text.includes('shareCapability'),
        'an expiring machine-local grant must not decide a world\'s content hash');
});

test('authored array order is content, so reordering components changes the hash', async () => {
    const first = canonicalize({ components: [{ id: 'a' }, { id: 'b' }] });
    const second = canonicalize({ components: [{ id: 'b' }, { id: 'a' }] });
    assert.notEqual(first, second);
    assert.notEqual(await hashCanonicalText(first), await hashCanonicalText(second));
});

test('canonical form round-trips: parsing and re-encoding produces identical bytes', () => {
    const authored = {
        id: 'entity-1',
        type: 'core:file',
        data: {
            hash: ASSET_HASH,
            unknownFutureField: { keptFor: 'forward compatibility', order: [1, 2, 3] },
            components: [{ id: 'c1', type: 'x', properties: { on: true, level: 0.5 } }],
            position: { x: 1.5, y: 0, z: -2 }
        }
    };
    const text = canonicalize(authored);
    assert.equal(canonicalize(JSON.parse(text)), text);
    assert.deepEqual(JSON.parse(text).data.unknownFutureField, authored.data.unknownFutureField,
        'unknown authored fields must survive a commit round trip');
});

test('canonical form refuses a cyclic structure instead of hashing a truncation', () => {
    const value = { name: 'loop' };
    value.self = value;
    assert.throws(() => canonicalize(value), /cyclic/);
});

test('asset hashes are collected from anywhere in an authored payload', () => {
    const found = collectAssetHashes({
        data: {
            hash: ASSET_HASH,
            components: [{ properties: { texture: { hash: OTHER_ASSET_HASH } } }],
            notAHash: { hash: 'nope' }
        }
    });
    assert.deepEqual([...found].sort(), [ASSET_HASH, OTHER_ASSET_HASH].sort());
});

test('tree comparison reports objects, space components, and layer metadata', () => {
    const base = {
        layerInfo: { name: 'Workshop', spaceId: 'home' },
        components: [{ id: 'c1' }],
        entities: { a: '1', b: '2' }
    };
    const next = {
        layerInfo: { name: 'Studio', spaceId: 'home' },
        components: [{ id: 'c1' }, { id: 'c2' }],
        entities: { a: '1', b: '9', c: '3' }
    };

    assert.deepEqual(compareTrees(base, next), {
        added: ['c'],
        removed: [],
        changed: ['b'],
        componentsChanged: true,
        layerInfoChanged: true
    });
});

// --- commits ----------------------------------------------------------------

test('a commit stores entity, tree, and commit objects and advances the layer ref', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));

    const result = await harness.manager.commitLayer(LAYER, { message: 'First light' });
    assert.equal(result.committed, true);

    const refs = harness.manager.getLayerHistory(LAYER);
    assert.equal(refs.head, result.hash);
    assert.equal(refs.branch, 'main');
    assert.equal(refs.detached, false);
    assert.equal(refs.branches.main, result.hash);

    // commit + tree + one entity
    assert.equal(harness.blobs.size, 3);
    const commit = await harness.manager.readLayerCommit(result.hash);
    assert.equal(commit.message, 'First light');
    assert.equal(commit.authorPublicKey, OWNER_KEY);
    assert.deepEqual(commit.parents, []);
    assert.deepEqual(result.changes.added, ['cube-1']);
});

test('an unchanged world does not create a second commit', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));

    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    const second = await harness.manager.commitLayer(LAYER, { message: 'two' });

    assert.equal(second.committed, false);
    assert.equal(second.reason, 'no-changes');
    assert.equal(harness.manager.getLayerHistory(LAYER).head, first.hash);
});

test('unchanged objects deduplicate: a second commit writes only what changed', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const moved = harness.addEntity(makeEntity('cube-1'));
    harness.addEntity(makeEntity('cube-2'));
    harness.addEntity(makeEntity('cube-3'));

    await harness.manager.commitLayer(LAYER, { message: 'one' });
    const afterFirst = harness.blobWriteCount();

    moved.position.x = 5;
    const second = await harness.manager.commitLayer(LAYER, { message: 'moved one' });

    assert.equal(second.committed, true);
    // One changed entity, one tree, one commit — the two untouched objects
    // keep their existing hashes.
    assert.equal(harness.blobWriteCount() - afterFirst, 3);
    assert.deepEqual(second.changes.changed, ['cube-1']);
    assert.deepEqual(second.changes.added, []);
});

test('deduplication survives a restart: the store asks for retained objects', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const moved = harness.addEntity(makeEntity('cube-1'));
    harness.addEntity(makeEntity('cube-2'));
    harness.addEntity(makeEntity('cube-3'));
    await harness.manager.commitLayer(LAYER, { message: 'one' });

    // A restart, not a hot reload: nothing is adopted, so the store reads the
    // refs document back and has written nothing itself.
    harness.manager.layerHistory = historyService.open(harness.grid);
    await harness.manager.layerHistory.load();
    const afterRestart = harness.blobWriteCount();

    moved.position.x = 5;
    const second = await harness.manager.commitLayer(LAYER, { message: 'moved one' });

    assert.equal(second.committed, true);
    assert.equal(harness.blobWriteCount() - afterRestart, 3,
        'a restart must not re-upload every object the layer already stored');
    assert.deepEqual(second.changes.changed, ['cube-1']);
});

test('a retained object whose bytes are gone is written again, not assumed present', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const moved = harness.addEntity(makeEntity('cube-1'));
    harness.addEntity(makeEntity('cube-2'));
    await harness.manager.commitLayer(LAYER, { message: 'one' });

    const tree = await harness.manager.layerHistory.readObject(
        (await harness.manager.layerHistory.readObject(
            harness.manager.getLayerHistory(LAYER).head
        )).tree
    );
    const collected = tree.entities['cube-2'];
    harness.blobs.delete(collected);

    harness.manager.layerHistory = historyService.open(harness.grid);
    await harness.manager.layerHistory.load();
    moved.position.x = 5;
    await harness.manager.commitLayer(LAYER, { message: 'moved one' });

    assert.ok(harness.blobs.has(collected),
        'retention is not proof of storage, so a missing object must be rewritten');
});

test('the refs document carries the reachable closure as GC-visible hash records', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('file-1', 'core:file', { hash: ASSET_HASH }));

    const result = await harness.manager.commitLayer(LAYER, { message: 'with an asset' });
    const { segments } = harness.historyDocument();
    const records = segments.flatMap((slot) => harness.documents.get(
        harness.manager.layerHistory.index.segmentFilename(slot)
    ).retain);
    const retained = new Set(records.map((entry) => entry.hash));

    assert.ok(retained.has(result.hash), 'the commit object must be retained');
    assert.ok(retained.has(result.tree), 'the tree object must be retained');
    assert.ok(retained.has(ASSET_HASH), 'assets a committed object references must be retained');
    assert.ok(records.every((entry) => typeof entry.hash === 'string'),
        'retention must use { hash } records, which is what blob GC harvests');
});

test('a commit records the world revision it corresponds to', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.manager._setWorldRevision(OWNER_KEY, LAYER, 7);
    harness.addEntity(makeEntity('cube-1'));

    const result = await harness.manager.commitLayer(LAYER, { message: 'revision' });
    assert.equal(result.commit.worldRevision, 7);
});

test('a rename during the write lands in the next commit, not the one in flight', async () => {
    const harness = createHarness();
    const store = harness.manager.layerHistory;
    await store.load();
    harness.addEntity(makeEntity('cube-1'));

    // The store hashes every entity before the tree reads the layer's name, so
    // renaming from here is renaming after the capture — the same window a
    // real rename lands in while storage is awaiting.
    const storeCommit = store.commit.bind(store);
    store.commit = (options) => {
        harness.manager.renameLayer(LAYER, 'Renamed mid-commit');
        return storeCommit(options);
    };
    const first = await harness.manager.commitLayer(LAYER, { message: 'in flight' });
    store.commit = storeCommit;

    const tree = await store.readObject(first.tree);
    assert.equal(tree.layerInfo.name, 'Workshop',
        'a commit must carry the metadata its snapshot was captured with');

    const second = await harness.manager.commitLayer(LAYER, { message: 'the rename' });
    assert.equal(second.committed, true, 'the rename is still uncommitted work');
    assert.equal((await store.readObject(second.tree)).layerInfo.name, 'Renamed mid-commit');
});

// --- attribution ------------------------------------------------------------

test('a visitor edit the owner applied is attributed to the visitor', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));

    await harness.manager._processLayerEntityRequest({
        action: 'move',
        fromPeerId: 'visitor-peer',
        ownerPublicKey: OWNER_KEY,
        layerId: LAYER,
        entityId: 'cube-1',
        position: { x: 3, y: 0, z: 0 }
    });

    const result = await harness.manager.commitLayer(LAYER, { message: 'visitor moved it' });
    assert.deepEqual(result.commit.authors[VISITOR_KEY], ['cube-1']);
    assert.equal(result.commit.authorPublicKey, OWNER_KEY,
        'the committer is still the owner who recorded the state');
});

test('a later owner edit re-attributes the object away from the visitor', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));

    harness.manager._recordEntityAuthor(LAYER, VISITOR_KEY, 'cube-1');
    harness.manager._broadcastEntityDelta('move', { entityId: 'cube-1' });

    const result = await harness.manager.commitLayer(LAYER, { message: 'owner took over' });
    assert.deepEqual(result.commit.authors, { [OWNER_KEY]: ['cube-1'] });
});

test('space-level component edits are attributed under a reserved id', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));

    await harness.manager._processLayerEntityRequest({
        action: 'space-components',
        fromPeerId: 'visitor-peer',
        ownerPublicKey: OWNER_KEY,
        layerId: LAYER,
        components: []
    });

    const result = await harness.manager.commitLayer(LAYER, { message: 'components' });
    assert.deepEqual(
        result.commit.authors[VISITOR_KEY],
        [SPACE_COMPONENTS_ATTRIBUTION_ID]
    );
});

test('attribution is cleared only for what the durable commit recorded', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    harness.manager._recordEntityAuthor(LAYER, VISITOR_KEY, 'cube-1');

    // An edit that lands while the commit is being written belongs to the next
    // commit, not to one that predates it.
    const store = harness.manager.layerHistory;
    const originalPersist = store._persistRefs.bind(store);
    store._persistRefs = async () => {
        harness.manager._recordEntityAuthor(LAYER, VISITOR_KEY, 'cube-2');
        return await originalPersist();
    };

    const result = await harness.manager.commitLayer(LAYER, { message: 'race' });
    assert.deepEqual(result.commit.authors[VISITOR_KEY], ['cube-1']);
    assert.deepEqual([...harness.manager._pendingAuthors.get(LAYER).keys()], ['cube-2']);
});

// --- authority --------------------------------------------------------------

test('only the layer owner may record or revert history', async () => {
    const harness = createHarness({ currentUserKey: VISITOR_KEY });
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));

    assert.equal(harness.manager.canCommitLayerHistory(LAYER), false);
    assert.equal(harness.manager.canRevertLayerToCommit(LAYER), false);
    assert.equal(await harness.manager.commitLayer(LAYER, { message: 'nope' }), null);
    assert.equal(await harness.manager.revertLayerToCommit(LAYER, 'f'.repeat(64)), false);
    assert.equal(harness.blobs.size, 0);
});

test('history is not kept for the plaza or a visited layer', async () => {
    const harness = createHarness({ activeLayer: -1 });
    await harness.manager.layerHistory.load();
    assert.equal(harness.manager.canCommitLayerHistory(-1), false);
    assert.equal(await harness.manager.commitLayer(-1, { message: 'plaza' }), null);
});

// --- revert -----------------------------------------------------------------

test('reverting replaces the world through the authoritative broadcast path', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));

    const first = await harness.manager.commitLayer(LAYER, { message: 'one cube' });
    harness.addEntity(makeEntity('cube-2'));
    await harness.manager.commitLayer(LAYER, { message: 'two cubes' });

    const revisionBefore = harness.manager._getWorldRevision(OWNER_KEY, LAYER);
    const reverted = await harness.manager.revertLayerToCommit(LAYER, first.hash);
    assert.equal(reverted, true);

    assert.deepEqual([...harness.manager.layerEntities.get(LAYER)], ['cube-1']);

    const replacement = harness.signedBroadcasts
        .filter((entry) => entry.type === 'world-snapshot-replaced')
        .at(-1);
    assert.ok(replacement, 'visitors must receive a signed whole-world replacement');
    assert.equal(replacement.payload.layerId, LAYER);
    assert.deepEqual(replacement.payload.snapshot.entities.map((e) => e.id), ['cube-1']);
    assert.ok(replacement.payload.revision > revisionBefore,
        'a whole-world replacement must advance the signed world revision');
    assert.ok(harness.events.some((entry) => entry.event === 'world:replaced'));
});

test('a revert moves history forward instead of rewriting it', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one cube' });
    harness.addEntity(makeEntity('cube-2'));
    const second = await harness.manager.commitLayer(LAYER, { message: 'two cubes' });

    await harness.manager.revertLayerToCommit(LAYER, first.hash);

    const commits = await harness.manager.listLayerCommits(LAYER);
    assert.equal(commits.length, 3);
    assert.equal(commits[0].parents[0], second.hash,
        'the revert commit builds on the head it replaced');
    assert.ok(commits[0].message.startsWith('Revert to '));
    assert.equal(commits[2].hash, first.hash, 'the reverted-from history is still readable');

    // Same content as the commit it restored, so it must reuse that tree.
    assert.equal(commits[0].tree, commits[2].tree);
});

test('restoring a whole version brings back its layer name and space', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    const info = harness.manager.layerInfo.get(LAYER);
    info.name = 'Greenhouse';
    info.spaceId = 'forest';
    harness.manager.layers.set(LAYER, 'forest');
    await harness.manager.commitLayer(LAYER, { message: 'two' });

    assert.equal(await harness.manager.revertLayerToCommit(LAYER, first.hash), true);
    assert.deepEqual([info.name, info.spaceId, harness.manager.layers.get(LAYER)], ['Workshop', 'home', 'home']);
    const [latest] = await harness.manager.listLayerCommits(LAYER);
    assert.match(latest.message, /^Revert to /);
    assert.equal(latest.tree, first.tree, 'the version recorded is the one restored');
    assert.equal(await harness.manager.hasUncommittedLayerChanges(LAYER), false);
});

test('a revert is refused when a committed object is loaded in another layer', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one cube' });

    harness.manager.layerEntities.get(LAYER).delete('cube-1');
    harness.manager.layerEntities.set(9, new Set(['cube-1']));

    assert.equal(await harness.manager.revertLayerToCommit(LAYER, first.hash), false);
});

test('a missing or malformed commit is refused rather than emptying the world', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    await harness.manager.commitLayer(LAYER, { message: 'one cube' });

    assert.equal(await harness.manager.revertLayerToCommit(LAYER, 'f'.repeat(64)), false);
    assert.deepEqual([...harness.manager.layerEntities.get(LAYER)], ['cube-1']);
});

// --- retention --------------------------------------------------------------

test('the GC keep hook contributes history objects and vetoes an unreadable read', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('file-1', 'core:file', { hash: ASSET_HASH }));
    const result = await harness.manager.commitLayer(LAYER, { message: 'asset' });

    // The same contributor core.spaces registers at load.
    const module = { manager: harness.manager };
    harness.grid.hooks.register('files:gc-keep', (keep) => {
        const history = module.manager?.layerHistory;
        if (!history || !history.loaded || history.unreadable) return null;
        for (const hash of history.retainedHashes()) keep.add(hash);
    });

    const keep = await harness.grid.hooks.filter('files:gc-keep', new Set());
    assert.ok(keep.has(result.hash));
    assert.ok(keep.has(ASSET_HASH));

    harness.manager.layerHistory.unreadable = true;
    assert.equal(await harness.grid.hooks.filter('files:gc-keep', new Set()), null,
        'history that could not be read must veto GC, not read as absent');
});

test('a refs read that storage could not answer is unreadable, not empty', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one cube' });
    const before = harness.historyDocument();

    // A later session over a backend that is not answering: the document is
    // there, the read is not, and storage says so with ok:false instead of
    // throwing.
    const reloaded = historyService.open(harness.grid);
    harness.failReads(true);
    assert.equal(await reloaded.load(), false);
    assert.equal(reloaded.unreadable, true);
    assert.equal(reloaded.getLayerRefs(LAYER), null);

    await assert.rejects(() => reloaded.commit({
        layerId: LAYER,
        snapshot: { version: 1, components: [], entities: [{ id: 'cube-2', type: 'core:cube' }] },
        authorPublicKey: OWNER_KEY,
        message: 'two cubes'
    }), /refusing to overwrite/);

    harness.failReads(false);
    assert.deepEqual(harness.historyDocument(), before,
        'committing over a refs document that was never read orphans every earlier commit');
    assert.equal(harness.historyDocument().layers[LAYER].head, first.hash);
});

test('dropping a layer releases only the objects nothing else references', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const shared = makeEntity('cube-1');
    harness.addEntity(shared);
    const kept = await harness.manager.commitLayer(LAYER, { message: 'layer 2' });

    // A second layer that commits the identical object shares its entity blob.
    harness.manager.layerInfo.set(3, {
        id: 3, name: 'Other', owner: OWNER_KEY, spaceId: 'home', created: 1
    });
    harness.manager.layerEntities.set(3, new Set(['cube-1']));
    const other = await harness.manager.commitLayer(3, { message: 'layer 3' });

    await harness.manager.layerHistory.dropLayer(LAYER);
    const retained = harness.manager.layerHistory.retainedHashes();

    assert.equal(retained.has(kept.hash), false, 'the dropped layer\'s commit is collectible');
    assert.ok(retained.has(other.hash), 'the surviving layer\'s commit stays reachable');
    const otherTree = (await harness.manager.readLayerCommit(other.hash)).tree;
    assert.ok(retained.has(otherTree));
});

// Give the harness a real Trash, and the clean-up that follows a delete: every
// stored object no saved document names is erased.
async function withTrash(harness) {
    const storage = harness.grid.modules.get('core.storage').api;
    const trash = new TrashManager(harness.grid, Object.assign(storage, {
        async storeBlob(blob) {
            const text = await blob.text();
            const hash = createHash('sha256').update(text).digest('hex');
            harness.blobs.set(hash, text);
            return { hash };
        }
    }));
    storage.trash = trash;
    const spaces = harness.grid.modules.get('core.spaces').api;
    spaces.restoreTrashItem = (...args) => harness.manager.restoreTrashItem(...args);
    await trash.load();
    await harness.manager.layerHistory.load();
    return {
        trash,
        cleanUp() {
            const kept = JSON.stringify([...harness.documents.values()]);
            for (const hash of harness.blobs.keys()) {
                if (!kept.includes(`"hash":"${hash}"`)) harness.blobs.delete(hash);
            }
        },
        // What a restart sees: only what was saved.
        async reload() {
            harness.manager.layerHistory = historyService.open(harness.grid);
            await harness.manager.layerHistory.load();
        }
    };
}

// Layer 3 with two versions, a second branch and a checkpoint.
async function layerWithHistory(harness) {
    const { manager } = harness;
    manager.layerInfo.set(3, { id: 3, name: 'Tower', owner: OWNER_KEY, spaceId: 'home', created: 1 });
    manager.layers.set(3, null);
    harness.addEntity(makeEntity('tower-1', 'core:cube', { color: 'red' }), { layerId: 3 });
    const first = await manager.commitLayer(3, { message: 'red' });
    await manager.createLayerBranch(3, 'idea');
    harness.entities.get('tower-1').data.color = 'blue';
    const second = await manager.commitLayer(3, { message: 'blue' });
    harness.entities.get('tower-1').data.color = 'green';
    await manager._commitLayerNow(3, { checkpoint: true });
    return { first: first.hash, second: second.hash };
}

test('a deleted layer comes back from Trash with its whole version history', async () => {
    const harness = createHarness();
    const { trash, cleanUp, reload } = await withTrash(harness);
    const { first, second } = await layerWithHistory(harness);
    const { manager } = harness;
    const before = manager.layerHistory.getLayerRefs(3);
    assert.equal(before.checkpoints.length, 1);

    assert.equal(await manager.deleteLayer(3), true);
    assert.equal(manager.layerHistory.getLayerRefs(3), null, 'it is no longer the history of any layer');
    cleanUp();
    await reload();

    await trash.restore(trash.list()[0].id);
    cleanUp();
    await reload();
    assert.deepEqual(manager.layerHistory.getLayerRefs(3), before);
    assert.deepEqual((await manager.listLayerCommits(3)).map((commit) => commit.hash), [second, first]);
    for (const hash of [first, second, before.checkpoints[0].commit]) {
        assert.ok(await manager.layerHistory.materialize(hash), 'every version can still be opened');
        assert.equal(manager.layerHistory.getCommitSignature(hash), harness.signatureFor(hash));
    }
    assert.deepEqual(trash.list(), []);
});

test('emptying Trash lets a deleted layer’s history be cleaned up', async () => {
    const harness = createHarness();
    const { trash, cleanUp } = await withTrash(harness);
    const { first } = await layerWithHistory(harness);
    await harness.manager.deleteLayer(3);
    cleanUp();
    assert.ok(harness.blobs.has(first));
    await trash.empty(trash.list().map((item) => item.id));
    cleanUp();
    assert.equal(harness.blobs.size, 0);
});

test('a layer whose number was taken comes back under another one with its history', async () => {
    const harness = createHarness();
    const { trash, cleanUp } = await withTrash(harness);
    const { first, second } = await layerWithHistory(harness);
    const { manager } = harness;
    await manager.deleteLayer(3);
    manager.layerInfo.set(3, { id: 3, name: 'Newer', owner: OWNER_KEY, spaceId: null, created: 2 });
    cleanUp();
    await trash.restore(trash.list()[0].id);

    const id = [...manager.layerInfo.values()].find((info) => info.name === 'Tower').id;
    assert.notEqual(id, 3);
    assert.equal(manager.layerHistory.getLayerRefs(3), null);
    assert.deepEqual((await manager.listLayerCommits(id)).map((commit) => commit.hash), [second, first]);
    assert.equal(manager.persistedState.layers[id].entities[0].id, 'tower-1',
        'objects keep the ids their versions know them by');
});

test('objects that must change id on restore stay linked to their versions', async () => {
    const harness = createHarness();
    const { trash } = await withTrash(harness);
    await layerWithHistory(harness);
    const { manager } = harness;
    await manager.deleteLayer(3);
    harness.addEntity(makeEntity('tower-1'));
    await trash.restore(trash.list()[0].id);
    const id = manager.persistedState.layers[3].entities[0].id;
    assert.notEqual(id, 'tower-1');
    assert.match(id, /^tower-1~/);
});

test('a delete or restore that cannot be saved never separates a layer from its history', async () => {
    const harness = createHarness();
    const { trash } = await withTrash(harness);
    await layerWithHistory(harness);
    const { manager } = harness;
    manager.loadLayerRuntime = async () => true;
    const before = manager.layerHistory.getLayerRefs(3);
    const storage = harness.grid.modules.get('core.storage').api;
    const { saveFile } = storage;
    const failOn = (match) => {
        storage.saveFile = async (name, content) => (match(name)
            ? { error: 'disk full' }
            : await saveFile(name, content));
    };

    failOn((name) => name === 'space_state.json');
    await assert.rejects(manager.deleteLayer(3), /disk full/);
    assert.deepEqual(manager.layerHistory.getLayerRefs(3), before);
    assert.deepEqual(trash.list(), []);

    storage.saveFile = saveFile;
    assert.equal(await manager.deleteLayer(3), true);
    const [item] = trash.list();

    failOn((name) => name === manager.layerHistory.filename());
    await assert.rejects(trash.restore(item.id), /disk full/);
    assert.equal(manager.layerInfo.has(3), false, 'no layer without its history');

    failOn((name) => name === 'space_state.json');
    await assert.rejects(trash.restore(item.id), /disk full/);
    assert.equal(manager.layerInfo.has(3), false);
    assert.equal(manager.layerHistory.getLayerRefs(3), null, 'no history without its layer');
    assert.equal(trash.list().length, 1);

    storage.saveFile = saveFile;
    await trash.restore(item.id);
    assert.deepEqual(manager.layerHistory.getLayerRefs(3), before);
});

test('a version recorded while a layer moves to Trash is not left behind', async () => {
    const harness = createHarness();
    const { trash } = await withTrash(harness);
    await layerWithHistory(harness);
    const { manager } = harness;
    manager.loadLayerRuntime = async () => true;
    const storage = harness.grid.modules.get('core.storage').api;
    const { storeBlob } = storage;
    storage.storeBlob = async (blob) => {
        await manager.layerHistory.createBranch(3, 'late');
        return await storeBlob(blob);
    };
    await assert.rejects(manager.deleteLayer(3), /changed while it was moving to Trash/);
    assert.ok(manager.layerInfo.has(3));
    assert.ok(manager.layerHistory.getLayerRefs(3).branches.late);
    assert.deepEqual(trash.list(), []);
});

test('a layer with damaged or newer history can still be deleted and restored', async () => {
    const damaged = createHarness();
    const first = await withTrash(damaged);
    const versions = await layerWithHistory(damaged);
    const before = damaged.manager.layerHistory.getLayerRefs(3);
    damaged.blobs.delete(versions.first);
    await first.reload();
    assert.equal(await damaged.manager.deleteLayer(3), true);
    first.cleanUp();
    await first.trash.restore(first.trash.list()[0].id);
    assert.deepEqual(damaged.manager.layerHistory.getLayerRefs(3), before);
    assert.ok(await damaged.manager.readLayerCommit(versions.second), 'what was readable still is');

    const newer = createHarness();
    const second = await withTrash(newer);
    await layerWithHistory(newer);
    newer.manager.layerHistory.newerFormat = ['index 2'];
    const stored = clone(newer.historyDocument());
    assert.equal(await newer.manager.deleteLayer(3), true);
    await second.trash.restore(second.trash.list()[0].id);
    assert.ok(newer.manager.layerInfo.has(3));
    assert.deepEqual(newer.historyDocument(), stored, 'newer history is never rewritten');
});

test('one index segment from a newer Grid makes the whole history view-only', async () => {
    const changes = {
        'segment 2': { version: 2 },
        'segment packed-lists': { needs: ['packed-lists'] },
        'segment notes': { notes: { kept: true } }
    };
    for (const [reason, change] of Object.entries(changes)) {
        const harness = createHarness();
        const store = harness.manager.layerHistory;
        await store.load();
        harness.addEntity(makeEntity('cube-1'));
        const { hash } = await harness.manager.commitLayer(LAYER, { message: 'one' });
        const [slot] = harness.historyDocument().segments;
        const filename = store.index.segmentFilename(slot);
        harness.documents.set(filename, { ...harness.documents.get(filename), ...change });
        const stored = clone(harness.documents.get(filename));

        await store.load();
        assert.deepEqual(store.newerFormat, [reason]);
        assert.equal(store.unreadable, false);
        assert.equal((await harness.manager.listLayerCommits(LAYER))[0].hash, hash, 'still shown');
        harness.entities.get('cube-1').position.x = 5;
        await assert.rejects(harness.manager.commitLayer(LAYER, { message: 'two' }), /newer version of Grid/);
        await assert.rejects(store.createBranch(LAYER, 'idea'), /newer version of Grid/);
        assert.deepEqual(harness.documents.get(filename), stored);
    }
});

test('two long histories still find the version they share', async () => {
    const harness = createHarness();
    const store = harness.manager.layerHistory;
    await store.load();
    const put = async (value) => {
        const { hash, text } = await encodeHistoryObject(value);
        harness.blobs.set(hash, text);
        return hash;
    };
    const tree = await put(treeObject({ entities: {} }));
    const extend = async (parent, count, side) => {
        let head = parent;
        for (let n = 0; n < count; n++) {
            head = await put(commitObject({ parents: head ? [head] : [], tree, committedAt: n, message: side }));
        }
        return head;
    };
    const shared = await extend(null, 1, 'shared');
    const ours = await extend(shared, 2100, 'ours');
    const theirs = await extend(shared, 3, 'theirs');
    assert.equal(await store.isAncestor(shared, ours), true);
    assert.equal(await store.isAncestor(theirs, ours), false);
    assert.equal(await store.findMergeBase(ours, theirs), shared);
});

// What blob cleanup does: anything no stored history names is deleted.
function cleanUpBlobs(harness) {
    const retained = harness.manager.layerHistory._retain;
    for (const hash of [...harness.blobs.keys()]) if (!retained.has(hash)) harness.blobs.delete(hash);
}

test('history recreated after a cleanup is written again, not assumed to be there', async () => {
    const harness = createHarness();
    const { manager } = harness;
    await manager.layerHistory.load();
    harness.addEntity(makeEntity('lamp'));
    const first = await manager.commitLayer(LAYER, { message: 'one' });
    const { bytes } = await manager.exportLayerHistoryRepository(LAYER);

    await manager.layerHistory.dropLayer(LAYER);
    cleanUpBlobs(harness);
    assert.equal(harness.blobs.size, 0);
    const again = await manager.commitLayer(LAYER, { message: 'two' });
    assert.equal(again.tree, first.tree, 'the same content');
    const afterRestart = async (head) => {
        const reopened = historyService.open(harness.grid);
        assert.equal(await reopened.load(), true);
        return await reopened.materialize(head);
    };
    assert.deepEqual((await afterRestart(again.hash)).snapshot.entities.map(({ id }) => id), ['lamp']);

    await manager.importLayerHistoryFile(new Blob([bytes]));
    await manager.discardIncomingHistory(first.hash);
    cleanUpBlobs(harness);
    await manager.importLayerHistoryFile(new Blob([bytes]));
    assert.ok(await afterRestart(first.hash), 'and so is a backup opened a second time');
});

test('a new layer never takes a number that still has someone else’s history', async () => {
    const harness = createHarness();
    await withTrash(harness);
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const version = await harness.manager.commitLayer(LAYER, { message: 'one' });
    await harness.manager.layerHistory.adoptHistory(0, { commit: version.hash });
    assert.notEqual(await harness.manager.createLayer({ name: 'New' }), 0);
});

test('deleting a layer while its first commit is in flight leaves no history behind', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    harness.manager.layerInfo.set(3, {
        id: 3, name: 'Scratch', owner: OWNER_KEY, spaceId: 'home', created: 1
    });
    harness.manager.layerEntities.set(3, new Set(['cube-1']));

    // Hold the commit inside its uploads, which is where a layer with no
    // history yet still has no refs entry to find.
    const storage = harness.grid.modules.get('core.storage').api;
    const saveBlob = storage.saveBlob;
    let uploadStarted;
    const uploading = new Promise((resolve) => { uploadStarted = resolve; });
    storage.saveBlob = async (...args) => {
        uploadStarted();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return saveBlob.apply(storage, args);
    };

    const committing = harness.manager.commitLayer(3, { message: 'in flight' });
    await uploading;
    assert.equal(await harness.manager.deleteLayer(3), true);
    await committing;

    assert.equal(harness.manager.layerHistory.hasHistory(3), false,
        'a commit that lands after the deletion must not resurrect the layer\'s refs');
    assert.equal(harness.manager.getLayerHistory(3).head, null);
    assert.deepEqual(harness.historyDocument()?.refs?.layers ?? {}, {},
        'a reused layer id must not inherit the deleted layer\'s commits');
    assert.deepEqual([...harness.manager.layerHistory.retainedHashes()], [],
        'nothing may stay pinned for a layer that no longer exists');
});

test('spaces reload drains a pending branch write before carrying history forward', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const commit = await harness.manager.commitLayer(LAYER, { message: 'base' });
    const storage = harness.grid.modules.get('core.storage').api;
    const originalSave = storage.saveFile;
    let releaseWrite;
    let startedWrite;
    const gate = new Promise((resolve) => { releaseWrite = resolve; });
    const started = new Promise((resolve) => { startedWrite = resolve; });
    storage.saveFile = async (...args) => {
        startedWrite();
        await gate;
        return originalSave(...args);
    };

    const branching = harness.manager.createLayerBranch(LAYER, 'experiment');
    await started;
    let quiesced = false;
    const quiescing = harness.manager.quiesce().then(() => { quiesced = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(quiesced, false, 'reload must wait until branch refs are durable');
    assert.equal(await harness.manager.createLayerBranch(LAYER, 'too-late'), null);
    assert.equal(await harness.manager.deleteLayerBranch(LAYER, 'experiment'), false);
    releaseWrite();
    await Promise.all([branching, quiescing]);

    const replacement = historyService.open(harness.grid);
    assert.equal(replacement.adoptState(harness.manager.layerHistory.captureState()), true);
    assert.equal(replacement.getLayerRefs(LAYER).branches.experiment, commit.hash);
    assert.equal(harness.historyDocument().layers[LAYER].branches.experiment, commit.hash);
    assert.ok(harness.events.some(({ event }) => event === 'layer-history:branches-changed'));
});

test('spaces reload drains an import through its incoming ref', async () => {
    const source = createHarness();
    await source.manager.layerHistory.load();
    source.addEntity(makeEntity('cube-1'));
    const commit = await source.manager.commitLayer(LAYER, { message: 'proposal' });
    const file = new Blob([(await source.manager.exportLayerHistoryRepository(LAYER)).bytes]);
    const target = createHarness();
    await target.manager.layerHistory.load();
    const store = target.manager.layerHistory;
    const importRepository = store.importRepository.bind(store);
    let releaseIncoming;
    let startedIncoming;
    const gate = new Promise((resolve) => { releaseIncoming = resolve; });
    const started = new Promise((resolve) => { startedIncoming = resolve; });
    store.importRepository = async (...args) => {
        startedIncoming();
        await gate;
        return importRepository(...args);
    };

    const importing = target.manager.importLayerHistoryFile(file);
    await started;
    let quiesced = false;
    const quiescing = target.manager.quiesce().then(() => { quiesced = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(quiesced, false, 'import is unfinished until the proposal is retained');
    assert.equal(await target.manager.importLayerHistoryFile(file), null);
    assert.equal(await target.manager.discardIncomingHistory(commit.hash), false);
    releaseIncoming();
    await Promise.all([importing, quiescing]);
    const replacement = historyService.open(target.grid);
    replacement.adoptState(target.manager.layerHistory.captureState());
    assert.equal(replacement.listIncoming()[0].head, commit.hash);
    assert.ok(replacement.retainedHashes().has(commit.hash));
});

test('layer history survives a core.spaces hot reload without re-reading storage', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const result = await harness.manager.commitLayer(LAYER, { message: 'before reload' });
    harness.manager._recordEntityAuthor(LAYER, VISITOR_KEY, 'cube-2');

    const carried = harness.manager.captureState();
    harness.failReads();

    const replacement = new SpaceManager(harness.grid);
    await replacement.init(carried);

    assert.equal(replacement.getLayerHistory(LAYER).head, result.hash);
    assert.equal(replacement.layerHistory.unreadable, false);
    assert.equal(replacement._snapshotPendingAuthors(LAYER).authors[VISITOR_KEY][0], 'cube-2');
});

test('a refs document that could not be read is never overwritten by a commit', async () => {
    const harness = createHarness();
    harness.failReads();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));

    await assert.rejects(
        () => harness.manager.layerHistory.commit({
            layerId: LAYER,
            snapshot: { version: 1, components: [], entities: [] }
        }),
        /could not be read/
    );
});

test('a stored refs document with an unknown version is not adopted', async () => {
    const harness = createHarness();
    harness.documents.set(harness.manager.layerHistory.filename(), {
        version: 99,
        layers: { 2: { head: 'c'.repeat(64), branch: 'main', branches: {} } }
    });

    await harness.manager.layerHistory.load();
    assert.equal(harness.manager.getLayerHistory(LAYER).head, null);
});

test('a detached head is represented explicitly rather than inferred', async () => {
    const store = historyService.open({ modules: { get: () => null } });
    const normalized = store._normalizeRefs({
        version: 1,
        layers: {
            2: { head: 'c'.repeat(64), branches: { main: 'd'.repeat(64) } },
            3: { head: 'e'.repeat(64), branch: 'main', branches: {} }
        }
    });

    assert.equal(normalized.layers[2].detached, true);
    assert.equal(normalized.layers[2].branch, null);
    assert.equal(normalized.layers[3].detached, false);
    assert.equal(normalized.layers[3].branches.main, 'e'.repeat(64),
        'a named current branch always resolves to the head it points at');
});

// --- semantic diff ----------------------------------------------------------

test('a moved object reports one transform change, not nine scalar ones', () => {
    const changes = diffEntityObjects(
        { id: 'a', type: 'core:cube', data: { position: { x: 0, y: 0, z: 0 } } },
        { id: 'a', type: 'core:cube', data: { position: { x: 3, y: 0, z: 1 } } }
    );
    assert.equal(changes.length, 1);
    assert.equal(changes[0].kind, 'transform');
    assert.equal(changes[0].label, 'Moved');
    assert.equal(formatDiffValue(changes[0].after), '3, 0, 1');
});

test('components are matched by their stable id, not by array position', () => {
    const before = [
        { id: 'c1', type: 'core:light', properties: { intensity: 1, color: { r: 1 } } },
        { id: 'c2', type: 'core:collider', properties: {} }
    ];
    const after = [
        { id: 'c2', type: 'core:collider', properties: {} },
        { id: 'c1', type: 'core:light', properties: { intensity: 4, color: { r: 1 } } }
    ];

    const changes = diffComponentRecords(before, after);
    const changed = changes.find((change) => change.kind === 'component-changed');
    assert.equal(changed.componentId, 'c1');
    assert.deepEqual(changed.properties, [{ path: 'intensity', before: 1, after: 4 }]);
    assert.ok(changes.some((change) => change.kind === 'component-reordered'),
        'authored component order is content, so a pure reorder is its own change');
});

test('added and removed components are reported by name', () => {
    const changes = diffComponentRecords(
        [{ id: 'c1', type: 'core:collider' }],
        [{ id: 'c2', type: 'core:light' }]
    );
    assert.deepEqual(changes.map((change) => change.label).sort(),
        ['Collider removed', 'Light added']);
});

test('nested property changes read as dotted paths', () => {
    const changes = diffPropertyTrees(
        { color: { r: 1, g: 0 }, range: 5 },
        { color: { r: 0.5, g: 0 }, range: 5 }
    );
    assert.deepEqual(changes, [{ path: 'color.r', before: 1, after: 0.5 }]);
});

test('an object diff summarizes as a phrase rather than a JSON dump', () => {
    const object = {
        status: 'changed',
        changes: [
            { kind: 'transform', label: 'Moved' },
            { kind: 'component-changed', label: 'Light changed' },
            { kind: 'property', key: 'name', label: 'Name' }
        ]
    };
    assert.equal(summarizeObjectDiff(object), 'Moved · 1 component change · Name');
    assert.equal(summarizeObjectDiff({ status: 'added' }), 'Added');
});

test('a commit diff names the objects it added, removed, and changed', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const moved = harness.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Pedestal' }));
    harness.addEntity(makeEntity('cube-2', 'core:cube', { name: 'Doomed' }));
    await harness.manager.commitLayer(LAYER, { message: 'one' });

    moved.position.x = 4;
    harness.entities.delete('cube-2');
    harness.manager.layerEntities.get(LAYER).delete('cube-2');
    harness.addEntity(makeEntity('sphere-1', 'core:sphere', { name: 'Newcomer' }));
    const second = await harness.manager.commitLayer(LAYER, { message: 'two' });

    const diff = await harness.manager.diffLayerCommit(second.hash);
    const byStatus = Object.fromEntries(diff.objects.map((o) => [o.status, o]));
    assert.equal(byStatus.added.name, 'Newcomer');
    assert.equal(byStatus.removed.name, 'Doomed');
    assert.equal(byStatus.changed.name, 'Pedestal');
    assert.equal(byStatus.changed.changes[0].label, 'Moved');
});

test('a live diff reads in the direction applying would act', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Pedestal' }));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });

    harness.addEntity(makeEntity('sphere-1', 'core:sphere', { name: 'Later' }));

    const diff = await harness.manager.diffLayerAgainstCommit(LAYER, first.hash);
    const later = diff.objects.find((object) => object.id === 'sphere-1');
    assert.equal(later.status, 'removed',
        'an object the commit lacks would be deleted by applying it');
});

// --- selective apply and per-object revert ----------------------------------

test('applying one object from a commit restores its complete authored payload', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1', 'core:cube', {
        name: 'Pedestal',
        // A field replication never carries: a partial restore would drop it.
        authoredOnly: { note: 'keep me' }
    }));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });

    cube.position.x = 9;
    delete cube.data.authoredOnly;
    await harness.manager.commitLayer(LAYER, { message: 'two' });

    const result = await harness.manager.applyLayerCommitObjects(LAYER, first.hash, ['cube-1']);
    assert.deepEqual(result.applied, ['cube-1']);

    const restored = harness.entities.get('cube-1');
    assert.equal(restored.position.x, 0);
    assert.deepEqual(restored.data.authoredOnly, { note: 'keep me' });
});

test('applying an object a commit does not contain removes it', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });

    harness.addEntity(makeEntity('sphere-1', 'core:sphere'));
    await harness.manager.commitLayer(LAYER, { message: 'two' });

    const result = await harness.manager.applyLayerCommitObjects(LAYER, first.hash, ['sphere-1']);
    assert.deepEqual(result.removed, ['sphere-1']);
    assert.equal(harness.entities.has('sphere-1'), false);
    assert.ok(harness.entities.has('cube-1'), 'objects that were not selected are untouched');
});

test('a selective apply broadcasts ordinary signed deltas, not a whole-world replacement', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    cube.position.x = 9;
    await harness.manager.commitLayer(LAYER, { message: 'two' });

    harness.signedBroadcasts.length = 0;
    await harness.manager.applyLayerCommitObjects(LAYER, first.hash, ['cube-1']);

    const types = harness.signedBroadcasts.map((entry) => entry.type);
    assert.ok(types.includes('layer-entity'));
    assert.ok(!types.includes('world-snapshot-replaced'),
        'one object changing must not replace every visitor\'s world');
});

test('an object stays when a module stops its recorded version from being added', async () => {
    for (const refuse of [() => null, () => { throw new Error('broken module'); }]) {
        const harness = createHarness();
        await harness.manager.layerHistory.load();
        const lamp = (color) => ({ components: [{ id: 'c1', type: 'light', version: 1, properties: { color } }] });
        const cube = harness.addEntity(makeEntity('cube-1', 'core:cube', lamp('red')));
        const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
        cube.position.x = 9;
        cube.data = lamp('blue');
        const second = await harness.manager.commitLayer(LAYER, { message: 'two' });
        // Refuses every version of it, so putting the old one back would fail too.
        harness.grid.hooks.register('entity:spawn', refuse);
        harness.signedBroadcasts.length = 0;

        const result = await harness.manager.applyLayerCommitObjects(LAYER, first.hash, ['cube-1']);
        assert.deepEqual(result, { applied: [], removed: [], failed: ['cube-1'] });
        assert.equal(await harness.manager.restoreLayerObjectComponent(LAYER, first.hash, 'cube-1', 'c1'), false);
        assert.equal(harness.entities.get('cube-1'), cube, 'the live object was never taken away');
        assert.ok(harness.manager.layerEntities.get(LAYER).has('cube-1'));
        assert.deepEqual(harness.signedBroadcasts, [], 'visitors are told nothing');
        assert.equal(harness.manager.layerHistory.getLayerRefs(LAYER).head, second.hash);
    }
});

test('a selective apply records its own forward commit', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    cube.position.x = 9;
    const second = await harness.manager.commitLayer(LAYER, { message: 'two' });

    await harness.manager.applyLayerCommitObjects(LAYER, first.hash, ['cube-1']);

    const commits = await harness.manager.listLayerCommits(LAYER);
    assert.equal(commits.length, 3);
    assert.equal(commits[0].parents[0], second.hash);
    assert.ok(commits[0].message.startsWith('Applied 1 object'));
});

test('reverting one component leaves the rest of the object alone', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1', 'core:cube', {
        components: [
            { id: 'c1', type: 'core:light', properties: { intensity: 1 } },
            { id: 'c2', type: 'core:collider', properties: { solid: true } }
        ]
    }));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });

    cube.data.components[0].properties.intensity = 8;
    cube.data.components[1].properties.solid = false;
    cube.position.x = 5;
    await harness.manager.commitLayer(LAYER, { message: 'two' });

    const ok = await harness.manager.restoreLayerObjectComponent(LAYER, first.hash, 'cube-1', 'c1');
    assert.equal(ok, true);

    const restored = harness.entities.get('cube-1');
    assert.equal(restored.data.components[0].properties.intensity, 1, 'the named component reverted');
    assert.equal(restored.data.components[1].properties.solid, false, 'the other one did not');
    assert.equal(restored.position.x, 5, 'and neither did the transform');
});

test('reverting a component that the commit did not have removes it, keeping order', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1', 'core:cube', {
        components: [{ id: 'c1', type: 'core:light', properties: {} }]
    }));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });

    cube.data.components.unshift({ id: 'c0', type: 'core:collider', properties: {} });
    await harness.manager.commitLayer(LAYER, { message: 'two' });

    await harness.manager.restoreLayerObjectComponent(LAYER, first.hash, 'cube-1', 'c0');
    assert.deepEqual(
        harness.entities.get('cube-1').data.components.map((record) => record.id),
        ['c1']
    );
});

// The bytes of one stored object are lost: gone from the store, not only the cache.
async function loseStoredObject(harness, commitHash, entityId) {
    const store = harness.manager.layerHistory;
    const tree = await store.readTree((await store.readCommit(commitHash)).tree);
    harness.blobs.delete(tree.entities[entityId]);
    store._objectCache.delete(tree.entities[entityId]);
}

test('an object whose stored bytes are lost is left alone, not deleted', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1', 'core:cube', {
        components: [{ id: 'c1', type: 'core:light', properties: { intensity: 1 } }]
    }));
    const ball = harness.addEntity(makeEntity('sphere-1', 'core:sphere'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    cube.position.x = 9;
    ball.position.x = 9;
    const second = await harness.manager.commitLayer(LAYER, { message: 'two' });
    await loseStoredObject(harness, first.hash, 'cube-1');

    const access = await harness.manager.inspectLayerCommitAccess(first.hash);
    assert.equal(access.level, 'view');
    assert.deepEqual(access.unreadable, ['cube-1']);

    harness.signedBroadcasts.length = 0;
    const failed = await harness.manager.applyLayerCommitObjects(LAYER, first.hash, ['cube-1']);
    assert.deepEqual(failed, { applied: [], removed: [], failed: ['cube-1'] });
    assert.equal(harness.entities.get('cube-1')?.position.x, 9);
    assert.equal(harness.signedBroadcasts.length, 0, 'visitors are not told it was removed');
    assert.equal(harness.manager.getLayerHistory(LAYER).head, second.hash);
    assert.equal(
        await harness.manager.restoreLayerObjectComponent(LAYER, first.hash, 'cube-1', 'c1'), false
    );
    assert.equal(await harness.manager.revertLayerToCommit(LAYER, first.hash), false);

    // The rest of that version is still readable, and still usable.
    const applied = await harness.manager.applyLayerCommitObjects(LAYER, first.hash, ['sphere-1']);
    assert.deepEqual(applied.applied, ['sphere-1']);
    assert.equal(harness.entities.get('sphere-1').position.x, 0);
});

test('reading an object tells lost apart from absent', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const { hash } = await harness.manager.commitLayer(LAYER, { message: 'one' });
    const store = harness.manager.layerHistory;

    assert.equal(await store.readEntityAt(hash, 'never-there'), null);
    await loseStoredObject(harness, hash, 'cube-1');
    await assert.rejects(store.readEntityAt(hash, 'cube-1'), /could not be read/);
    await assert.rejects(store.readEntityAt('f'.repeat(64), 'cube-1'), /could not be read/);
});

test('copying a version that cannot be read does not copy the layer as it is now', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    cube.position.x = 9;
    await harness.manager.commitLayer(LAYER, { message: 'two' });
    await loseStoredObject(harness, first.hash, 'cube-1');

    const layers = harness.manager.layerInfo.size;
    assert.equal(await harness.manager.forkLayer(LAYER, { commit: first.hash }), null);
    assert.equal(harness.manager.layerInfo.size, layers);
});

test('only the active layer owner may apply commit objects', async () => {
    const harness = createHarness({ currentUserKey: VISITOR_KEY });
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));

    assert.equal(await harness.manager.applyLayerCommitObjects(LAYER, 'f'.repeat(64), ['cube-1']), null);
    assert.equal(
        await harness.manager.restoreLayerObjectComponent(LAYER, 'f'.repeat(64), 'cube-1', 'c1'),
        false
    );
});

test('an object loaded in another layer is refused rather than duplicated', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });

    harness.manager.layerEntities.get(LAYER).delete('cube-1');
    harness.manager.layerEntities.set(9, new Set(['cube-1']));

    const result = await harness.manager.applyLayerCommitObjects(LAYER, first.hash, ['cube-1']);
    assert.deepEqual(result.failed, ['cube-1']);
});

// --- branches and checkout --------------------------------------------------

test('a new branch names the same commit without moving the layer', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });

    await harness.manager.createLayerBranch(LAYER, 'experiment');
    const branches = harness.manager.listLayerBranches(LAYER);

    assert.deepEqual(branches.map((branch) => branch.name), ['experiment', 'main']);
    assert.equal(branches.find((branch) => branch.name === 'main').current, true);
    assert.equal(branches.find((branch) => branch.name === 'experiment').commit, first.hash);
    assert.equal(harness.manager.getLayerHistory(LAYER).head, first.hash);
});

test('committing after a checkout extends the branch that was checked out', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    await harness.manager.createLayerBranch(LAYER, 'experiment');

    const checkout = await harness.manager.checkoutLayerHistory(LAYER, 'experiment');
    assert.equal(checkout.ok, true);
    assert.equal(harness.manager.getLayerHistory(LAYER).branch, 'experiment');

    // A checkout replaces the layer's objects, so the live cube is a new one.
    harness.entities.get('cube-1').position.x = 3;
    const second = await harness.manager.commitLayer(LAYER, { message: 'on the branch' });
    assert.equal(second.committed, true);
    assert.equal(cube.id, 'cube-1');

    const refs = harness.manager.getLayerHistory(LAYER);
    assert.equal(refs.branches.experiment, second.hash, 'the checked-out branch moved');
    assert.equal(refs.branches.main, first.hash, 'and the other one did not');
});

test('checking out a bare commit produces an explicitly detached head', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    cube.position.x = 3;
    const second = await harness.manager.commitLayer(LAYER, { message: 'two' });

    const result = await harness.manager.checkoutLayerHistory(LAYER, first.hash);
    assert.equal(result.ok, true);

    const refs = harness.manager.getLayerHistory(LAYER);
    assert.equal(refs.detached, true);
    assert.equal(refs.branch, null);
    assert.equal(refs.head, first.hash);
    assert.equal(refs.branches.main, second.hash, 'main stays where it was');
});

test('checkout refuses to discard uncommitted work unless forced', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    cube.position.x = 3;
    await harness.manager.commitLayer(LAYER, { message: 'two' });

    // Work that exists only in the live world.
    cube.position.x = 99;
    assert.equal(await harness.manager.hasUncommittedLayerChanges(LAYER), true);

    const refused = await harness.manager.checkoutLayerHistory(LAYER, first.hash);
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'uncommitted-changes');
    assert.equal(harness.entities.get('cube-1').position.x, 99, 'the world is untouched');

    const forced = await harness.manager.checkoutLayerHistory(LAYER, first.hash, { force: true });
    assert.equal(forced.ok, true);
    assert.equal(harness.entities.get('cube-1').position.x, 0);
});

test('a checked-out branch cannot be deleted out from under the layer', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    await harness.manager.commitLayer(LAYER, { message: 'one' });

    await assert.rejects(() => harness.manager.deleteLayerBranch(LAYER, 'main'), /checked out/);
});

test('deleting a branch releases the commits only it reached', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    await harness.manager.commitLayer(LAYER, { message: 'one' });
    cube.position.x = 3;
    const second = await harness.manager.commitLayer(LAYER, { message: 'two' });

    // Park the tip on a branch, then move main back so only that branch holds it.
    await harness.manager.createLayerBranch(LAYER, 'parked', second.hash);
    assert.ok(harness.manager.layerHistory.retainedHashes().has(second.hash));

    await harness.manager.checkoutLayerHistory(LAYER, second.hash, { force: true });
    await harness.manager.deleteLayerBranch(LAYER, 'parked');
    assert.ok(harness.manager.layerHistory.retainedHashes().has(second.hash),
        'the detached head still reaches it');
});

// --- forking ----------------------------------------------------------------

test('a fork keeps entity IDs when nothing collides, and shares the source commit', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Pedestal' }));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });

    // The source layer's runtime is released, so its IDs are free.
    harness.manager.layerEntities.delete(LAYER);
    harness.entities.clear();

    const forkId = await harness.manager.forkLayer(LAYER, { name: 'Fork' });
    assert.ok(Number.isSafeInteger(forkId) && forkId !== LAYER);

    assert.deepEqual([...harness.manager.layerEntities.get(forkId)], ['cube-1'],
        'IDs are lineage: a fork keeps them wherever it safely can');

    const refs = harness.manager.getLayerHistory(forkId);
    assert.equal(refs.head, first.hash, 'nothing changed, so the fork shares the source commit');
    assert.equal(refs.upstream.ownerPublicKey, OWNER_KEY,
        'lineage has to reach the reader, not only the refs document');
    assert.equal(refs.upstream.commit, first.hash);
});

test('a fork changes only the IDs that collide, and keeps the original in them', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    harness.addEntity(makeEntity('cube-2'));
    await harness.manager.commitLayer(LAYER, { message: 'one' });

    // The source layer stays loaded, so both IDs are live.
    const forkId = await harness.manager.forkLayer(LAYER, { name: 'Fork' });
    const forkIds = [...harness.manager.layerEntities.get(forkId)];
    assert.equal(forkIds.length, 2);
    assert.deepEqual(forkIds.map((id) => id.replace(/~[0-9a-f]{8}$/, '')).sort(), ['cube-1', 'cube-2']);
    assert.ok(forkIds.every((id) => id.includes('~')));
});

test('a layer being visited is a read-only fork source', async () => {
    const harness = createHarness({ activeLayer: -2 });
    harness.manager.context = { type: 'visiting', owner: VISITOR_KEY, targetLayer: 4 };
    harness.manager.remoteLayerRuntimes.set(-2, {
        runtimeLayerId: -2,
        ownerPublicKey: VISITOR_KEY,
        layerId: 4,
        name: 'Their Gallery'
    });
    harness.manager.layerInfo.set(-2, { id: -2, name: 'Their Gallery', owner: VISITOR_KEY });
    harness.addEntity(makeEntity('remote-1'), { layerId: -2 });
    await harness.manager.layerHistory.load();

    const forkId = await harness.manager.forkLayer(-2, { name: 'Copy' });
    assert.ok(Number.isSafeInteger(forkId) && forkId >= 0);

    const upstream = harness.manager.layerHistory.getLayerRefs(forkId).upstream;
    assert.equal(upstream.ownerPublicKey, VISITOR_KEY);
    assert.equal(upstream.commit, null, 'we have their snapshot, not their history');
});

// --- sharing ----------------------------------------------------------------

// What another person does with a backup: export it, hand over the file, import.
async function sendHistory(from, to, layerId = LAYER, options = {}) {
    const { bytes } = await from.manager.exportLayerHistoryRepository(layerId, options);
    return await to.manager.importLayerHistoryFile(new Blob([bytes]));
}

test('a file that is not a backup is refused before anything is stored', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    for (const file of [null, new Blob(['{"manifest":{}}']), new Blob([])]) {
        await assert.rejects(harness.manager.importLayerHistoryFile(file), /not a Grid backup/);
    }
    assert.equal(harness.blobs.size, 0);
});

// --- three-way merge --------------------------------------------------------

function tree(entities, extra = {}) {
    return { layerInfo: { name: 'Workshop', spaceId: 'home' }, components: [], entities, ...extra };
}

test('a merge takes the side that changed and leaves agreement alone', () => {
    const merged = threeWayMergeTrees(
        tree({ same: '1', ours: '1', theirs: '1', gone: '1' }),
        tree({ same: '1', ours: '2', theirs: '1' }),
        tree({ same: '1', ours: '1', theirs: '3' })
    );

    assert.equal(merged.clean, true);
    assert.deepEqual(merged.entities, { same: '1', ours: '2', theirs: '3' });
    assert.ok(!('gone' in merged.entities),
        'both sides deleting is agreement, not a conflict');
});

test('an object one side deleted and the other changed is a conflict, not a deletion', () => {
    const merged = threeWayMergeTrees(
        tree({ contested: '1' }),
        tree({}),
        tree({ contested: '2' })
    );

    assert.equal(merged.clean, false);
    assert.equal(merged.conflicts[0].kind, 'deleted-by-us');
    assert.equal(merged.conflicts[0].theirs, '2');
});

test('an object deleted on one side and untouched on the other simply goes', () => {
    const merged = threeWayMergeTrees(
        tree({ doomed: '1' }),
        tree({ doomed: '1' }),
        tree({})
    );
    assert.equal(merged.clean, true);
    assert.deepEqual(merged.entities, {});
});

test('space components and layer metadata merge too, as their own conflicts', () => {
    const merged = threeWayMergeTrees(
        tree({}, { components: [{ id: 'c1' }], layerInfo: { name: 'A', spaceId: 'home' } }),
        tree({}, { components: [{ id: 'c1' }, { id: 'c2' }], layerInfo: { name: 'B', spaceId: 'home' } }),
        tree({}, { components: [{ id: 'c1' }, { id: 'c3' }], layerInfo: { name: 'A', spaceId: 'home' } })
    );

    assert.equal(merged.conflicts.length, 1,
        'components differ on both sides; the rename is only on ours');
    assert.equal(merged.conflicts[0].id, COMPONENTS_CONFLICT_ID);
    assert.equal(merged.layerInfo.name, 'B');
});

test('a merge is not resolved until every conflict has been answered', () => {
    const merged = threeWayMergeTrees(
        tree({ a: '1', b: '1' }),
        tree({ a: '2', b: '2' }),
        tree({ a: '3', b: '3' })
    );

    const partial = resolveMerge(merged, { a: 'theirs' });
    assert.equal(partial.resolved, false);
    assert.deepEqual(partial.unresolved.map((conflict) => conflict.id), ['b']);

    const full = resolveMerge(merged, { a: 'theirs', b: 'ours' });
    assert.equal(full.resolved, true);
    assert.deepEqual(full.entities, { a: '3', b: '2' });
});

test('the merge base is the nearest common ancestor and is chosen deterministically', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const root = await harness.manager.commitLayer(LAYER, { message: 'root' });
    cube.position.x = 1;
    const shared = await harness.manager.commitLayer(LAYER, { message: 'shared' });

    await harness.manager.createLayerBranch(LAYER, 'side');
    cube.position.x = 2;
    const ours = await harness.manager.commitLayer(LAYER, { message: 'ours' });

    await harness.manager.checkoutLayerHistory(LAYER, 'side', { force: true });
    harness.entities.get('cube-1').position.z = 5;
    const theirs = await harness.manager.commitLayer(LAYER, { message: 'theirs' });

    const base = await harness.manager.layerHistory.findMergeBase(ours.hash, theirs.hash);
    assert.equal(base, shared.hash);
    assert.notEqual(base, root.hash);
});

// --- merging end to end -----------------------------------------------------

test('a clean merge combines both sides and records a commit with two parents', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    await harness.manager.commitLayer(LAYER, { message: 'base' });

    await harness.manager.createLayerBranch(LAYER, 'side');
    harness.addEntity(makeEntity('ours-1', 'core:sphere'));
    const ours = await harness.manager.commitLayer(LAYER, { message: 'ours' });

    await harness.manager.checkoutLayerHistory(LAYER, 'side', { force: true });
    harness.addEntity(makeEntity('theirs-1', 'core:sphere'));
    const theirs = await harness.manager.commitLayer(LAYER, { message: 'theirs' });

    await harness.manager.checkoutLayerHistory(LAYER, 'main', { force: true });
    const result = await harness.manager.mergeLayerCommit(LAYER, theirs.hash);
    assert.equal(result.ok, true);

    assert.deepEqual(
        [...harness.manager.layerEntities.get(LAYER)].sort(),
        ['cube-1', 'ours-1', 'theirs-1']
    );
    const merge = await harness.manager.readLayerCommit(result.commit);
    assert.deepEqual(merge.parents, [ours.hash, theirs.hash]);
    assert.equal(harness.manager.getLayerHistory(LAYER).branches.main, result.commit,
        'the merge lands on the branch that was checked out');
});

// Two branches that differ in the layer's name and space.
async function renamedOnABranch(harness) {
    const { manager } = harness;
    await manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const base = await manager.commitLayer(LAYER, { message: 'base' });
    await manager.createLayerBranch(LAYER, 'side');
    await manager.checkoutLayerHistory(LAYER, 'side');
    manager.renameLayer(LAYER, 'Gallery');
    manager.layerInfo.get(LAYER).spaceId = 'showroom';
    manager.layers.set(LAYER, 'showroom');
    const theirs = await manager.commitLayer(LAYER, { message: 'renamed' });
    return { base, theirs };
}

test('switching branches brings each one its own layer name and space', async () => {
    const harness = createHarness();
    const { manager } = harness;
    await renamedOnABranch(harness);

    assert.equal((await manager.checkoutLayerHistory(LAYER, 'main')).ok, true);
    assert.equal(manager.getLayerInfo(LAYER).name, 'Workshop');
    assert.equal(manager.layers.get(LAYER), 'home');
    assert.equal(await manager.hasUncommittedLayerChanges(LAYER), false,
        'the layer is exactly the version it was moved to');
    // Not forced: there is nothing unrecorded to protect.
    assert.equal((await manager.checkoutLayerHistory(LAYER, 'side')).ok, true);
    assert.equal(manager.getLayerInfo(LAYER).name, 'Gallery');
});

test('a merge applies the layer name and space it accepted', async () => {
    const harness = createHarness();
    const { manager } = harness;
    const { theirs } = await renamedOnABranch(harness);
    await manager.checkoutLayerHistory(LAYER, 'main');
    harness.addEntity(makeEntity('ours-1', 'core:sphere'));
    await manager.commitLayer(LAYER, { message: 'ours' });

    harness.events.length = 0;
    const result = await manager.mergeLayerCommit(LAYER, theirs.hash);
    assert.equal(result.ok, true);
    assert.equal(manager.getLayerInfo(LAYER).name, 'Gallery');
    assert.equal(manager.getLayerInfo(LAYER).spaceId, 'showroom');
    assert.equal(manager.layers.get(LAYER), 'showroom');
    assert.equal(manager.getLayerInfo(LAYER).owner, OWNER_KEY);
    assert.deepEqual(
        harness.events.filter(({ event }) => event === 'layer:renamed').map(({ payload }) => payload),
        [{ layerId: LAYER, name: 'Gallery' }]
    );
    assert.equal(harness.documents.get('space_state.json').layers[LAYER].layerInfo.name, 'Gallery',
        'the name is saved together with the world');

    assert.equal(await manager.hasUncommittedLayerChanges(LAYER), false);
    const next = await manager.commitLayer(LAYER, { message: 'nothing new' });
    assert.equal(next.committed, false, 'the next version does not undo the accepted name');
});

test('a merge that cannot be applied leaves the layer name and space alone', async () => {
    const harness = createHarness();
    const { manager } = harness;
    const { theirs } = await renamedOnABranch(harness);
    await manager.checkoutLayerHistory(LAYER, 'main');
    harness.addEntity(makeEntity('ours-1', 'core:sphere'));
    await manager.commitLayer(LAYER, { message: 'ours' });

    const replace = manager._replaceLayerEntities.bind(manager);
    manager._replaceLayerEntities = async (snapshot, layerId, reason) => {
        if (!reason.endsWith('-rollback')) throw new Error('no room');
        return await replace(snapshot, layerId, reason);
    };
    harness.events.length = 0;
    const result = await manager.mergeLayerCommit(LAYER, theirs.hash);
    assert.equal(result.reason, 'restore-failed');
    assert.equal(manager.getLayerInfo(LAYER).name, 'Workshop');
    assert.equal(manager.layers.get(LAYER), 'home');
    assert.ok(!harness.events.some(({ event }) => event === 'layer:renamed'));
});

test('a merge replaces the world through the signed authoritative path', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    await harness.manager.commitLayer(LAYER, { message: 'base' });
    await harness.manager.createLayerBranch(LAYER, 'side');
    harness.addEntity(makeEntity('ours-1', 'core:sphere'));
    await harness.manager.commitLayer(LAYER, { message: 'ours' });
    await harness.manager.checkoutLayerHistory(LAYER, 'side', { force: true });
    harness.addEntity(makeEntity('theirs-1', 'core:sphere'));
    const theirs = await harness.manager.commitLayer(LAYER, { message: 'theirs' });
    await harness.manager.checkoutLayerHistory(LAYER, 'main', { force: true });

    harness.signedBroadcasts.length = 0;
    await harness.manager.mergeLayerCommit(LAYER, theirs.hash);

    const replacement = harness.signedBroadcasts
        .find((entry) => entry.type === 'world-snapshot-replaced');
    assert.ok(replacement, 'visitors must be told the whole world changed');
    assert.deepEqual(
        replacement.payload.snapshot.entities.map((entity) => entity.id).sort(),
        ['cube-1', 'ours-1', 'theirs-1']
    );
});

test('a conflicted merge stops and says what is contested', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Pedestal' }));
    await harness.manager.commitLayer(LAYER, { message: 'base' });
    await harness.manager.createLayerBranch(LAYER, 'side');

    cube.position.x = 5;
    await harness.manager.commitLayer(LAYER, { message: 'ours' });
    await harness.manager.checkoutLayerHistory(LAYER, 'side', { force: true });
    harness.entities.get('cube-1').position.x = 9;
    const theirs = await harness.manager.commitLayer(LAYER, { message: 'theirs' });
    await harness.manager.checkoutLayerHistory(LAYER, 'main', { force: true });

    const stopped = await harness.manager.mergeLayerCommit(LAYER, theirs.hash);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.reason, 'conflicts');
    assert.equal(stopped.conflicts[0].id, 'cube-1');
    assert.equal(stopped.names['cube-1'], 'Pedestal');
    assert.equal(harness.entities.get('cube-1').position.x, 5, 'nothing was applied');

    const resolved = await harness.manager.mergeLayerCommit(LAYER, theirs.hash, {
        resolutions: { 'cube-1': 'theirs' }
    });
    assert.equal(resolved.ok, true);
    assert.equal(harness.entities.get('cube-1').position.x, 9);
});

test('a merge refuses over uncommitted work rather than absorbing it silently', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    await harness.manager.commitLayer(LAYER, { message: 'base' });
    await harness.manager.createLayerBranch(LAYER, 'side');
    harness.addEntity(makeEntity('theirs-1', 'core:sphere'));
    const theirs = await harness.manager.commitLayer(LAYER, { message: 'theirs' });
    await harness.manager.checkoutLayerHistory(LAYER, 'side', { force: true });

    harness.entities.get('cube-1').position.y = 12;
    const refused = await harness.manager.mergeLayerCommit(LAYER, theirs.hash);
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'uncommitted-changes');
});

test('a commit already in the layer is not merged again', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    cube.position.x = 2;
    await harness.manager.commitLayer(LAYER, { message: 'two' });

    const result = await harness.manager.mergeLayerCommit(LAYER, first.hash);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'already-merged');
});

// --- review of an imported proposal -----------------------------------------

test('an imported backup becomes a reviewable proposal that GC will not collect', async () => {
    const author = createHarness();
    await author.manager.layerHistory.load();
    author.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Their idea' }));
    const proposal = await author.manager.commitLayer(LAYER, { message: 'a proposal' });
    const receiver = createHarness();
    await receiver.manager.layerHistory.load();
    await sendHistory(author, receiver);
    const incoming = receiver.manager.listIncomingHistory();
    assert.equal(incoming.length, 1);
    assert.equal(incoming[0].head, proposal.hash);
    assert.equal(incoming[0].label, 'Workshop');

    assert.ok(receiver.manager.layerHistory.retainedHashes().has(proposal.hash),
        'a proposal must survive blob GC long enough to be reviewed');

    await receiver.manager.discardIncomingHistory(proposal.hash);
    assert.deepEqual(receiver.manager.listIncomingHistory(), []);
    assert.equal(receiver.manager.layerHistory.retainedHashes().has(proposal.hash), false,
        'and become collectible once it is discarded');
});

test('a proposal merges into the layer that shares its history', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    await harness.manager.commitLayer(LAYER, { message: 'shared base' });

    // Their side: a backup built from a branch that added an object.
    await harness.manager.createLayerBranch(LAYER, 'proposal');
    await harness.manager.checkoutLayerHistory(LAYER, 'proposal', { force: true });
    harness.addEntity(makeEntity('gift-1', 'core:sphere'));
    const theirs = await harness.manager.commitLayer(LAYER, { message: 'a gift' });
    const { bytes } = await harness.manager.exportLayerHistoryRepository(LAYER);

    // Our side moves on independently.
    await harness.manager.checkoutLayerHistory(LAYER, 'main', { force: true });
    harness.addEntity(makeEntity('ours-1', 'core:sphere'));
    await harness.manager.commitLayer(LAYER, { message: 'meanwhile' });
    await harness.manager.layerHistory.deleteBranch(LAYER, 'proposal');

    await harness.manager.importLayerHistoryFile(new Blob([bytes]));
    const merged = await harness.manager.mergeLayerCommit(LAYER, theirs.hash);

    assert.equal(merged.ok, true);
    assert.deepEqual(
        [...harness.manager.layerEntities.get(LAYER)].sort(),
        ['cube-1', 'gift-1', 'ours-1']
    );
});

test('merging into a fork whose IDs changed lands on its own objects', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Shared' }));
    const upstream = await harness.manager.commitLayer(LAYER, { message: 'shared base' });

    // The source layer stays loaded, so the fork has to rename every ID.
    const forkId = await harness.manager.forkLayer(LAYER, { name: 'Fork' });
    const [localId] = harness.manager.layerEntities.get(forkId);
    assert.match(localId, /^cube-1~/, 'the IDs collided');

    // Upstream moves on.
    harness.entities.get('cube-1').position.x = 7;
    const theirs = await harness.manager.commitLayer(LAYER, { message: 'upstream moved it' });

    // Merge upstream's commit into the fork.
    harness.manager.activeLayer = forkId;
    harness.manager.context = { type: 'personal', owner: OWNER_KEY, targetLayer: forkId };
    const merged = await harness.manager.mergeLayerCommit(forkId, theirs.hash);

    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    assert.equal(merged.base, upstream.hash,
        'the fork\'s recorded upstream stands in as the base');
    assert.equal(harness.entities.get(localId).position.x, 7,
        'their change arrived on the object this layer calls its own');
    assert.equal(harness.entities.has('cube-1'), true, 'and the upstream object is untouched');
});

// The owner's world, and a visitor who is standing in it and forks it.
async function forkWhileVisiting({ layerNumber = LAYER, unrecorded = [] } = {}) {
    const owner = createHarness();
    await owner.manager.layerHistory.load();
    owner.addEntity(makeEntity('lamp', 'core:cube', { name: 'Lamp' }));
    owner.addEntity(makeEntity('door', 'core:cube', { name: 'Door', frame: 'chair' }));
    owner.addEntity(makeEntity('chair', 'core:cube', { name: 'Chair' }));
    await owner.manager.commitLayer(LAYER, { message: 'one' });

    const visitor = createHarness({ currentUserKey: VISITOR_KEY, activeLayer: -2 });
    visitor.manager.remoteLayerRuntimes.set(-2, {
        runtimeLayerId: -2, ownerPublicKey: OWNER_KEY, layerId: layerNumber, name: 'Workshop'
    });
    visitor.manager.layerInfo.set(-2, { id: -2, name: 'Workshop', owner: OWNER_KEY });
    // This one already goes by a local name on the visitor's computer.
    visitor.manager._remoteIdMapForRuntime(-2).set('lamp', 'local-lamp');
    visitor.addEntity(makeEntity('local-lamp', 'core:cube', { name: 'Lamp' }), { layerId: -2 });
    visitor.addEntity(makeEntity('door', 'core:cube', { name: 'Door', frame: 'chair' }), { layerId: -2 });
    visitor.addEntity(makeEntity('chair', 'core:cube', { name: 'Chair' }), { layerId: -2 });
    for (const name of unrecorded) {
        visitor.addEntity(makeEntity(name.toLowerCase(), 'core:cube', { name }), { layerId: -2 });
    }
    await visitor.manager.layerHistory.load();
    const forkId = await visitor.manager.forkLayer(-2);
    visitor.manager.activeLayer = forkId;
    visitor.manager.context = { type: 'personal', owner: VISITOR_KEY, targetLayer: forkId };

    const inLayer = (harness, layerId) => [...harness.manager.layerEntities.get(layerId)]
        .map((id) => harness.entities.get(id));
    const named = (harness, layerId, name) => inLayer(harness, layerId)
        .find((entity) => entity.data.name === name);
    const world = (harness, layerId) => inLayer(harness, layerId)
        .map((entity) => `${entity.data.name}@${entity.position.x}`).sort();
    const send = async (from, layerId, to, options = {}) => {
        const { bytes } = await from.manager.exportLayerHistoryRepository(layerId, options);
        return (await to.manager.importLayerHistoryFile(new Blob([bytes]))).head;
    };
    return { owner, visitor, forkId, named, world, send };
}

test('a fork made while visiting merges back without duplicating anything', async () => {
    const { owner, visitor, forkId, named, world, send } = await forkWhileVisiting();
    named(visitor, forkId, 'Lamp').position.x = 9;
    const chair = named(visitor, forkId, 'Chair').id;
    visitor.entities.delete(chair);
    visitor.manager.layerEntities.get(forkId).delete(chair);
    visitor.addEntity(makeEntity('gift', 'core:cube', { name: 'Gift' }), { layerId: forkId });
    await visitor.manager.commitLayer(forkId, { message: 'theirs' });
    owner.entities.get('door').position.x = -5;
    await owner.manager.commitLayer(LAYER, { message: 'ours' });

    let merged = await owner.manager.mergeLayerCommit(LAYER, await send(visitor, forkId, owner));
    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    assert.deepEqual(world(owner, LAYER), ['Door@-5', 'Gift@0', 'Lamp@9']);
    assert.ok(owner.entities.has('lamp'), 'objects keep the names their owner gave them');

    // And again, now that the two histories have met.
    named(visitor, forkId, 'Lamp').position.x = 11;
    await visitor.manager.commitLayer(forkId, { message: 'theirs again' });
    merged = await owner.manager.mergeLayerCommit(LAYER, await send(visitor, forkId, owner));
    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    assert.deepEqual(world(owner, LAYER), ['Door@-5', 'Gift@0', 'Lamp@11']);

    // The other way, while the layer it came from is still loaded.
    owner.addEntity(makeEntity('rug', 'core:cube', { name: 'Rug' }));
    await owner.manager.commitLayer(LAYER, { message: 'a rug' });
    visitor.addEntity(makeEntity('rug', 'core:cube', { name: 'Rug' }), { layerId: -2 });
    merged = await visitor.manager.mergeLayerCommit(forkId, await send(owner, LAYER, visitor));
    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    assert.deepEqual(world(visitor, forkId), ['Door@-5', 'Gift@0', 'Lamp@11', 'Rug@0']);
});

test('a fork takes its owner\'s later versions before it was ever sent back', async () => {
    const { owner, visitor, forkId, named, world, send } = await forkWhileVisiting();
    named(visitor, forkId, 'Lamp').position.x = 9;
    await visitor.manager.commitLayer(forkId, { message: 'mine' });
    owner.entities.get('door').position.x = -5;
    owner.entities.delete('chair');
    owner.manager.layerEntities.get(LAYER).delete('chair');
    await owner.manager.commitLayer(LAYER, { message: 'theirs' });

    const merged = await visitor.manager.mergeLayerCommit(forkId, await send(owner, LAYER, visitor));
    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    assert.deepEqual(world(visitor, forkId), ['Door@-5', 'Lamp@9']);
    assert.equal(visitor.manager.getLayerInfo(forkId).name, 'Workshop (fork)', 'and keeps its own name');
});

test('a fork is recognized when the layer it came from has another number now', async () => {
    const { owner, visitor, forkId, named, world, send } = await forkWhileVisiting({ layerNumber: 40 });
    named(visitor, forkId, 'Lamp').position.x = 9;
    const chair = named(visitor, forkId, 'Chair').id;
    visitor.entities.delete(chair);
    visitor.manager.layerEntities.get(forkId).delete(chair);
    await visitor.manager.commitLayer(forkId, { message: 'theirs' });
    owner.entities.get('door').position.x = -5;
    await owner.manager.commitLayer(LAYER, { message: 'ours' });

    const merged = await owner.manager.mergeLayerCommit(LAYER, await send(visitor, forkId, owner));
    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    assert.deepEqual(world(owner, LAYER), ['Door@-5', 'Lamp@9'], 'the change and the deletion both arrive');
    const first = await visitor.manager.layerHistory.firstVersion(visitor.manager.getLayerHistory(forkId).head);
    assert.deepEqual(first.commit.forkedFrom, { ownerPublicKey: OWNER_KEY, commit: null });
});

test('an object the other side never recorded is not taken for one it deleted', async () => {
    const into = await forkWhileVisiting({ unrecorded: ['Rug'] });
    into.named(into.visitor, into.forkId, 'Lamp').position.x = 9;
    await into.visitor.manager.commitLayer(into.forkId, { message: 'theirs' });
    let merged = await into.owner.manager.mergeLayerCommit(
        LAYER, await into.send(into.visitor, into.forkId, into.owner)
    );
    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    assert.deepEqual(into.world(into.owner, LAYER), ['Chair@0', 'Door@0', 'Lamp@9', 'Rug@0']);

    const from = await forkWhileVisiting({ unrecorded: ['Rug'] });
    from.owner.entities.get('door').position.x = -5;
    await from.owner.manager.commitLayer(LAYER, { message: 'theirs' });
    merged = await from.visitor.manager.mergeLayerCommit(
        from.forkId, await from.send(from.owner, LAYER, from.visitor)
    );
    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    assert.deepEqual(from.world(from.visitor, from.forkId), ['Chair@0', 'Door@-5', 'Lamp@0', 'Rug@0']);
});

test('a backup from before a fork was made cannot quietly undo it', async () => {
    const { owner, visitor, forkId, named, send } = await forkWhileVisiting();
    // The fork was made from a later state than the one in this backup.
    const store = visitor.manager.layerHistory;
    const { head } = visitor.manager.getLayerHistory(forkId);
    const made = (await store.readCommit(head)).committedAt;
    const old = await send(owner, LAYER, visitor);
    store._objectCache.get(old).committedAt = made - 60000;
    owner.entities.get('door').position.x = -5;
    assert.equal(named(visitor, forkId, 'Door').position.x, 0);
    const prepared = await visitor.manager.prepareLayerMerge(forkId, old);
    assert.equal(prepared.base, null, 'what differs is asked about');
    assert.equal(prepared.unrelated, 0);
});

test('a layer opened from a backup matches it, latest name and space included', async () => {
    const owner = createHarness();
    await owner.manager.layerHistory.load();
    owner.addEntity(makeEntity('lamp'));
    await owner.manager.commitLayer(LAYER, { message: 'one' });
    owner.manager.renameLayer(LAYER, 'Lighthouse');
    const { hash } = await owner.manager.commitLayer(LAYER, { message: 'renamed' });
    const receiver = createHarness();
    await receiver.manager.layerHistory.load();
    assert.equal((await sendHistory(owner, receiver)).label, 'Lighthouse');
    const opened = await receiver.manager.forkLayer(null, { commit: hash });
    const { name, spaceId } = receiver.manager.getLayerInfo(opened);
    assert.deepEqual([name, spaceId], ['Lighthouse', 'home']);
    assert.equal(await receiver.manager.hasUncommittedLayerChanges(opened), false, 'so it can be merged into at once');

    const copy = await owner.manager.forkLayer(LAYER);
    assert.equal(owner.manager.getLayerInfo(copy).spaceId, 'home');
});

// Opens every branch of `from` in `to`, and makes the result the active layer.
async function openBackup(from, to, head) {
    await sendHistory(from, to);
    const opened = await to.manager.forkLayer(null, { commit: head });
    to.manager.activeLayer = opened;
    to.manager.context = { type: 'personal', owner: OWNER_KEY, targetLayer: opened };
    return opened;
}

test('a backup restored on another computer goes on as the same history', async () => {
    const here = createHarness();
    const { theirs } = await renamedOnABranch(here);
    await here.manager.checkoutLayerHistory(LAYER, 'main');
    here.addEntity(makeEntity('ours-1', 'core:sphere'));
    const { hash } = await here.manager.commitLayer(LAYER, { message: 'ours' });

    const there = createHarness();
    await there.manager.layerHistory.load();
    const opened = await openBackup(here, there, hash);
    assert.equal(there.manager.layerHistory.getLayerRefs(opened).id, here.manager.layerHistory.getLayerRefs(LAYER).id);
    const merged = await there.manager.mergeLayerCommit(opened, theirs.hash);
    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    const { name, spaceId } = there.manager.getLayerInfo(opened);
    assert.deepEqual([name, spaceId], ['Gallery', 'showroom'], 'its other branch may rename it');

    // And back: what was recorded there is still this layer's own.
    await sendHistory(there, here, opened);
    assert.equal((await here.manager.mergeLayerCommit(LAYER, merged.commit)).ok, true);
    assert.equal(here.manager.getLayerInfo(LAYER).name, 'Gallery');
});

test('a backup opened beside its original is a second layer with its own branches', async () => {
    const harness = createHarness();
    const { manager } = harness;
    const { theirs } = await renamedOnABranch(harness);
    await manager.checkoutLayerHistory(LAYER, 'main');
    harness.addEntity(makeEntity('ours-1', 'core:sphere'));
    const { hash } = await manager.commitLayer(LAYER, { message: 'ours' });
    // Not loaded, so its objects are not in the way and the versions are shared.
    manager._reservedEntityIds = () => new Set();
    const originalId = manager.layerHistory.getLayerRefs(LAYER).id;
    harness.entities.clear();
    const opened = await openBackup(harness, harness, hash);
    assert.notEqual(manager.layerHistory.getLayerRefs(opened).id, originalId, 'two layers never share an id');

    const own = await manager.prepareLayerMerge(opened, theirs.hash);
    assert.equal(own.merged.layerInfo.name, 'Gallery', 'a branch that came with it is its own');
    await manager.deleteLayerBranch(opened, 'side');
    const other = await manager.prepareLayerMerge(opened, theirs.hash);
    assert.equal(other.merged.layerInfo.name, 'Workshop', 'the original\'s branch is not');
});

test('a backup opened beside its original can still take the original\'s later versions', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('lamp', 'core:cube', { name: 'Lamp' }));
    harness.addEntity(makeEntity('door', 'core:cube', { name: 'Door' }));
    const { hash } = await harness.manager.commitLayer(LAYER, { message: 'one' });
    await sendHistory(harness, harness);
    // The original stays loaded, so every object here needs an id of its own.
    const opened = await harness.manager.forkLayer(null, { commit: hash, snapshotOnly: true });
    harness.entities.get('lamp').position.x = 4;
    harness.entities.delete('door');
    harness.manager.layerEntities.get(LAYER).delete('door');
    const later = await harness.manager.commitLayer(LAYER, { message: 'two' });
    harness.manager.activeLayer = opened;
    harness.manager.context = { type: 'personal', owner: OWNER_KEY, targetLayer: opened };
    const merged = await harness.manager.mergeLayerCommit(opened, later.hash);
    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    assert.equal(merged.base, hash);
    const left = [...harness.manager.layerEntities.get(opened)].map((id) => harness.entities.get(id));
    assert.deepEqual(left.map((entity) => `${entity.data.name}@${entity.position.x}`), ['Lamp@4']);
});

test('a fork sent without its past asks about differences instead of duplicating', async () => {
    const { owner, visitor, forkId, named, send } = await forkWhileVisiting();
    named(visitor, forkId, 'Lamp').position.x = 9;
    await visitor.manager.commitLayer(forkId, { message: 'theirs' });
    const head = await send(visitor, forkId, owner, { currentOnly: true });
    const prepared = await owner.manager.prepareLayerMerge(LAYER, head);
    assert.equal(prepared.base, null);
    assert.deepEqual(Object.keys(prepared.merged.entities).sort(), ['chair', 'door', 'lamp']);
    assert.deepEqual(prepared.conflicts.map(({ id }) => id), ['lamp']);
});

test('a shallow branch needs its missing base before a layer merge can proceed', async () => {
    const owner = createHarness();
    const source = createHarness();
    for (const harness of [owner, source]) {
        await harness.manager.layerHistory.load();
        harness.addEntity(makeEntity('lamp'));
    }
    const base = await owner.manager.commitLayer(LAYER, { message: 'Shared' });
    const before = await sendHistory(owner, source);
    await source.manager.layerHistory.adoptHistory(LAYER, { commit: before.head, restored: true });
    source.entities.get('lamp').position.x = 7;
    await source.manager.commitLayer(LAYER, { message: 'Middle' });
    source.entities.get('lamp').position.x = 8;
    const tip = await source.manager.commitLayer(LAYER, { message: 'Tip' });
    const { bytes } = await source.manager.exportLayerHistoryRepository(LAYER);
    const files = unzipSync(bytes);
    const ref = Object.keys(files).find((path) => path.endsWith('/.git/refs/heads/main'));
    files[ref.replace(/refs\/heads\/main$/, 'shallow')] = files[ref];
    await owner.manager.importLayerHistoryFile(new Blob([zipSync(files)]));
    const refused = await owner.manager.mergeLayerCommit(LAYER, tip.hash, { allowUnrelated: true });
    assert.equal(refused.reason, 'shallow-history');
    assert.equal(owner.manager.layerHistory.getLayerRefs(LAYER).head, base.hash);
    await owner.manager.importLayerHistoryFile(new Blob([bytes]));
    const prepared = await owner.manager.prepareLayerMerge(LAYER, tip.hash);
    assert.equal(prepared.base, base.hash);
    assert.equal(prepared.ok, true);
});

test('merging a history with nothing in common has to be asked for', async () => {
    const owner = createHarness();
    await owner.manager.layerHistory.load();
    owner.addEntity(makeEntity('lamp'));
    await owner.manager.commitLayer(LAYER, { message: 'one' });
    const other = createHarness({ currentUserKey: VISITOR_KEY, layerOwner: VISITOR_KEY });
    await other.manager.layerHistory.load();
    other.addEntity(makeEntity('tree'));
    other.addEntity(makeEntity('bush'));
    const { hash } = await other.manager.commitLayer(LAYER, { message: 'elsewhere' });
    const { bytes } = await other.manager.exportLayerHistoryRepository(LAYER);
    await owner.manager.importLayerHistoryFile(new Blob([bytes]));

    assert.deepEqual(await owner.manager.mergeLayerCommit(LAYER, hash), { ok: false, reason: 'unrelated', adds: 2 });
    assert.equal(owner.entities.size, 1);
    const { conflicts } = await owner.manager.prepareLayerMerge(LAYER, hash);
    const merged = await owner.manager.mergeLayerCommit(LAYER, hash, {
        allowUnrelated: true, resolutions: Object.fromEntries(conflicts.map(({ id }) => [id, 'ours']))
    });
    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    assert.equal(owner.entities.size, 3);
});

test('copies are matched by the id they carry, unless one side holds two', () => {
    const tree = (...ids) => ({ entities: Object.fromEntries(ids.map((id) => [id, 'x'])) });
    const copy = copiedEntityId('a');
    assert.match(copy, /^a~[0-9a-f]{8}$/);
    assert.match(copiedEntityId(copy), /^a~[0-9a-f]{8}$/, 'a copy of a copy still names the original');
    assert.deepEqual([...matchCopiedEntities(tree('a', 'b'), null, tree(copy, 'c'))], [[copy, 'a']]);
    assert.deepEqual([...matchCopiedEntities(tree('b'), tree('a'), tree(copy))], [[copy, 'a']]);
    assert.equal(matchCopiedEntities(tree('a', copy), null, tree('a~00000000')).size, 0);
});

// --- history window presentation -------------------------------------------

// Enough DOM for the window to build its tree and for a click to reach a
// handler. The review controls decide what gets written to a world, so their
// wiring is worth a test rather than only a look.
class FakeElement {
    constructor(tagName) {
        this.tagName = String(tagName).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.dataset = {};
        this.className = '';
        this.textContent = '';
        this.value = '';
        this.checked = false;
        this.disabled = false;
        this.attributes = new Map();
        this.rootConnected = false;
    }

    get isConnected() {
        for (let node = this; node; node = node.parentNode) {
            if (node.rootConnected) return true;
        }
        return false;
    }

    set innerHTML(_value) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
    }

    get innerHTML() {
        return '';
    }

    append(...nodes) {
        for (const node of nodes) this.appendChild(node);
    }

    appendChild(node) {
        this.children.push(node);
        node.parentNode = this;
        return node;
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }

    matches(selector) {
        return selector.startsWith('.')
            ? this.className.split(/\s+/).includes(selector.slice(1))
            : this.tagName === selector.toUpperCase();
    }

    querySelectorAll(selector) {
        const found = [];
        const visit = (node) => {
            for (const child of node.children) {
                if (child.matches(selector)) found.push(child);
                visit(child);
            }
        };
        visit(this);
        return found;
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    click() {
        return this.onclick?.({ target: this });
    }

    change() {
        return this.onchange?.({ target: this });
    }

    get allText() {
        return [this.textContent, ...this.children.map((child) => child.allText)]
            .filter(Boolean).join(' ');
    }
}

function installFakeDOM(t) {
    const previous = globalThis.document;
    const roots = new Set();
    globalThis.document = {
        createElement: (tagName) => new FakeElement(tagName),
        getElementById: () => null,
        head: new FakeElement('head'),
        querySelectorAll(selector) {
            const found = [];
            for (const root of roots) {
                if (root.matches(selector)) found.push(root);
                found.push(...root.querySelectorAll(selector));
            }
            return found;
        }
    };
    t.after(() => {
        for (const root of roots) root.rootConnected = false;
        if (previous === undefined) delete globalThis.document;
        else globalThis.document = previous;
    });
    return roots;
}

async function waitForHistoryDOM(predicate) {
    for (let attempt = 0; attempt < 200; attempt++) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('History DOM did not settle');
}

async function openHistoryWindowBody(t, harness, layerId = LAYER) {
    const roots = installFakeDOM(t);
    const win = new LayerHistoryWindow(harness.grid, { registerKind() {}, windows: [] });
    win.init();
    const body = win._buildOptions({ layerId }).content;
    body.rootConnected = true;
    roots.add(body);
    // Wait for the observed UI state, not the speed of this machine's blob reads.
    await waitForHistoryDOM(() => body.querySelector('.glh-list')?.getAttribute('aria-busy') === 'false'
        && body.querySelectorAll('.glh-commit-changes').every(node => node.textContent));
    return { win, body };
}

test('the window asks before adding a history that has nothing in common', async (t) => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const { hash } = await harness.manager.commitLayer(LAYER, { message: 'first' });
    const { win, body } = await openHistoryWindowBody(t, harness);
    const asked = [];
    const answers = [true, false, true, true];
    harness.grid.modules.get('core.ui').api.confirm = async ({ message }) => {
        asked.push(message);
        return answers.shift();
    };
    const merges = [];
    win.spaces.api.mergeLayerCommit = async (_layer, _commit, options) => {
        merges.push(options);
        return options.allowUnrelated ? { ok: true } : { ok: false, reason: 'unrelated', adds: 2 };
    };
    await win._merge(body, LAYER, hash);
    assert.match(asked[1], /nothing in common .* its 2 objects beside yours/);
    assert.deepEqual(merges, [{}], 'saying no adds nothing');
    await win._merge(body, LAYER, hash);
    assert.equal(merges.at(-1).allowUnrelated, true);
});

test('checking an object in the review list enables Apply selected', async (t) => {
    const harness = createHarness();
    harness.grid.modules.get('core.ui').api.confirm = async () => true;
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Pedestal' }));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    cube.position.x = 7;
    await harness.manager.commitLayer(LAYER, { message: 'two' });

    const { body } = await openHistoryWindowBody(t, harness);
    const rows = body.querySelectorAll('.glh-commit');
    const older = rows.find((row) => row.allText.includes('one'));
    older.querySelector('.glh-btn').click();
    for (let attempt = 0; attempt < 100 && !body.querySelector('.glh-apply'); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }

    const apply = body.querySelector('.glh-apply');
    assert.ok(apply, 'the owner gets an apply control');
    assert.equal(apply.disabled, true, 'with nothing selected it must stay disabled');

    const check = body.querySelector('.glh-check');
    check.checked = true;
    check.change();
    assert.equal(apply.disabled, false,
        'checking an object must enable the button that applies it, not its neighbour');

    await apply.click();
    assert.equal(harness.entities.get('cube-1').position.x, 0,
        'and pressing it must apply the object that was checked');
});

test('a visitor sees the commit-to-parent diff and no apply controls', async (t) => {
    const owner = createHarness();
    await owner.manager.layerHistory.load();
    owner.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Pedestal' }));
    await owner.manager.commitLayer(LAYER, { message: 'one' });

    // Same stored history, read by an identity that does not own the layer.
    const visitor = createHarness({ currentUserKey: VISITOR_KEY });
    visitor.manager.layerHistory.adoptState(owner.manager.layerHistory.captureState());
    for (const [hash, text] of owner.blobs) visitor.blobs.set(hash, text);

    const { body } = await openHistoryWindowBody(t, visitor);
    assert.ok(body.allText.includes('Read-only'));
    assert.equal(body.querySelector('.glh-check'), null);

    body.querySelector('.glh-commit').querySelector('.glh-btn').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(body.querySelector('.glh-apply'), null,
        'a reader must not be offered controls that only the owner may use');
    assert.ok(body.allText.includes('Compared with the previous commit'));
});

test('a commit whose tree object is missing reads as unavailable, not unchanged', async (t) => {
    const owner = createHarness();
    await owner.manager.layerHistory.load();
    owner.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Pedestal' }));
    const commit = await owner.manager.commitLayer(LAYER, { message: 'one' });
    const treeHash = (await owner.manager.layerHistory.readCommit(commit.hash)).tree;

    // Refs that arrived ahead of every object behind them — an interrupted
    // transfer, or a tree the blob store never kept. The row still renders,
    // because listing commits reads commit objects and no trees.
    const reader = createHarness();
    reader.manager.layerHistory.adoptState(owner.manager.layerHistory.captureState());
    for (const [hash, text] of owner.blobs) {
        if (hash !== treeHash) reader.blobs.set(hash, text);
    }

    const { body } = await openHistoryWindowBody(t, reader);
    const changes = body.querySelector('.glh-commit-changes');
    assert.ok(changes, 'the commit still gets a summary line');
    assert.equal(changes.textContent, 'Changes unavailable',
        'a summary that could not be read must not claim the commit changed nothing');
});

test('a version that lost an object says so instead of saying it matches', async (t) => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Pedestal' }));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    harness.entities.get('cube-1').position.x = 5;
    await harness.manager.commitLayer(LAYER, { message: 'two' });
    await loseStoredObject(harness, first.hash, 'cube-1');

    const { body } = await openHistoryWindowBody(t, harness);
    body.querySelectorAll('.glh-commit')[1].querySelector('.glh-btn').click();
    await waitForHistoryDOM(() => body.querySelector('.glh-warning'));
    assert.ok(body.allText.includes('1 object in this version could not be read.'));
    assert.ok(!body.allText.includes('already matches'));
});

test('every open history window reads its own history, not only the newest one', async (t) => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Pedestal' }));
    await harness.manager.commitLayer(LAYER, { message: 'pedestal placed' });

    // A desktop window and a copy placed in the world, rendered by one manager
    // in a single synchronous pass.
    const roots = installFakeDOM(t);
    const win = new LayerHistoryWindow(harness.grid, { registerKind() {}, windows: [] });
    win.init();
    const bodies = [
        win._buildOptions({ layerId: LAYER }).content,
        win._buildOptions({ layerId: LAYER }).content
    ];
    for (const body of bodies) {
        body.rootConnected = true;
        roots.add(body);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));

    for (const body of bodies) {
        assert.ok(body.allText.includes('pedestal placed'),
            'opening a second window must not strand the first on its placeholder');
    }

    win._refreshAll();
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (const body of bodies) {
        assert.ok(body.allText.includes('pedestal placed'),
            'and a refresh that re-renders both must leave both readable');
        assert.equal(body.allText.includes('Reading history'), false);
    }
});

test('reviewing an incoming proposal compares it against the layer', async (t) => {
    const author = createHarness();
    await author.manager.layerHistory.load();
    author.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Their idea' }));
    await author.manager.commitLayer(LAYER, { message: 'a proposal' });
    const receiver = createHarness();
    await receiver.manager.layerHistory.load();
    await sendHistory(author, receiver);
    const { body } = await openHistoryWindowBody(t, receiver);

    const row = body.querySelector('.glh-incoming-row');
    assert.ok(row, 'an imported proposal is offered for review');
    row.querySelectorAll('.glh-btn').find((button) => button.textContent === 'Review').click();
    await waitForHistoryDOM(() => body.querySelector('.glh-diff')
        && !body.querySelector('.glh-diff').allText.includes('Comparing…'));

    const detail = body.querySelector('.glh-diff');
    assert.ok(detail, 'reviewing opens a diff pane');
    assert.equal(detail.allText.includes('Comparing…'), false,
        'the review of a proposal must resolve even with a single window open');
    assert.ok(detail.allText.includes('Compared with the layer as it is now'));
});

test('renaming a layer retitles the open history window, not only its body', async (t) => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    await harness.manager.commitLayer(LAYER, { message: 'one' });

    const roots = installFakeDOM(t);
    const windows = [];
    let body = null;
    const windowManager = {
        windows,
        registerKind() {},
        create(options) {
            body = options.content;
            body.rootConnected = true;
            roots.add(body);
            const created = {
                kind: options.kind,
                params: options.params,
                title: options.title,
                setTitle(next) {
                    this.title = next;
                    return true;
                }
            };
            windows.push(created);
            return created;
        }
    };

    const history = new LayerHistoryWindow(harness.grid, windowManager);
    history.init();
    const win = history.open(LAYER);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(win.title, 'Version history · Workshop');

    harness.manager.renameLayer(LAYER, 'Studio');
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.ok(body.allText.includes('Studio'), 'the body header follows the rename');
    assert.equal(win.title, 'Version history · Studio',
        'and so must the title bar, which is stamped once and only moves through setTitle');
});

test('history refresh preserves a draft message and the timeline scroll position', async (t) => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    await harness.manager.commitLayer(LAYER, { message: 'first' });
    const { win, body } = await openHistoryWindowBody(t, harness);
    body.querySelector('.glh-message-input').value = 'A description still being written';
    body.querySelector('.glh-list').scrollTop = 180;
    win._refreshAll();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(body.querySelector('.glh-message-input').value, 'A description still being written');
    assert.equal(body.querySelector('.glh-list').scrollTop, 180);
    assert.equal(body.querySelector('.glh-tools').open, false);
    assert.equal(body.querySelector('.glh-current').textContent, 'Current');
    assert.equal(body.querySelector('.glh-preview').textContent, 'Preview');
});

test('a history refresh keeps the composer disabled until its pending commit finishes', async (t) => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const { win, body } = await openHistoryWindowBody(t, harness);
    let finish;
    harness.grid.modules.get('core.spaces').api.commitLayer = () => new Promise(resolve => { finish = resolve; });
    body.querySelector('.glh-message-input').value = 'In flight';
    const pending = body.querySelector('.glh-commit-form').querySelector('.glh-btn').click();
    win._refreshAll();
    assert.equal(body.querySelector('.glh-message-input').disabled, true);
    assert.equal(body.querySelector('.glh-commit-form').querySelector('.glh-btn').disabled, true);
    finish({committed: true});
    await pending;
    assert.equal(body.querySelector('.glh-message-input').disabled, false);
    assert.equal(body.querySelector('.glh-message-input').value, '');
});

test('history loads older versions on demand without treating a full page as the end', async (t) => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const api = harness.grid.modules.get('core.spaces').api;
    const versions = Array.from({length: 43}, (_, index) => ({
        hash: index.toString(16).padStart(64, '0'), message: `Version ${index}`,
        committedAt: Date.now(), authorPublicKey: OWNER_KEY
    }));
    const requested = [];
    api.listLayerCommits = async (_layer, {limit}) => {
        requested.push(limit);
        return versions.slice(0, limit);
    };
    api.summarizeLayerCommit = async () => ({ added: [], removed: [], changed: [] });
    const { body } = await openHistoryWindowBody(t, harness);
    assert.equal(body.querySelectorAll('.glh-commit').length, 40);
    await body.querySelector('.glh-load-more').click();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(body.querySelectorAll('.glh-commit').length, 43);
    assert.equal(body.querySelector('.glh-load-more'), null);
    assert.deepEqual(requested, [41, 81]);
});

test('restoring a version is cancellable and refuses approval after the live layer changes', async (t) => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'first' });
    cube.position.x = 7;
    await harness.manager.commitLayer(LAYER, { message: 'second' });
    const { body } = await openHistoryWindowBody(t, harness);
    const ui = harness.grid.modules.get('core.ui').api;
    let approvals = 0;
    ui.confirm = async ({signal, message}) => {
        approvals++;
        assert.equal(signal.aborted, false);
        assert.match(message, /whole layer/);
        return false;
    };
    await body.querySelector('.glh-restore').click();
    assert.equal(cube.position.x, 7);
    assert.equal(approvals, 1);
    await new Promise(resolve => setTimeout(resolve, 10));
    ui.confirm = async () => { cube.position.x = 12; return true; };
    await body.querySelector('.glh-restore').click();
    assert.equal(cube.position.x, 12, 'approval cannot discard edits made while it was open');
    assert.notEqual(harness.manager.getLayerHistory(LAYER).head, first.hash);
});

test('restore approval detects edits to an object that the selected version would delete', async (t) => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('original'));
    await harness.manager.commitLayer(LAYER, {message: 'first'});
    const added = harness.addEntity(makeEntity('added-later'));
    await harness.manager.commitLayer(LAYER, {message: 'second'});
    const { body } = await openHistoryWindowBody(t, harness);
    harness.grid.modules.get('core.ui').api.confirm = async () => {
        added.position.x = 9;
        return true;
    };
    await body.querySelector('.glh-restore').click();
    assert.equal(harness.entities.get('added-later')?.position.x, 9,
        'the compact diff omits this transform, but the complete authored hash must detect it');
});

test('closing a history window during the post-approval read cancels that approval', async (t) => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const commit = await harness.manager.commitLayer(LAYER, {message: 'first'});
    const { win, body } = await openHistoryWindowBody(t, harness);
    const api = harness.grid.modules.get('core.spaces').api;
    const original = api.diffLayerAgainstCommit;
    let reads = 0;
    let finishRead;
    api.diffLayerAgainstCommit = async (...args) => {
        const diff = await original(...args);
        if (++reads === 2) return new Promise(resolve => { finishRead = () => resolve(diff); });
        return diff;
    };
    harness.grid.modules.get('core.ui').api.confirm = async () => true;
    const pending = win._confirmChange(LAYER, commit.hash, 'Restore?', 'Restore', body);
    await waitForHistoryDOM(() => finishRead);
    body._glhAbort.abort();
    finishRead();
    assert.equal(await pending, false);
});

test('closing a history window aborts its pending confirmation and prevents a restore', async (t) => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, {message: 'first'});
    cube.position.x = 5;
    await harness.manager.commitLayer(LAYER, {message: 'second'});
    const { win, body } = await openHistoryWindowBody(t, harness);
    let resolveApproval;
    let signal;
    harness.grid.modules.get('core.ui').api.confirm = options => {
        signal = options.signal;
        return new Promise(resolve => { resolveApproval = resolve; });
    };
    const pending = body.querySelector('.glh-restore').click();
    await new Promise(resolve => setTimeout(resolve, 10));
    win.destroy();
    assert.equal(signal.aborted, true);
    resolveApproval(true);
    await pending;
    assert.equal(cube.position.x, 5);
    assert.notEqual(harness.manager.getLayerHistory(LAYER).head, first.hash);
});

test('the history window summarizes only the change kinds a commit actually has', () => {
    assert.equal(summarizeChanges({ added: ['a'], removed: [], changed: ['b', 'c'] }),
        '1 added, 2 changed');
    assert.equal(summarizeChanges({ added: [], removed: [], changed: [], componentsChanged: true }),
        'space components');
    assert.equal(summarizeChanges(null), '');
});

test('commit times read as relative until they are a day old', () => {
    const now = 1_800_000_000_000;
    assert.equal(formatCommitTime(now - 30_000, now), 'just now');
    assert.equal(formatCommitTime(now - 5 * 60_000, now), '5m ago');
    assert.equal(formatCommitTime(now - 3 * 3_600_000, now), '3h ago');
    assert.equal(formatCommitTime(undefined, now), 'unknown time');
});

test('an unreadable version stops a backup instead of shortening it', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    cube.position.x = 3;
    await harness.manager.commitLayer(LAYER, { message: 'two' });

    harness.blobs.delete(first.hash);
    harness.manager.layerHistory._objectCache.delete(first.hash);

    await assert.rejects(
        () => harness.manager.exportLayerHistoryRepository(LAYER),
        /missing or unreadable/
    );
});

// --- large layers -----------------------------------------------------------

test('a live diff still reports a changed object past the object cache', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    // Comfortably past OBJECT_CACHE_LIMIT, so a cache-backed read would evict
    // the entities it needs before the comparison reaches them.
    for (let index = 0; index < 700; index++) {
        harness.addEntity(makeEntity(`cube-${String(index).padStart(4, '0')}`));
    }
    const first = await harness.manager.commitLayer(LAYER, { message: 'many' });

    harness.entities.get('cube-0000').position.x = 9;

    const diff = await harness.manager.diffLayerAgainstCommit(LAYER, first.hash);
    const changed = diff.objects.filter((object) => object.status === 'changed');
    assert.deepEqual(changed.map((object) => object.id), ['cube-0000'],
        'the one object that differs must survive a bounded cache');
});

// --- merge and revert safety ------------------------------------------------

test('a merge whose shared base cannot be read is refused, not turned into a union', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    harness.addEntity(makeEntity('cube-2', 'core:sphere'));
    const base = await harness.manager.commitLayer(LAYER, { message: 'base' });

    await harness.manager.createLayerBranch(LAYER, 'side');
    // We delete an object; they leave it alone.
    harness.entities.delete('cube-2');
    harness.manager.layerEntities.get(LAYER).delete('cube-2');
    await harness.manager.commitLayer(LAYER, { message: 'ours' });

    await harness.manager.checkoutLayerHistory(LAYER, 'side', { force: true });
    harness.entities.get('cube-1').position.x = 5;
    const theirs = await harness.manager.commitLayer(LAYER, { message: 'theirs' });
    await harness.manager.checkoutLayerHistory(LAYER, 'main', { force: true });

    harness.blobs.delete(base.hash);
    harness.manager.layerHistory._objectCache.delete(base.hash);

    const result = await harness.manager.mergeLayerCommit(LAYER, theirs.hash);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'unreadable-base');
    assert.equal(harness.entities.has('cube-2'), false,
        'merging against a missing base would have quietly brought the deletion back');
});

test('reverting refuses to discard uncommitted work unless forced', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    cube.position.x = 3;
    await harness.manager.commitLayer(LAYER, { message: 'two' });

    // Work that exists only in the live world. The forward commit a revert
    // records captures the reverted state, so this is the one thing a revert
    // cannot give back.
    cube.position.z = 42;
    assert.equal(await harness.manager.revertLayerToCommit(LAYER, first.hash), false);
    assert.equal(harness.entities.get('cube-1').position.z, 42);

    assert.equal(
        await harness.manager.revertLayerToCommit(LAYER, first.hash, { force: true }),
        true
    );
    assert.equal(harness.entities.get('cube-1').position.x, 0);
});

// --- newer versions, checkpoints and backups ---------------------------------

test('a version with newer components cannot replace the world but opens as a new layer', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    const get = harness.grid.modules.get;
    harness.grid.modules.get = (id) => (id === 'core.components'
        ? { api: { listDefinitions: () => [{ type: 'grid:timer', version: 1 }] } } : get(id));
    const timer = { id: 't', type: 'grid:timer', version: 5, properties: { later: true } };
    harness.addEntity(makeEntity('cube-1', 'core:cube', { components: [timer] }));
    harness.addEntity(makeEntity('plain'));
    const newer = await harness.manager.commitLayer(LAYER, { message: 'newer' });
    harness.entities.delete('cube-1');
    harness.manager.layerEntities.get(LAYER).delete('cube-1');
    harness.entities.get('plain').position.x = 4;
    await harness.manager.commitLayer(LAYER, { message: 'older' });

    assert.equal(await harness.manager.revertLayerToCommit(LAYER, newer.hash, { force: true }), false);
    assert.equal((await harness.manager.checkoutLayerHistory(LAYER, newer.hash, { force: true })).reason, 'newer-version');
    assert.equal(harness.entities.has('cube-1'), false, 'nothing was replaced');
    const some = await harness.manager.applyLayerCommitObjects(LAYER, newer.hash, ['plain']);
    assert.deepEqual(some.applied, ['plain'], 'an object without newer parts can still be brought back');
    assert.deepEqual((await harness.manager.applyLayerCommitObjects(LAYER, newer.hash, ['cube-1'])).failed, ['cube-1']);

    const forkId = await harness.manager.forkLayer(LAYER, { commit: newer.hash });
    const copied = [...harness.manager.layerEntities.get(forkId)]
        .map((id) => harness.entities.get(id)).find((entity) => entity.data.components);
    assert.deepEqual(copied.data.components, [timer], 'newer parts are kept exactly as they were');
});

test('going to another version keeps unrecorded work in a checkpoint', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'one' });
    harness.entities.get('cube-1').position.x = 42;
    assert.equal(await harness.manager.revertLayerToCommit(LAYER, first.hash, { force: true }), true);
    assert.equal(harness.entities.get('cube-1').position.x, 0);
    const [checkpoint] = await harness.manager.listLayerCheckpoints(LAYER);
    const stored = await harness.manager.layerHistory.readEntityAt(checkpoint.hash, 'cube-1');
    assert.equal(stored.data.position.x, 42);
});

test('loading a saved world keeps the world it replaces in a checkpoint', async () => {
    const { manager, addEntity, entities } = createHarness();
    await manager.layerHistory.load();
    addEntity(makeEntity('cube-1'));
    const save = await manager.createWorldSave('Start');
    entities.get('cube-1').position.x = 42;
    assert.equal(await manager.restoreWorldSave(save.id), true);
    assert.equal(entities.get('cube-1').position.x, 0);
    const [checkpoint, ...older] = await manager.listLayerCheckpoints(LAYER);
    assert.equal(checkpoint.message, "Before loading 'Start'");
    assert.equal((await manager.layerHistory.readEntityAt(checkpoint.hash, 'cube-1')).data.position.x, 42);

    // Nothing changed since, so there is nothing new to keep.
    assert.equal(await manager.revertLayerToCommit(LAYER, checkpoint.hash, { force: true }), true);
    assert.equal(entities.get('cube-1').position.x, 42);
    const before = (await manager.listLayerCheckpoints(LAYER)).length;
    assert.equal(await manager.restoreWorldSave(save.id), true);
    assert.equal((await manager.listLayerCheckpoints(LAYER)).length, before);
    assert.equal(older.length, 1);
});

test('saving over a saved world keeps both the old save and the new one in history', async () => {
    const { manager, addEntity, entities } = createHarness();
    await manager.layerHistory.load();
    addEntity(makeEntity('cube-1'));
    const save = await manager.createWorldSave('Start');
    const xs = async () => await Promise.all((await manager.listLayerCheckpoints(LAYER)).map(async ({ hash, message }) => (
        [message, (await manager.layerHistory.readEntityAt(hash, 'cube-1')).data.position.x]
    )));
    entities.get('cube-1').position.x = 7;
    await manager.overwriteWorldSave(save.id);
    assert.deepEqual(await xs(), [["Saved 'Start'", 7], ["Saved 'Start'", 0]], 'the first save was already there');

    // One made before Grid recorded versions, or whose checkpoint is gone.
    for (const { hash } of await manager.listLayerCheckpoints(LAYER)) await manager.deleteLayerCheckpoint(LAYER, hash);
    entities.get('cube-1').position.x = 9;
    await manager.overwriteWorldSave(save.id);
    assert.deepEqual(await xs(), [["Saved 'Start'", 9], ["Before saving over 'Start'", 7]]);
});

test('a save that belongs to no layer here goes to Trash when it is saved over', async () => {
    const visit = async (change) => {
        const harness = createHarness({ currentUserKey: VISITOR_KEY });
        const { manager } = harness;
        const trashed = [];
        harness.grid.modules.get('core.storage').api.trash = {
            list: () => [],
            async discard(entry, remove) {
                trashed.push(clone(entry));
                return await remove();
            }
        };
        await manager.layerHistory.load();
        harness.addEntity(makeEntity('cube-1'));
        const save = await manager.createWorldSave('Souvenir');
        harness.entities.get('cube-1').position.x = 7;
        await change?.(harness);
        const result = await manager.overwriteWorldSave(save.id);
        return { harness, trashed, save, result };
    };
    const { harness, trashed, save, result } = await visit();
    assert.equal(result.id, save.id);
    assert.equal(harness.manager.worldSaves[0].snapshot.entities[0].data.position.x, 7);
    assert.deepEqual(trashed.map(({ kind, name, payload }) => (
        [kind, name, payload.save.snapshot.entities[0].data.position.x]
    )), [['world-save', 'Souvenir (old copy)', 0]]);
    assert.equal(harness.manager.layerHistory.getLayerRefs(LAYER), null, 'a visitor records nothing');

    // Refused by Trash, so the old save has to stay.
    await assert.rejects(visit(({ manager, grid }) => {
        grid.modules.get('core.storage').api.trash.discard = async () => { throw new Error('Trash is full'); };
        manager.stillThere = () => manager.worldSaves[0].snapshot.entities[0].data.position.x;
        harness.other = manager;
    }), /Trash is full/);
    assert.equal(harness.other.stillThere(), 0);

    // A layer number used again is not the layer the save came from.
    const owner = createHarness();
    await owner.manager.layerHistory.load();
    owner.addEntity(makeEntity('cube-1'));
    const old = await owner.manager.createWorldSave('Old');
    await owner.manager.layerHistory.dropLayer(LAYER);
    owner.manager.layerInfo.get(LAYER).created = Date.now() + 1000;
    owner.entities.get('cube-1').position.x = 5;
    await owner.manager.overwriteWorldSave(old.id);
    assert.deepEqual((await owner.manager.listLayerCheckpoints(LAYER)).map(({ message }) => message), ["Saved 'Old'"]);
});

test('a backup restores as a new layer with its branches, on another computer', async () => {
    const source = createHarness();
    await source.manager.layerHistory.load();
    source.addEntity(makeEntity('cube-1', 'core:cube', { name: 'Statue' }));
    const first = await source.manager.commitLayer(LAYER, { message: 'one' });
    await source.manager.createLayerBranch(LAYER, 'idea');
    source.entities.get('cube-1').position.x = 5;
    const second = await source.manager.commitLayer(LAYER, { message: 'two' });
    const { bytes, filename } = await source.manager.exportLayerHistoryRepository(LAYER);
    assert.equal(filename, 'Workshop-git.zip');

    const receiver = createHarness();
    await receiver.manager.layerHistory.load();
    const result = await receiver.manager.importLayerHistoryFile(new Blob([bytes]));
    assert.deepEqual([result.head, result.unsigned], [second.hash, 0]);
    assert.equal(receiver.entities.size, 0, 'importing changes no world');
    assert.equal(receiver.manager.listIncomingHistory().length, 2);
    const layerId = await receiver.manager.forkLayer(null, { commit: second.hash });
    assert.equal(receiver.manager.getLayerInfo(layerId).name, 'Workshop');
    assert.deepEqual(receiver.manager.getLayerHistory(layerId).branches, { main: second.hash, idea: first.hash });
    assert.equal(receiver.entities.get('cube-1').position.x, 5);
});

test('a timeline-only commit cannot be opened by forking through the API', async () => {
    const harness = createHarness();
    const store = harness.manager.layerHistory;
    await store.load();
    harness.addEntity(makeEntity('cube-1'));
    const current = await harness.manager.commitLayer(LAYER, { message: 'Start' });
    const future = await encodeHistoryObject({
        ...await store.readObject(current.hash), needs: ['future-layout']
    });
    harness.blobs.set(future.hash, future.text);
    assert.equal((await store.inspectAccess(future.hash)).level, 'timeline');
    assert.equal(await harness.manager.forkLayer(LAYER, { commit: future.hash }), null);
});

test('a world reader cannot apply a commit of an unknown kind', async () => {
    const harness = createHarness();
    const store = harness.manager.layerHistory;
    await store.load();
    harness.addEntity(makeEntity('cube-1'));
    const current = await harness.manager.commitLayer(LAYER, { message: 'Start' });
    const future = await encodeHistoryObject({
        ...await store.readObject(current.hash), kind: 'workspace'
    });
    harness.blobs.set(future.hash, future.text);
    assert.equal((await store.inspectAccess(future.hash)).level, 'timeline');
});

test('visitor attribution survives a checkpoint followed by a recorded version and backup', async () => {
    const harness = createHarness();
    const store = harness.manager.layerHistory;
    await store.load();
    harness.addEntity(makeEntity('cube-1'));
    await harness.manager.commitLayer(LAYER, { message: 'Start' });
    harness.addEntity(makeEntity('visitor-cube'));
    harness.manager._recordEntityAuthor(LAYER, VISITOR_KEY, 'visitor-cube');
    const checkpoint = await harness.manager._recordHistoryCheckpoint(LAYER, 'Saved');
    assert.equal(checkpoint.committed, true);
    const recorded = await harness.manager.commitLayer(LAYER, { message: 'With visitor' });
    const { bytes } = await store.exportRepository(LAYER);
    const reader = createHarness().manager.layerHistory;
    await reader.load();
    const incoming = await reader.importRepository(bytes);
    assert.equal(incoming.head, recorded.hash);
    assert.deepEqual((await reader.readCommit(incoming.head)).authors[VISITOR_KEY], ['visitor-cube']);
});

test('a read-only index blocks checkout before changing the live world', async () => {
    const harness = createHarness();
    const { manager } = harness;
    await manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await manager.commitLayer(LAYER, { message: 'Start' });
    cube.position.x = 42;
    const last = await manager.commitLayer(LAYER, { message: 'Moved' });
    manager.layerHistory.newerFormat = ['index 2'];
    const broadcasts = harness.signedBroadcasts.length;
    const result = await manager.checkoutLayerHistory(LAYER, first.hash);
    assert.equal(await manager.revertLayerToCommit(LAYER, first.hash, { force: true }), false);
    assert.equal(result.ok, false);
    assert.equal(harness.entities.get('cube-1').position.x, 42);
    assert.equal(manager.getLayerHistory(LAYER).head, last.hash);
    assert.equal(harness.signedBroadcasts.length, broadcasts);
});

test('a backup keeps both names and the current branch at a shared tip', async () => {
    const harness = createHarness();
    const { manager } = harness;
    await manager.layerHistory.load();
    harness.addEntity(makeEntity('cube-1'));
    const first = await manager.commitLayer(LAYER, { message: 'Start' });
    await manager.createLayerBranch(LAYER, 'experiment');
    const { bytes } = await manager.layerHistory.exportRepository(LAYER);
    const receiver = createHarness().manager;
    await receiver.layerHistory.load();
    const incoming = await receiver.layerHistory.importRepository(bytes);
    const layerId = await receiver.forkLayer(null, { commit: incoming.head });
    const restored = receiver.getLayerHistory(layerId);
    assert.deepEqual(restored.branches, { main: first.hash, experiment: first.hash });
    assert.equal(restored.branch, 'main');
});

test('history checkout broadcasts to visitors while a live socket is graded unstable', async () => {
    const harness = createHarness();
    const { manager } = harness;
    await manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await manager.commitLayer(LAYER, { message: 'Start' });
    cube.position.x = 3;
    await manager.commitLayer(LAYER, { message: 'Moved' });
    harness.grid.modules.get('core.network').api.getConnectionStatus = () => 'unstable';
    assert.equal((await manager.checkoutLayerHistory(LAYER, first.hash)).ok, true);
    assert.equal(harness.signedBroadcasts.at(-1).type, 'world-snapshot-replaced');
});

test('opening a detached backup leaves main and Git branch names intact in the new layer', async () => {
    const source = createHarness();
    await source.manager.layerHistory.load();
    source.addEntity(makeEntity('lamp'));
    const first = await source.manager.commitLayer(LAYER, { message: 'First' });
    await source.manager.createLayerBranch(LAYER, 'feature/lighting+fog');
    source.entities.get('lamp').position.x = 9;
    const second = await source.manager.commitLayer(LAYER, { message: 'Main' });
    await source.manager.checkoutLayerHistory(LAYER, first.hash);
    const receiver = createHarness().manager;
    await receiver.layerHistory.load();
    const { bytes } = await source.manager.exportLayerHistoryRepository(LAYER);
    const incoming = await receiver.importLayerHistoryFile(new Blob([bytes]));
    const layerId = await receiver.forkLayer(null, { commit: incoming.head });
    const restored = receiver.getLayerHistory(layerId);
    assert.equal(restored.head, first.hash);
    assert.equal(restored.detached, true);
    assert.deepEqual(restored.branches, { main: second.hash, 'feature/lighting+fog': first.hash });
});

test('a colliding backup stays intact until the user chooses a snapshot copy', async () => {
    const here = createHarness();
    await renamedOnABranch(here);
    const { manager } = here;
    const { head, importId } = await sendHistory(here, here);
    const entries = manager.layerHistory.listIncoming();
    const layers = [...manager.layerInfo.keys()];
    assert.equal(entries.length, 2);
    await assert.rejects(manager.forkLayer(null, { commit: head, importId }), { code: 'RESTORE_ID_COLLISION' });
    assert.deepEqual([...manager.layerInfo.keys()], layers);
    assert.deepEqual(manager.layerHistory.listIncoming(), entries);
    const copy = await manager.forkLayer(null, { commit: head, importId, snapshotOnly: true });
    assert.notEqual(manager.getLayerHistory(copy).head, head);
    assert.deepEqual(manager.layerHistory.listIncoming(), entries);
});

test('a failed refs write removes the incomplete layer and allows a full retry', async () => {
    const here = createHarness();
    await renamedOnABranch(here);
    const there = createHarness();
    const { manager, grid } = there;
    await manager.layerHistory.load();
    const { head, importId } = await sendHistory(here, there);
    const entries = manager.layerHistory.listIncoming();
    const layers = [...manager.layerInfo.keys()];
    const storage = grid.modules.get('core.storage').api;
    const save = storage.saveFile;
    storage.saveFile = async (name, data) => name.startsWith('layer_versions_')
        ? { success: false, error: 'refs write failed' } : save.call(storage, name, data);
    await assert.rejects(manager.forkLayer(null, { commit: head, importId }), /refs write failed/);
    assert.deepEqual([...manager.layerInfo.keys()], layers);
    assert.deepEqual(Object.keys((await storage.readFile('space_state.json')).layers), layers.map(String));
    assert.deepEqual(manager.layerHistory.listIncoming(), entries);
    storage.saveFile = save;
    const restored = await manager.forkLayer(null, { commit: head, importId });
    const refs = manager.getLayerHistory(restored);
    assert.equal(refs.head, head);
    assert.equal(refs.branch, 'side');
    assert.deepEqual(Object.keys(refs.branches).sort(), ['main', 'side']);
});

test('merge bases exclude older shared commits reached by shorter side branches', async () => {
    const harness = createHarness();
    const store = harness.manager.layerHistory;
    await store.load();
    const put = async value => {
        const { hash, text } = await encodeHistoryObject(value);
        harness.blobs.set(hash, text);
        return hash;
    };
    const tree = await put(treeObject({ entities: {} }));
    const commit = (message, ...parents) => put(commitObject({ parents, tree, committedAt: 1, message }));
    const old = await commit('old');
    const shared = await commit('shared', old);
    const tip = async name => commit(name,
        await commit(name + '2', await commit(name + '1', shared)), await commit(name + ' side', old));
    const ours = await tip('ours');
    const theirs = await tip('theirs');
    assert.equal(await store.findMergeBase(ours, theirs), shared);
    assert.equal(await store.findMergeBase(theirs, ours), shared);
    const left = await commit('left', ours, theirs);
    const right = await commit('right', theirs, ours);
    assert.equal(await store.findMergeBase(left, right), [ours, theirs].sort()[0]);
});

test('a second edit by the same visitor during persistence earns credit on the next commit', async () => {
    const harness = createHarness();
    const { manager } = harness;
    const store = manager.layerHistory;
    await store.load();
    harness.addEntity(makeEntity('cube-1'));
    manager._recordEntityAuthor(LAYER, VISITOR_KEY, 'cube-1');
    const persist = store._persistRefs.bind(store);
    store._persistRefs = async () => {
        store._persistRefs = persist;
        harness.entities.get('cube-1').position.x = 7;
        manager._recordEntityAuthor(LAYER, VISITOR_KEY, 'cube-1');
        return persist();
    };
    for (const message of ['first', 'second']) {
        const result = await manager.commitLayer(LAYER, { message });
        assert.deepEqual(result.commit.authors?.[VISITOR_KEY], ['cube-1']);
    }
    assert.equal(manager._pendingAuthors.has(LAYER), false);
});

test('an unreadable parent or parent tree makes both comparisons unavailable', async () => {
    const harness = createHarness();
    const store = harness.manager.layerHistory;
    await store.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'first' });
    cube.position.x = 4;
    const second = await harness.manager.commitLayer(LAYER, { message: 'second' });
    assert.ok(await store.summarizeCommit(first.hash));
    assert.ok(await store.diffCommit(first.hash));
    for (const hash of [first.hash, first.commit.tree]) {
        const original = harness.blobs.get(hash);
        harness.blobs.delete(hash);
        store._objectCache.clear();
        assert.equal(await store.summarizeCommit(second.hash), null);
        assert.equal(await store.diffCommit(second.hash), null);
        harness.blobs.set(hash, original);
    }
});

test('a merge stops if live edits land during preparation or materialization', async t => {
    for (const phase of ['prepareLayerMerge', '_materializeMergedTree']) {
        await t.test(phase, async () => {
            const harness = createHarness();
            const { manager } = harness;
            await manager.layerHistory.load();
            harness.addEntity(makeEntity('cube-1'));
            const base = await manager.commitLayer(LAYER, { message: 'base' });
            await manager.createLayerBranch(LAYER, 'side');
            harness.addEntity(makeEntity('theirs-1', 'core:sphere'));
            const theirs = await manager.commitLayer(LAYER, { message: 'theirs' });
            await manager.checkoutLayerHistory(LAYER, 'side', { force: true });
            const original = manager[phase].bind(manager);
            manager[phase] = async (...args) => {
                const result = await original(...args);
                harness.entities.get('cube-1').position.y = 12;
                return result;
            };
            const sent = harness.signedBroadcasts.length;
            const result = await manager.mergeLayerCommit(LAYER, theirs.hash);
            assert.deepEqual(result, { ok: false, reason: 'uncommitted-changes' });
            assert.equal(manager.getLayerHistory(LAYER).head, base.hash);
            assert.equal(harness.entities.get('cube-1').position.y, 12);
            assert.equal(harness.entities.has('theirs-1'), false);
            assert.equal(harness.signedBroadcasts.length, sent);
        });
    }
});

test('checkout and revert preserve live edits made while reading history', async t => {
    for (const action of ['checkoutLayerHistory', 'revertLayerToCommit']) {
        await t.test(action, async () => {
            const harness = createHarness();
            const { manager } = harness;
            const store = manager.layerHistory;
            await store.load();
            const cube = harness.addEntity(makeEntity('cube-1'));
            const first = await manager.commitLayer(LAYER, { message: 'first' });
            cube.position.x = 3;
            const second = await manager.commitLayer(LAYER, { message: 'second' });
            const read = store.materialize.bind(store);
            store.materialize = async (...args) => {
                const snapshot = await read(...args);
                cube.position.y = 12;
                return snapshot;
            };
            const sent = harness.signedBroadcasts.length;
            const result = await manager[action](LAYER, first.hash);
            assert.deepEqual(result, action === 'checkoutLayerHistory'
                ? { ok: false, reason: 'uncommitted-changes' } : false);
            assert.equal(manager.getLayerHistory(LAYER).head, second.hash);
            assert.equal(harness.entities.get('cube-1').position.y, 12);
            assert.equal(harness.signedBroadcasts.length, sent);
        });
    }
});

test('a component restore keeps unrelated edits made while reading history', async () => {
    const harness = createHarness();
    const { manager } = harness;
    const store = manager.layerHistory;
    await store.load();
    const cube = harness.addEntity(makeEntity('cube-1', 'core:cube', {
        components: [{ id: 'c1', type: 'core:light', properties: { intensity: 1 } }]
    }));
    const first = await manager.commitLayer(LAYER, { message: 'first' });
    cube.data.components[0].properties.intensity = 9;
    const read = store.readEntityAt.bind(store);
    store.readEntityAt = async (...args) => {
        const result = await read(...args);
        cube.position.y = 7;
        cube.data.name = 'New title';
        return result;
    };
    assert.equal(await manager.restoreLayerObjectComponent(LAYER, first.hash, cube.id, 'c1'), true);
    const restored = harness.entities.get(cube.id);
    assert.equal(restored.data.components[0].properties.intensity, 1);
    assert.equal(restored.data.name, 'New title');
    assert.equal(restored.position.y, 7);
});

test('a world load preserves edits made during checkpoint persistence', async () => {
    const { manager, addEntity } = createHarness();
    await manager.layerHistory.load();
    const cube = addEntity(makeEntity('cube-1'));
    const save = await manager.createWorldSave('Start');
    const checkpoint = manager._recordCheckpointBeforeReplace.bind(manager);
    manager._recordCheckpointBeforeReplace = async (...args) => {
        const result = await checkpoint(...args);
        cube.position.y = 19;
        return result;
    };
    assert.equal(await manager.restoreWorldSave(save.id), false);
    assert.equal(manager._serializedLayerEntity(LAYER, cube.id).data.position.y, 19);
});

test('a selective object restore refuses to overwrite an edit made during its read', async () => {
    const { manager, addEntity } = createHarness();
    const store = manager.layerHistory;
    await store.load();
    const cube = addEntity(makeEntity('cube-1'));
    const first = await manager.commitLayer(LAYER, { message: 'first' });
    const read = store.readEntityAt.bind(store);
    store.readEntityAt = async (...args) => {
        const result = await read(...args);
        cube.position.y = 8;
        return result;
    };
    const result = await manager.applyLayerCommitObjects(LAYER, first.hash, [cube.id]);
    assert.deepEqual(result.failed, [cube.id]);
    assert.equal(manager._serializedLayerEntity(LAYER, cube.id).data.position.y, 8);
});

test('failed checkout and merge ref writes roll back before publication', async t => {
    for (const action of ['checkout', 'merge']) {
        await t.test(action, async () => {
            const harness = createHarness();
            const { manager } = harness;
            const { base } = await renamedOnABranch(harness);
            harness.entities.get('cube-1').position.x = 9;
            const side = await manager.commitLayer(LAYER, { message: 'moved' });
            await manager.checkoutLayerHistory(LAYER, 'main');
            const sent = harness.signedBroadcasts.length;
            manager.layerHistory._persistRefs = async () => { throw new Error('index unavailable'); };
            const result = action === 'checkout'
                ? await manager.checkoutLayerHistory(LAYER, 'side')
                : await manager.mergeLayerCommit(LAYER, side.hash);
            assert.equal(result.reason, 'restore-failed');
            assert.equal(manager.getLayerHistory(LAYER).head, base.hash);
            assert.equal(manager.getLayerHistory(LAYER).branch, 'main');
            assert.equal(harness.entities.get('cube-1').position.x, 0);
            assert.equal(harness.signedBroadcasts.length, sent);
            const layer = harness.documents.get('space_state.json').layers[LAYER];
            assert.equal(layer.layerInfo.name, 'Workshop');
            assert.equal(layer.spaceId, 'home');
            assert.equal(layer.entities[0].data.position.x, 0);
        });
    }
});

test('a rejected first spawn restores persisted metadata on an empty layer', async () => {
    const harness = createHarness();
    const { manager } = harness;
    await renamedOnABranch(harness);
    await manager.checkoutLayerHistory(LAYER, 'main');
    harness.entities.delete('cube-1');
    manager.layerEntities.get(LAYER).clear();
    await manager.commitLayer(LAYER, { message: 'empty' });
    harness.grid.modules.get('core.entities').api.spawn = async () => null;
    const result = await manager.checkoutLayerHistory(LAYER, 'side');
    assert.equal(result.reason, 'restore-failed');
    const layer = harness.documents.get('space_state.json').layers[LAYER];
    assert.equal(layer.layerInfo.name, 'Workshop');
    assert.equal(layer.layerInfo.spaceId, 'home');
    assert.equal(layer.spaceId, 'home');
    assert.deepEqual(layer.entities, []);
});

test('forced checkout and revert abort if the outgoing checkpoint cannot be saved', async t => {
    for (const action of ['checkoutLayerHistory', 'revertLayerToCommit']) {
        await t.test(action, async () => {
            const harness = createHarness();
            const { manager } = harness;
            const { base, theirs } = await renamedOnABranch(harness);
            harness.entities.get('cube-1').position.x = 42;
            const store = manager.layerHistory;
            const persist = store._persistRefs.bind(store);
            store._persistRefs = async () => {
                store._persistRefs = persist;
                throw new Error('checkpoint unavailable');
            };
            const sent = harness.signedBroadcasts.length;
            const result = await manager[action](LAYER, base.hash, { force: true });
            assert.deepEqual(result, action === 'checkoutLayerHistory'
                ? { ok: false, reason: 'checkpoint-failed' } : false);
            assert.equal(harness.entities.get('cube-1').position.x, 42);
            assert.equal(manager.getLayerHistory(LAYER).head, theirs.hash);
            assert.equal(harness.signedBroadcasts.length, sent);
        });
    }
});

test('discarding an incoming branch requires current, window-bound consent', async t => {
    const harness = createHarness();
    const { manager, grid } = harness;
    await renamedOnABranch(harness);
    await sendHistory(harness, harness);
    const api = grid.modules.get('core.spaces').api;
    const discarded = [];
    api.discardIncomingHistory = async (...args) => discarded.push(args);
    const { body } = await openHistoryWindowBody(t, harness);
    const button = body.querySelectorAll('button').find(item => item.textContent === 'Discard');
    const entries = api.listIncomingHistory();
    const first = entries[0];
    const ui = grid.modules.get('core.ui').api;
    ui.confirm = async () => false;
    await button.click();
    assert.deepEqual(discarded, []);
    ui.confirm = async () => true;
    api.listIncomingHistory = () => entries.slice(1);
    await button.click();
    assert.deepEqual(discarded, []);
    api.listIncomingHistory = () => entries;
    await button.click();
    assert.deepEqual(discarded, [[first.head, first.importId, first.branch]]);
    ui.confirm = async ({ signal }) => {
        body._glhAbort.abort();
        assert.ok(signal.aborted);
        return true;
    };
    await button.click();
    assert.equal(discarded.length, 1);
});

test('missing entity bytes cannot turn a deletion, addition or edit into an empty diff', async () => {
    const harness = createHarness();
    const store = harness.manager.layerHistory;
    await store.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await harness.manager.commitLayer(LAYER, { message: 'added' });
    cube.position.x = 5;
    const second = await harness.manager.commitLayer(LAYER, { message: 'moved' });
    harness.entities.delete(cube.id);
    harness.manager.layerEntities.get(LAYER).delete(cube.id);
    const third = await harness.manager.commitLayer(LAYER, { message: 'deleted' });
    await loseStoredObject(harness, second.hash, cube.id);
    assert.equal(await store.diffCommit(third.hash), null);
    assert.equal(await store.diffCommit(second.hash), null);
    assert.equal(await store.diffCommit(second.hash, null), null);
    assert.equal(await store.diffCommit(first.hash, second.hash), null);
    assert.equal(await harness.manager.diffLayerAgainstCommit(LAYER, second.hash), null);
    assert.equal((await store.diffCommit(first.hash)).objects[0].status, 'added');
});

test('a component restore cancels if the outgoing object changes during construction', async () => {
    const harness = createHarness();
    const { manager, grid } = harness;
    await manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1', 'core:cube', {
        components: [{ id: 'c1', type: 'core:light', properties: { intensity: 1 } }]
    }));
    const first = await manager.commitLayer(LAYER, { message: 'first' });
    cube.data.components[0].properties.intensity = 9;
    const sent = harness.signedBroadcasts.length;
    grid.hooks.filter = async (name, data) => {
        cube.position.y = 7;
        cube.data.name = 'New title';
        return data;
    };
    assert.equal(await manager.restoreLayerObjectComponent(LAYER, first.hash, cube.id, 'c1'), false);
    assert.equal(harness.entities.get(cube.id), cube);
    assert.equal(cube.data.name, 'New title');
    assert.equal(cube.position.y, 7);
    assert.equal(manager.getLayerHistory(LAYER).head, first.hash);
    assert.equal(harness.signedBroadcasts.length, sent);
});

test('restoring a deleted object rechecks authority after construction', async () => {
    const harness = createHarness();
    const { manager, grid } = harness;
    await manager.layerHistory.load();
    const cube = harness.addEntity(makeEntity('cube-1'));
    const first = await manager.commitLayer(LAYER, { message: 'added' });
    harness.entities.delete(cube.id);
    manager.layerEntities.get(LAYER).delete(cube.id);
    const sent = harness.signedBroadcasts.length;
    grid.hooks.filter = async (name, data) => {
        manager.canRestoreWorldSave = () => false;
        return data;
    };
    const result = await manager.applyLayerCommitObjects(LAYER, first.hash, [cube.id]);
    assert.deepEqual(result.failed, [cube.id]);
    assert.equal(harness.entities.has(cube.id), false);
    assert.equal(manager.layerEntities.get(LAYER).has(cube.id), false);
    assert.equal(harness.signedBroadcasts.length, sent);
});

test('the first safety checkpoint keeps an empty history eligible for a forced restore', async () => {
    for (const action of ['checkoutLayerHistory', 'revertLayerToCommit']) {
        const harness = createHarness();
        const { manager } = harness;
        const store = manager.layerHistory;
        await store.load();
        const cube = harness.addEntity(makeEntity('cube-1'));
        const first = await manager.commitLayer(LAYER, { message: 'original' });
        const { bytes } = await store.exportRepository(LAYER);
        await store.dropLayer(LAYER);
        await store.importRepository(bytes);
        assert.equal(store.getLayerRefs(LAYER), null);
        cube.position.x = 42;
        const result = await manager[action](LAYER, first.hash, { force: true });
        assert.ok(action === 'checkoutLayerHistory' ? result.ok : result, action);
        assert.equal(harness.entities.get(cube.id).position.x, 0);
        assert.ok(store.getLayerRefs(LAYER).checkpoints.length);
    }
});

test('a Grid export read through SVN stays pending until the owner applies the selected object', async () => {
    const author = createHarness();
    const store = author.manager.layerHistory;
    await store.load();
    author.addEntity(makeEntity('cube-svn', 'core:cube', { name: 'Desk' }));
    await author.manager.commitLayer(LAYER, { message: 'Start' });
    const exported = await store.exportRepository(LAYER);
    const files = Object.entries(unzipSync(exported.bytes))
        .map(([name, bytes]) => ({ name: name.slice(name.indexOf('/') + 1), bytes }))
        .filter(({ name }) => /^(world\.json|grid\.json|objects\/)/.test(name));
    const svn = { uuid: '48cd969f-f7c1-40f4-b09d-bc950cc4cbd1', path: '/project', peg: 8, snapshot: true,
        versions: [{ revision: 6, date: '2026-01-01T00:00:00Z', path: '/project',
            author: 'offline', message: 'Snapshot', copies: [], properties: [], files }] };
    const { manager, entities } = createHarness();
    await manager.layerHistory.load();
    const result = await manager.importLayerHistoryFile(null, { svn, review: async () => true });
    assert.ok(!entities.has('cube-svn'));
    const diff = await manager.diffLayerAgainstCommit(LAYER, result.head);
    assert.ok(diff.objects.some(object => object.id === 'cube-svn'));
    const applied = await manager.applyLayerCommitObjects(LAYER, result.head, ['cube-svn']);
    assert.deepEqual(applied.applied, ['cube-svn']);
    assert.equal(entities.get('cube-svn').data.name, 'Desk');
});

test('SVN layer merge combines offline fields, guards review and retains both parents', async () => {
    const { manager, entities, addEntity } = createHarness();
    const store = manager.layerHistory;
    await store.load();
    const cube = addEntity(makeEntity('cube-svn', 'core:cube', { name: 'Lamp', color: 'red', size: 4 }));
    const local = await manager.commitLayer(LAYER, { message: 'Original' });
    const { bytes } = await store.exportRepository(LAYER);
    const files = Object.entries(unzipSync(bytes))
        .map(([name, bytes]) => ({ name: name.slice(name.indexOf('/') + 1), bytes }))
        .filter(file => /^(world\.json|grid\.json|objects\/)/.test(file.name));
    const svn = { uuid: '48cd969f-f7c1-40f4-b09d-bc950cc4cbd1', path: '/project', peg: 1, snapshot: false,
        versions: [{ revision: 1, date: '2026-01-01T00:00:00Z', path: '/project',
            author: 'offline', message: 'First', copies: [], properties: [], files }] };
    await store.dropLayer(LAYER);
    const initial = await store.importSvn(svn);
    await store.adoptHistory(LAYER, { commit: initial.head, importId: initial.importId, restored: true });
    await store.discardIncoming(initial.head, initial.importId);
    cube.data.name = 'Local';
    cube.data.color = 'blue';
    const ours = await manager.commitLayer(LAYER, { message: 'Offline' });
    const second = structuredClone(svn.versions[0]);
    second.revision = 2;
    const object = second.files.find(file => file.name.startsWith('objects/'));
    const edited = JSON.parse(new TextDecoder().decode(object.bytes));
    edited.data.name = 'Remote';
    edited.data.size = 12;
    object.bytes = Buffer.from(JSON.stringify(edited));
    svn.versions.push(second);
    svn.peg = 2;
    const incoming = await store.importSvn(svn);
    const options = { importId: incoming.importId };
    const attempt = () => manager.mergeLayerCommit(LAYER, incoming.head, options);
    const preview = await attempt();
    assert.equal(preview.reason, 'conflicts');
    assert.equal(preview.conflicts.length, 1);
    assert.equal(preview.conflicts[0].path, 'objects.cube-svn.data.name');
    options.resolutions = { [preview.conflicts[0].id]: { manual: 'Both' } };
    options.reviewedHead = local.hash;
    assert.equal((await attempt()).ok, false);
    assert.equal(store.getLayerRefs(LAYER).head, ours.hash);
    options.reviewedHead = ours.hash;
    const merged = await attempt();
    assert.equal(merged.ok, true, JSON.stringify(merged));
    assert.equal(entities.get(cube.id).data.name, 'Both');
    assert.equal(entities.get(cube.id).data.size, 12);
    assert.equal(entities.get(cube.id).data.color, 'blue');
    assert.deepEqual((await store.readCommit(merged.commit)).parents, [ours.hash, incoming.head]);
    assert.ok(store.getLayerRefs(LAYER).checkpoints.length);
});
