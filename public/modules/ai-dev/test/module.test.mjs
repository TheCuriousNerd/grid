import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { ComponentRegistry } from '../../../../src/modules/core/components/ComponentRegistry.js';
import {
    ComponentRuntimeManager,
    resolveObjectInteraction
} from '../../../../src/modules/core/components/ComponentRuntimeManager.js';
import { createTriggerComponentDefinition } from '../../../../src/modules/core/components/builtins/TriggerComponent.js';
import { WorldInteractions } from '../../../../src/modules/core/ui/WorldInteractions.js';

import aiDev, {
    AI_DEV_LAUNCHER_COMPONENT_TYPE,
    createAiDevEmbodimentComponents,
    createAiDevLauncherComponentDefinition,
    ensureAiDevEmbodimentComponents,
    manifest,
    parseMessageBlocks,
    pendingApprovalEvents,
    projectTranscriptEvents,
    resolveAgentWebSocketURL
} from '../index.js';

test('AI Dev package declares runtime on-demand server activation', async () => {
    const addon = JSON.parse(await readFile(new URL('../addon.json', import.meta.url), 'utf8'));
    assert.equal(addon.server.activation, 'on-demand');
    assert.equal(addon.server.enabledEnv, undefined);
    assert.equal(addon.server.websocketPath, '/api/addons/ai-dev');
});

test('AI Dev endpoint resolution stays on localhost and follows the backend port', () => {
    assert.equal(resolveAgentWebSocketURL({
        protocol: 'http:',
        port: '5173',
        search: '?serverHost=remote.example&serverPort=4512&serverProtocol=wss'
    }), 'ws://localhost:4512/api/addons/ai-dev');
    assert.equal(resolveAgentWebSocketURL({
        protocol: 'https:',
        port: '4173',
        search: '?serverHost=remote.example'
    }), 'wss://localhost:312/api/addons/ai-dev');
    assert.equal(resolveAgentWebSocketURL({
        protocol: 'http:',
        port: '4123',
        search: ''
    }), 'ws://localhost:4123/api/addons/ai-dev');
});

test('AI Dev declares the core surfaces required by its in-world workflow', () => {
    assert.equal(manifest.id, 'ext.ai-dev');
    for (const dependency of [
        'core.console', 'core.ui', 'core.entities', 'core.scene',
        'core.spaces', 'core.storage', 'core.users', 'core.crypto',
        'core.components'
    ]) {
        assert.ok(manifest.dependencies.includes(dependency), dependency);
    }
});

test('AI Dev embodiment components link an interact trigger to the custom launcher', () => {
    const ids = ['sign-id', 'launcher-id', 'trigger-id'];
    const components = createAiDevEmbodimentComponents(() => ids.shift());
    assert.deepEqual(components.map((component) => component.type), [
        'text-sign', AI_DEV_LAUNCHER_COMPONENT_TYPE, 'trigger'
    ]);
    const launcher = components[1];
    const trigger = components[2];
    assert.equal(components[0].properties.backgroundOpacity, 0);
    assert.equal(components[0].properties.offsetY, 0.85);
    assert.equal(trigger.properties.event, 'interact');
    assert.equal(trigger.properties.prompt, 'Open DEV window');
    assert.equal(trigger.properties.audience, 'owner');
    assert.deepEqual(trigger.properties.actions, [{
        type: 'invoke-component-action',
        target: {
            kind: 'component',
            objectId: 'self',
            componentId: launcher.id
        },
        actionName: 'open-window',
        args: {}
    }]);

    const entity = { data: { components } };
    assert.equal(ensureAiDevEmbodimentComponents(entity, () => 'unexpected-id'), false);
    assert.equal(entity.data.components.length, 3, 'reloads do not duplicate launcher records');

    components[0].properties.backgroundOpacity = 0.78;
    components[0].properties.offsetY = 1.1;
    delete trigger.properties.audience;
    assert.equal(ensureAiDevEmbodimentComponents(entity, () => 'unexpected-id'), true);
    assert.equal(components[0].properties.backgroundOpacity, 0);
    assert.equal(components[0].properties.offsetY, 0.85);
    assert.equal(trigger.properties.audience, 'owner',
        'existing capsules migrate to the owner-only interaction audience');
    assert.equal(entity.data.components.length, 3);
});

