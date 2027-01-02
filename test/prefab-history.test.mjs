import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { cloneComponentInstances } from '../src/modules/core/components/ComponentRegistry.js';
import {
    PrefabManager,
    normalizePrefabDefinition
} from '../src/modules/core/inventory/ObjectTemplateManager.js';
import {
    PREFAB_HISTORY_RECORD_TYPE,
    diffPrefabDefinitions,
    mergePrefabDefinitions,
    mergeVariantOverrides,
    prefabHistoryRecord
} from '../src/modules/core/inventory/PrefabHistory.js';
import { recordPrefabRevision } from '../src/modules/core/inventory/PrefabLinks.js';
import { TrashManager } from '../src/modules/core/storage/TrashManager.js';
import inventoryModule from '../src/modules/core/inventory/index.js';
import { PrefabHistoryManager } from '../src/modules/core/inventory/PrefabHistoryManager.js';

const OWNER_KEY = 'owner-key-1234567890';
const OTHER_KEY = 'other-key-0987654321';
const ASSET_HASH = 'a'.repeat(64);

function fakeSignature(key, data) {
    return createHash('sha256').update(`${key}|${JSON.stringify(data)}`).digest('hex');
}

function sourceEntity(overrides = {}) {
    return {
        id: 'object-1',
        type: 'core:cube',
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        data: {
            id: 'object-1',
            name: 'Lamp',
            components: [{
                id: 'light',
                type: 'point-light',
                version: 1,
                enabled: true,
                properties: { intensity: 1 }
            }]
        },
        ...overrides
    };
}

function createHarness({ currentUserKey = OWNER_KEY } = {}) {
    const modules = new Map();
    const documents = new Map();
    const blobs = new Map();
    const emitted = [];
    const hooks = new Map();

    const grid = {
        modules: {
            get: (id) => modules.get(id) || null,
            emit: (name, payload) => emitted.push({ name, payload }),
            on() {},
            off() {}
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

    modules.set('core.users', {
        api: { getCurrentUser: () => ({ publicKey: currentUserKey }) }
    });
    modules.set('core.storage', {
        api: {
            readFile: async (name) => (documents.has(name)
                ? structuredClone(documents.get(name))
                : null),
            // Storage reports whether a null came from an absent document or a
            // read that failed; the refs store refuses to write without it.
            readFileResult: async (name) => ({
                ok: true,
                content: documents.has(name) ? structuredClone(documents.get(name)) : null
            }),
            saveFile: async (name, value) => {
                documents.set(name, structuredClone(value));
                return { success: true };
            },
            saveBlob: async (hash, blob) => {
                blobs.set(hash, await blob.text());
                return true;
            },
            loadBlob: async (hash) => (blobs.has(hash) ? new Blob([blobs.get(hash)]) : null)
        }
    });
    modules.set('core.crypto', {
        api: {
            sign: async (data) => ({
                data,
                signature: fakeSignature(currentUserKey, data),
                signer: currentUserKey
            }),
            verify: async (signed) =>
                signed?.signature === fakeSignature(signed?.signer, signed?.data)
        }
    });
    modules.set('core.files', {
        api: {
            hasBlobFor: async () => true,
            prepareManifestForCurrentSpace: async (data) => structuredClone(data)
        }
    });
    modules.set('core.components', {
        api: {
            cloneComponents: (components) => cloneComponentInstances(components),
            listDefinitions: () => []
        }
    });
    modules.set('core.entities', {
        api: { getTypes: () => ['core:cube'], get: () => null, getAll: () => [] }
    });
    modules.set('core.spaces', { api: { getActiveEntityIds: () => new Set() } });
    modules.set('core.ui', { api: { showNotification() {} } });

    return { grid, modules, documents, blobs, emitted, hooks };
}

async function createManager(harness = createHarness()) {
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    const history = new PrefabHistoryManager(harness.grid, manager);
    await history.init();
    manager.history = history;
    return { harness, manager, history };
}

function definitionWithNodes(nodes, extra = {}) {
    return {
        version: 2,
        id: 'prefab-1',
        name: 'Rig',
        createdAt: 1,
        updatedAt: 1,
        revision: 1,
        authorPublicKey: OWNER_KEY,
        rootNodeId: nodes[0].id,
        nodes,
        nestedPrefabs: [],
        externalTargets: [],
        ...extra
    };
}

// The shape normalizePrefabDefinition actually keeps: a node's readable name
// lives in its authored `data`, not beside it.
function node(id, { name = id, ...overrides } = {}) {
    return {
        id,
        type: 'core:cube',
        parentNodeId: null,
        transform: {
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 }
        },
        data: { name, components: [] },
        ...overrides
    };
}

// A lone object is captured in the version-1 legacy shape; the graph shape
// appears once a definition is revised. Promote so the ring and node-level
// operations are exercised against a real version-2 definition.
async function promoteToGraph(manager, definitionId, name = 'Promoted') {
    await manager.reviseDefinition(definitionId, [
        { nodeId: 'node-1', path: ['data', 'name'], value: name }
    ]);
    return manager.get(definitionId);
}

// --- the committed record ---------------------------------------------------

test('a Prefab commit records the definition without its ring or its picture', () => {
    const record = prefabHistoryRecord(definitionWithNodes([node('root')], {
        revisionHistory: [{ revision: 1, snapshot: {} }],
        thumbnail: { dataUrl: 'data:image/webp;base64,AAAA', width: 4, height: 4 }
    }));

    assert.equal(record.type, PREFAB_HISTORY_RECORD_TYPE);
    assert.equal(record.id, 'prefab-1');
    assert.equal(record.data.revisionHistory, undefined,
        'the ring inside a commit would put every earlier revision in every commit');
    assert.equal(record.data.thumbnail, undefined,
        'an encoded image per revision multiplies fast, and it is presentation');
    assert.equal(record.data.rootNodeId, 'root');
});

// --- definition diff and merge ----------------------------------------------

test('a definition diff names the nodes that changed', () => {
    const before = definitionWithNodes([node('root'), node('lamp', { parentNodeId: 'root' })]);
    const after = definitionWithNodes([
        node('root'),
        node('lamp', { parentNodeId: 'root', name: 'Bright lamp' }),
        node('base', { parentNodeId: 'root' })
    ]);

    const diff = diffPrefabDefinitions(before, after);
    const byStatus = Object.fromEntries(diff.nodes.map((entry) => [entry.status, entry]));
    assert.equal(byStatus.added.id, 'base');
    assert.equal(byStatus.changed.id, 'lamp');
    assert.ok(byStatus.changed.changes.some((change) => change.path === 'data.name'));
});

test('a variant merge takes each side\'s node changes and keeps the graph order', () => {
    const base = definitionWithNodes([
        node('root'), node('lamp', { parentNodeId: 'root' }), node('base', { parentNodeId: 'root' })
    ]);
    const ours = definitionWithNodes([
        node('root'), node('lamp', { parentNodeId: 'root', name: 'Our lamp' }),
        node('base', { parentNodeId: 'root' })
    ]);
    const theirs = definitionWithNodes([
        node('root'), node('lamp', { parentNodeId: 'root' }),
        node('base', { parentNodeId: 'root', name: 'Their base' }),
        node('shade', { parentNodeId: 'root' })
    ]);

    const merged = mergePrefabDefinitions(base, ours, theirs);
    assert.equal(merged.ok, true);
    assert.deepEqual(merged.definition.nodes.map((entry) => entry.id),
        ['root', 'lamp', 'base', 'shade'],
        'a Prefab graph is parent-first, so order is authored data');
    assert.equal(merged.definition.nodes[1].data.name, 'Our lamp');
    assert.equal(merged.definition.nodes[2].data.name, 'Their base');
    assert.ok(normalizePrefabDefinition(merged.definition),
        'the merged graph is still a legal Prefab');
});

test('a node edited on both sides conflicts and is not resolved silently', () => {
    const base = definitionWithNodes([node('root'), node('lamp', { parentNodeId: 'root' })]);
    const ours = definitionWithNodes([
        node('root'), node('lamp', { parentNodeId: 'root', name: 'Ours' })
    ]);
    const theirs = definitionWithNodes([
        node('root'), node('lamp', { parentNodeId: 'root', name: 'Theirs' })
    ]);

    const stopped = mergePrefabDefinitions(base, ours, theirs);
    assert.equal(stopped.ok, false);
    assert.deepEqual(stopped.conflicts.map((conflict) => conflict.id), ['lamp']);
    assert.equal(stopped.names.lamp, 'Ours');

    const resolved = mergePrefabDefinitions(base, ours, theirs, { lamp: 'theirs' });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.definition.nodes[1].data.name, 'Theirs');
});

