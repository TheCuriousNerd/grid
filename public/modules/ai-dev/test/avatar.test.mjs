// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import aiDev, {
    MAX_AVATAR_BYTES, normalizeAiDevAvatar, validateAiDevAvatarFile,
    createAiDevAvatarModelProperties
} from '../index.js';
import { GRID_SPACE_DYNAMIC_TOOLS, GRID_TOOLSET_VERSION, spaceToolIsReadOnly, spaceToolEditCost } from '../server/CodexAppServerAdapter.js';

const avatar = { hash: 'a'.repeat(64), name: 'example-avatar.vrm', size: 128, mimeType: 'model/gltf-binary' };
function fileFor(document, name = 'avatar.vrm') {
    const json = new TextEncoder().encode(JSON.stringify(document));
    const size = Math.ceil(json.length / 4) * 4;
    const bytes = new Uint8Array(20 + size).fill(32);
    const header = new DataView(bytes.buffer);
    [0x46546c67, 2, bytes.length, size, 0x4e4f534a].forEach((value, i) => header.setUint32(i * 4, value, true));
    bytes.set(json, 20);
    return new File([bytes], name);
}
const documentFor = (version = 'VRMC_vrm') => ({ extensions: { [version]: { humanoid: {} } } });

test('avatar validation accepts both VRM generations and rejects non-VRM or external resources', async () => {
    for (const version of ['VRMC_vrm', 'VRM']) assert.equal(await validateAiDevAvatarFile(fileFor(documentFor(version))), true);
    await assert.rejects(validateAiDevAvatarFile(fileFor({})), /humanoid/);
    await assert.rejects(validateAiDevAvatarFile(fileFor(documentFor(), 'avatar.glb')), /\.vrm/);
    await assert.rejects(validateAiDevAvatarFile(new File(['bad'], 'broken.vrm')), /64 MiB/);
    await assert.rejects(validateAiDevAvatarFile({ name: 'huge.vrm', size: MAX_AVATAR_BYTES + 1 }), /64 MiB/);
    for (const key of ['buffers', 'images']) {
        await assert.rejects(validateAiDevAvatarFile(fileFor({ ...documentFor(), [key]: [{ uri: 'https://example.test/private' }] })), /embedded textures/);
    }
});

test('saved avatar metadata is bounded and strips extra state', () => {
    assert.deepEqual(normalizeAiDevAvatar({ ...avatar, path: '/private/file', unknown: 1 }), avatar);
    for (const value of [null, {}, { ...avatar, hash: 'bad' }, { ...avatar, size: -1 }, { ...avatar, size: MAX_AVATAR_BYTES + 1 }]) {
        assert.equal(normalizeAiDevAvatar(value), null);
    }
});

test('existing avatars acquire fast picking and idle without replacing their model', async () => {
    const { instance, entity, transactions } = harness();
    const originalModel = { id: 'ai-dev-avatar-dev', type: 'model', enabled: true,
        properties: { asset: avatar, fitSize: 3 } };
    entity.data.components.push(originalModel);
    instance.avatar = avatar;
    await instance._restoreAvatar(entity);
    const model = entity.data.components.find(c => c.type === 'model');
    assert.equal(model, originalModel);
    assert.equal(model.properties.fitSize, 3);
    assert.equal(model.properties.picking, 'bounds');
    assert.ok(entity.data.components.some(c => c.type === 'model-animation'));
    assert.equal(transactions.at(-1).operations.some(op => op.op === 'remove'), false);
});

test('wave returns to the current working state and cannot resume an unloaded instance', async () => {
    const { instance, runtime, actions: calls } = await emoteToolHarness();
    await instance._waveAvatar();
    assert.equal(calls[0][2].clip, 'Grid Avatar / Wave');
    instance.busy = true;
    runtime.playbackState = 'finished'; instance._updateAvatarEmote();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls[1][2].clip, 'Grid Avatar / Thinking');
    await instance._waveAvatar();
    instance.disposed = true;
    runtime.playbackState = 'finished'; instance._updateAvatarEmote();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 3);
});

