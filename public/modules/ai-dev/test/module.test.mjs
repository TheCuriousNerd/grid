// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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

import { UpdateManager } from '../../../../src/modules/core/update/UpdateManager.js';

import aiDev, {
    AI_DEV_INVENTORY_FILE_MIME,
    AI_DEV_WORKSPACE_FILE_MIME,
    AI_DEV_LOCAL_FILE_MIME,
    AI_DEV_LAUNCHER_COMPONENT_TYPE,
    MAX_REVIEW_SOURCE_BYTES,
    MAX_WORKSPACE_CACHE_BYTES,
    MAX_WORKSPACE_FILE_BYTES,
    createAiDevEmbodimentComponents,
    createAiDevLauncherComponentDefinition,
    downloadBrowserFile,
    ensureAiDevEmbodimentComponents,
    filterAndSortWorkspaceFiles,
    isManagedWorkspaceFile,
    manifest,
    materializeWorkspaceFile,
    parseMessageBlocks,
    parseReviewedManifestId,
    pendingApprovalEvents,
    projectTranscriptEvents,
    resolveAgentWebSocketURL,
    snapshotAiDevAttachmentDrop,
    workspaceFileType,
    workspaceReadBytes
} from '../index.js';
import { AgentHost, AI_DEV_LIMIT_RANGES, DEFAULT_AI_DEV_LIMITS } from '../server/index.js';

test('AI Dev saves 4,000 world actions through the server and restores them on reconnect', async () => {
    const stored = new Map();
    const session = { limits: { ...DEFAULT_AI_DEV_LIMITS } };
    const host = Object.assign(Object.create(AgentHost.prototype), {
        adapterOperations: 0, adapterOperationWaiters: new Set()
    });
    const replies = [];
    const socket = { aiSession: session, readyState: 1, send: raw => replies.push(JSON.parse(raw)) };
    const instance = Object.assign({}, aiDev, {
        grid: { storage: {
            get: (key, fallback) => stored.get(key) ?? fallback,
            set: (key, value) => stored.set(key, structuredClone(value))
        } },
        limits: { ...DEFAULT_AI_DEV_LIMITS }, limitsRevision: 0,
        threads: new Map(), status: {},
        _renderAll() {}, _notify() {}, _setDelegationState() {},
        _resumeDelegationReload() {}, _syncThreadBusy() {},
        async _request(type, payload) {
            await host._handleMessage(socket, { type, payload, requestId: 'limits' });
            const reply = replies.pop();
            assert.equal(reply.ok, true);
            return reply.value;
        }
    });
    const view = {
        approvalTimeout: { value: '180' }, turnTimeout: { value: '20' },
        maxSpaceActions: { value: '4000' }, maxAttachments: { value: '8' },
        maxAttachmentSize: { value: '20' }
    };

    await instance._saveLimits(view);
    const expected = {
        approvalTimeoutSeconds: 180, turnTimeoutMinutes: 20,
        maxSpaceActionsPerTurn: 4000, maxAttachmentsPerTurn: 8, maxAttachmentSizeMb: 20
    };
    assert.deepEqual(session.limits, expected);
    assert.deepEqual(stored.get('limits'), expected);

    // A new server session starts with defaults; the profile preference must win.
    session.limits = { ...DEFAULT_AI_DEV_LIMITS };
    await instance._onSocketMessage(JSON.stringify({ type: 'session/ready', payload: {
        limits: session.limits, limitRanges: AI_DEV_LIMIT_RANGES, threads: []
    } }));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(instance.limits, expected);
    assert.deepEqual(session.limits, expected);
    assert.deepEqual(stored.get('limits'), expected);
});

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

test('AI Dev parses only explicit non-core manifest ids from reviewed source', () => {
    assert.equal(parseReviewedManifestId(`
        export const manifest = {
            name: 'Clock',
            id: 'ext.clock',
            version: '1.0.0'
        };
    `), 'ext.clock');
    assert.equal(parseReviewedManifestId(
        `export const manifest = { id: 'core.ui' };`
    ), null);
    assert.equal(parseReviewedManifestId(
        `const manifest = { id: 'ext.hidden' };`
    ), null);
    assert.equal(parseReviewedManifestId(
        `export const manifest = { id: '../escape' };`
    ), null);
});

test('AI Dev materializes bounded workspace bytes from either base64 field or text source', async () => {
    const binary = materializeWorkspaceFile({
        path: 'assets/pixel.bin',
        name: 'pixel.bin',
        size: 4,
        mimeType: 'application/octet-stream',
        modifiedAt: 42
    }, {
        path: 'assets/pixel.bin',
        dataBase64: Buffer.from([0, 1, 2, 255]).toString('base64'),
        size: 4
    });
    assert.equal(binary.name, 'pixel.bin');
    assert.equal(binary.size, 4);
    assert.deepEqual([...new Uint8Array(await binary.arrayBuffer())], [0, 1, 2, 255]);

    const text = materializeWorkspaceFile({
        path: 'notes/readme.md',
        size: 5,
        mimeType: 'text/markdown'
    }, {
        path: 'notes/readme.md',
        source: 'hello',
        size: 5
    });
    assert.equal(await text.text(), 'hello');

    assert.deepEqual(
        [...workspaceReadBytes({ data: Buffer.from('data').toString('base64') })],
        [...new TextEncoder().encode('data')]
    );
    assert.equal(MAX_WORKSPACE_FILE_BYTES, 10 * 1024 * 1024);
    assert.equal(MAX_REVIEW_SOURCE_BYTES, 1024 * 1024);
    assert.throws(
        () => workspaceReadBytes({ size: MAX_WORKSPACE_FILE_BYTES + 1, source: 'x' }),
        /exceeds/i
    );
    assert.throws(
        () => materializeWorkspaceFile({ path: '../private' }, { source: 'x' }),
        /invalid file path/i
    );
});

test('AI Dev workspace files support IDE-style filtering and metadata sorting', () => {
    const files = [
        {
            path: 'references/scene-notes.md',
            name: 'scene-notes.md',
            size: 20,
            modifiedAt: 100,
            category: 'reference',
            mimeType: 'text/markdown'
        },
        {
            path: 'module10.js',
            name: 'module10.js',
            size: 10,
            modifiedAt: 300,
            category: 'workspace',
            mimeType: 'text/javascript'
        },
        {
            path: 'module2.js',
            name: 'module2.js',
            size: 30,
            modifiedAt: 200,
            category: 'workspace',
            mimeType: 'text/javascript'
        }
    ];

    assert.equal(workspaceFileType(files[0]), 'Markdown');
    assert.deepEqual(
        filterAndSortWorkspaceFiles(files).map((file) => file.path),
        ['module2.js', 'module10.js', 'references/scene-notes.md']
    );
    assert.deepEqual(
        filterAndSortWorkspaceFiles(files, {
            query: 'reference markdown',
            sortBy: 'name'
        }).map((file) => file.path),
        ['references/scene-notes.md']
    );
    assert.deepEqual(
        filterAndSortWorkspaceFiles(files, {
            sortBy: 'modified',
            sortDir: 'desc'
        }).map((file) => file.path),
        ['module10.js', 'module2.js', 'references/scene-notes.md']
    );
    assert.deepEqual(
        filterAndSortWorkspaceFiles(files, {
            sortBy: 'size',
            sortDir: 'desc'
        }).map((file) => file.path),
        ['module2.js', 'references/scene-notes.md', 'module10.js']
    );
});

test('AI Dev bounds cached workspace bytes and evicts the least-recent file', () => {
    const instance = Object.assign({}, aiDev, {
        workspaceFileCache: new Map(),
        workspaceFileCacheBytes: 0
    });
    const halfPlus = Math.floor(MAX_WORKSPACE_CACHE_BYTES / 2) + 1;
    instance._cacheWorkspacePreview('first.bin', { file: { size: halfPlus } });
    instance._cacheWorkspacePreview('second.bin', { file: { size: halfPlus } });
    assert.equal(instance.workspaceFileCache.has('first.bin'), false);
    assert.equal(instance.workspaceFileCache.has('second.bin'), true);
    assert.equal(instance.workspaceFileCacheBytes, halfPlus);
});

test('AI Dev browser download uses the workspace filename and releases its object URL', async () => {
    const calls = [];
    const anchor = {
        href: '',
        download: '',
        click: () => calls.push('click'),
        remove: () => calls.push('remove')
    };
    const documentLike = {
        body: { appendChild: (value) => calls.push(['append', value]) },
        createElement: (tag) => {
            assert.equal(tag, 'a');
            return anchor;
        }
    };
    const urlApi = {
        createObjectURL: (file) => {
            calls.push(['url', file.name]);
            return 'blob:workspace';
        },
        revokeObjectURL: (href) => calls.push(['revoke', href])
    };

    assert.equal(downloadBrowserFile(
        new File(['hello'], 'hello.txt', { type: 'text/plain' }),
        documentLike,
        urlApi
    ), true);
    await new Promise((resolve) => queueMicrotask(resolve));
    assert.equal(anchor.download, 'hello.txt');
    assert.equal(anchor.href, 'blob:workspace');
    assert.deepEqual(calls, [
        ['url', 'hello.txt'],
        ['append', anchor],
        'click',
        'remove',
        ['revoke', 'blob:workspace']
    ]);
});

