// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorldCapability } from '../src/core/sandbox/WorldCapability.js';

function fixture() {
    const abort = new AbortController();
    let current = true;
    let activeLayer = 0;
    let activeSpaceId = 'space-0';
    let owner = 'owner-key';
    let allowed = true;
    let revision = 0;
    const history = [];
    const calls = [];
    const events = [];
    const hostListeners = new Map();
    const records = new Map();
    const summaries = new Map();
    const components = new Map();
    const snapshot = (id, overrides = {}) => ({
        id, type: 'core:cube', name: 'Cube', owner, position: { x: 1, y: 2, z: 3 },
        rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 },
        appearance: { color: '#ff0000', opacity: 1, wireframe: false }, motion: { rotate: false },
        visible: true, canModify: true, canDelete: true, components: components.get(id) || [], ...overrides
    });
    const add = (id, overrides = {}) => {
        const summary = snapshot(id, overrides); summaries.set(id, summary);
        records.set(id, { id, type: summary.type, data: { owner: summary.owner, mutationAccess: { mode: 'owner' } } });
        return summary;
    };
    add('one');
    const modules = new Map([
        ['core.users', { getCurrentUser: () => ({ publicKey: owner }) }],
        ['core.spaces', { getActiveLayer: () => activeLayer, getLayers: () => new Map([[activeLayer, activeSpaceId]]), getContext: () => ({ type: 'personal', owner, targetLayer: activeLayer }) }],
        ['core.permissions', { can: (action, options) => { calls.push([action, options]); return allowed; } }],
        ['core.entities', { get: id => records.get(id) }],
        ['core.ui', {
            inspectActiveWorld(args) {
                let all = [...summaries.values()];
                if (args.entityId) all = all.filter(summary => summary.id === args.entityId);
                if (args.after) all = all.filter(summary => summary.id > args.after);
                return { context: { password: 'not public' }, entities: all.slice(0, args.limit), total: summaries.size, matchedTotal: all.length,
                    truncated: all.length > args.limit, nextCursor: all.length > args.limit ? all[args.limit - 1].id : null };
            },
            async spawnEntityFromData(type, data, label, options) {
                calls.push(['spawn', type, data, label, options]);
                if (options.isCurrent() === false || options.signal.aborted) return null;
                const summary = add(`new-${records.size}`, { type, ...data });
                history.push({ label });
                return { id: summary.id, data: { secret: 'do not expose' } };
            },
            transformEntity(id, patch, label) { calls.push(['transform', id, patch, label]); for (const [key, value] of Object.entries(patch)) Object.assign(summaries.get(id)[key], value); history.push({ label }); return summaries.get(id); },
            setEntityPresentation(id, patch) { calls.push(['presentation', id, patch]); Object.assign(summaries.get(id).appearance, patch); history.push({ label: 'presentation' }); return summaries.get(id); },
            renameEntity(id, name, label) { summaries.get(id).name = name; history.push({ label }); return summaries.get(id); },
            removeEntity(id, label) { summaries.delete(id); records.delete(id); history.push({ label }); return true; },
            registerUndo(entry) { history.push(entry); }
        }],
        ['core.components', {
            getComponentsWithRevision(target) { return { components: structuredClone(components.get(target.id) || []), revision: String(revision) }; },
            getComponentRevision() { return String(revision); },
            async applyComponentTransaction(target, commands, options) {
                calls.push(['transaction', target, commands, options]);
                assert.equal(options.expectedRevision, String(revision));
                if (options.signal?.aborted || options.isCurrent?.() === false) throw new Error('Transaction cancelled');
                let list = structuredClone(components.get(target.id) || []);
                for (const command of commands) {
                    if (command.op === 'add') list.push({ id: command.id, type: command.type, properties: command.properties, enabled: command.enabled });
                    if (command.op === 'remove') list = list.filter(c => c.id !== command.componentId);
                    if (command.op === 'set-properties') Object.assign(list.find(c => c.id === command.componentId).properties, command.updates);
                    if (command.op === 'enable') list.find(c => c.id === command.componentId).enabled = command.enabled;
                }
                components.set(target.id, list); summaries.get(target.id).components = list; revision++;
                return { components: structuredClone(list), revision: String(revision) };
            },
            async restoreComponentsSnapshot(target, list, options) {
                assert.equal(options.expectedRevision, String(revision));
                if (options.isCurrent?.() === false) throw new Error('History cancelled');
                components.set(target.id, structuredClone(list)); summaries.get(target.id).components = components.get(target.id); revision++; return true;
            }
        }]
    ]);
    const grid = { modules: { get: id => modules.has(id) ? { api: modules.get(id) } : null } };
    const ctx = { signal: abort.signal,
        on(name, handler) { if (!hostListeners.has(name)) hostListeners.set(name, new Set()); hostListeners.get(name).add(handler); },
        off(name, handler) { hostListeners.get(name)?.delete(handler); }
    };
    const capability = createWorldCapability({ grid, ctx, moduleId: 'ext.test', isCurrent: () => current, emit: (...args) => events.push(args) });
    const run = (op, args = {}) => capability.operations[`world.${op}`].run(args);
    return { capability, run, abort, history, calls, events, modules, records, summaries, components, add, hostListeners,
        emitHost(name, value) { for (const handler of hostListeners.get(name) || []) handler(value); },
        setCurrent(value) { current = value; }, setLayer(value) { activeLayer = value; activeSpaceId = `space-${value}`; },
        setSpace(value) { activeSpaceId = value; }, setOwner(value) { owner = value; }, setAllowed(value) { allowed = value; } };
}