test('animation preview discovers authored clips, restarts, survives busy changes, and returns to automatic', async () => {
    const { instance, entity, modules } = harness();
    await instance._selectAvatar(avatar);
    const api = modules.get('core.components').api;
    api.getComponentRuntimeState = () => ({ clips: ['Grid Avatar / Idle', 'Grid Avatar / Thinking', 'Dance'] });
    const calls = [];
    api.invokeComponentAction = (...args) => { calls.push(args); return true; };
    await instance._previewAvatar('Dance');
    assert.deepEqual(calls[0], ['ai-dev-avatar-motion-dev', 'restart', { clip: 'Dance' }]);
    instance._setEmbodimentBusy(true);
    assert.equal(instance.avatarPreviewClip, 'Dance');
    assert.equal(entity.data.components.find(c => c.type === 'model-animation').properties.clip, 'Grid Avatar / Idle',
        'a preview must not become persisted authored configuration');
    await instance._previewAvatar(null);
    assert.equal(calls.at(-1)[2].clip, 'Grid Avatar / Thinking');
    assert.equal(instance.avatarPreviewClip, null);
    assert.equal(entity.data.components.find(c => c.type === 'model-animation').properties.clip, 'Grid Avatar / Thinking');
    await assert.rejects(instance._previewAvatar('Missing'), /not available/);
    instance.avatarWalk = {};
    api.getComponentRuntimeState = () => ({ clips: ['Grid Avatar / Idle', 'Grid Avatar / Walk', 'Dance'] });
    await instance._previewAvatar(null);
    assert.equal(calls.at(-1)[2].clip, 'Grid Avatar / Walk', 'Automatic resumes the current walk after previewing an animation');
});

test('a rejected or stale preview never reports itself as active', async () => {
    const { instance, modules } = harness();
    instance.avatar = avatar;
    const api = modules.get('core.components').api;
    api.getComponentRuntimeState = () => ({ clips: ['Dance'] });
    api.invokeComponentAction = () => false;
    await assert.rejects(instance._previewAvatar('Dance'), /could not start/);
    assert.ok(!instance.avatarPreviewClip);
    let finish;
    api.invokeComponentAction = () => new Promise(resolve => { finish = resolve; });
    const pending = instance._previewAvatar('Dance');
    instance.disposed = true;
    finish(true);
    await pending;
    assert.ok(!instance.avatarPreviewClip);
});

test('the AI avatar shares imported library names and plays each format through its model component', async () => {
    for (const format of ['fbx', 'bvh', 'vrma']) {
        const { instance, entity, modules } = harness();
        await instance._selectAvatar(avatar);
        const entry = { id: 'custom-1234', label: `My ${format} animation`, hash: 'b'.repeat(64), format };
        const asset = { hash: entry.hash, name: `${entry.label}.${format}`, size: 200 };
        modules.set('core.presence', { api: { listEmotes: () => [entry], getEmoteAsset: async () => asset } });
        const api = modules.get('core.components').api, calls = [];
        api.getComponentRuntimeState = () => ({ clips: ['Grid Avatar / Idle', `Grid Imported / ${entry.hash}`] });
        api.invokeComponentAction = (...args) => { calls.push(args); return true; };
        assert.deepEqual(instance._avatarAnimationClips(), ['Grid Avatar / Idle', entry.id]);
        entry.label = 'Renamed'; assert.equal(instance._avatarAnimationLabel(entry.id), 'Renamed');
        await instance._previewAvatar(entry.id);
        const motion = entity.data.components.find(c => c.type === 'model-animation');
        assert.deepEqual(motion.properties.animationAsset, asset);
        assert.equal(calls.at(-1)[2].clip, `Grid Imported / ${entry.hash}`);
        assert.equal(instance.avatarPreviewClip, entry.id);
        await instance._previewAvatar(null);
        assert.equal(motion.properties.animationAsset, null);
        assert.equal(calls.at(-1)[2].clip, 'Grid Avatar / Idle');
        assert.equal(instance.avatarPreviewClip, null);
    }
});

