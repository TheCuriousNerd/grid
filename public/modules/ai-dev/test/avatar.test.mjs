import assert from 'node:assert/strict';
import test from 'node:test';
import aiDev, {
    MAX_AVATAR_BYTES, normalizeAiDevAvatar, validateAiDevAvatarFile,
    createAiDevAvatarModelProperties
} from '../index.js';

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
    const { instance, modules } = harness();
    instance.avatar = avatar;
    const calls = [];
    const timers = [];
    modules.get('core.components').api.invokeComponentAction = (...args) => { calls.push(args); };
    instance.ctx.setTimeout = (callback) => timers.push(callback);
    await instance._waveAvatar();
    assert.equal(calls[0][2].clip, 'Grid Avatar / Wave');
    instance.busy = true;
    timers[0]();
    assert.equal(calls[1][2].clip, 'Grid Avatar / Thinking');
    await instance._waveAvatar();
    instance.disposed = true;
    timers[1]();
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
        ['core.spaces', { api: { commitEntityTransform() {} } }]
    ]);
    const instance = Object.assign({}, aiDev, {
        ctx: { signal: new AbortController().signal }, disposed: false, avatarDisabled: false,
        spawnAvatar: true, avatarLoading: false, avatarOperation: 0, avatar: null, embodimentId: 'dev', busy: false,
        views: new Set(), _renderAll() {}, _notify() {},
        grid: { modules: { get: id => modules.get(id) }, storage: { set: (key, value) => saved.set(key, value) } }
    });
    return { instance, entity, saved, transactions, modules };
}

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