test('world snapshots contain bounded public data, without entity/profile/component objects', () => {
    const f = fixture();
    const raw = f.summaries.get('one');
    Object.assign(raw, { data: { password: 'secret' }, secret: 'secret', name: 'x'.repeat(500), interaction: { callback() {} }, components: [
        { id: 'safe', type: 'light', properties: { color: '#ffffff', intensity: 4, secret: 'hidden', source: 'script' } },
        { id: 'unsafe', type: 'creator-script', properties: { source: 'hidden' } },
        { id: 'prototype', type: '__proto__', properties: {} }
    ] });
    const result = f.run('list');
    assert.equal(result.entities[0].name.length, 120);
    assert.deepEqual(result.entities[0].components, [{ id: 'safe', type: 'light', enabled: true, properties: { color: '#ffffff', intensity: 4 } }]);
    assert.equal(result.entities[0].owned, true);
    assert.equal(JSON.stringify(result).includes('secret'), false);
    assert.equal(JSON.stringify(result).includes('owner-key'), false);
    result.entities[0].position.x = 99;
    assert.equal(raw.position.x, 1);
});

test('world inspection caps pages at 25 and rejects unknown or malformed filters', () => {
    const f = fixture(); for (let i = 0; i < 30; i++) f.add(`extra-${i}`);
    assert.equal(f.run('list').entities.length, 25);
    assert.equal(f.run('list', { limit: 1 }).entities.length, 1);
    for (const args of [{ limit: 26 }, { limit: 0 }, { limit: 1.2 }, { query: 2 }, { after: '' }, { query: 'x'.repeat(121) }, { owner: 'other' }, []]) {
        assert.throws(() => f.run('list', args));
    }
});

test('exact world records refuse non-enumerable keys, symbols and accessors without evaluating them', () => {
    const f = fixture();
    let getterCalls = 0;
    const accessor = Object.defineProperty({}, 'query', { enumerable: true, get() { getterCalls++; return ''; } });
    const hidden = Object.defineProperty({}, 'owner', { enumerable: false, value: 'secret' });
    for (const args of [accessor, hidden, { [Symbol('hidden')]: true }, Object.create({ query: 'inherited' })]) assert.throws(() => f.run('list', args), /arguments/);
    assert.equal(getterCalls, 0);
});

test('every world operation is explicitly assigned a broker permission', () => {
    const { capability } = fixture();
    assert.equal(capability.operations['world.list'].permission, 'world.read');
    assert.equal(capability.operations['world.components'].permission, 'world.read');
    for (const [name, operation] of Object.entries(capability.operations)) if (!['world.list', 'world.components'].includes(name)) assert.equal(operation.permission, 'world.edit');
});

test('world reads and writes fail closed on missing or revoked layer permission', async () => {
    const f = fixture(); f.setAllowed(false);
    assert.throws(() => f.run('list'), /permission/);
    assert.throws(() => f.run('transform', { entityId: 'one', transform: { position: { x: 5 } } }), /permission/);
    await assert.rejects(f.run('create', { type: 'core:cube', position: { x: 0, y: 0, z: 0 } }), /permission/);
    assert.equal(f.history.length, 0);
    f.modules.delete('core.permissions');
    assert.throws(() => f.run('list'), /permission/);
});