test('import lookup finishing after a space change cannot attach to the next AI avatar', async () => {
    const { instance, entity, modules, transactions } = harness();
    await instance._selectAvatar(avatar);
    const before = transactions.length;
    let finish;
    const entry = { id: 'custom-test', label: 'Test', hash: 'b'.repeat(64) };
    modules.set('core.presence', { api: { listEmotes: () => [entry], getEmoteAsset: () => new Promise(resolve => { finish = resolve; }) } });
    const pending = instance._previewAvatar(entry.id);
    instance.embodimentId = 'other-space';
    finish({ hash: entry.hash, name: 'Test.fbx', size: 200 }); await pending;
    assert.equal(transactions.length, before);
    assert.equal(entity.data.components.find(c => c.type === 'model-animation').properties.animationAsset, undefined);
});

function harness({ reject = false } = {}) {
    const entity = { id: 'dev', data: { owner: 'owner', aiDevAgent: true, rotate: false, bob: true,
        components: [{ id: 'sign', type: 'text-sign', properties: { text: 'Codex', offsetY: 0.85 } },
            { id: 'launcher', type: 'ext.ai-dev:launcher', properties: {} }] } };
    const saved = new Map();
    const transactions = [];
    const api = {
        getComponentsWithRevision: () => ({ revision: 'r1', components: structuredClone(entity.data.components) }),
        async applyComponentTransaction(target, operations, options) {
            if (reject) throw new Error('Model load failed');
            assert.equal(options.isCurrent(), true);
            assert.equal(options.expectedRevision, 'r1');
            transactions.push({ target, operations });
            for (const op of operations) {
                if (op.op === 'remove') entity.data.components = entity.data.components.filter(c => c.id !== op.componentId);
                if (op.op === 'add') entity.data.components.push({ id: op.id, type: op.type, enabled: true, properties: op.properties });
                if (op.op === 'set-properties') Object.assign(entity.data.components.find(c => c.id === op.componentId).properties, op.updates);
            }
        },
        reconcileObject() {}
    };
    const modules = new Map([
        ['core.components', { api }],
        ['core.entities', { api: { get: id => id === 'dev' ? entity : null } }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } }],
        ['core.ui', { api: { runWorldMutation: work => work(), inspectActiveWorld: () => ({ entities: [{ id: 'dev', canModify: true }] }) } }],
        ['core.spaces', { api: { commitEntityTransform() {} } }]
    ]);
    const instance = Object.assign({}, aiDev, {
        ctx: { signal: new AbortController().signal }, disposed: false, avatarDisabled: false,
        spawnAvatar: true, avatarLoading: false, avatarOperation: 0, avatar: null, embodimentId: 'dev', busy: false,
        sessionOwnerKey: 'owner',
        views: new Set(), _renderAll() {}, _notify() {},
        grid: { modules: { get: id => modules.get(id) }, storage: { set: (key, value) => saved.set(key, value) } }
    });
    return { instance, entity, saved, transactions, modules };
}

async function emoteToolHarness() {
    const h = harness();
    await h.instance._selectAvatar(avatar);
    const entries = ['fbx', 'bvh', 'vrma'].map((format, index) => ({ id: `custom-${index}`, label: `Imported ${format}`,
        hash: String(index + 1).repeat(64), format, duration: 2, privatePath: '/private/not-for-tools' }));
    h.modules.set('core.presence', { api: { listEmotes: () => entries,
        getEmoteAsset: async id => { const entry = entries.find(item => item.id === id); return { hash: entry.hash, name: `${entry.label}.${entry.format}`, size: 200 }; } } });
    const runtime = { clips: ['Grid Avatar / Idle', 'Grid Avatar / Thinking', 'Grid Avatar / Wave'], activeClip: 'Grid Avatar / Idle', playbackState: 'playing' };
    const actions = [], api = h.modules.get('core.components').api;
    api.getComponentRuntimeState = () => runtime;
    api.invokeComponentAction = (...args) => { actions.push(args); runtime.activeClip = args[2].clip; runtime.playbackState = 'playing'; return true; };
    return { ...h, entries, runtime, actions, tool: args => h.instance._executeSpaceTool('grid_avatar_animations', args),
        motion: () => h.entity.data.components.find(component => component.type === 'model-animation') };
}