test('AI Dev declares the core surfaces required by its in-world workflow', () => {
    assert.equal(manifest.id, 'ext.ai-dev');
    for (const dependency of [
        'core.console', 'core.ui', 'core.entities', 'core.scene',
        'core.spaces', 'core.files', 'core.storage', 'core.users', 'core.crypto',
        'core.components'
    ]) {
        assert.ok(manifest.dependencies.includes(dependency), dependency);
    }
    assert.equal(manifest.dataLifecycle, true);
});

test('AI Dev factory reset clears its client cache after the server confirms profile cleanup', async () => {
    const removed = [];
    let namespaceClears = 0;
    let closed = 0;
    let requested = null;
    const instance = Object.assign({}, aiDev, {
        grid: {
            storage: {
                clear() { namespaceClears += 1; }
            },
            modules: {
                get(id) {
                    if (id === 'core.storage') {
                        return { api: { remove: (key) => removed.push(key) } };
                    }
                    return null;
                }
            }
        },
        agentName: 'Aster', views: new Set(),
        socket: { close() { closed += 1; } },
        threads: new Map([['thread-1', {}]]),
        events: new Map([['thread-1', [{}]]]),
        currentThreadId: 'thread-1',
        workspaceFiles: [{}],
        workspaceFilesTruncated: true,
        workspaceSelectedPath: 'module.js',
        workspacePreview: {},
        workspaceFileCache: new Map([['module.js', {}]]),
        workspaceFileCacheBytes: 42,
        review: {},
        limits: { maxSpaceActionsPerTurn: 99 },
        limitsRevision: 0,
        busy: true,
        _request: async (type) => {
            requested = type;
            return { cleared: true, deletedThreads: 1 };
        },
        _setEmbodimentBusy() {},
        _renderAll() {}
    });

    const result = await instance.onClearData();

    assert.equal(requested, 'data/clear');
    assert.deepEqual(result, { cleared: true, deletedThreads: 1 });
    assert.equal(namespaceClears, 1);
    assert.deepEqual(removed, ['aiDevCapabilitySession:v1', 'aiDevLimits:v1']);
    assert.equal(instance.threads.size, 0);
    assert.equal(instance.events.size, 0);
    assert.equal(instance.workspaceFileCache.size, 0);
    assert.equal(instance.currentThreadId, null);
    assert.equal(instance.busy, false);
    assert.equal(closed, 1);
    assert.equal(instance.agentName, '');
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
    assert.ok(Math.abs(components[0].properties.offsetY - 0.99) < 1e-9);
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
    assert.ok(Math.abs(components[0].properties.offsetY - 0.99) < 1e-9);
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
    const reviewedArtifacts = [];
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
        storage: { get: (key, fallback) => key === 'spawnAvatar' ? true : fallback },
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
    instance.reviewSharedModule = async (entityId) => reviewedArtifacts.push(entityId);
    await instance.onLoad(grid, ctx);

    assert.equal(instance.avatar, null, 'a fresh profile selects the capsule appearance');
    assert.equal(instance.spawnAvatar, false, 'the old global preference cannot summon in a new space');
    assert.equal(instance.showLauncher, false, 'the circular launcher is opt-in');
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
    const artifactListener = listeners.find(
        (entry) => entry.event === 'module-artifact:review-requested'
    );
    assert.ok(artifactListener);
    artifactListener.handler({ entityId: 'module-chip-1' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(reviewedArtifacts, ['module-chip-1']);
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
    assert.equal(options.title, 'AI Dev');
    options.onDispose();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(disposedView.root, options.content);
});

test('AI Dev syntax checks the reviewed workspace path and installs the exact hash pin', async () => {
    const calls = [];
    const notifications = [];
    const source = `
        export const manifest = { id: 'ext.reviewed-clock', version: '1.0.0' };
        export default { onLoad() {} };
    `;
    const integrity = `sha256-${'a'.repeat(64)}`;
    const storedArtifacts = [];
    const storedManifest = {
        name: 'module.js',
        size: new TextEncoder().encode(source).byteLength,
        mimeType: 'text/javascript',
        hash: 'a'.repeat(64),
        owner: 'owner-key',
        lastModified: 123,
        storageKind: 'copy',
        shareCapability: { version: 1 }
    };
    const moduleMap = new Map([
        ['core.files', {
            api: {
                async storeFile(file) {
                    storedArtifacts.push(file);
                    return storedManifest;
                }
            }
        }]
    ]);
    const modules = {
        async loadOrReloadFromCode(code, options) {
            calls.push(['load', code, options]);
            return { id: options.id };
        },
        async installFromCode(code, options) {
            calls.push(['install', code, options]);
            return { id: options.id };
        }
    };
    const instance = Object.assign({}, aiDev, {
        review: {
            origin: 'workspace',
            path: 'module.js',
            name: 'module.js',
            source,
            integrity,
            moduleId: 'ext.reviewed-clock',
            testOk: false,
            testOutput: 'Not checked',
            checking: false,
            applying: false
        },
        grid: {
            moduleId: 'ext.ai-dev',
            modules: {
                ...modules,
                get: (id) => moduleMap.get(id) || null
            }
        },
        _renderAll() {},
        _notify(message) { notifications.push(message); },
        async _request(type, payload) {
            calls.push([type, payload]);
            assert.equal(type, 'workspace/test');
            assert.deepEqual(payload, { path: 'module.js' });
            return { ok: true, output: '', integrity };
        }
    });

    assert.equal((await instance._syntaxTestReview()).ok, true);
    assert.equal(instance.review.testOk, true);

    const previousWindow = globalThis.window;
    instance._confirmAction = async () => true;
    try {
        await instance._applyReview(false);
        await instance._applyReview(true);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }

    const sessionLoad = calls.find((call) => call[0] === 'load');
    assert.equal(sessionLoad[1], source);
    assert.deepEqual(sessionLoad[2], {
        id: 'ext.reviewed-clock',
        integrity,
        artifact: {
            ...storedManifest,
            fileId: `module-artifact-${'a'.repeat(64)}`,
            integrity,
            origin: 'workspace',
            path: 'module.js'
        },
        externalOnly: true
    });
    const install = calls.find((call) => call[0] === 'install');
    assert.equal(install[1], source);
    assert.equal(install[2].integrity, integrity);
    assert.deepEqual(install[2].artifact, {
        ...storedManifest,
        fileId: `module-artifact-${'a'.repeat(64)}`,
        integrity,
        origin: 'workspace',
        path: 'module.js'
    });
    assert.equal(storedArtifacts.length, 2);
    assert.equal(storedArtifacts[0].name, 'module.js');
    assert.equal(await storedArtifacts[0].text(), source);
    assert.equal(await storedArtifacts[1].text(), source);
    assert.ok(notifications.some((message) => /loaded and installed/i.test(message)));
});

test('AI Dev reports module:load vetoes without claiming a reviewed module loaded', async () => {
    const source = `export const manifest = { id: 'ext.vetoed' }; export default {};`;
    const hash = 'c'.repeat(64);
    const integrity = `sha256-${hash}`;
    const notifications = [];
    const calls = [];
    const review = {
        origin: 'workspace',
        path: 'vetoed.js',
        name: 'vetoed.js',
        source,
        integrity,
        moduleId: 'ext.vetoed',
        testOk: true,
        testOutput: 'Syntax is valid',
        checking: false,
        applying: false
    };
    const modules = {
        get(id) {
            if (id !== 'core.files') return null;
            return {
                api: {
                    async storeFile() {
                        return {
                            name: 'vetoed.js',
                            size: new TextEncoder().encode(source).byteLength,
                            mimeType: 'text/javascript',
                            hash
                        };
                    }
                }
            };
        },
        async loadOrReloadFromCode() {
            calls.push('load');
            return null;
        },
        async installFromCode() {
            calls.push('install');
            return null;
        }
    };
    const instance = Object.assign({}, aiDev, {
        review,
        grid: { moduleId: 'ext.ai-dev', modules },
        _renderAll() {},
        _notify(message) { notifications.push(message); }
    });
    const previousWindow = globalThis.window;
    instance._confirmAction = async () => true;
    try {
        assert.equal(await instance._applyReview(false), null);
        assert.equal(await instance._applyReview(true), null);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }

    assert.deepEqual(calls, ['load', 'install']);
    assert.equal(review.applying, false);
    assert.equal(review.testOk, true);
    assert.equal(review.source, source);
    assert.equal(
        notifications.some((message) =>
            /ext\.vetoed loaded for this session|ext\.vetoed loaded and installed/i.test(message)
        ),
        false
    );
    assert.equal(
        notifications.filter((message) => /module:load hook blocked ext\.vetoed/i.test(message)).length,
        2
    );
    assert.ok(notifications.some((message) => /it was not loaded or installed/i.test(message)));
});

test('AI Dev rejects a workspace syntax result when the file changed after review', async () => {
    const notifications = [];
    const instance = Object.assign({}, aiDev, {
        review: {
            origin: 'workspace',
            path: 'module.js',
            source: `export const manifest = { id: 'ext.clock' };`,
            integrity: `sha256-${'a'.repeat(64)}`,
            moduleId: 'ext.clock',
            testOk: false,
            checking: false
        },
        _renderAll() {},
        _notify(message) { notifications.push(message); },
        async _request() {
            return { ok: true, integrity: `sha256-${'b'.repeat(64)}` };
        }
    });

    assert.equal(await instance._syntaxTestReview(), null);
    assert.equal(instance.review.testOk, false);
    assert.match(instance.review.testOutput, /changed after Review/i);
    assert.ok(notifications.some((message) => /changed after Review/i.test(message)));
});

test('AI Dev places only cached drag bytes through core.files and registers undo and redo', async () => {
    const sourceFile = new File(['workspace'], 'notes.txt', { type: 'text/plain' });
    const spawns = [];
    const removed = [];
    let undoEntry = null;
    const modules = new Map([
        ['core.files', {
            api: {
                async spawnFileEntity(file, position) {
                    spawns.push({ file, position });
                    return { id: `file-${spawns.length}` };
                }
            }
        }],
        ['core.ui', {
            api: { registerUndo(entry) { undoEntry = entry; return true; } }
        }],
        ['core.entities', {
            api: { remove: (id) => removed.push(id) }
        }]
    ]);
    const instance = Object.assign({}, aiDev, {
        workspaceFileCache: new Map([[
            'notes.txt',
            { file: sourceFile, record: { path: 'notes.txt', name: 'notes.txt' } }
        ]]),
        grid: { modules: { get: (id) => modules.get(id) || null } },
        _notify() {}
    });
    const position = { x: 2, y: 1, z: -3 };

    const entity = await instance._placeWorkspaceFile(
        'notes.txt',
        position,
        { requireCached: true }
    );
    assert.equal(entity.id, 'file-1');
    assert.equal(spawns[0].file, sourceFile);
    assert.deepEqual(spawns[0].position, position);
    assert.equal(undoEntry.label, 'place notes.txt');
    undoEntry.undo();
    assert.deepEqual(removed, ['file-1']);
    await undoEntry.redo();
    assert.equal(spawns.length, 2);
    assert.equal(spawns[1].file, sourceFile);

    assert.equal(await instance._placeWorkspaceFile(
        'uncached.txt',
        position,
        { requireCached: true }
    ), null);
});

test('AI Dev Workspace tab exposes explicit review and file handoff controls', async () => {
    const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
    assert.match(source, /setAttribute\('role', 'tablist'\)/);
    assert.match(source, /button\('Chat'\)/);
    assert.match(source, /button\('Workspace'\)/);
    assert.match(source, /button\('Review'/);
    assert.match(source, /button\('Syntax test'/);
    assert.match(source, /button\('Load for session'/);
    assert.match(source, /button\('Load & install'/);
    assert.match(source, /button\('Download'/);
    assert.match(source, /button\('Place in space'/);
    assert.match(source, /button\(\s*'Delete',/);
    assert.match(source, /button\(\s*'Reset',/);
    assert.match(source, /workspaceSearch\.type = 'search'/);
    assert.match(source, /workspaceSortDirection/);
    assert.match(source, /row\.oncontextmenu/);
    assert.match(source, /label: 'Copy Relative Path'/);
    assert.match(source, /label: 'Delete File'/);
    assert.match(source, /label: 'Reset Workspace to Default'/);
    assert.match(source, new RegExp(AI_DEV_WORKSPACE_FILE_MIME.replace(/[/.]/g, '\\$&')));
    assert.match(source, /requireCached: true/);
});

test('AI Dev deletes one confirmed workspace file and protects managed guidance', async () => {
    const requests = [];
    const notifications = [];
    let refreshes = 0;
    const instance = Object.assign({}, aiDev, {
        workspaceFiles: [
            { path: 'assets/notes.txt', name: 'notes.txt', size: 7, category: 'workspace' },
            { path: 'AGENTS.md', name: 'AGENTS.md', size: 9, category: 'workspace' }
        ],
        workspaceFileCache: new Map([[
            'assets/notes.txt',
            { file: { size: 7 }, record: { path: 'assets/notes.txt' } }
        ]]),
        workspaceFileCacheBytes: 7,
        workspaceSelectedPath: 'assets/notes.txt',
        workspacePreview: { record: { path: 'assets/notes.txt' } },
        review: { origin: 'workspace', path: 'assets/notes.txt', source: 'export default {};' },
        _renderAll() {},
        _notify(message) { notifications.push(message); },
        async _request(type, payload) {
            requests.push([type, payload]);
            return { path: payload.path, deleted: true };
        },
        async _refreshWorkspaceFiles() {
            refreshes += 1;
            return [];
        }
    });

    const previousWindow = globalThis.window;
    try {
        instance._confirmAction = async () => false;
        assert.equal(await instance._deleteWorkspaceFile('assets/notes.txt'), false);
        assert.deepEqual(requests, [], 'a declined confirmation deletes nothing');
        assert.equal(refreshes, 0);

        instance._confirmAction = async () => true;
        assert.equal(await instance._deleteWorkspaceFile('AGENTS.md'), false);
        assert.equal(await instance._deleteWorkspaceFile('../authorized-profiles.json'), false);
        assert.deepEqual(requests, [], 'managed and out-of-sandbox paths never reach the server');

        assert.equal(await instance._deleteWorkspaceFile('assets/notes.txt'), true);
        assert.deepEqual(requests, [['workspace/delete', { path: 'assets/notes.txt' }]]);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }

    assert.equal(refreshes, 1);
    assert.equal(instance.workspaceFileCache.size, 0);
    assert.equal(instance.workspaceFileCacheBytes, 0);
    assert.equal(instance.workspaceSelectedPath, null);
    assert.equal(instance.workspacePreview, null);
    assert.equal(instance.review, null, 'a review of the deleted file is dropped');
    assert.ok(notifications.some((message) => /Deleted assets\/notes\.txt/.test(message)));
    assert.ok(notifications.some((message) => /managed guidance/i.test(message)));
    assert.equal(isManagedWorkspaceFile('README.md'), true);
    assert.equal(isManagedWorkspaceFile('references/HOT_RELOAD.md'), false);
});

test('AI Dev workspace reset clears cached bytes, review, and pending attachments', async () => {
    const requests = [];
    const notifications = [];
    let refreshes = 0;
    const view = {
        attachments: [{ attachmentId: 'pending-1' }],
        uploadingFiles: 0,
        fileTasks: new Set()
    };
    const instance = Object.assign({}, aiDev, {
        views: new Set([view]),
        workspaceFiles: [{ path: 'module.js', name: 'module.js', size: 4 }],
        workspaceFileCache: new Map([['module.js', { file: { size: 4 } }]]),
        workspaceFileCacheBytes: 4,
        workspaceSelectedPath: 'module.js',
        workspacePreview: { record: { path: 'module.js' } },
        review: { origin: 'workspace', path: 'module.js', source: 'export default {};' },
        _renderAll() {},
        _notify(message) { notifications.push(message); },
        async _request(type, payload) {
            requests.push([type, payload]);
            return { reset: true, removed: 3 };
        },
        async _refreshWorkspaceFiles() {
            refreshes += 1;
            return [];
        }
    });

    const previousWindow = globalThis.window;
    try {
        instance._confirmAction = async () => false;
        assert.equal(await instance._resetWorkspace(), false);
        assert.deepEqual(requests, [], 'a declined confirmation resets nothing');

        instance._confirmAction = async () => true;
        assert.equal(await instance._resetWorkspace(), true);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }

    assert.deepEqual(requests, [['workspace/reset', undefined]]);
    assert.equal(refreshes, 1);
    assert.equal(instance.workspaceFileCache.size, 0);
    assert.equal(instance.workspaceFileCacheBytes, 0);
    assert.equal(instance.workspaceSelectedPath, null);
    assert.equal(instance.workspacePreview, null);
    assert.equal(instance.review, null);
    assert.deepEqual(view.attachments, [], 'trays holding removed workspace copies are cleared');
    assert.ok(notifications.some((message) => /Workspace reset to default/.test(message)));
    assert.ok(notifications.some((message) => /removed 3 top-level entries/.test(message)));
});

test('AI Dev drops the composer chip of a deleted pending import', async () => {
    const notifications = [];
    const renders = [];
    const view = {
        attachments: [{ attachmentId: 'pending-1' }, { attachmentId: 'pending-2' }],
        uploadingFiles: 0,
        fileTasks: new Set()
    };
    const instance = Object.assign({}, aiDev, {
        views: new Set([view]),
        workspaceFiles: [{ path: 'import-pending-1-notes.txt', name: 'notes.txt', size: 7 }],
        workspaceFileCache: new Map(),
        workspaceFileCacheBytes: 0,
        workspaceSelectedPath: null,
        workspacePreview: null,
        review: null,
        _renderAll() {},
        _renderView(target) { renders.push(target); },
        _notify(message) { notifications.push(message); },
        async _request(type, payload) {
            return { path: payload.path, deleted: true, droppedAttachmentIds: ['pending-1'] };
        },
        async _refreshWorkspaceFiles() { return []; }
    });

    const previousWindow = globalThis.window;
    instance._confirmAction = async () => true;
    try {
        assert.equal(await instance._deleteWorkspaceFile('import-pending-1-notes.txt'), true);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }

    // The server dropped the attachment with the file; a chip left behind
    // would send an attachmentId the session no longer has.
    assert.deepEqual(view.attachments, [{ attachmentId: 'pending-2' }]);
    assert.deepEqual(renders, [view]);
    assert.ok(notifications.some((message) => /removed it from the unsent attachments/.test(message)));
});

test('AI Dev refuses to reset the workspace while a file transfer is in flight', async () => {
    const requests = [];
    const notifications = [];
    const uploading = { attachments: [], uploadingFiles: 1, fileTasks: new Set() };
    const reading = { attachments: [], uploadingFiles: 0, fileTasks: new Set([Promise.resolve()]) };
    const instance = Object.assign({}, aiDev, {
        views: new Set([uploading]),
        workspaceFileCache: new Map([['module.js', { file: { size: 4 } }]]),
        workspaceFileCacheBytes: 4,
        review: null,
        _renderAll() {},
        _notify(message) { notifications.push(message); },
        async _request(type) {
            requests.push(type);
            return { reset: true, removed: 0 };
        },
        async _refreshWorkspaceFiles() { return []; }
    });

    const previousWindow = globalThis.window;
    instance._confirmAction = async () => true;
    try {
        // An upload that completes after the reset would write a fresh import
        // into the rebuilt sandbox and re-arm its tray.
        assert.equal(await instance._resetWorkspace(), false);
        instance.views = new Set([reading]);
        assert.equal(await instance._resetWorkspace(), false);
        instance.views = new Set([{ attachments: [], uploadingFiles: 0, fileTasks: new Set() }]);
        assert.equal(await instance._resetWorkspace(), true);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }

    assert.deepEqual(requests, ['workspace/reset'], 'a pending transfer never reaches the server');
    assert.equal(instance.workspaceFileCache.size, 0);
    assert.equal(
        notifications.filter((message) => /Wait for the pending file uploads/.test(message)).length,
        2
    );
});

test('AI Dev surfaces a failed workspace reset without discarding local state', async () => {
    const notifications = [];
    let refreshes = 0;
    const instance = Object.assign({}, aiDev, {
        views: new Set(),
        workspaceFileCache: new Map([['module.js', { file: { size: 4 } }]]),
        workspaceFileCacheBytes: 4,
        workspaceSelectedPath: 'module.js',
        review: { origin: 'workspace', path: 'module.js', source: 'export default {};' },
        _renderAll() {},
        _notify(message) { notifications.push(message); },
        async _request() {
            throw new Error('Stop the active Codex turn before resetting the workspace');
        },
        async _refreshWorkspaceFiles() {
            refreshes += 1;
            return [];
        }
    });

    const previousWindow = globalThis.window;
    instance._confirmAction = async () => true;
    try {
        assert.equal(await instance._resetWorkspace(), false);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }

    assert.equal(refreshes, 0);
    assert.equal(instance.workspaceFileCache.size, 1);
    assert.equal(instance.workspaceSelectedPath, 'module.js');
    assert.ok(instance.review);
    assert.ok(notifications.some((message) =>
        /Reset failed: Stop the active Codex turn/.test(message)));
});

test('AI Dev resolves Inventory, local-library, and space files as private attachments', async () => {
    const entities = new Map([[
        'space-file',
        {
            id: 'space-file',
            type: 'core:file',
            data: {
                hash: 'c'.repeat(64),
                name: 'space-notes.txt',
                mimeType: 'text/plain',
                lastModified: 30
            }
        }
    ]]);
    const moduleMap = new Map([
        ['core.inventory', {
            api: {
                async readFiles(records) {
                    assert.deepEqual(records, [{ cid: 'inventory-file', path: [] }]);
                    return [{
                        meta: {
                            name: 'inventory-notes.txt',
                            mimeType: 'text/plain',
                            lastModified: 10
                        },
                        blob: new Blob(['inventory'], { type: 'text/plain' })
                    }];
                }
            }
        }],
        ['core.files', {
            api: {
                async ensureBlob(fileId, meta) {
                    if (fileId === 'space-file') {
                        assert.equal(meta, entities.get(fileId).data);
                        return new Blob(['space'], { type: 'text/plain' });
                    }
                    assert.equal(fileId, null);
                    assert.equal(meta.hash, 'b'.repeat(64));
                    return new Blob(['local'], { type: 'text/plain' });
                }
            }
        }],
        ['core.entities', {
            api: { get: (id) => entities.get(id) || null }
        }]
    ]);
    const instance = Object.assign({}, aiDev, {
        grid: { modules: { get: (id) => moduleMap.get(id) || null } }
    });

    const inventorySnapshot = snapshotAiDevAttachmentDrop({
        types: [AI_DEV_INVENTORY_FILE_MIME],
        getData: () => JSON.stringify({
            records: [{ cid: 'inventory-file', path: [] }]
        })
    });
    const [inventoryFile] = await instance._resolveGridAttachmentFiles(
        inventorySnapshot
    );
    assert.equal(inventoryFile.name, 'inventory-notes.txt');
    assert.equal(await inventoryFile.text(), 'inventory');

    const localSnapshot = snapshotAiDevAttachmentDrop({
        types: [AI_DEV_LOCAL_FILE_MIME],
        getData: () => JSON.stringify({
            file: {
                hash: 'b'.repeat(64),
                name: 'local-notes.txt',
                mimeType: 'text/plain',
                lastModified: 20
            }
        })
    });
    const [localFile] = await instance._resolveGridAttachmentFiles(localSnapshot);
    assert.equal(localFile.name, 'local-notes.txt');
    assert.equal(await localFile.text(), 'local');

    const [spaceFile] = await instance._resolveGridAttachmentFiles({
        kind: 'world',
        entityIds: ['space-file']
    });
    assert.equal(spaceFile.name, 'space-notes.txt');
    assert.equal(await spaceFile.text(), 'space');
});

test('AI Dev chat advertises and preserves internal file drops', async () => {
    const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
    assert.match(source, /root\.dataset\.gridEntityDrop = 'core:file'/);
    assert.match(source, /preserveEntities\?\.\(entityIds\)/);
    assert.match(source, /Drop files from the space, Inventory, or your computer/);
    assert.ok(manifest.dependencies.includes('core.inventory'));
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

    assert.deepEqual(items.map((item) => item.type), ['activity', 'message', 'message']);
    assert.deepEqual(items.filter(item=>item.type==='message').map((item) => [item.role, item.text]), [
        ['user', 'Build a clock'],
        ['assistant', 'I can do that.']
    ]);
    assert.deepEqual(items[0].entries.map((entry) => [entry.label, entry.text]), [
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
    assert.equal(items[1].title, 'Blocked by Grid policy');
    assert.match(items[1].text, /No user rejection was recorded/);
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
        data: { name: 'DEV', owner: 'owner-key', aiDevAgent: true }
    };
    const ui = { runWorldMutation: work => work(),
        inspectActiveWorld(options) {
            assert.ok(options.limit === 25 || (options.limit === 1 && options.entityId === self.id));
            return {
                context: { type: 'personal' },
                total: 1,
                entities: [{ id: self.id, type: self.type, name: 'DEV', canModify: true }]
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
        },
        removeEntity(id, label) {
            calls.push(['remove', id, label]);
            return id === 'created-1';
        }
    };
    const instance = Object.assign({}, aiDev, {
        sessionOwnerKey: 'owner-key',
        embodimentId: self.id,
        spawnAvatar: true, avatarWalkMode: false,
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
            rotation: { x: 0, y: 0, z: 0 },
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
    assert.deepEqual((await instance._executeSpaceTool('grid_remove_entity', {
        entityId: 'created-1'
    })).result, { entityId: 'created-1', removed: true });
    assert.ok(calls.some((call) => call[0] === 'remove' && call[2] === 'DEV remove'));
    await assert.rejects(instance._executeSpaceTool('grid_remove_entity', {
        entityId: 'denied'
    }), /did not allow/);
    await assert.rejects(instance._executeSpaceTool('grid_remove_entity', {
        entityId: self.id
    }), /own presence/);
});

test('AI Dev inspection supports targeted verification and bounds large UTF-8 pages', async () => {
    const calls = [];
    const entities = Array.from({ length: 25 }, (_, i) => ({
        id: `object-${String(i).padStart(2, '0')}`, name: '界'.repeat(512), owner: 'x'.repeat(4096)
    }));
    const instance = Object.assign({}, aiDev, {
        sessionOwnerKey: 'owner', embodimentId: 'self',
        grid: { modules: { get(id) {
            if (id === 'core.users') return { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } };
            if (id === 'core.ui') return { api: { inspectActiveWorld(options) {
                calls.push(options);
                if (options.entityId === 'self') return { entities: [{ id: 'self' }] };
                return { total: 25, matchedTotal: 25, truncated: false, nextCursor: null, entities };
            } } };
            throw new Error('Inspection must not read the raw entity registry');
        } } }
    });
    const { result } = await instance._executeSpaceTool('grid_observe_space', {
        query: 'cube', after: 'previous', limit: 25
    });
    assert.deepEqual(calls[0], { query: 'cube', after: 'previous', limit: 25 });
    assert.equal(result.selfEntityId, 'self', 'self need not appear on the requested page');
    assert.equal(result.truncated, true);
    assert.equal(result.nextCursor, result.entities.at(-1).id);
    assert.ok(result.entities.length > 0 && result.entities.length < 25);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 64 * 1024);
    assert.equal(entities.length, 25, 'inspection must not mutate its source');
    for (const args of [{ limit: 26 }, { limit: 1.5 }, { query: {} }, { after: '' },
        { entityId: 'x'.repeat(161) }, { includePrivate: true }]) {
        await assert.rejects(instance._executeSpaceTool('grid_observe_space', args));
    }
    instance.disposed = true;
    await assert.rejects(instance._executeSpaceTool('grid_observe_space', {}), /no longer active/);
});

test('AI Dev module inspection reads live lifecycle state without exposing manifest internals', async () => {
    let state = 'loaded';
    const instance = Object.assign({}, aiDev, {
        sessionOwnerKey: 'owner',
        grid: { modules: {
            get: () => ({ api: { getCurrentUser: () => ({ publicKey: 'owner' }) } }),
            list: () => [{ id: 'ext.clock', state, manifest: {
                name: 'Clock', version: '1.0.0', config: { secret: 'private-value' }
            } }]
        } }
    });
    const first = await instance._executeSpaceTool('grid_inspect_modules', { moduleId: 'ext.clock' });
    assert.deepEqual(first.result.modules, [{
        id: 'ext.clock', name: 'Clock', version: '1.0.0', state: 'loaded'
    }]);
    assert.doesNotMatch(JSON.stringify(first), /private-value|config/);
    state = 'disabled';
    assert.equal((await instance._executeSpaceTool('grid_inspect_modules', {}))
        .result.modules[0].state, 'disabled');
    assert.equal((await instance._executeSpaceTool('grid_inspect_modules', { moduleId: 'ext.missing' }))
        .result.total, 0);
    instance.grid.modules.list = () => Array.from({ length: 30 }, (_, index) => ({
        id: `ext.module-${String(29 - index).padStart(2, '0')}`, state: 'active', manifest: {}
    }));
    const page = (await instance._executeSpaceTool('grid_inspect_modules', {})).result;
    const next = (await instance._executeSpaceTool('grid_inspect_modules', { after: page.nextCursor })).result;
    assert.equal(page.total, 30);
    assert.equal(page.modules.length, 25);
    assert.equal(page.truncated, true);
    assert.equal(next.modules.length, 5);
    assert.equal(next.nextCursor, null);
    assert.equal(new Set([...page.modules, ...next.modules].map((entry) => entry.id)).size, 30);
    await assert.rejects(instance._executeSpaceTool('grid_inspect_modules', { moduleId: '' }));
    instance.sessionOwnerKey = 'different-owner';
    await assert.rejects(instance._executeSpaceTool('grid_inspect_modules', {}), /no longer owns/);
    await assert.rejects(instance._executeSpaceTool('grid_remove_entity', { entityId: 'cube' }), /no longer owns/);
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

test('AI Dev leaves its embodiment in the space for persistence and other visitors', async () => {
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

    assert.deepEqual(removed, []);
    assert.equal(instance.embodimentId, null);
    assert.equal(instance.embodimentSpaceChanging, true);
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
        spawnAvatar: true,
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

    const resolveModule = instance.grid.modules.get;
    const moduleCache = new Map();
    instance.grid.modules.get = id => {
        if (!moduleCache.has(id)) moduleCache.set(id, resolveModule(id));
        return moduleCache.get(id);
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

test('AI Dev disable removes its embodiment and enable only adopts the current space', async () => {
    const calls = [];
    const instance = Object.assign({}, aiDev, {
        _removeEmbodiment: async () => calls.push('remove'),
        onSpaceEnter: async () => calls.push('adopt')
    });

    await instance.onDisable();
    await instance.onEnable();

    assert.deepEqual(calls, ['remove', 'adopt']);
});

test('delegation setup cannot overwrite a reloaded module and disabling revokes access', async () => {
    let finish;
    const calls = [];
    const instance = Object.assign({}, aiDev, {
        ctx: { signal: new AbortController().signal }, disposed: false,
        delegation: { enabled: false }, delegationUpdating: false,
        _request: () => new Promise((resolve) => { finish = resolve; }),
        _renderAll: () => calls.push('render'), _notify: () => calls.push('notify')
    });
    const pending = instance._setDelegationEnabled(true);
    instance.ctx = { signal: new AbortController().signal };
    instance.delegationUpdating = false;
    finish({ enabled: true });
    await pending;
    assert.equal(instance.delegation.enabled, false);
    assert.deepEqual(calls, ['render']);
    instance.socketReady = true;
    instance._request = async (method, args) => calls.push([method, args]);
    instance._removeEmbodiment = async () => calls.push('remove');
    await instance.onDisable();
    assert.deepEqual(calls.slice(1), [['delegation/set', { enabled: false }], 'remove']);
});

function inspectionHarness() {
    const scene = {
        renderer: { domElement: { width: 2400, height: 1800 }, xr: { isPresenting: false } },
        api: {
            getRenderCamera: () => ({ position: { x: 1, y: 2, z: 3 }, quaternion: { x: 0, y: 0, z: 0, w: 1 }, isPerspectiveCamera: true, fov: 60, aspect: 4 / 3 }),
            captureCameraFrame: ({ width, height }) => ({ width, height, toDataURL: () => 'data:image/jpeg;base64,/9j/2Q==' }),
            getPerformanceStatus: () => ({ renderQuality: 'auto', averageFrameMs: 10, estimatedFps: 100, render: { calls: 4, triangles: 12 }, secret: 'private-performance' })
        }
    };
    const world = [{ id: 'visible', name: 'Cube' }];
    const modules = new Map([
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } }],
        ['core.scene', scene],
        ['core.ui', { api: {
            getSelectedObjectIds: () => ['visible', 'inactive'],
            inspectActiveWorld: ({ entityId } = {}) => ({ entities: entityId ? world.filter(e => e.id === entityId) : world, total: 1 })
        } }],
        ['core.network', { api: { getDiagnostics: () => ({ connection: { status: 'connected', host: 'secret-host', clientId: 'private-user' }, latency: { last: 5 }, log: ['private-network-log'] }) } }]
    ]);
    const instance = Object.assign({}, aiDev, {
        disposed: false, ctx: { signal: new AbortController().signal }, sessionOwnerKey: 'owner',
        diagnosticStartedAt: 123, diagnosticErrors: Array.from({ length: 30 }, (_, index) => ({ sequence: index + 10, message: 'Failure' })),
        inspectionInFlight: new Set(), delegation: { enabled: true, connectionId: 'current' },
        grid: { modules: { get: id => modules.get(id), list: () => [{ id: 'core.scene', state: 'active', manifest: { name: 'Scene', version: '1', private: 'secret-module' } }] } }
    });
    return { instance, scene, modules };
}

test('direct Grid context filters inactive selections and diagnostics exclude private runtime fields', async () => {
    const { instance, modules } = inspectionHarness();
    const context = await instance._inspectGrid('context', {});
    assert.deepEqual(context.selection.entityIds, ['visible']);
    assert.deepEqual(context.camera.position, { x: 1, y: 2, z: 3 });
    assert.equal(context.modules.modules[0].id, 'core.scene');
    const diagnostics = await instance._inspectGrid('diagnostics', {});
    assert.equal(diagnostics.errors.length, 25);
    assert.equal(diagnostics.historyTruncated, true);
    assert.equal(diagnostics.hasMore, true);
    assert.equal(diagnostics.performance.estimatedFps, 100);
    assert.equal(diagnostics.network.latency.last, 5);
    assert.doesNotMatch(JSON.stringify([context, diagnostics]), /secret-|private-/);
    const next = await instance._inspectGrid('diagnostics', { afterSequence: diagnostics.nextSequence });
    assert.equal(next.errors.length, 5);
    await assert.rejects(instance._inspectGrid('diagnostics', { afterSequence: -1 }), /cursor/);
    await assert.rejects(instance._inspectGrid('context', { arbitrary: true }), /arguments/);
    modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: 'other' }) } });
    await assert.rejects(instance._inspectGrid('context', {}), /no longer owns/);
});

test('scene screenshots preserve aspect, bound bytes, and refuse XR or unavailable capture', async () => {
    const { instance, scene } = inspectionHarness();
    const image = await instance._inspectGrid('screenshot', {});
    assert.equal(image.width, 960);
    assert.equal(image.height, 720);
    assert.equal(image.scope, '3d-scene-only');
    assert.equal(image.mimeType, 'image/jpeg');
    scene.renderer.xr.isPresenting = true;
    await assert.rejects(instance._inspectGrid('screenshot', {}), /XR/);
    scene.renderer.xr.isPresenting = false;
    scene.api.captureCameraFrame = () => ({ toDataURL: () => 'data:image/jpeg;base64,' + 'A'.repeat(750001) });
    await assert.rejects(instance._inspectGrid('screenshot', {}), /size limit/);
    scene.api.captureCameraFrame = undefined;
    await assert.rejects(instance._inspectGrid('screenshot', {}), /unavailable/);
});

test('inspection responses cannot survive profile changes or a revoked connection', async () => {
    const { instance } = inspectionHarness();
    const replies = [];
    instance._request = async (...args) => replies.push(args);
    let finish;
    instance._inspectGrid = () => new Promise(resolve => { finish = resolve; });
    await instance._handleInspectionRequest({ requestId: 'old', connectionId: 'old', method: 'context' });
    assert.equal(instance.inspectionInFlight.size, 0);
    const pending = instance._handleInspectionRequest({ requestId: 'live', connectionId: 'current', method: 'context' });
    instance.delegation = { enabled: false };
    finish({ privateResult: true });
    await pending;
    assert.deepEqual(replies, []);
    assert.equal(instance.inspectionInFlight.size, 0);
});

test('concurrent delegated turns retain busy state and Stop targets remaining work', async () => {
    const interrupted = [];
    const instance = Object.assign({}, aiDev, {
        threads: new Map(['a', 'b'].map(threadId => [threadId, { threadId }])),
        events: new Map(), currentThreadId: 'a', views: [],
        _renderAll() {}, _setEmbodimentBusy(value) { this.busy = value; },
        async _request(method, args) { interrupted.push([method, args.threadId]); }
    });
    const event = (threadId, kind, turnId) => instance._onSocketMessage(JSON.stringify({
        type: 'thread/event', payload: { threadId, kind, turnId }
    }));
    await event('a', 'turn-started', 'a1');
    await event('b', 'turn-started', 'b1');
    await event('a', 'turn-completed', 'a1');
    assert.equal(instance.busy, true);
    await instance._stopTurn();
    assert.deepEqual(interrupted, [['turn/interrupt', 'b']]);
    await event('b', 'turn-completed', 'old-turn');
    assert.equal(instance.busy, true, 'stale completion cannot clear a newer turn');
    await event('b', 'turn-completed', 'b1');
    assert.equal(instance.busy, false);
});

test('filtered observation summary distinguishes matching and active totals', async () => {
    const instance = Object.assign({}, aiDev, {
        sessionOwnerKey: 'owner',
        grid: { modules: { get(id) {
            if (id === 'core.users') return { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } };
            if (id === 'core.ui') return { api: { inspectActiveWorld: () => ({
                total: 100, matchedTotal: 3, entities: [{ id: 'match' }], truncated: true
            }) } };
        } } }
    });
    const value = await instance._executeSpaceTool('grid_observe_space', { query: 'cube', after: 'earlier' });
    assert.equal(value.summary, 'Observed 1 of 3 matching Grid objects (100 active total)');
});

test('batch authoring validates before mutation and forwards authored rotation and lifecycle guard', async () => {
    const calls = [];
    const ui = { runWorldMutation: work => work(), async spawnEntityGraphFromData(records, label, options) {
        calls.push({ records, label, options });
        return records.map(r => ({ id: r.data.id, data: r.data, position: r.data.position }));
    } };
    const spaces = { getContext: () => ({ type: 'personal' }), getActiveLayer: () => 2 };
    let owner = 'owner';
    const instance = Object.assign({}, aiDev, { sessionOwnerKey: owner, ctx: { signal: new AbortController().signal },
        grid: { modules: { get: id => id === 'core.ui' ? { api: ui } : id === 'core.spaces' ? { api: spaces }
            : id === 'core.users' ? { api: { getCurrentUser: () => ({ publicKey: owner }) } } : null } } });
    const item = { primitive: 'torus', position: { x: 1, y: 2, z: 3 }, rotation: { x: 0.4, y: 0, z: 0 }, torusTube: 0.02, torusRadius: 1.5 };
    await assert.rejects(instance._executeSpaceTool('grid_create_batch', { objects: [item, { ...item, torusTube: -1 }] }));
    assert.equal(calls.length, 0, 'invalid tail cannot partially place a batch');
    await assert.rejects(instance._executeSpaceTool('grid_create_batch', { objects: Array(33).fill(item) }));
    const result = await instance._executeSpaceTool('grid_create_batch', { objects: [item, { primitive: 'cube', position: item.position }] });
    assert.equal(result.result.entities.length, 2);
    assert.deepEqual(calls[0].records[0].data.rotation, item.rotation);
    assert.equal(calls[0].records[0].data.torusTube, 0.02);
    assert.deepEqual(calls[0].records[1].data.rotation, { x: 0, y: 0, z: 0 });
    assert.notEqual(calls[0].records[0].data.id, calls[0].records[1].data.id);
    assert.equal(calls[0].options.isCurrent(), true);
    owner = 'other';
    assert.equal(calls[0].options.isCurrent(), false);
});

test('authoring components enforce property allowlists, keep toggle actions local, and use revisioned undo', async () => {
    let components = [], revision = 'before';
    let owner = 'owner';
    const transactions = [], history = [];
    const api = {
        getComponentsWithRevision: () => ({ components: structuredClone(components), revision }),
        async applyComponentTransaction(target, operations, options) {
            transactions.push({ target, operations, options });
            components = operations.map(op => ({ id: op.id, type: op.type, enabled: op.enabled !== false, properties: op.properties }));
            revision = 'after';
            return { components: structuredClone(components), revision };
        },
        async restoreComponentsSnapshot(target, snapshot, options) {
            assert.equal(options.expectedRevision, revision);
            components = structuredClone(snapshot); revision += '-restored'; return true;
        },
        getComponentRevision: () => revision
    };
    const ui = { runWorldMutation: work => work(), inspectActiveWorld: () => ({ entities: [{ id: 'object', canModify: true }] }), registerUndo: entry => history.push(entry) };
    const instance = Object.assign({}, aiDev, { sessionOwnerKey: 'owner',
        grid: { modules: { get: id => id === 'core.components' ? { api } : id === 'core.ui' ? { api: ui }
            : id === 'core.users' ? { api: { getCurrentUser: () => ({ publicKey: owner }) } } : null } } });
    for (const properties of [{ intensity: 100 }, { url: 'https://example.com' }, { castShadow: true }]) {
        await assert.rejects(instance._executeSpaceTool('grid_configure_component', { entityId: 'object', type: 'light', properties }));
    }
    assert.equal(transactions.length, 0);
    for (const properties of [{ shaderFragmentBody: 'outgoingLight = vec3(1.);' }, { shaderPreset: 'custom' },
        { shaderScale: 0 }, { shaderSpeed: 5 }, { shaderColorA: 'url(secret)' }]) {
        await assert.rejects(instance._executeSpaceTool('grid_configure_component', { entityId: 'object', type: 'material-surface', properties }));
    }
    const value = await instance._executeSpaceTool('grid_configure_component', { entityId: 'object', type: 'light', properties: { intensity: 3, color: '#00ffff' }, toggleLabel: 'Toggle light' });
    const trigger = transactions[0].operations[1];
    assert.equal(trigger.properties.audience, 'owner');
    assert.deepEqual(trigger.properties.actions, [{ type: 'toggle-component', target: { kind: 'component', componentId: value.result.componentId } }]);
    assert.equal(transactions[0].options.expectedRevision, 'before');
    await history[0].undo(); assert.equal(components.length, 0);
    await history[0].redo(); assert.equal(components.length, 2);
    assert.equal(transactions[0].options.isCurrent(), true);
    owner = instance.sessionOwnerKey = 'replacement-owner';
    assert.equal(transactions[0].options.isCurrent(), false, 'a replacement session must not inherit an in-flight edit');
});

test('named save returns only metadata and captures active-world cancellation', async () => {
    let options, layer = 2;
    const spaces = { getActiveLayer: () => layer, getContext: () => ({ type: 'personal' }),
        async createWorldSave(name, preview, value) { options = value; return { id: 'save', name, snapshot: { secret: 'private' } }; } };
    const instance = Object.assign({}, aiDev, { sessionOwnerKey: 'owner',
        grid: { modules: { get: id => id === 'core.spaces' ? { api: spaces } : id === 'core.ui' ? { api: { runWorldMutation: work => work() } }
            : id === 'core.users' ? { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } } : null } } });
    const result = await instance._executeSpaceTool('grid_save_space', { name: 'Orbit Garden' });
    assert.deepEqual(result.result, { saveId: 'save', name: 'Orbit Garden' });
    assert.equal(options.isCurrent(), true); layer = 3; assert.equal(options.isCurrent(), false);
    await assert.rejects(instance._executeSpaceTool('grid_save_space', { name: 'x', overwrite: true }));
});

test('natural material authoring selects default palettes and explicit colors opt into customization', async () => {
    const calls = [];
    const api = {
        getComponentsWithRevision: () => ({ components: [], revision: 'before' }),
        async applyComponentTransaction(target, operations) {
            calls.push(operations[0]);
            return { revision: 'after', components: [{ ...operations[0], enabled: true }] };
        }
    };
    const ui = { runWorldMutation: work => work(), inspectActiveWorld: () => ({ entities: [{ id: 'sample', canModify: true }] }), registerUndo() {} };
    const instance = Object.assign({}, aiDev, { sessionOwnerKey: 'owner',
        grid: { modules: { get: id => id === 'core.components' ? { api } : id === 'core.ui' ? { api: ui }
            : id === 'core.users' ? { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } } : null } } });
    const configure = properties => instance._executeSpaceTool('grid_configure_component', {
        entityId: 'sample', type: 'material-surface', properties
    });
    for (const shaderPreset of ['stone', 'dirt', 'grass', 'water', 'wood', 'floorboards']) {
        const result = await configure({ mode: 'surface-shader', shaderPreset, shaderRotation: 90, shaderRelief: 0.7 });
        assert.equal(result.result.properties.shaderUsePresetPalette, true);
        assert.equal(result.result.properties.shaderRotation, 90);
        assert.equal(result.result.properties.shaderRelief, 0.7);
    }
    await configure({ shaderPreset: 'water', shaderColorA: '#008877' });
    assert.equal(calls.at(-1).properties.shaderUsePresetPalette, false);
    await configure({ shaderPreset: 'water', shaderColorA: '#008877', shaderUsePresetPalette: true });
    assert.equal(calls.at(-1).properties.shaderUsePresetPalette, true, 'explicit palette selection takes precedence');
    for (const properties of [{ shaderRotation: 361 }, { shaderRelief: -0.1 }, { shaderUsePresetPalette: 'true' }]) {
        await assert.rejects(configure(properties));
    }
});

test('chat history retains early messages across thousands of streamed chunks', async () => {
    const { createChatHistory, appendChatHistory } = await import('../index.js');
    const history = createChatHistory();
    let sequence = 1;
    appendChatHistory(history, { kind: 'user-message', threadId: 'long', text: 'The first prompt', sequence: sequence++ });
    for (let turn = 0; turn < 20; turn++) {
        for (let chunk = 0; chunk < 600; chunk++) {
            appendChatHistory(history, { kind: 'assistant-delta', threadId: 'long', turnId: String(turn),
                itemId: 'reply', delta: `${chunk},`, sequence: sequence++ });
        }
    }
    assert.equal(history.events.length, 21);
    assert.equal(history.truncated, false);
    const items = projectTranscriptEvents(history.events);
    assert.equal(items[0].text, 'The first prompt');
    assert.equal(items.length, 21);
    assert.equal(items[1].text, Array.from({ length: 600 }, (_, i) => `${i},`).join(''));
    assert.equal(items[1].event.firstSequence, 2);
    const restored = createChatHistory(JSON.parse(JSON.stringify(history.events)));
    assert.deepEqual(projectTranscriptEvents(restored.events), items);
});

test('chat retention reports its bound and does not merge different turns or activity into a reply', async () => {
    const { createChatHistory, appendChatHistory, CHAT_HISTORY_LIMITS } = await import('../index.js');
    const history = createChatHistory();
    for (let i = 0; i <= CHAT_HISTORY_LIMITS.events; i++) {
        appendChatHistory(history, { kind: 'user-message', text: `Message ${i}`, sequence: i + 1 });
    }
    assert.equal(history.truncated, true);
    assert.equal(history.events.length, CHAT_HISTORY_LIMITS.events);
    assert.ok(history.bytes <= CHAT_HISTORY_LIMITS.bytes);
    const interleaved = createChatHistory([
        { kind: 'assistant-delta', turnId: 'a', delta: 'One' },
        { kind: 'command-output', turnId: 'a', delta: 'Log' },
        { kind: 'assistant-delta', turnId: 'a', delta: 'Two' },
        { kind: 'assistant-delta', turnId: 'b', delta: 'Three' }
    ]);
    assert.equal(interleaved.events.length, 4);
    assert.equal(projectTranscriptEvents(interleaved.events)[0].text, 'OneTwo');
});

test('testing connection handoff is tab-local, owner-bound, expiring, and consumed once', async (t) => {
    const saved = Object.fromEntries(['sessionStorage', 'location'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    const records = new Map();
    const storage = { getItem: key => records.get(key), setItem: (key, value) => records.set(key, value), removeItem: key => records.delete(key) };
    for (const [key, value] of Object.entries({ sessionStorage: storage, location: { href: 'http://localhost:312/' } })) {
        Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    t.after(() => { for (const [key, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    } });
    const { instance } = inspectionHarness();
    instance.socketReady = true;
    instance.delegation.coreImagesEnabled = true;
    instance._renderAll = () => {};
    const calls = [];
    instance._request = async (method, args) => {
        calls.push(method);
        if (method === 'delegation/reload-prepare') return { token: 'a'.repeat(64), expiresAt: Date.now() + 120_000 };
        assert.equal(args.token, 'a'.repeat(64));
        return { enabled: true, coreImagesEnabled: true, connectionId: 'current' };
    };
    await instance._prepareDelegationReload();
    const [key, raw] = [...records][0];
    const record = JSON.parse(raw);
    for (const changes of [{ owner: 'someone-else' }, { href: 'http://localhost:999/' },
        { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 240_000 }, { token: 'bad' }]) {
        records.set(key, JSON.stringify({ ...record, ...changes }));
        await instance._resumeDelegationReload();
        assert.equal(records.size, 0);
        assert.deepEqual(calls, ['delegation/reload-prepare']);
    }
    records.set(key, raw);
    instance._setDelegationState({ enabled: false });
    await instance._resumeDelegationReload();
    assert.equal(instance.delegation.enabled, true);
    assert.equal(instance.delegation.coreImagesEnabled, true);
    await instance._resumeDelegationReload();
    assert.deepEqual(calls, ['delegation/reload-prepare', 'delegation/reload-resume']);
    assert.equal(records.size, 0);
    instance._setDelegationState({ enabled: false });
    await instance._prepareDelegationReload();
    assert.equal(records.size, 0, 'an ungranted connection never prepares a handoff');
});

test('core image testing uses the live verifier and selection manager with revocable reload', async (t) => {
    const { instance, modules, scene } = inspectionHarness();
    const calls = [];
    let timer;
    let reloads = 0;
    const previousLocation = globalThis.location;
    globalThis.location = { reload: () => reloads++ };
    t.after(() => { globalThis.location = previousLocation; });
    instance.ctx.setTimeout = callback => { timer = callback; };
    const manager = {
        coreImageAbortSupported: true,
        getCoreImageStatus: async () => ({ pendingImageId: 'pending' }),
        installCoreImageArtifact: async artifact => { calls.push(['install', artifact]); return { installed: true }; },
        activateCoreImage: async id => { calls.push(['activate', id]); return { reloadRequired: true }; },
        useBundledCore: async () => ({ source: 'bundled' })
    };
    modules.set('core.update', { manager });
    await assert.rejects(instance._handleCoreImage({ action: 'status' }, () => true), /disabled/);
    instance.delegation.coreImagesEnabled = true;
    assert.equal((await instance._handleCoreImage({ action: 'status' }, () => true)).pendingImageId, 'pending');
    await instance._handleCoreImage({ action: 'install', artifact: { example: true } }, () => true);
    await instance._handleCoreImage({ action: 'activate', imageId: 'example' }, () => true);
    assert.deepEqual(calls, [['install', { example: true }], ['activate', 'example']]);
    manager.installCoreImageArtifact = async () => { throw new Error('unsigned image rejected'); };
    await assert.rejects(instance._handleCoreImage({ action: 'install', artifact: {} }, () => true), /unsigned/);
    await assert.rejects(instance._handleCoreImage({ action: 'bundled' }, () => false), /disconnected/);
    await assert.rejects(instance._handleCoreImage({ action: 'developer-mode' }, () => true), /Invalid/);
    await instance._handleCoreImage({ action: 'reload' }, () => true);
    instance.delegation.coreImagesEnabled = false;
    timer();
    assert.equal(reloads, 0);
    instance.delegation.coreImagesEnabled = true;
    await instance._handleCoreImage({ action: 'reload' }, () => true);
    timer();
    assert.equal(reloads, 1);
    let reloadGuard;
    manager.reloadCore = async ({ canReload }) => { reloadGuard = canReload; };
    await instance._handleCoreImage({ action: 'reload' }, () => true);
    timer();
    assert.equal(reloadGuard(), true, 'uses the graceful reload when available');
    instance.delegation.coreImagesEnabled = false;
    assert.equal(reloadGuard(), false, 'the graceful transition rechecks the original grant');
    instance.delegation.coreImagesEnabled = true;
    scene.renderer.xr.isPresenting = true;
    await assert.rejects(instance._handleCoreImage({ action: 'reload' }, () => true), /XR/);
    modules.set('core.update', { manager: { getCoreImageStatus: async () => ({ replacement: true }) } });
    assert.equal((await instance._handleCoreImage({ action: 'status' }, () => true)).replacement, true);
});


for (const action of ['install', 'activate', 'bundled']) {
    test(`revoking core image opt-in aborts pending ${action} HTTP requests`, async (t) => {
        const { instance, modules } = inspectionHarness();
        const oldFetch = globalThis.fetch;
        t.after(() => { globalThis.fetch = oldFetch; });
        const manager = Object.assign(Object.create(UpdateManager.prototype), {
            ctx: { signal: new AbortController().signal }, coreImagesUrl: 'http://localhost/api/core-images'
        });
        modules.set('core.update', { manager });
        const grant = { enabled: true, coreImagesEnabled: true, connectionId: 'current' };
        instance._setDelegationState(grant);
        let requestSignal;
        let finish;
        let committed = false;
        globalThis.fetch = async (_url, { signal }) => {
            requestSignal = signal;
            await new Promise((resolve, reject) => {
                finish = resolve;
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
            signal.throwIfAborted();
            committed = true;
            return { ok: true, json: async () => ({ done: true }) };
        };
        const pending = instance._handleCoreImage({ action, ...(action === 'install' ? { artifact: {} } : action === 'activate' ? { imageId: 'example' } : {}) }, () => true);
        assert.equal(requestSignal.aborted, false);
        instance._setDelegationState({ ...grant, coreImagesEnabled: false });
        assert.equal(requestSignal.aborted, true);
        // A newly enabled grant must never revive requests from the old one.
        instance._setDelegationState(grant);
        finish();
        await assert.rejects(pending, /revoked/);
        assert.equal(committed, false);
    });
}

test('grant changes and module cancellation revoke core image requests; old cores fail closed', async () => {
    const { instance, modules } = inspectionHarness();
    for (const next of [{ enabled: false }, { enabled: true, coreImagesEnabled: true, connectionId: 'other' }]) {
        instance._setDelegationState({ enabled: true, coreImagesEnabled: true, connectionId: 'current' });
        instance.coreImageGrant = new AbortController();
        const old = instance.coreImageGrant.signal;
        instance._setDelegationState(next);
        assert.equal(old.aborted, true);
    }
    instance._setDelegationState({ enabled: true, coreImagesEnabled: true, connectionId: 'current' });
    modules.set('core.update', { manager: { getCoreImageStatus() {}, installCoreImageArtifact() { assert.fail('old core must not mutate'); } } });
    await assert.rejects(instance._handleCoreImage({ action: 'install', artifact: {} }, () => true), /Update the core runtime/);
    const moduleController = new AbortController();
    instance.ctx.signal = moduleController.signal;
    let requestSignal;
    modules.set('core.update', { manager: {
        coreImageAbortSupported: true, getCoreImageStatus() {},
        installCoreImageArtifact(_artifact, { signal }) {
            requestSignal = signal;
            return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        }
    } });
    const pending = instance._handleCoreImage({ action: 'install', artifact: {} }, () => true);
    moduleController.abort();
    await assert.rejects(pending, /abort/i);
    assert.equal(requestSignal.aborted, true);
});

test('core update requests preserve both caller and core-module cancellation', async (t) => {
    const oldFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = oldFetch; });
    for (const abortOwner of ['caller', 'core']) {
        const caller = new AbortController();
        const core = new AbortController();
        const manager = Object.assign(Object.create(UpdateManager.prototype), {
            ctx: { signal: core.signal }, coreImagesUrl: 'http://localhost/api/core-images'
        });
        let requests = 0;
        globalThis.fetch = async (_url, { signal }) => {
            requests++;
            return await new Promise((resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
        };
        const pending = manager.activateCoreImage('example', { signal: caller.signal });
        (abortOwner === 'caller' ? caller : core).abort();
        await assert.rejects(pending, /abort/i);
        await assert.rejects(manager.activateCoreImage('example', { signal: caller.signal }), /abort/i);
        assert.equal(requests, 1, 'an already-revoked signal must not start another HTTP request');
    }
});


test('AI Dev movement locks validate batches and resolve the current permission-aware UI API', async () => {
    const calls = [];
    let ui = { runWorldMutation: work => work(), setEntitiesMovementLocked: (ids, locked, label) => {
        calls.push({ ids, locked, label });
        return ids.map(id => ({ id, movementLocked: locked }));
    } };
    const instance = Object.assign({}, aiDev, { sessionOwnerKey: 'owner', grid: { modules: { get: id =>
        id === 'core.users' ? { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } } :
        id === 'core.ui' ? { api: ui } : null } } });
    const ids = ['support', 'button'];
    const locked = await instance._executeSpaceTool('grid_set_movement_locked', { entityIds: ids, locked: true });
    assert.deepEqual(locked.result.entities, ids.map(entityId => ({ entityId, movementLocked: true })));
    await instance._executeSpaceTool('grid_set_movement_locked', { entityIds: ids, locked: false });
    assert.deepEqual(calls, [
        { ids, locked: true, label: 'DEV movement lock' },
        { ids, locked: false, label: 'DEV movement lock' }
    ]);
    for (const args of [{ entityIds: [], locked: true }, { entityIds: ['a', 'a'], locked: true },
        { entityIds: ['a'], locked: 'true' }, { entityIds: ['a'] }, { entityIds: [' '], locked: true },
        { entityIds: ['a'], locked: true, recursive: true },
        { entityIds: Array.from({ length: 33 }, (_, i) => String(i)), locked: true }]) {
        await assert.rejects(instance._executeSpaceTool('grid_set_movement_locked', args));
    }
    assert.equal(calls.length, 2);
    ui = { runWorldMutation: work => work() };
    await assert.rejects(instance._executeSpaceTool('grid_set_movement_locked', { entityIds: ids, locked: true }), /running core.ui/);
    ui = { runWorldMutation: work => work(), setEntitiesMovementLocked: () => null };
    await assert.rejects(instance._executeSpaceTool('grid_set_movement_locked', { entityIds: ids, locked: true }), /no objects changed/);
});

test('AI Dev routes object Properties, visibility, inspected duplication and guarded history through live APIs', async () => {
    let ui, owner = 'owner';
    const calls = [];
    const controller = new AbortController();
    const instance = Object.assign({}, aiDev, { ctx: { signal: controller.signal }, sessionOwnerKey: owner,
        grid: { modules: { get: id => id === 'core.users' ? { api: { getCurrentUser: () => ({ publicKey: owner }) } } :
            id === 'core.ui' ? { api: ui } : null } } });
    ui = { runWorldMutation: work => work(),
        inspectEntityProperties: id => ({ entityId: id, schema: { visible: { type: 'boolean' } }, values: { visible: true } }),
        setEntityProperties: (id, patch) => { calls.push(['properties', id, patch]); return { entityId: id, values: patch }; },
        setEntitiesVisibility: (ids, visible) => ids.map(entityId => ({ entityId, visible })),
        inspectDuplication: ids => ({ entityIds: [...ids, 'child'], total: 2, canDuplicate: true }),
        duplicateEntities: async (ids, options, guard) => { assert.equal(guard.isCurrent(), true); assert.equal(guard.signal, controller.signal);
            calls.push(['duplicate', ids, options]); return [{ id: 'copy', name: 'Copy' }]; },
        inspectWorldHistory: () => ({ undo: { entryId: 'entry', entityIds: ['copy'], available: true, space: false } }),
        applyWorldHistory: async (...args) => { calls.push(['history', ...args]); return { undo: null }; }
    };
    assert.equal((await instance._executeSpaceTool('grid_inspect_object_properties', { entityId: 'a' })).result.values.visible, true);
    await instance._executeSpaceTool('grid_set_object_properties', { entityId: 'a', properties: { visible: false } });
    assert.equal((await instance._executeSpaceTool('grid_set_visibility', { entityIds: ['a'], visible: false })).result.entities[0].visible, false);
    const plan = (await instance._executeSpaceTool('grid_duplicate_entities', { action: 'inspect', entityIds: ['a'] })).result;
    const copied = await instance._executeSpaceTool('grid_duplicate_entities', { action: 'apply', entityIds: ['a'], expectedEntityIds: plan.entityIds });
    assert.equal(copied.result.entities[0].entityId, 'copy');
    const history = (await instance._executeSpaceTool('grid_history', { action: 'inspect' })).result;
    await instance._executeSpaceTool('grid_history', { action: 'undo', expectedEntryId: history.undo.entryId, entityIds: history.undo.entityIds });
    assert.deepEqual(calls.at(-1), ['history', 'undo', 'entry', ['copy'], false]);
    const count = calls.length;
    for (const [tool, args] of [
        ['grid_set_visibility', { entityIds: ['a','a'], visible: false }],
        ['grid_set_object_properties', { entityId: 'a', properties: { opacity: .5 }, rawData: true }],
        ['grid_duplicate_entities', { action: 'apply', entityIds: ['a'] }],
        ['grid_duplicate_entities', { action: 'apply', entityIds: ['a'], expectedEntityIds: ['a'], offset: { x: Infinity, y: 0, z: 0 } }],
        ['grid_history', { action: 'undo', expectedEntryId: 'entry', entityIds: ['copy','copy'] }]
    ]) await assert.rejects(instance._executeSpaceTool(tool, args));
    assert.equal(calls.length, count);
    ui = { runWorldMutation: work => work() };
    await assert.rejects(instance._executeSpaceTool('grid_history', { action: 'inspect' }), /Update the running core/);
    await assert.rejects(instance._executeSpaceTool('grid_set_visibility', { entityIds: ['a'], visible: true }), /Update the running core/);
    await assert.rejects(instance._executeSpaceTool('grid_inspect_object_properties', { entityId: 'a' }), /Update the running core/);
});