test('AI Dev launcher opens the live module only for the local owned DEV capsule', () => {
    const definition = createAiDevLauncherComponentDefinition();
    let opened = 0;
    let liveModule = { open: () => { opened++; } };
    const object = { data: { aiDevAgent: true, owner: 'owner-key' } };
    const context = {
        object,
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.users') {
                        return { api: { getCurrentUser: () => ({ publicKey: 'owner-key' }) } };
                    }
                    if (id === manifest.id) return liveModule;
                    return null;
                }
            }
        }
    };
    const action = definition.actions['open-window'].execute;

    assert.equal(action({}, {}, context, { event: { source: 'context-menu' } }), true);
    assert.equal(opened, 1);
    liveModule = { open: () => { opened += 10; } };
    assert.equal(action({}, {}, context, { event: { source: 'context-menu' } }), true);
    assert.equal(opened, 11, 'the action resolves the current hot-reloaded module');
    assert.equal(action({}, {}, context, { event: { source: 'double-click' } }), false);
    assert.equal(opened, 11);

    object.data.owner = 'peer-key';
    assert.equal(action({}, {}, context, { event: { source: 'context-menu' } }), false);
    assert.equal(opened, 11);
});

test('right-clicking the DEV capsule routes its custom menu option through the launcher component', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTriggerComponentDefinition(), { owner: 'core.components' });
    const disposeLauncher = registry.register(
        createAiDevLauncherComponentDefinition(),
        { owner: manifest.id }
    );
    const entity = {
        id: 'dev-capsule',
        type: 'core:capsule',
        data: {
            owner: 'owner-key',
            aiDevAgent: true,
            components: createAiDevEmbodimentComponents()
        }
    };
    let menuItems = null;
    let opened = 0;
    let currentUserId = 'owner-key';
    let runtime;
    const modules = new Map();
    const grid = {
        modules: {
            get: (id) => modules.get(id) || null,
            emit() {}
        }
    };
    modules.set('core.entities', { api: { get: (id) => id === entity.id ? entity : null } });
    modules.set('core.users', {
        api: { getCurrentUser: () => ({ publicKey: currentUserId }) }
    });
    modules.set('core.ui', {
        api: { showContextMenu: (_x, _y, items) => { menuItems = items; } }
    });
    modules.set(manifest.id, { open: () => { opened++; } });
    runtime = new ComponentRuntimeManager(grid, registry, { get: () => null }, { api: {} });
    modules.set('core.components', {
        api: {
            getInteraction: (objectId) => objectId === entity.id
                ? resolveObjectInteraction(entity.data.components, registry, {
                    ownerId: entity.data.owner,
                    currentUserId
                })
                : null,
            getResizePolicy: () => null,
            dispatchObjectEvent: (objectId, eventName, payload) =>
                runtime.dispatchObjectEvent(objectId, eventName, payload)
        }
    });
    runtime.attachObject(entity);

    const interactions = new WorldInteractions(grid);
    interactions._onEntityRightClick({
        entityId: entity.id,
        screenX: 24,
        screenY: 36,
        source: 'world'
    });
    const openItem = menuItems.find((item) => item.label === 'Open DEV window');
    assert.ok(openItem, 'the custom component trigger contributes the requested menu row');
    openItem.action();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(opened, 1);

    interactions._onEntityDoubleClick({ entityId: entity.id });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(opened, 1, 'the launcher remains an explicit right-click action');

    currentUserId = 'peer-key';
    menuItems = null;
    interactions._onEntityRightClick({
        entityId: entity.id,
        screenX: 48,
        screenY: 60,
        source: 'world'
    });
    assert.equal(menuItems.some((item) => item.label === 'Open DEV window'), false,
        'foreign clients do not receive an inert private-window affordance');
    assert.equal(runtime.dispatchObjectEvent(
        entity.id, 'interact', { source: 'context-menu' }), false,
        'direct dispatch applies the same owner-audience boundary');
    assert.equal(opened, 1);

    currentUserId = 'owner-key';
    const componentCount = entity.data.components.length;
    assert.equal(disposeLauncher(), true);
    runtime.reconcileObject(entity);
    registry.register(createAiDevLauncherComponentDefinition(), { owner: manifest.id });
    runtime.reconcileObject(entity);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ensureAiDevEmbodimentComponents(entity), false);
    assert.equal(entity.data.components.length, componentCount,
        'component definition reloads retain one launcher and one trigger');
    interactions._onEntityRightClick({
        entityId: entity.id,
        screenX: 72,
        screenY: 84,
        source: 'world'
    });
    menuItems.find((item) => item.label === 'Open DEV window').action();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(opened, 2, 'the launcher action survives definition disposal and registration');
    runtime.destroy();
});