// --- recording --------------------------------------------------------------

test('every Prefab revision records a commit while the ring keeps being written', async () => {
    const { manager, history } = await createManager();
    const created = await manager.createFromEntity(sourceEntity());

    let commits = await history.listCommits(created.id);
    assert.equal(commits.length, 1);
    assert.equal(commits[0].message, 'Created');

    await manager.rename(created.id, 'Desk lamp');
    commits = await history.listCommits(created.id);
    assert.equal(commits.length, 2);
    assert.equal(commits[0].message, 'Renamed');
    assert.equal(commits[0].parents[0], commits[1].hash);

    const stored = await history.definitionAt(commits[0].hash);
    assert.equal(stored.name, 'Desk lamp');

    await promoteToGraph(manager, created.id);
    assert.ok(Array.isArray(manager.get(created.id).revisionHistory),
        'the twenty-snapshot ring stays, as the rollback projection');
    assert.equal((await history.listCommits(created.id)).length, 3);
});

test('cancelled and rejected captures leave no history, and a later capture records once', async t => {
    for (const failure of ['cancelled', 'rejected']) {
        await t.test(failure, async () => {
            const { manager, history, harness } = await createManager();
            manager._captureThumbnail = async () => null;
            const storage = harness.modules.get('core.storage').api;
            const saveFile = storage.saveFile;
            let current = true;
            let release;
            if (failure === 'cancelled') {
                manager._saving = new Promise(resolve => { release = resolve; });
            } else {
                storage.saveFile = async (name, value) => name.startsWith('object_templates_')
                    ? { success: false }
                    : saveFile(name, value);
            }
            const capture = manager.createFromEntity(sourceEntity(), 'Never committed', {
                isCurrent: () => current
            });
            // Attach the rejection handler before allowing the queued work to run.
            const rejected = assert.rejects(capture, /cancelled|rejected/);
            if (failure === 'cancelled') {
                await new Promise(resolve => setImmediate(resolve));
                current = false;
                release();
            }
            await rejected;
            assert.equal(manager.list().length, 0);
            assert.equal(harness.documents.size, 0, 'neither the library nor history refs were saved');
            assert.equal(harness.blobs.size, 0, 'a failed capture did not write history objects');

            storage.saveFile = saveFile;
            const created = await manager.createFromEntity(sourceEntity(), 'Retry');
            const commits = await history.listCommits(created.id);
            assert.equal(commits.length, 1);
            assert.equal(commits[0].message, 'Created');
            assert.deepEqual(commits[0].parents, []);
            assert.equal((await history.definitionAt(commits[0].hash)).name, 'Retry');
        });
    }
});

test('a Prefab commit is signed by the author it names', async () => {
    const { manager, history } = await createManager();
    const created = await manager.createFromEntity(sourceEntity());
    const commits = await history.listCommits(created.id);

    const signature = history.store.getCommitSignature(commits[0].hash);
    assert.ok(signature);
    assert.equal(
        await history.store.verifyCommitSignature(
            commits[0].hash, signature, commits[0].authorPublicKey
        ),
        true
    );
});

test('an unchanged definition does not record a second commit', async () => {
    const { manager, history } = await createManager();
    const created = await manager.createFromEntity(sourceEntity());
    await manager.rename(created.id, created.name);

    assert.equal((await history.listCommits(created.id)).length, 1);
});

// --- revert -----------------------------------------------------------------

test('reverting a Prefab restores an older definition and moves its history forward',
    async () => {
        const { manager, history } = await createManager();
        const created = await manager.createFromEntity(sourceEntity());
        const first = (await history.listCommits(created.id))[0];
        await manager.rename(created.id, 'Renamed once');
        await manager.rename(created.id, 'Renamed twice');

        assert.equal(await history.revert(created.id, first.hash), true);
        assert.equal(manager.get(created.id).name, 'Lamp');

        const commits = await history.listCommits(created.id);
        assert.equal(commits.length, 4, 'the revert is recorded, not a rewind');
        assert.ok(commits[0].message.startsWith('Reverted to '));
    });

// Enough of a world for linked copies to be placed and updated in.
function installWorld(harness) {
    const live = new Map();
    const place = (type, data) => {
        const entity = { id: data.id, type, data: structuredClone(data) };
        for (const field of ['position', 'rotation', 'scale']) entity[field] = { ...data[field] };
        live.set(entity.id, entity);
        return entity;
    };
    harness.modules.set('core.entities', {
        api: {
            getTypes: () => ['core:cube'],
            get: (id) => live.get(id) || null,
            getAll: () => [...live.values()],
            spawn: async (type, data) => (live.has(data.id) ? null : place(type, data)),
            remove: (id) => live.delete(id)
        }
    });
    harness.modules.set('core.components', {
        api: {
            cloneComponents: (components) => cloneComponentInstances(components),
            listDefinitions: () => [],
            attachObject() {},
            reconcileObject() {}
        }
    });
    harness.modules.set('core.spaces', {
        api: { getActiveEntityIds: () => new Set(live.keys()), getActiveLayer: () => 0 }
    });
    harness.modules.set('core.ui', {
        api: {
            spawnEntityGraphFromData: async (records) => records.map(({ type, data }) => place(type, data)),
            registerUndo() {},
            showNotification() {}
        }
    });
    return live;
}

test('linked copies follow a Prefab to a restored version', async () => {
    const { harness, manager, history } = await createManager();
    const live = installWorld(harness);
    const created = await manager.createFromEntity(sourceEntity());
    await promoteToGraph(manager, created.id, 'Second');
    const second = (await history.listCommits(created.id))[0];
    await manager.reviseDefinition(created.id, [
        { nodeId: 'node-1', path: ['data', 'name'], value: 'Third' }
    ]);
    const { id } = await manager.instantiateLinked(created.id, { x: 1, y: 0, z: 0 });
    live.get(id).data.color = 'blue';

    const outgoing = manager.get(created.id).revision;
    assert.equal(await history.revert(created.id, second.hash), true);

    const definition = manager.get(created.id);
    assert.equal(definition.revision, outgoing + 1);
    assert.equal(definition.revisionHistory.at(-1).revision, outgoing);
    assert.equal(definition.revisionHistory.at(-1).snapshot.nodes[0].data.name, 'Third');
    assert.ok(!harness.emitted.some(({ name }) => name === 'prefab:reconcile-error'));
    assert.equal(live.get(id).data.name, 'Second');
    assert.equal(live.get(id).data.color, 'blue', 'a change made only to this copy stays');
    assert.equal(manager.inspectInstance(id).instanceRevision, definition.revision);
});