test('animation tool discovers a bounded live library with stable IDs, no private asset metadata and read-only budgets', async () => {
    const h = await emoteToolHarness();
    h.modules.get('core.ui').api.runWorldMutation = () => { throw new Error('read must not acquire a mutation lease'); };
    const first = (await h.tool({ action: 'list', query: 'imported', limit: 2 })).result;
    assert.equal(first.total, 3); assert.equal(first.animations.length, 2); assert.equal(first.nextCursor, 'custom-1');
    assert.equal(first.mode, 'automatic');
    assert.equal(JSON.stringify(first).includes('private'), false); assert.equal(JSON.stringify(first).includes('hash'), false);
    h.entries[2].label = 'Renamed BVH';
    const next = (await h.tool({ action: 'list', after: first.nextCursor, limit: 2 })).result;
    assert.equal(next.animations[0].label, 'Renamed BVH');
    assert.equal(next.animations[0].animationId, 'custom-2');
    assert.equal(spaceToolIsReadOnly('grid_avatar_animations', { action: 'list' }), true);
    assert.equal(spaceToolEditCost('grid_avatar_animations', { action: 'list' }), 0);
    for (const action of ['play', 'stop']) assert.equal(spaceToolEditCost('grid_avatar_animations', { action }), 1);
    assert.ok(GRID_TOOLSET_VERSION > 6, 'saved chats must offer Upgrade tools for the new schema');
    assert.equal(GRID_SPACE_DYNAMIC_TOOLS.find(tool => tool.name === 'grid_avatar_animations').inputSchema.additionalProperties, false);
    await assert.rejects(h.tool({ action: 'list', limit: 1000 }), /1–50/);
    await assert.rejects(h.tool({ action: 'list', path: '/private' }), /Unsupported/);
});

test('chat plays every imported format once, survives working state, and returns to Automatic on real completion', async () => {
    for (const index of [0, 1, 2]) {
        const h = await emoteToolHarness(), entry = h.entries[index];
        h.instance.avatarWalkMode = true;
        h.instance._setEmbodimentBusy(false);
        const result = (await h.tool({ action: 'play', animationId: entry.id })).result;
        assert.equal(result.animationId, entry.id); assert.equal(result.mode, 'once');
        assert.equal(h.motion().properties.loop, 'once'); assert.equal(h.motion().properties.animationAsset.hash, entry.hash);
        assert.equal(h.motion().properties.avatarLocomotion, false);
        assert.equal(h.motion().properties.avatarFootPlanting, true, 'grounded emotes keep IK enabled');
        h.instance._setEmbodimentBusy(true);
        assert.equal(h.instance.avatarPreviewClip, entry.id);
        h.instance.onUpdate(1 / 60);
        assert.equal(h.instance.avatarPreviewClip, entry.id, 'not a wall-clock timer');
        h.runtime.playbackState = 'finished'; h.instance.onUpdate(1 / 60);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(h.instance.avatarPreviewClip, null); assert.equal(h.instance.avatarOneShot, null);
        assert.equal(h.motion().properties.loop, 'repeat'); assert.equal(h.motion().properties.animationAsset, null);
        assert.equal(h.motion().properties.avatarLocomotion, true);
        assert.equal(h.motion().properties.avatarFootPlanting, true);
        assert.equal(h.actions.at(-1)[2].clip, 'Grid Avatar / Thinking');
    }
});