test('AI Dev waits for an explicit click before submitting runtime profile confirmation', async () => {
    let submissions = 0;
    let renders = 0;
    const instance = Object.assign({}, aiDev, {
        bootstrapChallenge: null,
        connectCredentialsSent: false,
        pairingRequired: false,
        pairingMode: null,
        pairingConfirmationToken: '',
        pairingCode: '',
        status: { connected: false },
        _renderAll() { renders += 1; },
        async _sendBootstrapProof() { submissions += 1; }
    });
    const confirmationToken = 'a'.repeat(32);

    await instance._onSocketMessage(JSON.stringify({
        type: 'session/pairing-required',
        payload: {
            mode: 'confirm',
            confirmationToken,
            message: 'Authorize this profile'
        }
    }));
    await instance._onSocketMessage(JSON.stringify({
        type: 'session/challenge',
        payload: { challengeId: 'challenge-after-prompt' }
    }));

    assert.equal(instance.pairingRequired, true);
    assert.equal(instance.pairingMode, 'confirm');
    assert.equal(instance.pairingConfirmationToken, confirmationToken);
    assert.equal(instance.bootstrapChallenge.challengeId, 'challenge-after-prompt');
    assert.equal(submissions, 0, 'receiving the confirmation token must not auto-submit it');
    assert.equal(renders, 2, 'the fresh challenge must re-enable the explicit confirmation control');
});

test('AI Dev sends a confirmation token only with a fresh signature and clears it immediately', async () => {
    const originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = { OPEN: 1 };
    try {
        const sent = [];
        const instance = Object.assign({}, aiDev, {
            bootstrapChallenge: {
                purpose: 'grid-ai-dev-bootstrap-v1',
                challengeId: 'challenge-1',
                nonce: 'nonce-1',
                expiresAt: Date.now() + 10_000
            },
            bootstrapProofPending: false,
            pairingRequired: true,
            pairingMode: 'confirm',
            pairingConfirmationToken: 'b'.repeat(32),
            pairingCode: '',
            socket: {
                readyState: 1,
                send(raw) { sent.push(JSON.parse(raw)); }
            },
            grid: {
                profileManager: { getSession: () => ({ profileId: 'profile-1234' }) },
                modules: {
                    get(id) {
                        return id === 'core.crypto'
                            ? { api: { sign: async (data) => ({ data, signer: 'signer', signature: 'signature' }) } }
                            : null;
                    }
                }
            },
            _renderAll() {}
        });

        await instance._sendBootstrapProof();

        assert.equal(sent.length, 1);
        assert.equal(sent[0].type, 'session/connect');
        assert.equal(sent[0].payload.confirmationToken, 'b'.repeat(32));
        assert.equal(sent[0].payload.pairingCode, undefined);
        assert.equal(instance.bootstrapChallenge, null);
        assert.equal(instance.pairingRequired, false);
        assert.equal(instance.pairingMode, null);
        assert.equal(instance.pairingConfirmationToken, '');
        assert.equal(instance.pairingCode, '');
    } finally {
        if (originalWebSocket === undefined) delete globalThis.WebSocket;
        else globalThis.WebSocket = originalWebSocket;
    }
});

