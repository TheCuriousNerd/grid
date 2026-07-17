import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import aiDev, {
    manifest,
    parseMessageBlocks,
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
        'core.spaces', 'core.storage', 'core.users', 'core.crypto'
    ]) {
        assert.ok(manifest.dependencies.includes(dependency), dependency);
    }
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
    assert.equal(typeof registeredBuilder, 'function');
    assert.equal(registeredBuilder({}, {
        entity: { data: { owner: 'foreign-key', private: true } }
    }), null);
    assert.deepEqual(registeredBuilder({}, {
        entity: { data: { owner: 'owner-key', private: true } }
    }), { marker: 'private-owner-view' });
    assert.ok(listeners.some((entry) => entry.event === 'entity:removed'));
    assert.equal(listeners.some((entry) => entry.event === 'module-artifact:review-requested'), false);
    assert.ok(disposables.length >= 3);
});

test('AI Dev managed windows request private 3D placement', () => {
    const instance = Object.assign({}, aiDev, {
        views: new Set(),
        _buildView: () => ({ root: {} })
    });
    const options = instance._buildWindowOptions({});
    assert.equal(options.privatePlacement, true);
    assert.equal(options.title, 'Codex');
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
