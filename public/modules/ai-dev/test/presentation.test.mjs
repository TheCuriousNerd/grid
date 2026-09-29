import assert from 'node:assert/strict';
import test from 'node:test';
import { Vector3 } from 'three';
import aiDev, { createAiDevEmbodimentComponents } from '../index.js';

function world() {
    const entities = new Map();
    const commits = [];
    const spawns = [];
    const entityModule = { api: {
        get: id => entities.get(id), getAll: () => [...entities.values()],
        remove: id => entities.delete(id)
    } };
    function client(owner, name, { allowed = true, defer } = {}) {
        const saved = new Map();
        const modules = new Map([
            ['core.entities', entityModule],
            ['core.users', { api: { getCurrentUser: () => ({ publicKey: owner }) } }],
            ['core.scene', { camera: { position: new Vector3(0, 2, 0), getWorldDirection: v => v.set(0, 0, -1) } }],
            ['core.spaces', { api: {
                getContext: () => ({ type: 'visiting' }),
                getActiveEntityIds: () => new Set(entities.keys()),
                commitEntityTransform: id => commits.push(id)
            } }],
            ['core.components', { api: { reconcileObject() {} } }],
            ['core.ui', { api: { async spawnEntityFromData(type, data) {
                spawns.push({ owner, type, data });
                if (!allowed) return null;
                await defer;
                const id = `${owner}-${spawns.length}`;
                const entity = { id, type, data };
                entities.set(id, entity);
                return entity;
            } } }]
        ]);
        const instance = Object.assign({}, aiDev, {
            ctx: { signal: new AbortController().signal }, disposed: false, avatarDisabled: false,
            spawnAvatar: false, embodimentOwner: owner, embodimentId: null,
            embodimentGeneration: 0, embodimentPending: null,
            agentName: name, avatar: null, busy: false, views: new Set(), presentationControls: new Set(),
            grid: { moduleId: 'ext.ai-dev', modules: { get: id => modules.get(id) },
                storage: { set: (key, value) => saved.set(key, value) } },
            _renderAll() {}, _notify() {}, _restoreAvatar: async () => {}
        });
        return { instance, saved, modules };
    }
    return { entities, commits, spawns, client };
}

async function withThree(run) {
    const previous = globalThis.window;
    globalThis.window = { THREE: { Vector3 } };
    try { await run(); } finally { globalThis.window = previous; }
}

test('window-only use never spawns, even during work, and preserves the selected avatar', async () => {
    const { client, entities, spawns } = world();
    const { instance, saved } = client('alice', 'Aster');
    instance.avatar = { hash: 'a'.repeat(64), name: 'local.vrm' };
    instance._setEmbodimentBusy(true);
    assert.equal(await instance._ensureEmbodiment(), null);
    await instance.onSpaceEnter();
    assert.equal(entities.size, 0);
    assert.equal(spawns.length, 0);
    await withThree(async () => { await instance._setSpawnAvatar(true); });
    assert.equal(entities.size, 1);
    await instance._setSpawnAvatar(false);
    assert.equal(entities.size, 0);
    assert.equal(saved.get('spawnAvatar'), false);
    assert.equal(instance.avatar.name, 'local.vrm');
});

test('two users can spawn in a shared visiting layer and never rename, animate, or remove each other', async () => withThree(async () => {
    const { client, entities } = world();
    const alice = client('alice', 'Aster').instance;
    const bob = client('bob', 'Beacon').instance;
    await alice._setSpawnAvatar(true);
    await bob._setSpawnAvatar(true);
    assert.equal(entities.size, 2);
    const a = entities.get(alice.embodimentId), b = entities.get(bob.embodimentId);
    assert.equal(a.data.components[0].properties.text, 'Aster');
    assert.equal(b.data.components[0].properties.text, 'Beacon');
    assert.deepEqual(a.data.mutationAccess, { mode: 'owner', users: [] });
    const before = structuredClone(b);
    alice.embodimentId = b.id; // A stale or shared ID must not convey ownership.
    alice.agentName = 'Nova';
    alice._setEmbodimentBusy(false);
    assert.deepEqual(b, before);
    await alice._ensureEmbodiment();
    assert.equal(alice.embodimentId, a.id);
    assert.equal(a.data.components[0].properties.text, 'Nova');
    assert.equal(a.data.displayLabel, 'Nova');
    assert.deepEqual(b, before);
    await alice._setSpawnAvatar(false);
    assert.deepEqual([...entities.keys()], [b.id]);
    assert.deepEqual(b, before);
}));