test('AI Dev registers an owned command and rejects foreign private-window adoption', async () => {
    const instance = Object.assign({}, aiDev);
    let registeredBuilder = null;
    let registeredCommand = null;
    let registeredComponent = null;
    const disposables = [];
    const modules = new Map();
    modules.set('core.ui', {
        api: {
            registerWindowKind(kind, builder) {
                assert.equal(kind, 'ai-dev-agent');
                registeredBuilder = builder;
                return () => {};
            },
            showNotification() {}
        }
    });
    modules.set('core.console', {
        api: {
            registerCommand(name, callback, help, metadata) {
                registeredCommand = { name, callback, help, metadata };
                return () => {};
            }
        }
    });
    modules.set('core.components', {
        api: {
            registerDefinition(definition, options) {
                registeredComponent = { definition, options };
                return () => {};
            }
        }
    });
    modules.set('core.users', {
        api: { getCurrentUser: () => ({ publicKey: 'owner-key' }) }
    });
    modules.set('core.entities', {
        api: { get: () => null, getAll: () => [], spawn: async () => null, remove() {} }
    });
    modules.set('core.spaces', { api: { getContext: () => ({ type: 'personal' }) } });
    modules.set('core.scene', { camera: null });
    modules.set('core.storage', { api: { get: () => null } });

    const listeners = [];
    const grid = {
        moduleId: 'ext.ai-dev',
        modules: {
            get: (id) => modules.get(id),
            on: (event, handler) => listeners.push({ event, handler }),
            manifests: new Map()
        }
    };
    const ctx = {
        previousState: null,
        signal: new AbortController().signal,
        use(value) { disposables.push(value); return value; },
        setTimeout() { return 1; },
        clearTimer() {}
    };
    instance._connect = async () => true;
    instance._buildWindowOptions = () => ({ marker: 'private-owner-view' });
    await instance.onLoad(grid, ctx);

    assert.equal(registeredCommand.name, 'ai_dev');
    assert.equal(registeredCommand.metadata.owner, 'ext.ai-dev');
    assert.equal(registeredCommand.metadata.category, 'Development');
    assert.equal(registeredComponent.definition.type, AI_DEV_LAUNCHER_COMPONENT_TYPE);
    assert.deepEqual(registeredComponent.options, { owner: 'ext.ai-dev' });
    assert.equal(typeof registeredComponent.definition.actions['open-window'].execute, 'function');
    assert.equal(typeof registeredBuilder, 'function');
    assert.equal(registeredBuilder({}, {
        entity: { data: { owner: 'foreign-key', private: true } }
    }), null);
    assert.deepEqual(registeredBuilder({}, {
        entity: { data: { owner: 'owner-key', private: true } }
    }), { marker: 'private-owner-view' });
    assert.ok(listeners.some((entry) => entry.event === 'entity:removed'));
    assert.equal(listeners.some((entry) => entry.event === 'module-artifact:review-requested'), false);
    assert.ok(disposables.length >= 4);
});

test('AI Dev managed windows request private 3D placement and dispose their view', async () => {
    let disposedView = null;
    const instance = Object.assign({}, aiDev, {
        views: new Set(),
        _buildView: () => ({ root: {} }),
        _disposeView: async (view) => { disposedView = view; }
    });
    const options = instance._buildWindowOptions({});
    assert.equal(options.privatePlacement, true);
    assert.equal(options.title, 'Codex');
    options.onDispose();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(disposedView.root, options.content);
});

test('AI Dev disposes unsent attachments and waits for in-flight uploads', async () => {
    let finishUpload;
    const removals = [];
    const view = {
        attachments: [{ attachmentId: 'already-uploaded' }],
        uploadingFiles: 0,
        fileTasks: new Set(),
        disposed: false,
        disposePromise: null
    };
    const instance = Object.assign({}, aiDev, {
        busy: false,
        disposed: false,
        limits: { maxAttachmentsPerTurn: 5, maxAttachmentSizeMb: 10 },
        views: new Set([view]),
        viewDisposals: new Set(),
        _renderView() {},
        _notify() {},
        async _request(type, payload) {
            if (type === 'attachment/upload') {
                return await new Promise((resolve) => { finishUpload = resolve; });
            }
            if (type === 'attachment/remove') removals.push(payload.attachmentId);
            return {};
        }
    });
    instance._queueFiles(view, [{
        name: 'pending.txt',
        type: 'text/plain',
        size: 7,
        async arrayBuffer() { return new TextEncoder().encode('pending').buffer; }
    }]);
    await new Promise((resolve) => setImmediate(resolve));
    const disposal = instance._disposeView(view);
    finishUpload({ attachmentId: 'upload-in-flight' });
    await disposal;

    assert.equal(view.disposed, true);
    assert.equal(instance.views.size, 0);
    assert.deepEqual(view.attachments, []);
    assert.deepEqual(removals.sort(), ['already-uploaded', 'upload-in-flight']);
});