test('world edits require current-user ownership, active membership, safe types and mutationAccess', () => {
    for (const overrides of [{ owner: 'other' }, { type: 'core:file' }, { canModify: false }]) {
        const f = fixture(); f.add('target', overrides);
        assert.throws(() => f.run('rename', { entityId: 'target', name: 'no' }), /owned, editable/);
        assert.equal(f.history.length, 0);
    }
    const f = fixture(); f.records.get('one').data.owner = 'different';
    assert.throws(() => f.run('rename', { entityId: 'one', name: 'no' }), /permission/);
    f.records.get('one').data.owner = 'owner-key';
    f.modules.set('core.permissions', { can: action => action !== 'entity:modify' });
    assert.throws(() => f.run('rename', { entityId: 'one', name: 'no' }), /permission/);
    f.modules.set('core.permissions', { can: (action, options) => { f.calls.push([action, options]); return true; } });
    f.run('rename', { entityId: 'one', name: 'yes' });
    const permission = f.calls.find(call => call[0] === 'entity:modify');
    assert.deepEqual(permission[1], { layerId: 0, targetOwnerId: 'owner-key', targetAccess: { mode: 'owner' } });
    f.summaries.delete('one');
    assert.throws(() => f.run('rename', { entityId: 'one', name: 'no' }), /owned, editable/);
});

test('creation routes through ordinary world placement and never exposes the returned entity', async () => {
    const f = fixture();
    const result = await f.run('create', { type: 'core:sphere', position: { x: 1, y: 2, z: 3 }, color: '#abcdef', name: 'Orb' });
    assert.equal(result.type, 'core:sphere'); assert.equal(result.name, 'Orb'); assert.equal(result.data, undefined);
    const spawn = f.calls.find(call => call[0] === 'spawn');
    assert.equal(spawn[3], 'ext.test create'); assert.equal(spawn[4].isCurrent(), true);
    assert.equal(spawn[2].owner, undefined); assert.equal(spawn[2].components, undefined);
    assert.deepEqual(f.events, [['world.changed', { kind: 'create', entityId: result.id }]]);
    assert.equal(f.history.length, 1);
});

test('an empty personal layer with a null space ID remains usable while a missing layer fails closed', async () => {
    const f = fixture();
    f.setSpace(null); f.summaries.clear(); f.records.clear();
    assert.deepEqual(f.run('list').entities, []);
    const result = await f.run('create', { type: 'core:cube', position: { x: 0, y: 0, z: 0 } });
    assert.equal(result.type, 'core:cube');
    f.modules.get('core.spaces').getLayers = () => new Map();
    assert.throws(() => f.run('list'), /identity unavailable/);
});

test('creation rejects executable types, assets, caller IDs, owners, unbounded geometry and malformed values', async () => {
    const f = fixture(); const base = { type: 'core:cube', position: { x: 0, y: 0, z: 0 } };
    for (const patch of [{ type: 'ext:custom' }, { type: 'core:file' }, { id: 'chosen' }, { owner: 'other' }, { url: 'https://example.com' },
        { components: [] }, { source: 'script' }, { position: { x: 0, y: 0, z: 0, w: 1 } }, { position: { x: Infinity, y: 0, z: 0 } },
        { scale: { x: 0, y: 1, z: 1 } }, { scale: { x: 100, y: 1, z: 1 } }, { color: 'red' }, { opacity: 2 }, { wireframe: 1 }]) {
        await assert.rejects(f.run('create', { ...base, ...patch }));
    }
    assert.equal(f.history.length, 0);
});

test('creation reserves its quota before asynchronous placement starts', async () => {
    const f = fixture();
    let resolve;
    const pending = new Promise(done => { resolve = done; });
    f.modules.get('core.ui').spawnEntityFromData = async () => { await pending; return null; };
    const create = () => f.run('create', { type: 'core:cube', position: { x: 0, y: 0, z: 0 } });
    const requests = Array.from({ length: 64 }, () => create().catch(error => error));
    await assert.rejects(create(), /quota/);
    resolve(); await Promise.all(requests);
    await assert.rejects(create(), /cancelled/);
});

