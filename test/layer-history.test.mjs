import assert from 'node:assert/strict';
import test from 'node:test';

import {
    SPACE_COMPONENTS_ATTRIBUTION_ID,
    canonicalize,
    collectAssetHashes,
    compareTrees,
    hashCanonicalText
} from '../src/modules/core/spaces/LayerHistory.js';
import { LayerHistoryStore } from '../src/modules/core/spaces/LayerHistoryStore.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import {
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

function createHarness({
    currentUserKey = OWNER_KEY,
    layerOwner = OWNER_KEY,
    activeLayer = LAYER
} = {}) {
    let manager;
    const entities = new Map();
    const knownTypes = new Set(['core:cube', 'core:sphere', 'core:file', 'core:avatar']);
    const documents = new Map();
    const blobs = new Map();
    const preferences = new Map();
    const events = [];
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
            async spawn(type, data = {}) {
                if (!knownTypes.has(type)) return null;
                const id = data.id || `generated-${entities.size + 1}`;
                if (entities.has(id)) return null;
                const entity = makeEntity(id, type, data);
                entities.set(id, entity);
                return entity;
            },
            remove(id) {
                entities.delete(id);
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
            if (readFileFails) throw new Error('storage offline');
            return documents.has(filename) ? clone(documents.get(filename)) : null;
        },
        async saveBlob(hash, blob) {
            blobWrites++;
            blobs.set(hash, await blob.text());
            return true;
        },
        async loadBlob(hash) {
            return blobs.has(hash) ? new Blob([blobs.get(hash)]) : null;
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
                getLevel: () => 3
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
        ['core.ui', { api: { showNotification() {} } }]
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

test('the refs document carries the reachable closure as GC-visible hash records', async () => {
    const harness = createHarness();
    await harness.manager.layerHistory.load();
    harness.addEntity(makeEntity('file-1', 'core:file', { hash: ASSET_HASH }));

    const result = await harness.manager.commitLayer(LAYER, { message: 'with an asset' });
    const document = harness.historyDocument();
    const retained = new Set(document.retain.map((entry) => entry.hash));

    assert.ok(retained.has(result.hash), 'the commit object must be retained');
    assert.ok(retained.has(result.tree), 'the tree object must be retained');
    assert.ok(retained.has(ASSET_HASH), 'assets a committed object references must be retained');
    assert.ok(document.retain.every((entry) => typeof entry.hash === 'string'),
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
    assert.equal(replacement._pendingAuthors.get(LAYER).get('cube-2'), VISITOR_KEY);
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
    const store = new LayerHistoryStore({ modules: { get: () => null } });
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

// --- history window presentation -------------------------------------------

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