test('AI Dev unload cleans pending view attachments before closing its socket', async () => {
    const order = [];
    const view = {
        attachments: [{ attachmentId: 'pending-on-reload' }],
        fileTasks: new Set(),
        disposed: false,
        disposePromise: null
    };
    const instance = Object.assign({}, aiDev, {
        disposed: false,
        views: new Set([view]),
        viewDisposals: new Set(),
        embodimentId: 'dev-capsule',
        async _request(type, payload) {
            order.push(`${type}:${payload.attachmentId}`);
            return {};
        },
        _closeSocket() { order.push('socket:close'); }
    });

    const state = await instance.onUnload({}, { reloading: true });
    assert.deepEqual(order, ['attachment/remove:pending-on-reload', 'socket:close']);
    assert.deepEqual(state, { embodimentId: 'dev-capsule' });
});

test('AI Dev projects lifecycle and tool events into a clean conversation', () => {
    const items = projectTranscriptEvents([
        { kind: 'turn-started', threadId: 't', turnId: '1', status: 'inProgress' },
        { kind: 'user-message', threadId: 't', text: 'Build a clock' },
        { kind: 'assistant-delta', threadId: 't', turnId: '1', itemId: 'a', delta: 'I can ' },
        {
            kind: 'item-started', threadId: 't', turnId: '1',
            item: { id: 'cmd', type: 'commandExecution', command: ['node', '--check', 'module.js'] }
        },
        { kind: 'assistant-delta', threadId: 't', turnId: '1', itemId: 'a', delta: 'do that.' },
        { kind: 'command-output', threadId: 't', turnId: '1', itemId: 'cmd', delta: 'one\n' },
        { kind: 'command-output', threadId: 't', turnId: '1', itemId: 'cmd', delta: 'two\n' },
        { kind: 'item-completed', threadId: 't', turnId: '1', item: { type: 'agentMessage', text: 'duplicate' } },
        { kind: 'turn-completed', threadId: 't', turnId: '1', status: 'completed' }
    ]);

    assert.deepEqual(items.map((item) => item.type), ['message', 'message', 'activity']);
    assert.deepEqual(items.slice(0, 2).map((item) => [item.role, item.text]), [
        ['user', 'Build a clock'],
        ['assistant', 'I can do that.']
    ]);
    assert.deepEqual(items[2].entries.map((entry) => [entry.label, entry.text]), [
        ['Command', 'node --check module.js'],
        ['Command output', 'one\ntwo\n']
    ]);
});

test('AI Dev keeps only unresolved interactions in the transcript', () => {
    const items = projectTranscriptEvents([
        { kind: 'approval-requested', requestId: 'approval-1', command: ['npm', 'test'] },
        { kind: 'approval-resolved', requestId: 'approval-1', decision: 'accept' },
        {
            kind: 'user-input-requested', requestId: 'question-1',
            questions: [{ id: 'direction', question: 'Which direction?' }]
        },
        { kind: 'user-input-resolved', requestId: 'old-question' },
        { kind: 'approval-denied-policy', reason: 'Outside the allowed workspace' }
    ]);

    assert.deepEqual(items.map((item) => item.type), ['question', 'error']);
    assert.equal(items[0].event.requestId, 'question-1');
    assert.match(items[1].text, /allowed workspace/);
});

test('AI Dev finds unresolved approvals across threads for the blocking popup', () => {
    const events = new Map([
        ['thread-a', [
            { kind: 'approval-requested', requestId: 'old', sequence: 2 },
            { kind: 'approval-resolved', requestId: 'old', sequence: 3 }
        ]],
        ['thread-b', [
            { kind: 'approval-requested', requestId: 'pending-2', sequence: 8 },
            { kind: 'approval-requested', requestId: 'pending-1', sequence: 6 }
        ]]
    ]);

    assert.deepEqual(
        pendingApprovalEvents(events).map((event) => event.requestId),
        ['pending-1', 'pending-2']
    );
});

test('AI Dev preserves safe attachment metadata on user transcript messages', () => {
    const [item] = projectTranscriptEvents([{
        kind: 'user-message',
        text: 'Review this',
        attachments: [{ attachmentId: 'a1', name: 'notes.txt', size: 12 }]
    }]);

    assert.equal(item.type, 'message');
    assert.deepEqual(item.attachments, [
        { attachmentId: 'a1', name: 'notes.txt', size: 12 }
    ]);
});