test('restoring the first version, saved before a Prefab had linked copies, updates them', async () => {
    const { harness, manager, history } = await createManager();
    const live = installWorld(harness);
    const created = await manager.createFromEntity(sourceEntity());
    const first = (await history.listCommits(created.id))[0];
    assert.equal((await history.definitionAt(first.hash)).version, 1);
    await promoteToGraph(manager, created.id, 'Second');
    const { id } = await manager.instantiateLinked(created.id, { x: 1, y: 0, z: 0 });

    assert.equal(await history.revert(created.id, first.hash), true);
    assert.equal(manager.get(created.id).version, 2);
    assert.equal(manager.get(created.id).authorPublicKey, OWNER_KEY);
    assert.ok(!harness.emitted.some(({ name }) => name === 'prefab:reconcile-error'));
    assert.equal(live.get(id).data.name, 'Lamp');
});

test('a Prefab revision stays readable past the twenty-snapshot ring', async () => {
    const { manager, history } = await createManager();
    const created = await manager.createFromEntity(sourceEntity());
    await promoteToGraph(manager, created.id, 'Lamp');
    const early = (await history.listCommits(created.id)).at(-1);

    // Each revision pushes the previous one into the ring, which holds twenty.
    for (let index = 0; index < 25; index++) {
        await manager.reviseDefinition(created.id, [
            { nodeId: 'node-1', path: ['data', 'name'], value: `Name ${index}` }
        ]);
    }

    assert.equal(manager.get(created.id).revisionHistory.length, 20,
        'the ring is still capped, as the compatibility projection');
    const restored = await history.definitionAt(early.hash);
    assert.equal(restored.name, 'Lamp', 'durable history remembers what the ring dropped');

    const diff = await history.diffRevisions(created.id, 2);
    assert.equal(diff.from.revision, 2);
    assert.ok(diff.nodes.some((entry) => entry.id === 'node-1'));
});

// --- variants ---------------------------------------------------------------

test('a variant merges its base\'s newer revisions instead of being re-created', async () => {
    const { manager, history } = await createManager();
    const created = await manager.createFromEntity(sourceEntity());
    const base = await promoteToGraph(manager, created.id, 'Lamp');
    const variant = await manager.createVariant(base.id, 'Tall lamp');

    const stale = await history.mergeFromBase(variant.id);
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'already-current');

    // A revision is what moves the base past the point the variant pinned.
    await manager.reviseDefinition(base.id, [
        { nodeId: 'node-1', path: ['data', 'name'], value: 'Lamp mk2' }
    ]);
    const merged = await history.mergeFromBase(variant.id);

    assert.equal(merged.ok, true, `merge failed: ${merged.reason}`);
    assert.equal(merged.baseRevision, manager.get(base.id).revision);
    assert.equal(manager.get(variant.id).variant.baseRevision, manager.get(base.id).revision,
        'the variant now points at the base revision it was merged with');
});

test('an override the base itself changed is a conflict, not a silent overwrite', async () => {
    const { manager, history } = await createManager();
    const created = await manager.createFromEntity(sourceEntity());
    const base = await promoteToGraph(manager, created.id, 'Lamp');
    const variant = await manager.createVariant(base.id, 'Tall lamp', [
        { nodeId: 'node-1', path: ['data', 'name'], value: 'Variant name' }
    ]);

    // The base changes the very field the variant overrides.
    await manager.reviseDefinition(base.id, [
        { nodeId: 'node-1', path: ['data', 'name'], value: 'Base renamed' }
    ]);

    const stopped = await history.mergeFromBase(variant.id);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.reason, 'conflicts');
    assert.equal(stopped.conflicts[0].kind, 'base-changed');

    const resolved = await history.mergeFromBase(variant.id, {
        resolutions: { [stopped.conflicts[0].id]: 'theirs' }
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.droppedOverrides, 1,
        'taking the base\'s value drops the override that would have hidden it');
    assert.deepEqual(manager.get(variant.id).variant.overrides, []);
});

const named = (value, nodeId = 'node-1') => ({ nodeId, path: ['data', 'name'], value });

// A post with a lamp on it, and a variant of the post that renames the lamp.
async function nestedVariant() {
    const { manager, history } = await createManager();
    const make = async (name) => {
        const { id } = await manager.createFromEntity(sourceEntity());
        await promoteToGraph(manager, id, name);
        return id;
    };
    const [lamp, other, post] = [await make('Lamp'), await make('Other lamp'), await make('Post')];
    await manager.addNestedPrefab(post, lamp, 'node-1', { id: 'top' });
    const { id } = await manager.createVariant(post, 'Red post');
    manager.get(id).variant.nestedOverrides = [{ mountId: 'top', overrides: [named('Mine')] }];
    await manager._changed(manager.get(id), 'Renamed the lamp');
    // What revising the mount does, without going through an instance.
    const revise = async (change) => {
        const definition = manager.get(post);
        recordPrefabRevision(definition);
        change(definition);
        await manager._changed(definition, 'Revised');
    };
    const shown = () => manager._expandDefinition(manager.get(id)).nodes.map((node) => node.data.name);
    return { manager, history, id, lamp, other, post, revise, shown };
}

test('a base change to a nested Prefab the variant also changes is a conflict', async () => {
    for (const [choice, name] of [['ours', 'Mine'], ['theirs', 'Theirs']]) {
        const { manager, history, id, post, revise, shown } = await nestedVariant();
        await revise(({ nestedPrefabs }) => { nestedPrefabs[0].overrides = [named('Theirs')]; });
        const before = structuredClone(manager.get(id));
        const stopped = await history.mergeFromBase(id);
        assert.equal(stopped.reason, 'conflicts');
        const [{ id: conflict, kind, mountId }] = stopped.conflicts;
        assert.deepEqual([stopped.conflicts.length, kind, mountId], [1, 'base-changed', 'top']);
        assert.match(stopped.names[conflict], /Lamp · .*data\.name/);
        assert.deepEqual(manager.get(id), before, 'nothing changes before the choice');

        const merged = await history.mergeFromBase(id, { resolutions: { [conflict]: choice } });
        assert.deepEqual([merged.ok, merged.droppedOverrides], [true, choice === 'ours' ? 0 : 1]);
        assert.ok(shown().includes(name));
        assert.equal(manager.get(id).variant.baseRevision, manager.get(post).revision);
    }

    // The base changing something else there is no conflict.
    const { history, id, revise } = await nestedVariant();
    await revise(({ nestedPrefabs }) => {
        nestedPrefabs[0].overrides = [{ nodeId: 'node-1', path: ['data', 'note'], value: 'new' }];
    });
    assert.equal((await history.mergeFromBase(id)).ok, true);
});

test('an override whose nested Prefab was removed or swapped is never kept by itself', async () => {
    const gone = await nestedVariant();
    await gone.revise((definition) => { definition.nestedPrefabs = []; });
    const [conflict] = (await gone.history.mergeFromBase(gone.id)).conflicts;
    assert.equal(conflict.kind, 'missing-mount');
    // Keeping it would leave a variant that cannot be placed.
    const kept = await gone.history.mergeFromBase(gone.id, { resolutions: { [conflict.id]: 'ours' } });
    assert.equal(kept.reason, 'conflicts');
    assert.equal((await gone.history.mergeFromBase(gone.id, { resolutions: { [conflict.id]: 'theirs' } })).ok, true);
    assert.deepEqual(gone.manager.get(gone.id).variant.nestedOverrides, []);
    assert.equal(gone.shown().length, 1);

    const swapped = await nestedVariant();
    await swapped.revise(({ nestedPrefabs }) => { nestedPrefabs[0].definitionId = swapped.other; });
    assert.equal((await swapped.history.mergeFromBase(swapped.id)).conflicts[0].kind, 'base-changed');
});