test('world permission denial never falls back to raw spawning', async () => withThree(async () => {
    const { client, entities, spawns } = world();
    const { instance } = client('visitor', 'Visitor bot', { allowed: false });
    await instance._setSpawnAvatar(true);
    assert.equal(entities.size, 0);
    assert.equal(instance.embodimentId, null);
    assert.equal(spawns.length, 1);
}));

test('concurrent ensure requests share one spawn, and disabling cancels the pending object', async () => withThree(async () => {
    let finish;
    const defer = new Promise(resolve => { finish = resolve; });
    const { client, entities, spawns } = world();
    const { instance } = client('alice', 'Aster', { defer });
    const enable = instance._setSpawnAvatar(true);
    const ensure = instance._ensureEmbodiment();
    const disable = instance._setSpawnAvatar(false);
    finish();
    await Promise.all([enable, ensure, disable]);
    assert.equal(spawns.length, 1);
    assert.equal(entities.size, 0);
    assert.equal(instance.embodimentId, null);
}));

test('off/on during a pending spawn leaves exactly one current avatar', async () => withThree(async () => {
    let finish;
    const defer = new Promise(resolve => { finish = resolve; });
    const { client, entities } = world();
    const { instance } = client('alice', 'Aster', { defer });
    const enable = instance._setSpawnAvatar(true);
    const disable = instance._setSpawnAvatar(false);
    const reenable = instance._setSpawnAvatar(true);
    finish();
    await Promise.all([enable, disable, reenable]);
    assert.equal(instance.spawnAvatar, true);
    assert.equal(entities.size, 1);
    assert.ok(instance._ownedEmbodiment());
}));

test('turning off an older auto-spawned bot removes only this profile and keeps normal objects', async () => {
    const { client, entities } = world();
    for (const [id, owner, marker] of [['old', 'alice', true], ['peer', 'bob', true], ['cube', 'alice', false]]) {
        entities.set(id, { id, data: { owner, aiDevAgent: marker, components: createAiDevEmbodimentComponents() } });
    }
    const { instance } = client('alice', 'Aster');
    await instance.onSpaceEnter();
    assert.deepEqual([...entities.keys()], ['peer', 'cube']);
});

test('launcher visibility persists from either settings or the widget hide menu; disable restores layout', async () => {
    const { instance, saved, modules } = world().client('alice', 'Aster');
    const listeners = new Map();
    instance.grid.modules.on = (event, run) => listeners.set(event, run);
    const disposers = [];
    let widget = { visible: false, destroy() { widget = null; } };
    const ui = {
        getWidget: () => widget,
        registerWidgetKind(kind, builder, options) {
            assert.equal(kind, 'ext.ai-dev:launcher');
            assert.equal(options.owner, 'ext.ai-dev');
            assert.equal(options.defaultVisible, false);
            return () => {};
        },
        registerSettingsSection(section, options) {
            assert.equal(section.label, 'AI Dev');
            assert.equal(options.owner, 'ext.ai-dev');
            return () => {};
        },
        createWidget() { widget ||= { visible: saved.get('showLauncher') }; },
        setWidgetVisible(id, visible) { widget.visible = visible; listeners.get('widget:visibility-changed')?.({ id, visible }); }
    };
    modules.set('core.ui', { api: ui });
    instance._registerPresentation(ui, { use: disposer => disposers.push(disposer) });
    assert.equal(disposers.length, 2);
    instance._setLauncherVisible(true);
    assert.equal(widget.visible, true);
    assert.equal(saved.get('showLauncher'), true);
    ui.setWidgetVisible('ext.ai-dev:launcher', false);
    assert.equal(instance.showLauncher, false);
    instance._setLauncherVisible(true);
    await instance.onDisable();
    assert.equal(widget, null);
    await instance.onEnable();
    assert.equal(widget.visible, true);
});