test('AI Dev hides successful completion and surfaces turn failures', () => {
    assert.deepEqual(projectTranscriptEvents([
        { kind: 'turn-completed', status: 'completed' }
    ]), []);

    const items = projectTranscriptEvents([
        { kind: 'turn-completed', status: 'failed', error: 'Tool bridge stopped' }
    ]);
    assert.equal(items.length, 1);
    assert.equal(items[0].type, 'error');
    assert.equal(items[0].text, 'Tool bridge stopped');
});

test('AI Dev parses prose, lists, and fenced code into safe render blocks', () => {
    const blocks = parseMessageBlocks([
        'Use **Grid** with `core.entities`.',
        '',
        '- Spawn a cube',
        '- Move it',
        '',
        '1. Test it',
        '2. Reload it',
        '',
        '```js',
        'const cube = true;',
        '```'
    ].join('\n'));

    assert.deepEqual(blocks, [
        { type: 'paragraph', text: 'Use **Grid** with `core.entities`.' },
        { type: 'unordered-list', items: ['Spawn a cube', 'Move it'] },
        { type: 'ordered-list', items: ['Test it', 'Reload it'] },
        { type: 'code', language: 'js', lines: ['const cube = true;'], text: 'const cube = true;' }
    ]);
});

test('AI Dev executes allowlisted world tools through generic core.ui actions', async () => {
    const calls = [];
    const self = {
        id: 'dev-self',
        type: 'core:capsule',
        position: { x: 1, y: 2, z: 3 },
        data: { name: 'DEV' }
    };
    const ui = {
        inspectActiveWorld(options) {
            assert.deepEqual(options, { limit: 100 });
            return {
                context: { type: 'personal' },
                total: 1,
                entities: [{ id: self.id, type: self.type, name: 'DEV' }]
            };
        },
        transformEntity(id, patch, label) {
            calls.push(['transform', id, patch, label]);
            if (id === self.id && patch.position) self.position = { ...patch.position };
            return { id, name: id === self.id ? 'DEV' : 'Cube', ...patch };
        },
        async spawnEntityFromData(type, data, label) {
            calls.push(['spawn', type, data, label]);
            return {
                id: 'created-1',
                type,
                position: data.position,
                data: { name: data.name }
            };
        },
        renameEntity(id, name, label) {
            calls.push(['rename', id, name, label]);
            return { id, name };
        },
        interactEntity(id, source) {
            calls.push(['interact', id, source]);
            return true;
        }
    };
    const instance = Object.assign({}, aiDev, {
        sessionOwnerKey: 'owner-key',
        embodimentId: self.id,
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.users') {
                        return { api: { getCurrentUser: () => ({ publicKey: 'owner-key' }) } };
                    }
                    if (id === 'core.ui') return { api: ui };
                    if (id === 'core.entities') return { api: { get: () => self } };
                    return null;
                }
            }
        },
        async _ensureEmbodiment() { return self; }
    });

    const observed = await instance._executeSpaceTool('grid_observe_space', {});
    assert.equal(observed.result.selfEntityId, self.id);

    const moved = await instance._executeSpaceTool('grid_move_self', {
        offset: { x: 2, y: 0, z: -1 }
    });
    assert.deepEqual(moved.result.entity.position, { x: 3, y: 2, z: 2 });

    const spawned = await instance._executeSpaceTool('grid_spawn_primitive', {
        primitive: 'sphere',
        name: 'Orb',
        color: '#abcdef'
    });
    assert.equal(spawned.result.entityId, 'created-1');
    assert.deepEqual(calls.find((call) => call[0] === 'spawn').slice(1), [
        'core:sphere',
        {
            position: { x: 4.5, y: 2, z: 2 },
            scale: { x: 1, y: 1, z: 1 },
            color: '#abcdef',
            name: 'Orb'
        },
        'DEV create'
    ]);

    await instance._executeSpaceTool('grid_transform_entity', {
        entityId: 'cube-1',
        position: { x: 4, y: 1, z: 5 },
        scale: { x: 2, y: 2, z: 2 }
    });
    await instance._executeSpaceTool('grid_rename_entity', {
        entityId: 'cube-1',
        name: 'Workbench'
    });
    await instance._executeSpaceTool('grid_interact_entity', { entityId: 'button-1' });
    assert.ok(calls.some((call) => call[0] === 'transform' && call[1] === 'cube-1'));
    assert.ok(calls.some((call) => call[0] === 'rename' && call[2] === 'Workbench'));
    assert.ok(calls.some((call) => call[0] === 'interact' && call[2] === 'ai-dev'));
});