test('a variant of a variant merges against what its base really holds', async () => {
    const { manager, history } = await createManager();
    const { id: root } = await manager.createFromEntity(sourceEntity());
    await promoteToGraph(manager, root, 'Lamp');
    const { id: middle } = await manager.createVariant(root, 'Tall lamp', [named('Tall')]);
    const { id: leaf } = await manager.createVariant(middle, 'Tall red lamp', [
        named('Tall red'), { nodeId: 'node-1', path: ['data', 'tint'], value: 'red' }
    ]);
    await manager.reviseDefinition(middle, [{ nodeId: 'node-1', path: ['data', 'note'], value: 'new' }]);
    assert.equal((await history.mergeFromBase(leaf)).ok, true, 'its own changes still have their target');
    await manager.reviseDefinition(middle, [named('Taller')]);
    const stopped = await history.mergeFromBase(leaf);
    assert.deepEqual(stopped.conflicts.map(({ kind, override }) => [kind, override.value]), [['base-changed', 'Tall red']]);
});

test('history shows what a variant itself changed', async () => {
    const { manager, history } = await createManager();
    const { id: base } = await manager.createFromEntity(sourceEntity());
    await promoteToGraph(manager, base, 'Lamp');
    const { id } = await manager.createVariant(base, 'Red lamp', [named('Before')]);
    const { revision } = manager.get(id);
    await manager.reviseDefinition(id, [named('After')]);

    const [{ hash }] = await history.listCommits(id);
    for (const diff of [await history.diffCommit(hash), await history.diffRevisions(id, revision)]) {
        assert.deepEqual(diff.nodes.map(({ id: node, status, changes }) => [node, status, changes.map(
            (change) => [change.path, change.before, change.after]
        )]), [['node-1', 'changed', [['data.name', 'Before', 'After']]]]);
        assert.deepEqual(diff.overrides, [{
            mountId: null, nodeId: 'node-1', path: ['data', 'name'], status: 'changed', before: 'Before', after: 'After'
        }]);
    }

    // Without the base there is nothing to apply them to, but they still show.
    await manager.remove(id);
    manager.templates = [];
    await history.store.dropLayer(base);
    const alone = await history.diffCommit(hash);
    assert.deepEqual([alone.nodes, alone.overrides.length], [[], 1]);
});

test('history shows a change inside a nested Prefab', async () => {
    const { manager, history, id } = await nestedVariant();
    const [{ hash }] = await history.listCommits(id);
    const diff = await history.diffCommit(hash);
    assert.equal(diff.nestedChanged, true);
    assert.deepEqual(diff.overrides, [{
        mountId: 'top', nodeId: 'node-1', path: ['data', 'name'], status: 'added', before: null, after: 'Mine'
    }]);
});

test('merging from a base is refused for a definition that is not a variant', async () => {
    const { manager, history } = await createManager();
    const created = await manager.createFromEntity(sourceEntity());
    assert.deepEqual(await history.mergeFromBase(created.id), {
        ok: false, reason: 'not-a-variant'
    });
});

// --- share -------------------------------------------------------

test('keeping an override keeps its place among the others', () => {
    const base = (revision, x) => ({
        revision, nodes: [{ id: 'node-1', data: { properties: { x, y: 1 } } }]
    });
    const overrides = [
        { nodeId: 'node-1', path: ['data', 'properties'], value: { x: 9, y: 9 } },
        { nodeId: 'node-1', path: ['data', 'properties', 'y'], value: 5 }
    ];
    const variant = { variant: { baseDefinitionId: 'base', baseRevision: 1, overrides } };
    const merge = (choice) => mergeVariantOverrides(base(1, 1), base(2, 2), variant, {
        'node-1:data.properties': choice
    }).definition.variant.overrides;
    assert.deepEqual(merge('ours'), overrides, 'a later override still wins over an earlier one');
    assert.deepEqual(merge('theirs'), [overrides[1]]);
});

test('a shared Prefab arrives with verifiable authorship and can be adopted', async () => {
    const author = await createManager();
    const created = await author.manager.createFromEntity(sourceEntity());
    await promoteToGraph(author.manager, created.id);
    await author.manager.rename(created.id, 'Published lamp');
    const { bytes } = await author.history.exportRepository(created.id);

    const receiver = await createManager(createHarness({ currentUserKey: OTHER_KEY }));
    const imported = await receiver.history.importFile(new Blob([bytes]));
    assert.equal(imported.commits.length, 3);
    assert.deepEqual(
        receiver.history.listIncoming().map((entry) => entry.head),
        [imported.head]
    );

    const adopted = await receiver.history.adoptImported(imported.head);
    assert.equal(adopted.ok, true);
    const local = receiver.manager.get(adopted.definitionId);
    assert.equal(local.name, 'Published lamp');
    assert.equal(local.authorPublicKey, OWNER_KEY,
        'an imported Prefab stays read-only against its author');
    assert.equal(receiver.history.getRefs(local.id).upstream.commit, imported.head);
});

test('an editable copy of a published Prefab is a fork that keeps its lineage', async () => {
    const author = await createManager();
    const created = await author.manager.createFromEntity(sourceEntity());
    await promoteToGraph(author.manager, created.id);
    const { bytes } = await author.history.exportRepository(created.id);

    const receiver = await createManager(createHarness({ currentUserKey: OTHER_KEY }));
    const imported = await receiver.history.importFile(new Blob([bytes]));
    const adopted = await receiver.history.adoptImported(imported.head, { editable: true });

    assert.equal(adopted.ok, true);
    const copy = receiver.manager.get(adopted.definitionId);
    assert.notEqual(copy.id, created.id, 'a fork gets its own identity');
    assert.equal(copy.authorPublicKey, OTHER_KEY, 'and this profile may edit it');
    assert.equal(receiver.history.getRefs(copy.id).upstream.commit, imported.head,
        'so a later upstream revision can still be merged in');
});

// --- retention --------------------------------------------------------------

test('Prefab history keeps its own objects and assets from blob GC', async () => {
    const harness = createHarness();
    const { manager, history } = await createManager(harness);
    const source = sourceEntity();
    source.data.components[0].properties.asset = { hash: ASSET_HASH };
    const created = await manager.createFromEntity(source);

    // The same contributor core.inventory registers at load.
    harness.grid.hooks.register('files:gc-keep', (keep) => {
        if (!history.loaded || history.unreadable) return null;
        history.collectHashes(keep);
    });

    const keep = await harness.grid.hooks.filter('files:gc-keep', new Set());
    const head = history.getRefs(created.id).head;
    assert.ok(keep.has(head), 'the commit itself');
    assert.ok(keep.has(ASSET_HASH), 'and the assets its definition references');

    history.store.unreadable = true;
    assert.equal(await harness.grid.hooks.filter('files:gc-keep', new Set()), null,
        'history that could not be read must veto GC, not read as absent');
    history.store.unreadable = false;

    await manager.remove(created.id);
    assert.equal(history.collectHashes(new Set()).has(head), false,
        'a deleted Prefab\'s history becomes collectible');
});

test('Prefab history survives a core.inventory hot reload without re-reading storage',
    async () => {
        const harness = createHarness();
        const { manager, history } = await createManager(harness);
        const created = await manager.createFromEntity(sourceEntity());
        const head = history.getRefs(created.id).head;

        const carried = history.captureState();
        harness.documents.clear();

        const replacement = new PrefabHistoryManager(harness.grid, manager);
        await replacement.init(carried);
        assert.equal(replacement.getRefs(created.id).head, head);
        assert.equal(replacement.unreadable, false);
    });