test('looping imports, built-in emotes, manual previews and stop share one playback selection', async () => {
    const h = await emoteToolHarness();
    assert.equal((await h.tool({ action: 'play', animationId: h.entries[0].id, loop: true })).result.mode, 'loop');
    assert.equal(h.motion().properties.loop, 'repeat');
    await h.tool({ action: 'play', animationId: 'Grid Avatar / Wave' });
    assert.equal(h.motion().properties.animationAsset, null); assert.equal(h.motion().properties.loop, 'once');
    await h.instance._previewAvatar(h.entries[1].id);
    assert.equal(h.motion().properties.loop, 'repeat'); assert.equal(h.instance.avatarOneShot, null);
    assert.equal((await h.tool({ action: 'stop' })).result.mode, 'automatic');
    assert.equal(h.motion().properties.animationAsset, null);
    await assert.rejects(h.tool({ action: 'play', animationId: 'Missing' }), /not available/);
    await assert.rejects(h.tool({ action: 'play', animationId: h.entries[0].id, loop: 'true' }), /loop must/);
    await assert.rejects(h.tool({ action: 'stop', animationId: 'unused' }), /Unsupported/);
});

test('animation tools never summon an avatar, affect the player, or bypass owner and modify permissions', async () => {
    const h = await emoteToolHarness();
    h.instance._ensureEmbodiment = () => { throw new Error('must not summon'); };
    h.instance.spawnAvatar = false;
    const absent = (await h.tool({ action: 'list' })).result;
    assert.equal(absent.available, false); assert.equal(absent.animations.length, 3);
    await assert.rejects(h.tool({ action: 'play', animationId: h.entries[0].id }), /not present/);
    h.instance.spawnAvatar = true; h.instance.avatar = null;
    await assert.rejects(h.tool({ action: 'play', animationId: h.entries[0].id }), /VRM/);
    h.instance.avatar = avatar;
    h.modules.get('core.ui').api.inspectActiveWorld = () => ({ entities: [{ id: 'dev', canModify: false }] });
    await assert.rejects(h.tool({ action: 'play', animationId: h.entries[0].id }), /editable/);
    h.instance.sessionOwnerKey = 'other';
    await assert.rejects(h.tool({ action: 'list' }), /profile/);
    assert.equal(h.actions.length, 0);
});

test('pending emotes cancel after profile, world, permission or dependency changes without attaching an asset', async () => {
    for (const change of [h => { h.instance.sessionOwnerKey = null; }, h => { h.instance.embodimentId = 'other'; },
        h => { h.modules.get('core.spaces').api = {}; }, h => { h.modules.get('core.ui').api.inspectActiveWorld = () => ({ entities: [] }); },
        h => { h.instance.disposed = true; }, h => { h.entries.splice(0); }]) {
        const h = await emoteToolHarness(), before = h.transactions.length;
        let finish;
        h.modules.get('core.presence').api.getEmoteAsset = () => new Promise(resolve => { finish = resolve; });
        const pending = h.tool({ action: 'play', animationId: h.entries[0].id });
        change(h); finish({ hash: '1'.repeat(64), name: 'test.fbx', size: 200 });
        await assert.rejects(pending, /cancelled/);
        assert.equal(h.transactions.length, before); assert.equal(h.actions.length, 0);
    }
});

test('a queued completion cannot stop a newer preview, and reload handoff resumes one-shot completion', async () => {
    const h = await emoteToolHarness();
    await h.tool({ action: 'play', animationId: h.entries[0].id });
    h.runtime.playbackState = 'finished'; h.instance._updateAvatarEmote();
    await h.instance._previewAvatar(h.entries[1].id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.instance.avatarPreviewClip, h.entries[1].id);
    await h.tool({ action: 'play', animationId: h.entries[2].id });
    // onUnload/onLoad carry this small state, not a stale timer or API closure.
    h.instance.avatarOneShot = { entityId: 'dev', clip: h.entries[2].id };
    h.runtime.playbackState = 'finished'; h.instance._updateAvatarEmote();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.instance.avatarPreviewClip, null);
});

test('old cores fail one-shot capability checks and abandoned persisted playback resets on restoration', async () => {
    const h = await emoteToolHarness();
    delete h.runtime.playbackState;
    await assert.rejects(h.tool({ action: 'play', animationId: h.entries[0].id }), /updated Grid Core/);
    h.motion().properties.loop = 'once'; h.motion().properties.animationAsset = { hash: '1'.repeat(64), name: 'old.fbx', size: 200 };
    await h.instance._restoreAvatar(h.entity);
    assert.equal(h.motion().properties.loop, 'repeat'); assert.equal(h.motion().properties.animationAsset, null);
});

