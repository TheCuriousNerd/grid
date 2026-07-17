import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import aiDev, {
    coalesceTranscriptEvents,
    manifest,
    parseReviewedManifestId,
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

test('review manifest parsing accepts external ids and refuses core replacement', () => {
    assert.equal(parseReviewedManifestId(`
        export const manifest = {
            id: 'ext.generated-clock',
            name: 'Clock'
        };
        export default {};
    `), 'ext.generated-clock');
    assert.equal(parseReviewedManifestId(`
        export const manifest = { id: 'core.ui', name: 'Imposter' };
        export default {};
    `), null);
    assert.equal(parseReviewedManifestId('export default {};'), null);
});

test('AI Dev declares the core surfaces required by its in-world workflow', () => {
    assert.equal(manifest.id, 'ext.ai-dev');
    for (const dependency of [
        'core.console', 'core.ui', 'core.entities', 'core.scene',
        'core.spaces', 'core.files', 'core.components', 'core.storage',
        'core.users', 'core.crypto'
    ]) {
        assert.ok(manifest.dependencies.includes(dependency), dependency);
    }
});

test('AI Dev waits for an explicit click before submitting runtime profile confirmation', async () => {
    let submissions = 0;
    const instance = Object.assign({}, aiDev, {
        bootstrapChallenge: null,
        connectCredentialsSent: false,
        pairingRequired: false,
        pairingMode: null,
        pairingConfirmationToken: '',
        pairingCode: '',
        status: { connected: false },
        _renderAll() {},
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
    assert.ok(listeners.some((entry) => entry.event === 'module-artifact:review-requested'));
    assert.ok(disposables.length >= 3);
});

test('AI Dev managed windows request private 3D placement', () => {
    const instance = Object.assign({}, aiDev, {
        views: new Set(),
        _buildView: () => ({ root: {} })
    });
    const options = instance._buildWindowOptions({});
    assert.equal(options.privatePlacement, true);
    assert.equal(options.title, 'AI Dev · Codex');
});

test('AI Dev coalesces adjacent output deltas without crossing item boundaries', () => {
    const events = coalesceTranscriptEvents([
        { kind: 'assistant-delta', threadId: 't', turnId: '1', itemId: 'a', delta: 'Hello' },
        { kind: 'assistant-delta', threadId: 't', turnId: '1', itemId: 'a', delta: ' world' },
        { kind: 'assistant-delta', threadId: 't', turnId: '1', itemId: 'b', delta: 'Separate' },
        { kind: 'command-output', threadId: 't', turnId: '1', itemId: 'cmd', delta: 'one\n' },
        { kind: 'command-output', threadId: 't', turnId: '1', itemId: 'cmd', delta: 'two\n' }
    ]);

    assert.deepEqual(events.map((event) => [event.kind, event.itemId, event.delta]), [
        ['assistant-delta', 'a', 'Hello world'],
        ['assistant-delta', 'b', 'Separate'],
        ['command-output', 'cmd', 'one\ntwo\n']
    ]);
});

test('AI Dev requests a missing shared artifact from its peer using the exact manifest', async () => {
    const instance = Object.assign({}, aiDev);
    const artifact = {
        fileId: 'file-source',
        hash: 'a'.repeat(64),
        name: 'ext.shared.js',
        owner: 'peer-key',
        size: 12,
        mimeType: 'text/javascript'
    };
    let filesApi;
    const downloaded = new Blob(['export default {};']);
    const initialApi = {
        ensureBlob: async () => null,
        requestTransfer: async (fileId, owner, options) => {
            assert.equal(fileId, artifact.fileId);
            assert.equal(owner, artifact.owner);
            assert.deepEqual(options, { manifest: artifact, userInitiated: true });
            filesApi = {
                hasBlobFor: async (hash) => hash === artifact.hash,
                ensureBlob: async (_fileId, manifest) => {
                    assert.equal(manifest, artifact);
                    return downloaded;
                }
            };
            return { ok: true };
        }
    };
    filesApi = initialApi;
    instance.grid = {
        modules: { get: (id) => id === 'core.files' ? { api: filesApi } : null }
    };
    instance.ctx = {
        signal: new AbortController().signal,
        setTimeout,
        clearTimer: clearTimeout
    };

    assert.equal(await instance._ensureSharedArtifactBlob(artifact, 1000), downloaded);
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