// core.inventory's own unload, so the order it does things in is what is tested.
function reloadInventory(harness, manager, history, options = { reloading: true }) {
    return inventoryModule.onUnload.call({
        window: null,
        manager: { items: [], prefs: {}, _saving: Promise.resolve(), destroy() {} },
        templateManager: manager,
        prefabHistory: history
    }, harness.grid, options);
}

test('a Prefab save still being written when core.inventory reloads keeps its version', async () => {
    const harness = createHarness();
    const { manager, history } = await createManager(harness);
    const created = await manager.createFromEntity(sourceEntity());
    await promoteToGraph(manager, created.id);
    const storage = harness.modules.get('core.storage').api;
    const { saveBlob, saveFile } = storage;
    const slow = (work) => async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return await work(...args);
    };
    storage.saveBlob = slow(saveBlob);
    storage.saveFile = slow(saveFile);

    const rename = (value) => [{ nodeId: 'node-1', path: ['data', 'name'], value }];
    const first = manager.reviseDefinition(created.id, rename('In flight'));
    const second = manager.reviseDefinition(created.id, rename('Queued'));
    const state = await reloadInventory(harness, manager, history);
    const next = new PrefabManager(harness.grid);
    await next.init(state);
    const nextHistory = new PrefabHistoryManager(harness.grid, next);
    await nextHistory.init(state);
    next.history = nextHistory;
    await Promise.all([first, second]);
    const names = async () => Promise.all((await nextHistory.listCommits(created.id)).slice(0, 3)
        .map(async ({ hash }) => (await nextHistory.definitionAt(hash)).nodes[0].data.name));
    assert.deepEqual((await names()).slice(0, 2), ['Queued', 'In flight']);
    await next.reviseDefinition(created.id, rename('After'));
    assert.deepEqual(await names(), ['After', 'Queued', 'In flight']);

    // What the old module still holds can no longer write over the new one.
    const saved = structuredClone([...harness.documents]);
    await assert.rejects(manager.reviseDefinition(created.id, rename('Late')), /reloaded/);
    await assert.rejects(history.store.dropLayer(created.id), /reloaded/);
    assert.deepEqual([...harness.documents], saved);
});

test('someone else\'s read-only Prefab cannot be restored or merged over', async () => {
    const publisher = await createManager();
    const created = await publisher.manager.createFromEntity(sourceEntity());
    await promoteToGraph(publisher.manager, created.id, 'Theirs');
    const variant = await publisher.manager.createVariant(created.id, 'Their variant');
    await publisher.manager.reviseDefinition(created.id, [
        { nodeId: 'node-1', path: ['data', 'name'], value: 'Newer' }
    ]);

    const { manager, history } = await createManager(createHarness({ currentUserKey: OTHER_KEY }));
    const adopted = {};
    for (const { id } of [created, variant]) {
        const { bytes } = await publisher.history.exportRepository(id);
        const imported = await history.importFile(new Blob([bytes]));
        adopted[id] = await history.adoptImported(imported.head);
        assert.equal(adopted[id].editable, false);
    }
    const before = structuredClone(manager.templates);
    const commits = await history.listCommits(created.id);
    await assert.rejects(history.revert(created.id, commits.at(-1).hash), /owner/);
    await assert.rejects(history.mergeFromBase(variant.id), /owner/);
    assert.deepEqual(manager.templates, before);
    assert.equal(history.getRefs(created.id).head, commits[0].hash);
});

test('a Prefab revision is found however many versions came after it', async () => {
    const { manager, history } = await createManager();
    const base = await manager.createFromEntity(sourceEntity());
    await promoteToGraph(manager, base.id);
    const { revision } = manager.get(base.id);
    const variant = await manager.createVariant(base.id, 'Old variant');
    const definition = structuredClone(manager.get(base.id));
    for (let step = 1; step <= 520; step++) {
        definition.revision = revision + step;
        definition.nodes[0].data.name = `Name ${step}`;
        await history.record(definition, 'step');
    }
    Object.assign(manager.get(base.id), definition, { revisionHistory: [] });

    const diff = await history.diffRevisions(base.id, revision);
    assert.equal(diff.from.revision, revision);
    assert.equal(diff.to.revision, revision + 520);
    assert.equal((await history.mergeFromBase(variant.id)).ok, true);
    assert.equal(await history.diffRevisions(base.id, 99999), null);
});

test('an editable copy gets its own root, not the publisher\'s commit as its head', async () => {
    const author = await createManager();
    const created = await author.manager.createFromEntity(sourceEntity());
    await promoteToGraph(author.manager, created.id);
    const { bytes } = await author.history.exportRepository(created.id);

    const receiver = await createManager(createHarness({ currentUserKey: OTHER_KEY }));
    const imported = await receiver.history.importFile(new Blob([bytes]));
    const adopted = await receiver.history.adoptImported(imported.head, { editable: true });

    const refs = receiver.history.getRefs(adopted.definitionId);
    assert.notEqual(refs.head, imported.head,
        'a fork has its own id and author, so the published commit does not describe it');
    assert.equal(refs.upstream.commit, imported.head, 'but the lineage still points at it');

    const head = await receiver.history.readCommit(refs.head);
    assert.equal(head.authorPublicKey, OTHER_KEY, 'the fork\'s own history is ours');
    const stored = await receiver.history.definitionAt(refs.head);
    assert.equal(stored.id, adopted.definitionId,
        'and reverting to it restores this Prefab, not the one it was copied from');
});

test('undoing an applied override records its own commit', async () => {
    const { manager, history } = await createManager();
    const created = await manager.createFromEntity(sourceEntity());
    await promoteToGraph(manager, created.id, 'Lamp');
    const before = (await history.listCommits(created.id)).length;

    // The undo/redo closure the apply path registers, invoked directly: a
    // definition restored by undo must not leave the durable head describing
    // the state that was just undone.
    const definition = manager.get(created.id);
    const snapshots = new Map([[created.id, structuredClone(definition)]]);
    await manager.reviseDefinition(created.id, [
        { nodeId: 'node-1', path: ['data', 'name'], value: 'Changed' }
    ]);

    const restore = async (message) => {
        const index = manager.templates.findIndex((item) => item.id === created.id);
        manager.templates[index] = normalizePrefabDefinition(snapshots.get(created.id));
        await manager._changed();
        const restored = manager.get(created.id);
        await manager.history?.record?.(restored, message);
    };
    await restore('Undid instance overrides');

    const commits = await history.listCommits(created.id);
    assert.equal(commits.length, before + 2, 'the revision and its undo are both recorded');
    assert.equal(commits[0].message, 'Undid instance overrides');
    assert.equal((await history.definitionAt(commits[0].hash)).name, 'Lamp');
});

test('a Prefab backup restores as itself for its owner and as a copy for anyone else', async () => {
    const owner = await createManager();
    const created = await owner.manager.createFromEntity(sourceEntity());
    assert.equal(owner.manager.get(created.id).version, 1, 'an ordinary new Prefab has the old shape');
    await owner.manager.rename(created.id, 'Desk lamp');
    const { bytes, summary } = await owner.history.exportRepository(created.id);
    assert.ok(summary.versions >= 1);

    await owner.manager.remove(created.id);
    const restored = await owner.history.importFile(new Blob([bytes]));
    const mine = await owner.history.adoptImported(restored.head);
    assert.deepEqual([mine.ok, mine.definitionId, mine.editable], [true, created.id, false]);
    assert.equal(owner.manager.get(created.id).name, 'Desk lamp');
    assert.equal(owner.history.getRefs(created.id).head, restored.head, 'its history continues');

    const other = await createManager(createHarness({ currentUserKey: OTHER_KEY }));
    const received = await other.history.importFile(new Blob([bytes]));
    const copy = await other.history.adoptImported(received.head);
    assert.deepEqual([copy.ok, copy.editable], [true, true]);
    assert.notEqual(copy.definitionId, created.id);
});