test('asynchronous placement receives cancellation across world changes and dependency replacement', async () => {
    for (const revoke of [f => f.setLayer(1), f => f.setCurrent(false), f => f.setAllowed(false), f => f.capability.dispose(), f => f.modules.set('core.ui', { inspectActiveWorld() {} })]) {
        const f = fixture(); const api = f.modules.get('core.ui');
        api.spawnEntityFromData = async (type, data, label, options) => { revoke(f); assert.equal(options.isCurrent(), false); return null; };
        await assert.rejects(f.run('create', { type: 'core:cube', position: { x: 0, y: 0, z: 0 } }), /cancelled/);
        assert.equal(f.events.length, 0);
    }
});

test('pending placement loses authority after a same-layer world switch, including a return to the first world', async () => {
    for (const roundTrip of [false, true]) {
        const f = fixture(); const api = f.modules.get('core.ui');
        let entered, resume;
        const started = new Promise(resolve => { entered = resolve; });
        const paused = new Promise(resolve => { resume = resolve; });
        api.spawnEntityFromData = async (type, data, label, options) => {
            entered(); await paused;
            assert.equal(options.isCurrent(), false);
            return null;
        };
        const creation = f.run('create', { type: 'core:cube', position: { x: 0, y: 0, z: 0 } });
        await started;
        f.setSpace('space-b'); f.emitHost('space:loaded', { id: 'space-b', layer: 0 });
        if (roundTrip) { f.setSpace('space-0'); f.emitHost('space:loaded', { id: 'space-0', layer: 0 }); }
        resume();
        await assert.rejects(creation, /cancelled/);
        assert.equal(f.history.length, 0);
        assert.equal(f.events.length, 0);
    }
});

test('transform, presentation, rename and remove route through the undo/persistence aware UI', () => {
    const f = fixture();
    assert.equal(f.run('transform', { entityId: 'one', transform: { position: { x: 5 }, scale: { y: 2 } } }).position.x, 5);
    assert.equal(f.run('presentation', { entityId: 'one', properties: { color: '#00ff00', bob: true } }).appearance.color, '#00ff00');
    assert.equal(f.run('rename', { entityId: 'one', name: 'Changed' }).name, 'Changed');
    assert.equal(f.run('remove', { entityId: 'one' }), null);
    assert.equal(f.history.length, 4); assert.equal(f.events.length, 4);
});

test('transform and presentation reject arbitrary methods, shader source and invalid ranges', () => {
    const f = fixture();
    for (const transform of [{}, { matrix: [] }, { position: {} }, { position: { x: NaN } }, { scale: { x: -1 } }, { rotation: { x: 1001 } }, { position: { x: 10001 } }]) {
        assert.throws(() => f.run('transform', { entityId: 'one', transform }));
    }
    for (const props of [{}, { visible: false }, { source: 'script' }, { shader: 'code' }, { rotationSpeed: 361 }, { color: '#fff' }, { opacity: -1 }, { bob: 1 }]) {
        assert.throws(() => f.run('presentation', { entityId: 'one', properties: props }));
    }
    assert.equal(f.history.length, 0);
});

test('deletion requires its own canDelete permission and refuses unknown input', () => {
    const f = fixture(); f.summaries.get('one').canDelete = false;
    assert.throws(() => f.run('remove', { entityId: 'one' }), /owned, editable/);
    assert.throws(() => f.run('remove', { entityId: 'one', force: true }), /arguments/);
    assert.equal(f.history.length, 0);
});

test('component rendering uses bounded authored transactions with revision, cancellation and undo', async () => {
    const f = fixture();
    const result = await f.run('configureComponent', { entityId: 'one', type: 'material-surface', properties: { tint: '#abcdef', mode: 'surface-shader', shaderPreset: 'stone', shaderRelief: 0.5 } });
    assert.equal(result.type, 'material-surface'); assert.equal(result.properties.overrideBaseColor, true);
    const call = f.calls.find(entry => entry[0] === 'transaction');
    assert.equal(call[3].expectedRevision, '0'); assert.equal(call[3].isCurrent(), true); assert.equal(call[3].signal.aborted, false);
    const undo = f.history.at(-1);
    await undo.undo(); assert.deepEqual(f.components.get('one'), []);
    await undo.redo(); assert.equal(f.components.get('one').length, 1);
    assert.deepEqual(f.run('components', { entityId: 'one' }), [result]);
});