test('AI Dev space tools fail closed after the active Grid profile changes', async () => {
    const instance = Object.assign({}, aiDev, {
        sessionOwnerKey: 'original-owner',
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.users') {
                        return { api: { getCurrentUser: () => ({ publicKey: 'different-owner' }) } };
                    }
                    if (id === 'core.ui') {
                        return { api: { inspectActiveWorld: () => ({ total: 0, entities: [] }) } };
                    }
                    return null;
                }
            }
        }
    });

    await assert.rejects(
        instance._executeSpaceTool('grid_observe_space', {}),
        /no longer owns/i
    );
    await assert.rejects(
        instance._executeSpaceTool('grid_run_javascript', {}),
        /unsupported/i
    );
});

test('AI Dev removes its embodiment on space leave', async () => {
    const instance = Object.assign({}, aiDev, { embodimentId: 'agent-1' });
    const removed = [];
    instance.grid = {
        modules: {
            get(id) {
                if (id === 'core.users') {
                    return { api: { getCurrentUser: () => ({ publicKey: 'owner-key' }) } };
                }
                if (id === 'core.entities') {
                    return {
                        api: {
                            getAll: () => [
                                { id: 'agent-1', data: { aiDevAgent: true, owner: 'owner-key' } },
                                { id: 'foreign', data: { aiDevAgent: true, owner: 'peer-key' } }
                            ],
                            remove: (id) => removed.push(id)
                        }
                    };
                }
                return null;
            }
        }
    };

    await instance.onSpaceLeave();

    assert.deepEqual(removed, ['agent-1']);
    assert.equal(instance.embodimentId, null);
});

test('AI Dev upgrades an existing embodiment once and persists its component pair', async () => {
    const entity = {
        id: 'existing-agent',
        data: {
            owner: 'owner-key',
            aiDevAgent: true,
            components: [{
                id: 'sign-id', type: 'text-sign', version: 1, enabled: true,
                properties: { text: 'Codex' }
            }]
        }
    };
    const reconciled = [];
    const commits = [];
    const instance = Object.assign({}, aiDev, {
        embodimentId: null,
        busy: false,
        _setEmbodimentBusy() {}
    });
    instance.grid = {
        modules: {
            get(id) {
                if (id === 'core.users') {
                    return { api: { getCurrentUser: () => ({ publicKey: 'owner-key' }) } };
                }
                if (id === 'core.entities') {
                    return {
                        api: {
                            get: (entityId) => entityId === entity.id ? entity : null,
                            getAll: () => [entity],
                            spawn: async () => null
                        }
                    };
                }
                if (id === 'core.spaces') {
                    return {
                        api: {
                            getContext: () => ({ type: 'personal' }),
                            commitEntityTransform: (entityId, options) =>
                                commits.push({ entityId, options })
                        }
                    };
                }
                if (id === 'core.components') {
                    return { api: { reconcileObject: (value) => reconciled.push(value) } };
                }
                return null;
            }
        }
    };

    assert.equal(await instance._ensureEmbodiment(), entity);
    assert.deepEqual(entity.data.components.map((component) => component.type), [
        'text-sign', AI_DEV_LAUNCHER_COMPONENT_TYPE, 'trigger'
    ]);
    assert.deepEqual(reconciled, [entity]);
    assert.deepEqual(commits, [{
        entityId: entity.id,
        options: { components: true }
    }]);

    assert.equal(await instance._ensureEmbodiment(), entity);
    assert.equal(entity.data.components.length, 3);
    assert.equal(reconciled.length, 1);
    assert.equal(commits.length, 1);
});

test('AI Dev disable and enable remove and restore its embodiment', async () => {
    const calls = [];
    const instance = Object.assign({}, aiDev, {
        _removeEmbodiment: async () => calls.push('remove'),
        _ensureEmbodiment: async () => calls.push('ensure')
    });

    await instance.onDisable();
    await instance.onEnable();

    assert.deepEqual(calls, ['remove', 'ensure']);
});