test('a deleted Prefab comes back from Trash with its versions', async () => {
    const { harness, manager, history } = await createManager();
    const storage = harness.modules.get('core.storage').api;
    Object.assign(storage, {
        async storeBlob(blob) {
            const text = await blob.text();
            const hash = createHash('sha256').update(text).digest('hex');
            harness.blobs.set(hash, text);
            return { hash };
        }
    });
    storage.trash = new TrashManager(harness.grid, storage);
    await storage.trash.load();
    harness.modules.set('core.inventory', {
        api: { restoreTrashItem: (...args) => manager.restoreTrashItem(...args) }
    });
    const cleanUp = () => {
        const kept = JSON.stringify([...harness.documents.values()]);
        for (const hash of harness.blobs.keys()) {
            if (!kept.includes(`"hash":"${hash}"`)) harness.blobs.delete(hash);
        }
    };

    const created = await manager.createFromEntity(sourceEntity());
    await promoteToGraph(manager, created.id);
    const before = history.getRefs(created.id);
    const versions = await history.listCommits(created.id);
    assert.ok(versions.length > 1);

    const { saveFile } = storage;
    storage.saveFile = async (name, value) => (name.startsWith('object_templates')
        ? { error: 'disk full' }
        : await saveFile(name, value));
    await assert.rejects(manager.remove(created.id));
    assert.ok(manager.get(created.id), 'a failed delete keeps the Prefab');
    assert.deepEqual(history.getRefs(created.id), before, 'and its versions');
    storage.saveFile = saveFile;

    assert.equal(await manager.remove(created.id), true);
    assert.equal(history.getRefs(created.id), null);
    cleanUp();
    await storage.trash.restore(storage.trash.list()[0].id);
    assert.deepEqual(history.getRefs(created.id), before);
    assert.deepEqual(await history.listCommits(created.id), versions);
    assert.ok(await history.definitionAt(versions.at(-1).hash), 'the first version can still be opened');

    await manager.remove(created.id);
    await storage.trash.empty(storage.trash.list().map((item) => item.id));
    cleanUp();
    assert.equal(harness.blobs.size, 0, 'emptying Trash frees everything');
});

test('a variant requires its base before adoption and then survives a reload', async () => {
    const { manager, history } = await createManager();
    const created = await manager.createFromEntity(sourceEntity());
    const base = await promoteToGraph(manager, created.id, 'Lamp');
    const variant = await manager.createVariant(base.id, 'Tall lamp');
    const { bytes } = await history.exportRepository(variant.id);
    const receiver = await createManager();
    const incoming = await receiver.history.importFile(new Blob([bytes]));
    const result = await receiver.history.adoptImported(incoming.head);
    assert.equal(result.reason, 'invalid-dependencies');
    assert.match(result.message, /base.*unavailable/);
    assert.ok(!receiver.manager.get(variant.id));
    assert.equal(receiver.history.getRefs(variant.id), null);
    const parent = await history.exportRepository(base.id);
    const imported = await receiver.history.importFile(new Blob([parent.bytes]));
    assert.ok((await receiver.history.adoptImported(imported.head)).ok);
    assert.ok((await receiver.history.adoptImported(incoming.head)).ok);
    const reopened = await createManager(receiver.harness);
    const restored = reopened.manager.get(variant.id);
    assert.ok(restored, 'adoption returned success but the Prefab was never persisted');
    assert.ok(reopened.manager._expandDefinition(restored).nodes.length);
});

test('a spawn defaults edit survives an immediate Prefab backup', async () => {
    const { manager, history } = await createManager();
    const created = await manager.createFromEntity(sourceEntity());
    const base = await promoteToGraph(manager, created.id, 'Lamp');
    const defaults = { transform: { scale: { y: 2 } } };
    await manager.setSpawnDefaults(base.id, defaults);
    assert.deepEqual(manager.get(base.id).spawnDefaults, defaults);
    const { bytes } = await history.exportRepository(base.id);
    const receiver = await createManager();
    const incoming = await receiver.history.importFile(new Blob([bytes]));
    const result = await receiver.history.adoptImported(incoming.head);
    assert.equal(result.ok, true);
    assert.deepEqual(receiver.manager.get(result.definitionId).spawnDefaults, defaults);
});

test('a rejected library write rolls back imported and replaced Prefabs', async () => {
    const publisher = await createManager();
    const created = await publisher.manager.createFromEntity(sourceEntity());
    await promoteToGraph(publisher.manager, created.id, 'Original');
    const { bytes } = await publisher.history.exportRepository(created.id);
    const { history, manager, harness } = await createManager();
    const incoming = await history.importFile(new Blob([bytes]));
    const storage = harness.grid.modules.get('core.storage').api;
    const save = storage.saveFile;
    const reject = (name, value) => name.startsWith('object_templates_') ? false : save(name, value);
    storage.saveFile = reject;
    await assert.rejects(history.adoptImported(incoming.head), /rejected/);
    assert.ok(!manager.get(created.id));
    assert.equal(history.getRefs(created.id), null);
    storage.saveFile = save;
    assert.ok((await history.adoptImported(incoming.head)).ok);
    await manager.rename(created.id, 'Changed');
    const before = history.getRefs(created.id);
    storage.saveFile = reject;
    await assert.rejects(history.revert(created.id, incoming.head), /rejected/);
    assert.equal(manager.get(created.id).name, 'Changed');
    assert.deepEqual(history.getRefs(created.id), before);
    const reloaded = await createManager(harness);
    assert.equal(reloaded.manager.get(created.id).name, 'Changed');
});

test('replacing a Prefab from an import keeps the incoming parent after the review is discarded', async () => {
    const author = await createManager();
    const made = await author.manager.createFromEntity(sourceEntity());
    const first = await author.history.exportRepository(made.id);
    const local = await createManager();
    const initial = await local.history.importFile(new Blob([first.bytes]));
    await local.history.adoptImported(initial.head);
    await local.history.discardIncoming(initial.head);
    await author.manager.rename(made.id, 'Changed elsewhere');
    const next = await author.history.exportRepository(made.id);
    const incoming = await local.history.importFile(new Blob([next.bytes]));
    assert.equal(await local.history.revert(made.id, incoming.head, { incoming: true }), true);
    await local.history.discardIncoming(incoming.head);
    const head = local.history.getRefs(made.id).head;
    assert.deepEqual((await local.history.readCommit(head)).parents, [initial.head, incoming.head]);
    assert.equal(local.manager.get(made.id).name, 'Changed elsewhere');
    assert.equal((await local.history.exportRepository(made.id)).summary.preservesGit, true);
});