test('component update, disable and removal preserve one history entry each', async () => {
    const f = fixture();
    const light = await f.run('configureComponent', { entityId: 'one', type: 'light', properties: { intensity: 2, lightType: 'point' } });
    const changed = await f.run('configureComponent', { entityId: 'one', type: 'light', componentId: light.id, properties: {}, enabled: false });
    assert.equal(changed.enabled, false);
    assert.equal(await f.run('removeComponent', { entityId: 'one', componentId: light.id }), null);
    assert.equal(f.components.get('one').length, 0); assert.equal(f.history.length, 3);
    await f.history.at(-1).undo(); assert.equal(f.components.get('one')[0].enabled, false);
});

test('components refuse scripts, custom shaders, URLs, unsafe types, mismatched IDs and unknown keys', async () => {
    const f = fixture();
    for (const patch of [{ type: 'creator-script', properties: {} }, { type: '__proto__', properties: {} }, { properties: { source: 'script' } },
        { properties: { shaderPreset: 'custom' } }, { properties: { texture: 'https://example.com' } }, { properties: { opacity: Infinity } },
        { properties: { tint: 'red' } }, { properties: { roughness: 2 } }, { extra: true }, { enabled: 'true' }, { componentId: 'missing' }]) {
        await assert.rejects(f.run('configureComponent', { entityId: 'one', type: 'material-surface', properties: { roughness: 0.5 }, ...patch }));
    }
    const light = await f.run('configureComponent', { entityId: 'one', type: 'light', properties: { intensity: 2 } });
    await assert.rejects(f.run('configureComponent', { entityId: 'one', type: 'material-surface', componentId: light.id, properties: { roughness: 0.5 } }), /missing/);
    f.components.set('one', [{ id: 'script', type: 'creator-script', properties: { source: 'no' } }]);
    await assert.rejects(f.run('removeComponent', { entityId: 'one', componentId: 'script' }), /Unsupported/);
});

test('component transaction rechecks real permissions and lifecycle while awaiting commit', async () => {
    for (const revoke of [f => f.setAllowed(false), f => f.setCurrent(false), f => f.setLayer(1), f => f.capability.dispose(), f => f.modules.delete('core.components')]) {
        const f = fixture(); const api = f.modules.get('core.components');
        api.applyComponentTransaction = async (target, commands, options) => { revoke(f); assert.equal(options.isCurrent(), false); throw new Error('Transaction cancelled'); };
        await assert.rejects(f.run('configureComponent', { entityId: 'one', type: 'light', properties: { intensity: 2 } }), /cancelled/);
        assert.equal(f.history.length, 0); assert.equal(f.events.length, 0);
    }
});

test('pending component edits lose authority after a same-layer world switch, including a return to the first world', async () => {
    for (const roundTrip of [false, true]) {
        const f = fixture(); const api = f.modules.get('core.components');
        let entered, resume;
        const started = new Promise(resolve => { entered = resolve; });
        const paused = new Promise(resolve => { resume = resolve; });
        api.applyComponentTransaction = async (target, commands, options) => {
            entered(); await paused;
            assert.equal(options.isCurrent(), false);
            throw new Error('Transaction cancelled');
        };
        const edit = f.run('configureComponent', { entityId: 'one', type: 'light', properties: { intensity: 2 } });
        await started;
        f.setSpace('space-b'); f.emitHost('space:loaded', { id: 'space-b', layer: 0 });
        if (roundTrip) { f.setSpace('space-0'); f.emitHost('space:loaded', { id: 'space-0', layer: 0 }); }
        resume();
        await assert.rejects(edit, /cancelled/);
        assert.equal(f.history.length, 0);
        assert.equal(f.events.length, 0);
    }
});

test('component undo after teardown is limited to its original world despite matching entity IDs', async () => {
    const f = fixture();
    await f.run('configureComponent', { entityId: 'one', type: 'light', properties: { intensity: 2 } });
    const history = f.history.at(-1); f.capability.dispose();
    await history.undo(); await history.redo();
    f.setSpace('space-b');
    await assert.rejects(history.undo(), /permission/);
    assert.equal(f.components.get('one').length, 1);
    f.setSpace('space-0');
    await history.undo();
    assert.deepEqual(f.components.get('one'), []);
});

test('component history remains usable after sandbox teardown but refuses other owners and revoked permissions', async () => {
    const f = fixture();
    await f.run('configureComponent', { entityId: 'one', type: 'light', properties: { intensity: 2 } });
    const history = f.history.at(-1); f.capability.dispose();
    await history.undo(); await history.redo();
    f.setOwner('different'); await assert.rejects(history.undo(), /permission/);
    f.setOwner('owner-key'); f.summaries.get('one').canModify = false;
    await assert.rejects(history.undo(), /permission/);
    f.summaries.get('one').canModify = true; f.modules.delete('core.permissions');
    await assert.rejects(history.undo(), /permission/);
});

