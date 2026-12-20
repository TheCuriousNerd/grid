// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { normalizeAvatarNameLabel } from '../../../../shared/avatar-name-label.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Vector3 } from 'three';
import aiDev, { createAiDevEmbodimentComponents, normalizeAiDevNameLabel, aiDevNameLabelLayout } from '../index.js';

function world() {
    const entities = new Map();
    const commits = [];
    const spawns = [];
    const layers = new Map();
    const entityModule = { api: {
        get: id => entities.get(id), getAll: () => [...entities.values()],
        remove: id => entities.delete(id)
    } };
    function client(owner, name, { allowed = true, defer } = {}) {
        let activeLayer = 1;
        const saved = new Map();
        const modules = new Map([
            ['core.entities', entityModule],
            ['core.users', { api: { getCurrentUser: () => ({ publicKey: owner }) } }],
            ['core.scene', { camera: { position: new Vector3(0, 2, 0), getWorldDirection: v => v.set(0, 0, -1) } }],
            ['core.spaces', { api: {
                getContext: () => ({ type: 'visiting' }),
                getActiveLayer: () => activeLayer,
                getActiveEntityIds: () => new Set([...entities.keys()].filter(id => (layers.get(id) ?? 1) === activeLayer)),
                commitEntityTransform: id => commits.push(id)
            } }],
            ['core.components', { api: { reconcileObject() {} } }],
            ['core.ui', { api: { async spawnEntityFromData(type, data) {
                const layer = activeLayer;
                spawns.push({ owner, type, data });
                if (!allowed) return null;
                await defer;
                const id = `${owner}-${spawns.length}`;
                const entity = { id, type, data };
                entities.set(id, entity);
                layers.set(id, layer);
                return entity;
            }, removeEntity(id) {
                assert.equal(entities.get(id)?.data.owner, owner);
                assert.equal(layers.get(id) ?? 1, activeLayer);
                return entities.delete(id);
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
        return { instance, saved, modules, setLayer: layer => { activeLayer = layer; } };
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
    assert.equal(saved.has('spawnAvatar'), false, 'placement is no longer a global profile switch');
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

test('agents stay in a shared space when either owner leaves or returns', async () => withThree(async () => {
    const { client, entities, spawns } = world();
    const alice = client('alice', 'Aster').instance;
    const bob = client('bob', 'Beacon').instance;
    await alice._setSpawnAvatar(true);
    await bob._setSpawnAvatar(true);
    const a = entities.get(alice.embodimentId), b = entities.get(bob.embodimentId);
    a.data.position = { x: 11, y: 3, z: -4 };
    b.data.position = { x: -7, y: 2, z: 8 };
    const before = structuredClone([...entities.values()]);

    await alice.onSpaceLeave();
    alice._setEmbodimentBusy(true);
    assert.equal(await alice._ensureEmbodiment(), null, 'work cannot respawn an avatar during travel');
    assert.equal(alice._ownedEmbodiment(), null);
    assert.equal(bob._ownedEmbodiment(), b);
    assert.deepEqual([...entities.values()], before);

    await alice.onSpaceEnter();
    assert.equal(alice.embodimentId, a.id);
    assert.deepEqual(a.data.position, before[0].data.position);
    assert.deepEqual(b, before[1]);
    await bob.onSpaceLeave();
    await bob.onSpaceEnter();
    assert.equal(bob.embodimentId, b.id);
    assert.deepEqual(b.data.position, before[1].data.position);
    assert.equal(spawns.length, 2, 'returning owners reuse their existing agents');
}));

test('space leave cancels an in-flight spawn without removing a peer agent', async () => withThree(async () => {
    let finish;
    const defer = new Promise(resolve => { finish = resolve; });
    const { client, entities, spawns } = world();
    const bob = client('bob', 'Beacon').instance;
    await bob._setSpawnAvatar(true);
    const peer = entities.get(bob.embodimentId);
    const alice = client('alice', 'Aster', { defer }).instance;
    const enable = alice._setSpawnAvatar(true);
    const leave = alice.onSpaceLeave();
    finish();
    await Promise.all([enable, leave]);
    assert.deepEqual([...entities.values()], [peer]);
    assert.equal(alice.embodimentId, null);
    assert.equal(spawns.length, 2);
    await alice.onSpaceEnter();
    assert.equal(alice._ownedEmbodiment(), null, 'entering after cancellation cannot create another avatar');
    assert.equal(entities.size, 1);
}));

test('the installation fallback cannot re-enter a space while travel is pending', async () => {
    const { instance } = world().client('alice', 'Aster');
    let fallback;
    instance.ctx.setTimeout = run => { fallback = run; };
    let enters = 0;
    const enter = instance.onSpaceEnter.bind(instance);
    instance.onSpaceEnter = async () => { enters++; await enter(); };
    await instance.onReady();
    await instance.onSpaceLeave();
    fallback();
    assert.equal(enters, 0);
    assert.equal(instance.embodimentSpaceChanging, true);
});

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

test('an older placed bot is adopted without creating or silently deleting content', async () => {
    const { client, entities } = world();
    for (const [id, owner, marker] of [['old', 'alice', true], ['peer', 'bob', true], ['cube', 'alice', false]]) {
        entities.set(id, { id, data: { owner, aiDevAgent: marker, components: createAiDevEmbodimentComponents() } });
    }
    const { instance } = client('alice', 'Aster');
    await instance.onSpaceEnter();
    assert.equal(instance.embodimentId, 'old');
    assert.deepEqual([...entities.keys()], ['old', 'peer', 'cube']);
    await instance._setSpawnAvatar(false);
    assert.deepEqual([...entities.keys()], ['peer', 'cube']);
});

test('capsule and VRM appearances require an explicit summon in each new space', async () => withThree(async () => {
    for (const avatar of [null, { hash: 'a'.repeat(64), name: 'selected.vrm' }]) {
        const { client, entities, spawns } = world();
        const { instance, setLayer } = client('alice', 'Aster');
        instance.avatar = avatar;
        await instance._setSpawnAvatar(true);
        const first = instance.embodimentId;
        await instance.onSpaceLeave();
        setLayer(2);
        await instance.onSpaceEnter();
        await instance.onSpaceEnter(); // Repeated entry/reload notification is harmless.
        instance._setEmbodimentBusy(true);
        await instance._ensureEmbodiment();
        assert.equal(instance._ownedEmbodiment(), null);
        assert.equal(spawns.length, 1);
        assert.ok(entities.has(first), 'the original placement stays in its own space');
        assert.equal(instance.avatar, avatar);
        await instance._setSpawnAvatar(true);
        const second = instance.embodimentId;
        assert.notEqual(second, first);
        assert.equal(spawns.length, 2);
        await instance._setSpawnAvatar(false);
        assert.ok(entities.has(first), 'Dismiss here leaves other spaces intact');
        assert.equal(entities.has(second), false);
        await instance.onSpaceLeave();
        setLayer(1);
        await instance.onSpaceEnter();
        assert.equal(instance.embodimentId, first);
        assert.equal(spawns.length, 2, 'returning adopts the saved placement');
    }
}));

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


test('player and standalone AI Dev name-label boundaries agree and reject invalid distances', () => {
    for (const value of [null, [], {}, { placement: 'bad', distance: Infinity }, { placement: 'hidden', distance: -3 }, { placement: 'below', distance: 40 }, { placement: 'above', distance: 0.274 }, { distance: null }]) {
        assert.deepEqual(normalizeAiDevNameLabel(value), normalizeAvatarNameLabel(value));
    }
    const entity = { id: 'bot', data: { scale: { y: 0.5 }, components: [] } };
    const above = aiDevNameLabelLayout(entity, { placement: 'above', distance: 0.4 });
    const below = aiDevNameLabelLayout(entity, { placement: 'below', distance: 0.4 });
    assert.equal(above.offsetY, -below.offsetY);
    assert.ok(Math.abs((above.offsetY - 0.65 - 0.19) * 0.5 - 0.4) < 1e-9);
    assert.ok(aiDevNameLabelLayout(entity, null, true).offsetY > aiDevNameLabelLayout(entity).offsetY);
    assert.equal(aiDevNameLabelLayout(entity, { placement: 'hidden' }).enabled, false);
});

test('bot name preferences update only the owned avatar and survive later state changes', async () => {
    const { client, entities } = world();
    const { instance, saved } = client('alice', 'Aster');
    const peer = { id: 'peer', data: { aiDevAgent: true, owner: 'bob', components: createAiDevEmbodimentComponents() } };
    entities.set(peer.id, peer);
    const peerBefore = JSON.stringify(peer);
    await withThree(async () => { await instance._setSpawnAvatar(true); });
    const bot = instance._ownedEmbodiment();
    instance._setNameLabel({ placement: 'below', distance: 0.4 });
    assert.deepEqual(saved.get('nameLabel'), { placement: 'below', distance: 0.4 });
    const sign = bot.data.components.find(c => c.type === 'text-sign');
    assert.ok(sign.properties.offsetY < 0);
    instance._setNameLabel({ placement: 'hidden', distance: 0.4 });
    instance._setEmbodimentBusy(true);
    assert.equal(sign.enabled, false);
    assert.equal(JSON.stringify(peer), peerBefore);
    instance._setNameLabel({ placement: 'above', distance: 0.4 });
    assert.equal(sign.enabled, true);
    assert.ok(sign.properties.offsetY > 0);
});

test('full settings view hides conversation and workspace and returns to chat', () => {
    const node = () => ({ style: {}, setAttribute() {} });
    const view = { conversation: node(), workspace: node(), settingsPanel: node(), settingsSummary: node(), chatTab: { ...node(), id: 'chat' }, workspaceTab: node() };
    const instance = Object.assign({}, aiDev, { _subagents: () => [] });
    instance._setViewTab(view, 'settings');
    assert.equal(view.activeTab, 'settings');
    assert.equal(view.settingsPanel.style.display, 'block');
    assert.equal(view.conversation.style.display, 'none');
    assert.equal(view.workspace.style.display, 'none');
    instance._setViewTab(view, 'chat');
    assert.equal(view.settingsPanel.style.display, 'none');
    assert.equal(view.conversation.style.display, 'flex');
});