test('import approval cannot overwrite edits during confirmation or Git preflight', async t => {
    const { ObjectTemplatePane } = await import('../src/modules/core/inventory/ObjectTemplatePane.js');
    for (const stage of ['confirm', 'preflight']) {
        await t.test(stage, async t => {
            const { harness, manager, history } = await createManager();
            const { id } = await manager.createFromEntity(sourceEntity());
            await promoteToGraph(manager, id, 'Backup');
            const { bytes } = await history.exportRepository(id);
            await promoteToGraph(manager, id, 'Before prompt');
            let editedHead;
            const edit = async () => {
                await promoteToGraph(manager, id, 'Newer edit');
                editedHead = history.getRefs(id).head;
            };
            const notices = [];
            harness.modules.set('core.ui', { api: {
                showNotification: message => notices.push(message),
                confirm: async ({ title }) => {
                    if (stage === 'confirm' && title.includes('Replace')) await edit();
                    return true;
                }
            } });
            if (stage === 'preflight') {
                const original = history.store.preflightGitMerge.bind(history.store);
                history.store.preflightGitMerge = async (...args) => {
                    await original(...args);
                    await edit();
                };
            }
            const desktop = globalThis.gridDesktop;
            t.after(() => {
                if (desktop === undefined) delete globalThis.gridDesktop;
                else globalThis.gridDesktop = desktop;
            });
            globalThis.gridDesktop = { importHistoryRepository: async () => ({ bytes, occupied: [], fetched: [] }) };
            await new ObjectTemplatePane(harness.grid, manager)._importBackup(true);
            assert.match(notices.at(-1), /changed while you were deciding/);
            assert.equal(manager.get(id).nodes[0].data.name, 'Newer edit');
            assert.equal(history.getRefs(id).head, editedHead);
        });
    }
});

test('legacy Prefab diffs include data and transforms across graph promotion without rewriting history', async () => {
    const { manager, history } = await createManager();
    const { id } = await manager.createFromEntity(sourceEntity());
    const before = history.getRefs(id).head;
    const next = structuredClone(manager.get(id));
    next.data.color = 'blue';
    next.data.scale = { x: 2, y: 2, z: 2 };
    const { hash } = await history.record(next, 'Blue, twice as large');
    const graph = manager._promoteLegacyDefinition(next);
    const promoted = await history.record(graph, 'Linked');
    for (const commit of [hash, promoted.hash]) {
        const diff = await history.diffCommit(commit, before);
        assert.deepEqual(diff.nodes.map(n => n.status), ['changed']);
        const paths = diff.nodes[0].changes.map(c => c.path);
        assert.ok(paths.includes('data.color'), paths.join(', '));
        assert.ok(paths.includes('transform.scale.x'), paths.join(', '));
    }
    assert.deepEqual((await history.diffCommit(promoted.hash, hash)).nodes, []);
    assert.equal((await history.definitionAt(before)).version, 1);
});

test('applying an override records its exact revision even when another edit overlaps the save', async () => {
    const { harness, manager, history } = await createManager();
    const live = installWorld(harness);
    const { id } = await manager.createFromEntity(sourceEntity());
    const instance = await manager.instantiateLinked(id, { x: 1, y: 0, z: 0 });
    const previous = manager.get(id).revision;
    live.get(instance.id).data.color = 'blue';
    let command;
    harness.modules.get('core.ui').api.registerUndo = entry => {
        if (entry.label === 'apply prefab override') command = entry;
    };
    const storage = harness.modules.get('core.storage').api;
    const save = storage.saveFile;
    let edit;
    storage.saveFile = async (name, value) => {
        if (name.startsWith('object_templates_') && !edit) {
            edit = manager.reviseDefinition(id, [
                { nodeId: 'node-1', path: ['data', 'color'], value: 'red' }
            ]);
        }
        return save(name, value);
    };
    assert.equal(await manager.applyInstance(instance.id), true);
    await edit;
    const [later, applied] = await history.listCommits(id);
    assert.equal(applied.message, 'Applied instance overrides');
    assert.equal(applied.worldRevision, previous + 1);
    assert.equal((await history.definitionAt(applied.hash)).nodes[0].data.color, 'blue');
    assert.equal(later.worldRevision, previous + 2);
    assert.equal((await history.definitionAt(later.hash)).nodes[0].data.color, 'red');
    await command.undo();
    await command.redo();
    const [redo, undo] = await history.listCommits(id);
    assert.equal(undo.message, 'Undid instance overrides');
    assert.equal(redo.message, 'Reapplied instance overrides');
    assert.equal((await history.definitionAt(redo.hash)).nodes[0].data.color, 'blue');
});

test('a replacement and a revision during its write retain separate Prefab commits', async () => {
    const { harness, manager, history } = await createManager();
    const { id } = await manager.createFromEntity(sourceEntity());
    await promoteToGraph(manager, id, 'Restored');
    const target = history.getRefs(id).head;
    await promoteToGraph(manager, id, 'Before revert');
    const storage = harness.modules.get('core.storage').api;
    const save = storage.saveFile;
    let edit;
    storage.saveFile = async (name, value) => {
        if (name.startsWith('object_templates_') && !edit) {
            edit = promoteToGraph(manager, id, 'Later');
        }
        return save(name, value);
    };
    assert.equal(await history.revert(id, target), true);
    await edit;
    const [later, replacement] = await history.listCommits(id);
    assert.match(replacement.message, /^Reverted to/);
    assert.equal((await history.definitionAt(replacement.hash)).nodes[0].data.name, 'Restored');
    assert.equal(later.worldRevision, replacement.worldRevision + 1);
    assert.equal((await history.definitionAt(later.hash)).nodes[0].data.name, 'Later');
});

test('a rename queued during a failed replacement applies to the original Prefab', async () => {
    const { harness, manager, history } = await createManager();
    const { id } = await manager.createFromEntity(sourceEntity());
    await promoteToGraph(manager, id, 'Earlier');
    const target = history.getRefs(id).head;
    await promoteToGraph(manager, id, 'Current');
    const storage = harness.modules.get('core.storage').api;
    const save = storage.saveFile;
    let rename;
    storage.saveFile = async (name, value) => {
        if (name.startsWith('object_templates_') && !rename) {
            rename = manager.rename(id, 'New title');
            return false;
        }
        return save(name, value);
    };
    await assert.rejects(history.revert(id, target), /rejected/);
    assert.equal(await rename, true);
    const reloaded = await createManager(harness);
    for (const definition of [manager.get(id), reloaded.manager.get(id),
        await history.definitionAt(history.getRefs(id).head)]) {
        assert.equal(definition.name, 'New title');
        assert.equal(definition.nodes[0].data.name, 'Current');
    }
});

test('linked Prefab comparisons require readable snapshots at both revisions', async () => {
    const { harness, history, manager } = await createManager();
    const { id } = await manager.createFromEntity(sourceEntity());
    await promoteToGraph(manager, id, 'Before');
    await promoteToGraph(manager, id, 'After');
    const [to, from] = await history.listCommits(id);
    manager.inspectInstance = () => ({
        definitionId: id, instanceRevision: from.worldRevision, definitionRevision: to.worldRevision
    });
    assert.equal((await history.pullDiff('copy')).ok, true);
    for (const version of [from, to]) {
        const tree = await history.store.readTree(version.tree);
        for (const hash of [tree.entities[id], version.tree]) {
            const saved = harness.blobs.get(hash);
            harness.blobs.delete(hash);
            history.store._objectCache.clear();
            assert.equal(await history.diffRevisions(id, from.worldRevision, to.worldRevision), null);
            assert.equal((await history.pullDiff('copy')).ok, false);
            harness.blobs.set(hash, saved);
        }
    }
});