test('the default capsule requires no avatar asset or component transaction', async () => {
    const { instance, entity, saved, transactions } = harness();
    const before = structuredClone(entity.data);
    await instance._restoreAvatar(entity);
    assert.equal(instance.avatar, null);
    assert.deepEqual(entity.data, before);
    assert.equal(transactions.length, 0);
    assert.equal(saved.size, 0);
});

test('avatar selection replaces only DEV visual, restores capsule, and keeps launcher/id', async () => {
    const { instance, entity, saved, transactions } = harness();
    await instance._selectAvatar(avatar);
    const model = entity.data.components.find(c => c.type === 'model');
    assert.deepEqual(model.properties, createAiDevAvatarModelProperties(avatar));
    assert.deepEqual(saved.get('avatar'), avatar);
    assert.equal(entity.data.bob, false);
    const motion = entity.data.components.find(c => c.type === 'model-animation');
    assert.equal(motion.properties.clip, 'Grid Avatar / Idle');
    assert.equal(model.properties.picking, 'bounds');
    instance._setEmbodimentBusy(true);
    assert.equal(motion.properties.clip, 'Grid Avatar / Thinking');
    assert.equal(entity.data.rotate, false);
    assert.equal(entity.data.components[0].properties.text, 'AI Dev · Working');
    await instance._restoreAvatar(entity);
    assert.equal(transactions.length, 1, 'reload does not add another model');
    await instance._selectAvatar(null);
    assert.equal(entity.id, 'dev');
    assert.equal(entity.data.components.some(c => c.id === 'launcher'), true);
    assert.equal(entity.data.components.some(c => c.type === 'model'), false);
    assert.equal(entity.data.components.some(c => c.type === 'model-animation'), false);
    assert.ok(Math.abs(entity.data.components[0].properties.offsetY - 0.99) < 1e-9);
    assert.equal(entity.data.bob, true);
    assert.equal(entity.data.rotate, false, 'working state preserves the avatar facing direction');
    assert.equal(saved.get('avatar'), null);
});

test('failed model setup leaves the saved preference and prior visual unchanged', async () => {
    const { instance, entity, saved } = harness({ reject: true });
    const before = structuredClone(entity.data);
    await assert.rejects(instance._selectAvatar(avatar), /Model load failed/);
    assert.deepEqual(entity.data, before);
    assert.equal(saved.size, 0);
    assert.equal(instance.avatar, null);
});

test('an unrelated user-authored model on DEV is not overwritten', async () => {
    const { instance, entity } = harness();
    entity.data.components.push({ id: 'other', type: 'model', properties: {} });
    await assert.rejects(instance._selectAvatar(avatar), /other Model component/);
    assert.ok(entity.data.components.some(c => c.id === 'other'));
});

test('failed preference persistence restores the previous DEV appearance', async () => {
    const { instance, entity } = harness();
    instance.grid.storage.set = () => false;
    await assert.rejects(instance._selectAvatar(avatar), /could not be saved/);
    assert.equal(entity.data.components.some(c => c.type === 'model'), false);
    assert.ok(Math.abs(entity.data.components[0].properties.offsetY - 0.99) < 1e-9);
    assert.equal(instance.avatar, null);
});

test('a VRM parse finishing after disable releases its lease without saving or changing the world', async () => {
    const { instance, saved, modules } = harness();
    let finish;
    let released = 0;
    let stored = 0;
    modules.set('core.assets', { api: { acquireModelAsset: () => new Promise(resolve => { finish = resolve; }) } });
    modules.set('core.storage', { api: { storeBlob: () => { stored++; } } });
    const importTask = instance._importAvatarFile(fileFor(documentFor()));
    while (!finish) await new Promise(resolve => setImmediate(resolve));
    instance.avatarDisabled = true;
    instance.avatarOperation++;
    finish({ model: {}, release() { released++; } });
    await importTask;
    assert.equal(released, 1);
    assert.equal(stored, 0);
    assert.equal(saved.size, 0);
});