test('editing existing materials cannot activate custom shader source or asset references', async () => {
    for (const properties of [{ shaderFragmentBody: 'outgoingLight *= 2.0;' }, { albedoMap: { hash: 'asset' } }]) {
        const f = fixture();
        f.components.set('one', [{ id: 'material', type: 'material-surface', properties }]);
        await assert.rejects(f.run('configureComponent', { entityId: 'one', type: 'material-surface', componentId: 'material', properties: { mode: 'surface-shader' }, enabled: true }), /custom source or asset/);
        assert.equal(f.history.length, 0);
    }
});

test('component graph quotas reject excessive existing attachments without mutation', async () => {
    const f = fixture();
    f.components.set('one', Array.from({ length: 17 }, (_, index) => ({ id: String(index), type: 'light', properties: {} })));
    await assert.rejects(f.run('configureComponent', { entityId: 'one', type: 'light', properties: { intensity: 1 } }), /limits/);
    assert.equal(f.history.length, 0);
});

test('lifecycle disposal, abort and profile switches revoke every operation and do not erase authored objects', async () => {
    for (const revoke of [f => f.capability.dispose(), f => f.abort.abort(), f => f.setOwner('different'), f => f.setCurrent(false)]) {
        const f = fixture(); revoke(f);
        for (const [op, args] of [ ['list', {}], ['components', { entityId: 'one' }], ['rename', { entityId: 'one', name: 'bad' }]]) assert.throws(() => f.run(op, args), /revoked/);
        await assert.rejects(f.run('create', { type: 'core:cube', position: { x: 0, y: 0, z: 0 } }), /revoked/);
        assert.equal(f.records.has('one'), true); assert.equal(f.history.length, 0);
        f.capability.dispose();
    }
});

test('dependencies resolve live and stale facades do not survive replacement', () => {
    const f = fixture();
    f.modules.set('core.ui', { inspectActiveWorld: () => ({ entities: [], total: 0 }) });
    assert.equal(f.run('list').entities.length, 0);
    assert.throws(() => f.run('rename', { entityId: 'one', name: 'no' }), /owned, editable/);
    f.modules.delete('core.ui'); assert.throws(() => f.run('list'), /unavailable/);
});

test('external world notifications expose only visible active ids on the last explicitly read page', () => {
    const f = fixture(); f.add('two');
    f.run('list', { entityId: 'one', limit: 1 });
    f.emitHost('entity:changed', { id: 'two', entity: { secret: 'hidden' } });
    assert.deepEqual(f.events, []);
    f.emitHost('entity:changed', { id: 'one', entity: { secret: 'hidden' } });
    f.emitHost('entity:spawned', { entity: { id: 'one', data: { secret: 'hidden' } } });
    assert.deepEqual(f.events, [
        ['world.changed', { kind: 'changed', entityId: 'one' }],
        ['world.changed', { kind: 'spawned', entityId: 'one' }]
    ]);
    f.run('list', { entityId: 'two', limit: 1 });
    f.emitHost('entity:changed', { id: 'one' }); assert.equal(f.events.length, 2);
    f.emitHost('entity:changed', { id: 'two' }); assert.equal(f.events.length, 3);
    f.emitHost('entity:removed', { id: 'two' }); assert.equal(f.events.length, 3);
});

test('external notifications stop for hidden targets, revoked permissions, changed worlds and teardown', () => {
    for (const revoke of [f => { f.summaries.get('one').visible = false; }, f => f.setAllowed(false), f => f.setCurrent(false), f => f.setLayer(1), f => f.setSpace('space-b'), f => { f.setSpace('space-b'); f.emitHost('space:loaded', { id: 'space-b', layer: 0 }); f.setSpace('space-0'); f.emitHost('space:loaded', { id: 'space-0', layer: 0 }); }, f => f.capability.dispose(), f => f.abort.abort()]) {
        const f = fixture(); f.run('list', { entityId: 'one' }); revoke(f);
        f.emitHost('entity:changed', { id: 'one' }); assert.equal(f.events.length, 0);
    }
    const f = fixture(); f.capability.dispose();
    assert.equal([...f.hostListeners.values()].reduce((count, listeners) => count + listeners.size, 0), 0);
});