test('Prefab creation preserves revision one when an edit overlaps its first save', async () => {
    const { harness, manager, history } = await createManager();
    const storage = harness.modules.get('core.storage').api;
    const save = storage.saveFile;
    let edit;
    storage.saveFile = async (name, value) => {
        if (name.startsWith('object_templates_') && !edit) {
            edit = promoteToGraph(manager, value.prefabs[0].id, 'Later');
        }
        return save(name, value);
    };
    const live = installWorld(harness);
    const selection = [sourceEntity(), sourceEntity({ id: 'object-2', data: { id: 'object-2', name: 'Shade' } })];
    for (const entity of selection) live.set(entity.id, entity);
    const { id } = await manager.createFromEntity(selection);
    await edit;
    const [later, created] = await history.listCommits(id);
    assert.ok(created, 'expected a separate creation commit');
    assert.equal(created.message, 'Created');
    assert.equal(created.worldRevision, 1);
    assert.equal((await history.definitionAt(created.hash)).nodes[0].data.name, 'Lamp');
    assert.equal(later.worldRevision, 2);
    assert.equal((await history.definitionAt(later.hash)).nodes[0].data.name, 'Later');
});

test('failed history adoption rolls back the library and preserves a retry across reload', async t => {
    const { ObjectTemplatePane } = await import('../src/modules/core/inventory/ObjectTemplatePane.js');
    const publisher = await createManager();
    const { id } = await publisher.manager.createFromEntity(sourceEntity());
    await promoteToGraph(publisher.manager, id, 'Original');
    const { bytes } = await publisher.history.exportRepository(id);
    const desktop = globalThis.gridDesktop;
    t.after(() => {
        if (desktop === undefined) delete globalThis.gridDesktop;
        else globalThis.gridDesktop = desktop;
    });
    globalThis.gridDesktop = { importHistoryRepository: async () => ({ bytes, occupied: [], fetched: [] }) };
    for (const editable of [false, true]) {
        const { harness, history, manager } = await createManager();
        const rejectIndex = () => {
            const index = history.store.index;
            const save = index.save;
            index.save = async () => {
                index.save = save;
                throw new Error('Index unavailable');
            };
        };
        if (editable) {
            const incoming = await history.importFile(new Blob([bytes]));
            rejectIndex();
            await assert.rejects(history.adoptImported(incoming.head, { editable }), /Index unavailable/);
        } else {
            const notices = [];
            harness.modules.set('core.ui', { api: {
                showNotification: message => notices.push(message),
                confirm: async ({ title }) => {
                    if (title.includes('Add this Prefab')) rejectIndex();
                    return true;
                }
            } });
            await new ObjectTemplatePane(harness.grid, manager)._importBackup(true);
            assert.match(notices.at(-1), /Index unavailable/);
        }
        assert.equal(manager.templates.length, 0);
        assert.deepEqual(Object.keys(history.store.refs.layers), []);
        assert.ok(history.listIncoming().length);
        const restored = await createManager(harness);
        assert.equal(restored.manager.templates.length, 0);
        const [{ head, importId }] = restored.history.listIncoming();
        assert.ok(restored.history.collectHashes().has(head));
        const result = await restored.history.adoptImported(head, { editable, importId });
        assert.ok(result.ok);
        const refs = restored.history.getRefs(result.definitionId);
        assert.equal(refs.upstream.commit, head);
        assert.equal(restored.manager.templates.length, 1);
    }
});

test('edits wait for Prefab adoption to commit or finish rolling back', async () => {
    const publisher = await createManager();
    const { id } = await publisher.manager.createFromEntity(sourceEntity());
    await promoteToGraph(publisher.manager, id, 'Published');
    const { bytes } = await publisher.history.exportRepository(id);
    for (const fail of [true, false]) {
        const { harness, history, manager } = await createManager();
        const incoming = await history.importFile(new Blob([bytes]));
        const index = history.store.index;
        const save = index.save.bind(index);
        let rename;
        let observed;
        index.save = async (...args) => {
            index.save = save;
            rename = manager.rename(id, 'Later');
            await Promise.resolve();
            observed = manager.get(id).name;
            if (fail) throw new Error('Index unavailable');
            return save(...args);
        };
        const adoption = history.adoptImported(incoming.head);
        if (fail) await assert.rejects(adoption, /Index unavailable/);
        else assert.ok((await adoption).ok);
        assert.notEqual(observed, 'Later');
        assert.equal(await rename, !fail);
        const restored = await createManager(harness);
        assert.equal(restored.manager.get(id)?.name, fail ? undefined : 'Later');
    }
});

test('SVN Prefab pulls preserve linked IDs, local authority and unsigned ancestry across reload', async t => {
    const { ObjectTemplatePane } = await import('../src/modules/core/inventory/ObjectTemplatePane.js');
    const { harness, manager, history } = await createManager();
    const file = (name, value) => ({ name, bytes: new TextEncoder().encode(JSON.stringify(value)) });
    const version = (revision, name) => ({
        revision, date: '2026-01-01T00:00:00Z', path: '/lamp', copies: [], properties: [],
        message: name, author: 'SVN account',
        files: [
            file('grid.json', { format: 'grid-history', version: 1, kind: 'prefab' }),
            file('prefab.json', { components: [] }),
            file('objects/one.json', prefabHistoryRecord(definitionWithNodes([node('root', { name })],
                { revision, authorPublicKey: OTHER_KEY })))
        ]
    });
    const input = { uuid: 'ee799ce7-f4e0-4882-b25a-66a207f25684', path: '/lamp', peg: 1,
        snapshot: false, versions: [version(1, 'Initial')] };
    const desktop = globalThis.gridDesktop;
    t.after(() => {
        if (desktop === undefined) delete globalThis.gridDesktop;
        else globalThis.gridDesktop = desktop;
    });
    const notices = [];
    const live = installWorld(harness);
    const approvals = [];
    let approve = false;
    harness.modules.set('core.ui', { api: {
        ...harness.modules.get('core.ui').api,
        showNotification: message => notices.push(message),
        confirm: async options => {
            if (options.pickOne) return ['remote'];
            if (options.textLabel) return 'https://example.org/lamp';
            if (options.title.includes('for review')) return true;
            approvals.push(options);
            return approve;
        }
    } });
    globalThis.gridDesktop = { readSvnHistory: async () => input };
    const pane = new ObjectTemplatePane(harness.grid, manager);
    await pane._importBackup('svn');
    assert.equal(manager.templates.length, 0);
    assert.equal(history.listIncoming().length, 0);
    approve = true;
    await pane._importBackup('svn');
    const id = 'prefab-1';
    assert.equal(manager.get(id)?.authorPublicKey, OWNER_KEY, notices.join(' '));
    const first = history.getRefs(id).head;
    assert.equal((await history.readCommit(first)).authorPublicKey, null);
    const instance = await manager.instantiateLinked(id, { x: 0, y: 0, z: 0 });
    assert.ok(live.has(instance.id));
    input.peg = 2;
    input.versions.push(version(2, 'Updated'));
    await pane._importBackup('svn');
    assert.equal(manager.get(id).nodes[0].data.name, 'Updated', notices.join(' '));
    assert.equal(live.get(instance.id).data.name, 'Updated');
    const head = history.getRefs(id).head;
    const commit = await history.readCommit(head);
    assert.equal(commit.parents[0], first);
    assert.equal((await history.readCommit(commit.parents[1])).source.revision, 2);
    await pane._importBackup('svn');
    assert.equal(history.getRefs(id).head, head);
    const restored = await createManager(harness);
    assert.equal(restored.manager.get(id).nodes[0].data.name, 'Updated');
    assert.equal(restored.history.getRefs(id).head, head);
    assert.equal(restored.history.listIncoming().length, 0);
    assert.equal(approvals.length, 3);
    assert.match(approvals.at(-1).message, /changed · Updated/);
});
