// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import syncFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

import {
    AgentHost,
    DEFAULT_AI_DEV_LIMITS,
    SPACE_TOOL_METHOD,
    moduleSyntaxEnvironment,
    normalizeAiDevLimits,
    normalizeNotification
} from '../server/index.js';
import {
    AI_DEV_DEFAULT_PERMISSION_CONFIG,
    AI_DEV_PERMISSION_CONFIG,
    AI_DEV_PERMISSION_PROFILE,
    CodexAppServerAdapter,
    GRID_SPACE_DYNAMIC_TOOLS,
    codexAppServerArgs,
    codexBinaryCandidates,
    minimalChildEnvironment,
    spaceToolIsReadOnly,
    spaceToolEditCost
} from '../server/CodexAppServerAdapter.js';
import { startServer } from '../../../../server/server.js';

process.env.GRID_DISABLE_P2P = 'true';
delete process.env.GRID_AI_DEV_PAIRING_CODE;

function toHex(value) {
    return [...new Uint8Array(value)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function createIdentity() {
    return await webcrypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify']
    );
}

async function createSignedProof(data, identity = null) {
    const keys = identity || await createIdentity();
    return {
        data,
        signature: toHex(await webcrypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            keys.privateKey,
            new TextEncoder().encode(JSON.stringify(data))
        )),
        signer: toHex(await webcrypto.subtle.exportKey('raw', keys.publicKey))
    };
}

class AgentClient {
    constructor(url, origin = 'http://localhost:5173', identity = null) {
        this.url = url;
        this.origin = origin;
        this.socket = null;
        this.messages = [];
        this.counter = 1;
        this.identity = identity || createIdentity();
    }

    async open() {
        this.socket = new WebSocket(this.url, { headers: { Origin: this.origin } });
        this.socket.on('message', (raw) => {
            try { this.messages.push(JSON.parse(raw.toString('utf8'))); } catch { /* ignore */ }
        });
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('AI Dev socket did not open')), 5_000);
            this.socket.once('open', () => {
                clearTimeout(timer);
                resolve();
            });
            this.socket.once('error', (error) => {
                clearTimeout(timer);
                reject(error);
            });
        });
    }

    send(type, payload = {}, requestId = null) {
        this.socket.send(JSON.stringify({ type, payload, ...(requestId ? { requestId } : {}) }));
    }

    async connect(credentials = {}) {
        if (credentials.sessionId || credentials.sessionSecret) {
            this.send('session/connect', credentials);
            return await this.waitFor((message) => message.type === 'session/ready');
        }
        const challengeMessage = await this.waitFor((message) => message.type === 'session/challenge');
        await this.sendSignedConnect(challengeMessage.payload);
        const response = await this.waitFor((message) =>
            message.type === 'session/ready' ||
            message.type === 'session/pairing-required'
        );
        if (response.type === 'session/ready') return response;
        const pairing = response;
        const nextChallenge = await this.waitFor((message) =>
            message.type === 'session/challenge' &&
            message.payload?.challengeId !== challengeMessage.payload?.challengeId);
        if (pairing.payload?.mode === 'confirm') {
            assert.match(pairing.payload.confirmationToken, /^[A-Za-z0-9_-]{32}$/);
            await this.sendSignedConnect(nextChallenge.payload, {
                confirmationToken: pairing.payload.confirmationToken
            });
        } else if (pairing.payload?.mode === 'code' && credentials.pairingCode) {
            await this.sendSignedConnect(nextChallenge.payload, {
                pairingCode: credentials.pairingCode
            });
        } else {
            throw new Error(`Unexpected AI Dev pairing mode: ${pairing.payload?.mode}`);
        }
        return await this.waitFor((message) => message.type === 'session/ready');
    }

    async sendSignedConnect(challenge, extra = {}) {
        const keys = await this.identity;
        const publicKey = toHex(await webcrypto.subtle.exportKey('raw', keys.publicKey));
        const data = { ...challenge, profileId: 'test-profile' };
        const signature = toHex(await webcrypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            keys.privateKey,
            new TextEncoder().encode(JSON.stringify(data))
        ));
        this.send('session/connect', {
            profileId: 'test-profile',
            ...extra,
            proof: { data, signature, signer: publicKey }
        });
    }

    async request(type, payload = {}) {
        const requestId = `request-${this.counter++}`;
        this.send(type, payload, requestId);
        return await this.waitFor((message) =>
            message.type === 'request/result' && message.requestId === requestId);
    }

    async waitFor(predicate, timeoutMs = 5_000) {
        const existing = this.messages.find(predicate);
        if (existing) return existing;
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.socket.off('message', onMessage);
                reject(new Error('Timed out waiting for AI Dev message'));
            }, timeoutMs);
            const onMessage = (raw) => {
                let message;
                try { message = JSON.parse(raw.toString('utf8')); } catch { return; }
                if (!predicate(message)) return;
                clearTimeout(timer);
                this.socket.off('message', onMessage);
                resolve(message);
            };
            this.socket.on('message', onMessage);
        });
    }

    async close() {
        if (!this.socket || this.socket.readyState === WebSocket.CLOSED) return;
        const closed = new Promise((resolve) => this.socket.once('close', resolve));
        this.socket.close();
        await closed;
    }
}

async function closeStarted(started) {
    await started.addonHost.close();
    await new Promise((resolve) => started.wss.close(() => resolve()));
    await new Promise((resolve) => started.server.close(() => resolve()));
}

function createHostSession(host, id = 'test-session') {
    const session = {
        id,
        secret: 'test-secret',
        sockets: new Set(),
        threads: new Set(),
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
        disconnectTimer: null,
        workspace: null
    };
    host.sessions.set(id, session);
    return session;
}

function fakeSocket() {
    return {
        aiSession: null,
        aiChallenge: null,
        aiBootstrapAttempts: 0,
        readyState: 1,
        sent: [],
        send(raw) { this.sent.push(JSON.parse(raw)); },
        close() { this.readyState = 3; }
    };
}

test('Codex adapter uses a process-local restricted-read permission profile', async () => {
    assert.match(AI_DEV_PERMISSION_CONFIG, /":minimal"="read"/);
    assert.match(AI_DEV_PERMISSION_CONFIG, /":workspace_roots"/);
    assert.match(AI_DEV_PERMISSION_CONFIG, /network=\{enabled=false\}/);
    assert.equal(
        AI_DEV_DEFAULT_PERMISSION_CONFIG,
        `default_permissions="${AI_DEV_PERMISSION_PROFILE}"`
    );
    const commonArgs = [
        '-c', AI_DEV_PERMISSION_CONFIG,
        '-c', AI_DEV_DEFAULT_PERMISSION_CONFIG,
        '-c', 'features.multi_agent=true',
        '-c', 'agents.max_threads=6',
        '-c', 'mcp_servers.grid-dev={command="node",enabled=false}',
        'app-server', '--stdio'
    ];
    for (const platform of ['linux', 'darwin']) {
        assert.deepEqual(codexAppServerArgs({ platform }), commonArgs);
    }
    const windowsArgs = [...commonArgs];
    windowsArgs.splice(4, 0, '-c', 'features.prefer_mxc=true');
    assert.deepEqual(codexAppServerArgs({ platform: 'win32' }), windowsArgs);
    assert.deepEqual(codexAppServerArgs(), process.platform === 'win32' ? windowsArgs : commonArgs);
    assert.doesNotMatch(AI_DEV_PERMISSION_CONFIG, /":root"/);

    const adapter = new CodexAppServerAdapter();
    adapter.permissionProfileId = AI_DEV_PERMISSION_PROFILE;
    const requests = [];
    adapter.request = async (method, params) => {
        requests.push({ method, params });
        if (method === 'thread/start') {
            return { thread: { id: 'thread-1' }, model: 'test-model' };
        }
        if (method === 'thread/resume') {
            return { thread: { id: params.threadId }, model: 'test-model' };
        }
        if (method === 'turn/start') {
            return { turn: { id: 'turn-1', status: 'inProgress' } };
        }
        if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
        return {};
    };

    await adapter.startThread({ cwd: '/tmp/isolated-grid-module', mode: 'module' });
    await adapter.resumeThread({
        threadId: 'thread-1',
        cwd: '/tmp/isolated-grid-module',
        mode: 'module'
    });
    await adapter.startTurn({
        threadId: 'thread-1',
        prompt: 'Build a module',
        cwd: '/tmp/isolated-grid-module',
        runtimeWorkspaceRoots: ['/tmp/isolated-grid-module', '/tmp/ai-dev-imports'],
        attachments: [
            {
                name: 'reference.txt',
                mimeType: 'text/plain',
                path: '/tmp/ai-dev-imports/reference.txt'
            },
            {
                name: 'mock.png',
                mimeType: 'image/png',
                path: '/tmp/ai-dev-imports/mock.png'
            }
        ]
    });
    await adapter.closeThread('thread-1');

    const threadStart = requests.find((entry) => entry.method === 'thread/start').params;
    const threadResume = requests.find((entry) => entry.method === 'thread/resume').params;
    const turnStart = requests.find((entry) => entry.method === 'turn/start').params;
    for (const params of [threadStart, turnStart]) {
        assert.equal(params.permissions, AI_DEV_PERMISSION_PROFILE);
        assert.equal(params.sandbox, undefined);
        assert.equal(params.sandboxPolicy, undefined);
    }
    assert.deepEqual(threadStart.runtimeWorkspaceRoots, ['/tmp/isolated-grid-module']);
    assert.equal(threadStart.ephemeral, false);
    assert.deepEqual(threadStart.dynamicTools, GRID_SPACE_DYNAMIC_TOOLS);
    assert.equal(threadResume.threadId, 'thread-1');
    assert.equal(threadResume.excludeTurns, true);
    assert.deepEqual(threadResume.runtimeWorkspaceRoots, ['/tmp/isolated-grid-module']);
    assert.deepEqual(turnStart.runtimeWorkspaceRoots, [
        '/tmp/isolated-grid-module', '/tmp/ai-dev-imports'
    ]);
    assert.deepEqual(turnStart.input.slice(1), [
        {
            type: 'mention',
            name: 'reference.txt',
            path: '/tmp/ai-dev-imports/reference.txt'
        },
        {
            type: 'localImage',
            path: '/tmp/ai-dev-imports/mock.png',
            detail: 'original'
        }
    ]);
    assert.deepEqual(
        threadStart.dynamicTools.map((tool) => tool.name),
        [
            'grid_conversations', 'grid_inspect_object_properties', 'grid_set_object_properties', 'grid_set_visibility', 'grid_duplicate_entities', 'grid_history',
            'grid_component_catalog', 'grid_inspect_components', 'grid_edit_components', 'grid_component_action', 'grid_assets', 'grid_prefabs',
            'grid_create_batch', 'grid_set_presentation', 'grid_configure_component',
        'grid_frame_entities', 'grid_capture_scene', 'grid_save_space', 'grid_export_space',
        'grid_observe_space',
            'grid_inspect_modules',
            'grid_remove_entity',
            'grid_look_self', 'grid_capture_avatar_pov', 'grid_avatar_animations',
            'grid_move_self',
            'grid_spawn_primitive',
            'grid_transform_entity',
            'grid_rename_entity',
            'grid_set_movement_locked',
            'grid_interact_entity'
        ]
    );
    assert.match(threadStart.developerInstructions, /world avatar is optional/i);
    assert.match(threadStart.developerInstructions, /inspection, action, and verification/);
    assert.equal(threadResume.developerInstructions, threadStart.developerInstructions);
    assert.match(
        threadStart.developerInstructions,
        /Workspace -> Review -> Syntax test -> Load for session/
    );
    assert.match(threadStart.developerInstructions, /Load & install/);
    assert.match(threadStart.developerInstructions, /Never claim.*loaded.*installed/i);
    assert.match(threadStart.developerInstructions, /Never invent invisible controls/i);
    assert.doesNotMatch(threadStart.developerInstructions, /DEV window is open/i);
    assert.ok(requests.some((entry) => entry.method === 'thread/backgroundTerminals/clean'));
    assert.ok(requests.some((entry) => entry.method === 'thread/unsubscribe'));
});

test('Codex child environment preserves the Unicode MXC host path without inheriting secrets', () => {
    const localAppData = 'C:\\Users\\Renée\\AppData\\Local';
    const env = minimalChildEnvironment({
        LOCALAPPDATA: localAppData,
        USERPROFILE: 'C:\\Users\\Renée',
        PATH: 'C:\\Windows\\System32',
        OPENAI_API_KEY: 'must-not-inherit',
        GITHUB_TOKEN: 'must-not-inherit',
        UNRELATED_APP_SETTING: 'must-not-inherit'
    });
    assert.deepEqual(env, {
        PATH: 'C:\\Windows\\System32',
        USERPROFILE: 'C:\\Users\\Renée',
        LOCALAPPDATA: localAppData,
        NO_COLOR: '1',
        GRID_AI_DEV_CHILD: '1'
    });
    assert.equal(minimalChildEnvironment({ LOCALAPPDATA: '' }).LOCALAPPDATA, undefined);
});

test('Codex adapter explains incompatible Windows sandboxes without granting root reads', async () => {
    const adapter = new CodexAppServerAdapter();
    const failure = new Promise((resolve) => {
        adapter.pending.set('windows-error', {
            timer: null,
            reject: resolve
        });
    });
    const original = 'error creating thread: failed to load AGENTS.md instructions for environment local: ' +
        'fs sandbox helper failed with status exit code: 1: windows sandbox failed: ' +
        'elevated Windows sandbox requires effective :root read access';
    adapter._onMessage({ id: 'windows-error', error: { message: original, code: -32603, data: { test: true } } });
    const error = await failure;
    assert.match(error.message, /MXC-compatible Windows/);
    assert.match(error.message, /WSL\/Linux/);
    assert.ok(error.message.endsWith(original));
    assert.equal(error.code, -32603);
    assert.deepEqual(error.data, { test: true });
    assert.equal(adapter.pending.size, 0);
    assert.equal(adapter.permissionProfileId, null);
});

test('packaged Electron syntax checks run the child executable in Node mode', () => {
    const electronEnv = moduleSyntaxEnvironment(
        { HOME: '/tmp/grid-test-home', PATH: '/usr/bin' },
        '28.3.3'
    );
    assert.equal(electronEnv.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(electronEnv.HOME, '/tmp/grid-test-home');

    const nodeEnv = moduleSyntaxEnvironment(
        { HOME: '/tmp/grid-test-home', PATH: '/usr/bin' },
        undefined
    );
    assert.equal(nodeEnv.ELECTRON_RUN_AS_NODE, undefined);
});

test('AI Dev limits are adjustable only inside server hard ceilings', () => {
    assert.deepEqual(normalizeAiDevLimits({
        approvalTimeoutSeconds: 1,
        turnTimeoutMinutes: 999,
        maxSpaceActionsPerTurn: 0,
        maxAttachmentsPerTurn: 40,
        maxAttachmentSizeMb: '12'
    }), {
        approvalTimeoutSeconds: 30,
        turnTimeoutMinutes: 120,
        maxSpaceActionsPerTurn: 1,
        maxAttachmentsPerTurn: 10,
        maxAttachmentSizeMb: 12
    });
    assert.deepEqual(normalizeAiDevLimits({}), DEFAULT_AI_DEV_LIMITS);
    assert.equal(normalizeAiDevLimits({ maxSpaceActionsPerTurn: 4000 }).maxSpaceActionsPerTurn, 4000);
    assert.equal(normalizeAiDevLimits({ maxSpaceActionsPerTurn: 10000 }).maxSpaceActionsPerTurn, 10000);
    assert.equal(normalizeAiDevLimits({ maxSpaceActionsPerTurn: 10001 }).maxSpaceActionsPerTurn, 10000);
});

test('dropped files use the canonical workspace root and ignore replaceable imports links', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-attachment-'));
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const session = createHostSession(host);
    session.limits = normalizeAiDevLimits({
        maxAttachmentsPerTurn: 2,
        maxAttachmentSizeMb: 1
    });
    try {
        const uploaded = await host._uploadAttachment(session, {
            name: '../notes?.txt',
            mimeType: 'text/plain',
            size: 15,
            data: Buffer.from('safe attachment').toString('base64')
        });
        assert.equal(uploaded.name, 'notes_.txt');
        assert.equal(uploaded.size, 15);
        assert.equal('path' in uploaded, false, 'the renderer never receives a filesystem path');

        const attachment = session.attachments.get(uploaded.attachmentId);
        assert.ok(attachment.path.startsWith(host._ensureWorkspace(session)));
        assert.equal(await fs.readFile(attachment.path, 'utf8'), 'safe attachment');

        const consumed = host._takeTurnAttachments(session, {
            attachmentIds: [uploaded.attachmentId]
        });
        assert.equal(consumed[0].path, attachment.path);
        assert.equal(session.attachments.has(uploaded.attachmentId), false);
        assert.equal(await fs.readFile(attachment.path, 'utf8'), 'safe attachment',
            'a sent attachment remains available to the Codex workspace');

        const tampered = await host._uploadAttachment(session, {
            name: 'tampered.txt',
            mimeType: 'text/plain',
            size: 6,
            data: Buffer.from('before').toString('base64')
        });
        const tamperedAttachment = session.attachments.get(tampered.attachmentId);
        await fs.writeFile(tamperedAttachment.path, 'after!', 'utf8');
        assert.throws(
            () => host._takeTurnAttachments(session, {
                attachmentIds: [tampered.attachmentId]
            }),
            /changed before the turn started/i
        );
        await assert.rejects(
            host._removeAttachment(session, {
                attachmentId: tampered.attachmentId
            }),
            /changed before removal/i
        );
        assert.equal(session.attachments.has(tampered.attachmentId), true);
        assert.equal(await fs.readFile(tamperedAttachment.path, 'utf8'), 'after!',
            'removal must not delete same-inode replacement bytes');
        await fs.unlink(tamperedAttachment.path);
        await fs.writeFile(tamperedAttachment.path, 'after!', 'utf8');
        await assert.rejects(
            host._removeAttachment(session, {
                attachmentId: tampered.attachmentId
            }),
            /changed before removal/i
        );
        assert.equal(session.attachments.has(tampered.attachmentId), true);
        session.attachments.delete(tampered.attachmentId);
        await fs.unlink(tamperedAttachment.path);

        const queued = await host._uploadAttachment(session, {
            name: 'queued.txt',
            mimeType: 'text/plain',
            size: 6,
            data: Buffer.from('queued').toString('base64')
        });
        const workspace = host._ensureWorkspace(session);
        const imports = path.join(workspace, 'imports');
        const outsideImports = path.join(dataDir, 'outside-imports');
        await fs.mkdir(outsideImports);
        try {
            await fs.symlink(
                outsideImports,
                imports,
                process.platform === 'win32' ? 'junction' : 'dir'
            );
            const queuedForTurn = host._takeTurnAttachments(session, {
                attachmentIds: [queued.attachmentId]
            });
            assert.equal(queuedForTurn[0].path.startsWith(`${workspace}${path.sep}`), true);
            const second = await host._uploadAttachment(session, {
                name: 'escape.txt',
                mimeType: 'text/plain',
                size: 6,
                data: Buffer.from('escape').toString('base64')
            });
            const secondAttachment = session.attachments.get(second.attachmentId);
            assert.equal(path.dirname(secondAttachment.path), workspace);
            assert.match(path.basename(secondAttachment.path), /^import-[a-f0-9-]+-escape\.txt$/);
            assert.deepEqual(
                await host._removeAttachment(session, {
                    attachmentId: second.attachmentId
                }),
                { removed: true }
            );
            await assert.rejects(fs.stat(secondAttachment.path), { code: 'ENOENT' });
            assert.deepEqual(await fs.readdir(outsideImports), []);
        } catch (error) {
            if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error?.code)) {
                t.diagnostic('Skipping imports symlink assertion because Windows denied symlink creation');
            } else {
                throw error;
            }
        }
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('Grid space tools route only to the socket controlling the owning thread', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-space-tools-'));
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const responses = [];
    try {
        const session = createHostSession(host);
        const controller = fakeSocket();
        const secondWindow = fakeSocket();
        controller.aiSession = session;
        secondWindow.aiSession = session;
        session.sockets.add(controller);
        session.sockets.add(secondWindow);
        session.threads.add('thread-space');
        host.threads.set('thread-space', {
            id: 'thread-space',
            sessionId: session.id,
            activeTurnId: 'turn-space',
            controllerSocket: controller,
            spaceToolCallsByTurn: new Map(),
            events: [],
            eventBytes: 0
        });
        host.adapter = {
            respond(id, result) { responses.push({ id, result }); },
            async stop() {}
        };
        host.adapterReady = Promise.resolve(host.adapter);

        host._onAdapterRequest({
            id: 71,
            method: SPACE_TOOL_METHOD,
            params: {
                threadId: 'thread-space',
                turnId: 'turn-space',
                callId: 'call-space',
                tool: 'grid_observe_space',
                arguments: {}
            }
        });

        const forwarded = controller.sent.find((message) => message.type === 'space/tool/request');
        assert.ok(forwarded);
        assert.equal(forwarded.payload.tool, 'grid_observe_space');
        assert.equal(secondWindow.sent.some((message) => message.type === 'space/tool/request'), false);

        await assert.rejects(
            host._handleMessage(secondWindow, {
                type: 'space/tool/respond',
                requestId: 'forged-result',
                payload: {
                    requestId: forwarded.payload.requestId,
                    success: true,
                    result: { entities: [] }
                }
            }),
            /no longer available/i
        );
        assert.equal(responses.length, 0);

        await host._handleMessage(controller, {
            type: 'space/tool/respond',
            requestId: 'real-result',
            payload: {
                requestId: forwarded.payload.requestId,
                success: true,
                result: { context: { type: 'personal' }, entities: [] },
                summary: 'Observed the active space'
            }
        });
        assert.equal(responses.length, 1);
        assert.equal(responses[0].id, 71);
        assert.equal(responses[0].result.success, true);
        assert.deepEqual(responses[0].result.contentItems.map((item) => item.type), ['inputText']);
        assert.match(responses[0].result.contentItems[0].text, /"entities":\[\]/);
        assert.equal(
            host.threads.get('thread-space').events.some((event) => event.kind === 'space-action'),
            true
        );

        await assert.rejects(
            host._handleMessage(controller, {
                type: 'space/tool/respond',
                requestId: 'duplicate-result',
                payload: { requestId: forwarded.payload.requestId, success: true, result: {} }
            }),
            /no longer available/i
        );

        host._onAdapterRequest({
            id: 72,
            method: SPACE_TOOL_METHOD,
            params: {
                threadId: 'thread-space',
                turnId: 'turn-space',
                tool: 'grid_run_arbitrary_javascript',
                arguments: { source: 'danger()' }
            }
        });
        assert.equal(responses.length, 2);
        assert.equal(responses[1].result.success, false);
        assert.match(responses[1].result.contentItems[0].text, /unsupported/i);
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('a new turn reclaims world-tool routing for the Grid window that starts it', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-controller-'));
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const session = createHostSession(host);
    const originalWindow = fakeSocket();
    const remainingWindow = fakeSocket();
    originalWindow.aiSession = session;
    remainingWindow.aiSession = session;
    session.sockets.add(originalWindow);
    session.sockets.add(remainingWindow);
    try {
        const started = await host._startThread(session, { mode: 'module' }, originalWindow);
        const thread = host.threads.get(started.threadId);
        thread.controllerSocket = null;

        const turn = await host._startTurn(session, {
            threadId: thread.id,
            prompt: 'Continue from the remaining Grid window'
        }, remainingWindow);

        assert.ok(turn.turnId);
        assert.equal(thread.controllerSocket, remainingWindow);
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('configured pairing-code mode still requires a fresh signed profile challenge', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-bootstrap-'));
    const host = new AgentHost({
        dataDir,
        enabled: true,
        adapterName: 'mock',
        pairingCode: 'test-pairing-code'
    });
    try {
        const identity = await createIdentity();
        const ws = fakeSocket();
        const challenge = host._issueBootstrapChallenge(ws);
        const data = { ...challenge, profileId: 'profile-1234' };
        const proof = await createSignedProof(data, identity);

        await assert.rejects(
            host._connectSession(fakeSocket(), {}),
            /challenge|signature/i,
            'an empty localhost connect cannot mint a capability'
        );
        await host._connectSession(ws, {
            profileId: 'profile-1234',
            proof
        });
        assert.equal(ws.aiSession, null);
        const pairingPrompt = ws.sent.find((message) => message.type === 'session/pairing-required');
        assert.equal(pairingPrompt.payload.mode, 'code');
        assert.equal(pairingPrompt.payload.confirmationToken, undefined);

        const pairedChallenge = ws.aiChallenge;
        const pairedProof = await createSignedProof(
            { ...pairedChallenge, profileId: 'profile-1234' },
            identity
        );
        await host._connectSession(ws, {
            profileId: 'profile-1234',
            pairingCode: 'test-pairing-code',
            proof: pairedProof
        });
        assert.ok(ws.aiSession?.secret);
        assert.equal(ws.aiSession.ownerPublicKey, proof.signer);
        assert.match(ws.aiSession.workspaceKey, /^[a-f0-9]{40}$/);

        await assert.rejects(
            host._connectSession(ws, { profileId: 'profile-1234', proof }),
            /challenge/i,
            'the socket-bound challenge is single-use'
        );

        const reconnect = fakeSocket();
        await host._connectSession(reconnect, {
            sessionId: ws.aiSession.id,
            sessionSecret: ws.aiSession.secret
        });
        assert.equal(reconnect.aiSession, ws.aiSession);
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('runtime profile confirmation is explicit, signed, short-lived, and socket-bound', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-confirm-'));
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock', pairingCode: null });
    try {
        const identity = await createIdentity();
        const profileId = 'profile-confirm';
        const owner = fakeSocket();
        const firstChallenge = host._issueBootstrapChallenge(owner);
        await host._connectSession(owner, {
            profileId,
            proof: await createSignedProof({ ...firstChallenge, profileId }, identity)
        });

        assert.equal(owner.aiSession, null, 'signed possession alone must not auto-authorize');
        const prompt = owner.sent.find((message) => message.type === 'session/pairing-required');
        assert.equal(prompt.payload.mode, 'confirm');
        assert.match(prompt.payload.confirmationToken, /^[A-Za-z0-9_-]{32}$/);
        assert.ok(prompt.payload.expiresAt > Date.now());
        assert.ok(prompt.payload.expiresAt <= Date.now() + 10 * 60 * 1000);
        assert.equal(owner.aiPairingConfirmation.signer,
            (await createSignedProof({ unrelated: true }, identity)).signer);
        assert.equal(owner.aiPairingConfirmation.profileId, profileId);

        const thief = fakeSocket();
        const thiefChallenge = host._issueBootstrapChallenge(thief);
        await host._connectSession(thief, {
            profileId,
            confirmationToken: prompt.payload.confirmationToken,
            proof: await createSignedProof({ ...thiefChallenge, profileId }, identity)
        });
        assert.equal(thief.aiSession, null, 'a confirmation token cannot move to another socket');
        const thiefPrompt = thief.sent.find((message) => message.type === 'session/pairing-required');
        assert.equal(thiefPrompt.payload.mode, 'confirm');
        assert.notEqual(thiefPrompt.payload.confirmationToken, prompt.payload.confirmationToken);

        owner.aiPairingConfirmation.expiresAt = Date.now() - 1;
        const expiredChallenge = owner.aiChallenge;
        await host._connectSession(owner, {
            profileId,
            confirmationToken: prompt.payload.confirmationToken,
            proof: await createSignedProof({ ...expiredChallenge, profileId }, identity)
        });
        assert.equal(owner.aiSession, null, 'an expired confirmation token cannot authorize');
        const refreshedPrompt = owner.sent
            .filter((message) => message.type === 'session/pairing-required')
            .at(-1);
        assert.notEqual(refreshedPrompt.payload.confirmationToken, prompt.payload.confirmationToken);

        const confirmationChallenge = owner.aiChallenge;
        await host._connectSession(owner, {
            profileId,
            confirmationToken: refreshedPrompt.payload.confirmationToken,
            proof: await createSignedProof({ ...confirmationChallenge, profileId }, identity)
        });
        assert.ok(owner.aiSession?.secret);
        assert.equal(owner.aiPairingConfirmation, null, 'the socket-bound token is consumed');
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('large app-server change summaries are omitted without throwing', () => {
    const event = normalizeNotification('item/completed', {
        threadId: 'thread-large-change',
        turnId: 'turn-large-change',
        item: {
            id: 'item-large-change',
            type: 'fileChange',
            status: 'completed',
            changes: [{ path: 'module.js', kind: 'update', diff: 'x'.repeat(300_000) }]
        }
    });

    assert.equal(event.item.changesTruncated, true);
    assert.deepEqual(event.item.changes, []);
});

test('a turn completed before start response is not resurrected as active', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-fast-turn-'));
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const session = createHostSession(host);
    try {
        const thread = await host._startThread(session, { mode: 'module' });
        const first = await host._startTurn(session, {
            threadId: thread.threadId,
            prompt: 'Complete immediately'
        });
        assert.ok(first.turnId);
        assert.equal(host.threads.get(thread.threadId).activeTurnId, null);

        const second = await host._startTurn(session, {
            threadId: thread.threadId,
            prompt: 'A subsequent turn still starts'
        });
        assert.ok(second.turnId);
        assert.equal(host.threads.get(thread.threadId).activeTurnId, null);
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('concurrent thread starts cannot bypass the per-session cap', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-thread-cap-'));
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const session = createHostSession(host);
    try {
        const results = await Promise.allSettled(
            Array.from({ length: 10 }, () => host._startThread(session, { mode: 'module' }))
        );
        assert.equal(results.filter((result) => result.status === 'fulfilled').length, 6);
        assert.equal(results.filter((result) => result.status === 'rejected').length, 4);
        assert.equal(session.threads.size, 6);

        const firstThreadId = results.find((result) => result.status === 'fulfilled').value.threadId;
        await host._closeThread(session, { threadId: firstThreadId });
        assert.equal(session.threads.size, 5);
        const replacement = await host._startThread(session, { mode: 'module' });
        assert.ok(replacement.threadId);
        assert.equal(session.threads.size, 6);
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('AI Dev resumes profile threads after host restart and clears them only on factory reset', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-durable-threads-'));
    const ownerPublicKey = `04${'ab'.repeat(64)}`;
    let firstHost = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const firstSession = createHostSession(firstHost, 'first-session');
    Object.assign(firstSession, {
        ownerPublicKey,
        profileId: 'profile-durable',
        workspaceKey: 'durable-workspace',
        deferredThreads: [],
        attachments: new Map(),
        limits: { ...DEFAULT_AI_DEV_LIMITS }
    });
    let secondHost = null;
    try {
        const started = await firstHost._startThread(firstSession, { mode: 'module' });
        firstHost._appendEvent(firstHost.threads.get(started.threadId), {
            kind: 'user-message',
            text: 'Keep this after restart'
        });
        for (let chunk = 0; chunk < 1200; chunk++) {
            firstHost._appendEvent(firstHost.threads.get(started.threadId), {
                kind: 'assistant-delta', turnId: 'long-turn', itemId: 'answer', delta: `part-${chunk} `
            });
        }
        const live = firstHost.threads.get(started.threadId);
        assert.equal(live.events.length, 500, 'delegation keeps its bounded raw cursor log');
        assert.ok(live.chatHistory.events.some(event => event.text === 'Keep this after restart'));
        firstHost._persistThreadStateNow();
        await firstHost.close();
        firstHost = null;

        secondHost = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
        const secondSession = createHostSession(secondHost, 'second-session');
        Object.assign(secondSession, {
            ownerPublicKey,
            profileId: 'profile-durable',
            workspaceKey: 'durable-workspace',
            deferredThreads: [],
            attachments: new Map(),
            limits: { ...DEFAULT_AI_DEV_LIMITS }
        });
        await secondHost._restoreSessionThreads(secondSession, fakeSocket());

        assert.deepEqual([...secondSession.threads], [started.threadId]);
        const restored = secondHost.threads.get(started.threadId);
        assert.ok(restored);
        assert.ok(restored.chatHistory.events.some((event) =>
            event.kind === 'user-message' && event.text === 'Keep this after restart'));
        const answer = restored.chatHistory.events.find(event => event.kind === 'assistant-delta');
        assert.equal(answer.delta, Array.from({ length: 1200 }, (_, i) => `part-${i} `).join(''));
        assert.equal(restored.chatHistory.truncated, false);
        assert.equal(secondHost.persistedProfiles.has(ownerPublicKey), true);

        secondSession.deferredThreads.push({
            id: 'mock-deferred-thread',
            mode: 'module',
            model: 'mock-codex',
            effort: 'medium',
            createdAt: Date.now(),
            events: []
        });
        secondHost.authorizedProfiles.add(ownerPublicKey);
        const clearSocket = fakeSocket();
        clearSocket.aiSession = secondSession;
        secondSession.sockets.add(clearSocket);
        await secondHost._handleMessage(clearSocket, {
            type: 'data/clear',
            requestId: 'clear-data'
        });
        const cleared = clearSocket.sent.find((message) =>
            message.type === 'request/result' && message.requestId === 'clear-data'
        )?.value;
        assert.equal(cleared.deletedThreads, 2);
        assert.equal(secondSession.threads.size, 0);
        assert.equal(secondHost.persistedProfiles.has(ownerPublicKey), false);
        assert.equal(secondHost.authorizedProfiles.has(ownerPublicKey), false);
        assert.equal(secondHost.sessions.has(secondSession.id), false);
        assert.equal(clearSocket.aiSession, null);
        assert.equal(clearSocket.readyState, 3);
        const saved = JSON.parse(await fs.readFile(
            path.join(dataDir, '.addons', 'ai-dev', 'threads.json'),
            'utf8'
        ));
        assert.deepEqual(saved.profiles, []);
        await assert.rejects(
            fs.stat(path.join(dataDir, '.addons', 'ai-dev', 'workspaces', 'durable-workspace')),
            { code: 'ENOENT' }
        );
    } finally {
        await firstHost?.close();
        await secondHost?.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('AI Dev shares one durable capability session across same-profile connections', async () => {
    const previousAdapter = process.env.GRID_AI_DEV_ADAPTER;
    process.env.GRID_AI_DEV_ADAPTER = 'mock';
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-same-profile-'));
    const identity = createIdentity();
    let started = await startServer(44720, dataDir);
    const first = new AgentClient(
        `ws://127.0.0.1:${started.port}/api/addons/ai-dev`,
        'http://localhost:5173',
        identity
    );
    const second = new AgentClient(
        `ws://127.0.0.1:${started.port}/api/addons/ai-dev`,
        'http://127.0.0.1:5173',
        identity
    );
    let restarted = null;
    let third = null;
    try {
        await first.open();
        const firstReady = await first.connect();
        const firstThread = await first.request('thread/start', { mode: 'module' });
        assert.equal(firstThread.ok, true);

        await second.open();
        const secondReady = await second.connect();
        assert.equal(secondReady.payload.sessionId, firstReady.payload.sessionId);
        assert.equal(secondReady.payload.sessionSecret, firstReady.payload.sessionSecret);
        assert.deepEqual(secondReady.payload.threads.map((thread) => thread.threadId), [
            firstThread.value.threadId
        ]);
        const emptySnapshot = await second.waitFor(message => message.type === 'thread/snapshot'
            && message.payload.threadId === firstThread.value.threadId);
        assert.deepEqual(emptySnapshot.payload.events, []);
        assert.equal(emptySnapshot.payload.historyTruncated, false);

        const secondThread = await second.request('thread/start', { mode: 'module' });
        assert.equal(secondThread.ok, true);
        await Promise.all([first.close(), second.close()]);
        await closeStarted(started);
        started = null;

        restarted = await startServer(44720, dataDir);
        third = new AgentClient(
            `ws://127.0.0.1:${restarted.port}/api/addons/ai-dev`,
            'http://localhost:5173',
            identity
        );
        await third.open();
        const restored = await third.connect();
        assert.deepEqual(
            restored.payload.threads.map((thread) => thread.threadId).sort(),
            [firstThread.value.threadId, secondThread.value.threadId].sort()
        );
        for (const threadId of [firstThread.value.threadId, secondThread.value.threadId]) {
            const snapshot = await third.waitFor(message => message.type === 'thread/snapshot'
                && message.payload.threadId === threadId);
            assert.deepEqual(snapshot.payload.events, [], 'persisted empty threads receive snapshots after restart');
        }

        const cleared = await third.request('data/clear');
        assert.equal(cleared.ok, true);
        assert.equal(cleared.value.deletedThreads, 2);
        const saved = JSON.parse(await fs.readFile(
            path.join(dataDir, '.addons', 'ai-dev', 'threads.json'),
            'utf8'
        ));
        assert.deepEqual(saved.profiles, []);
    } finally {
        await Promise.allSettled([first.close(), second.close(), third?.close()]);
        if (started) await closeStarted(started);
        if (restarted) await closeStarted(restarted);
        await fs.rm(dataDir, { recursive: true, force: true });
        if (previousAdapter === undefined) delete process.env.GRID_AI_DEV_ADAPTER;
        else process.env.GRID_AI_DEV_ADAPTER = previousAdapter;
    }
});

test('AI Dev factory reset keeps its index when Codex cannot delete a saved thread', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-reset-failure-'));
    const ownerPublicKey = `04${'cd'.repeat(64)}`;
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const session = createHostSession(host, 'reset-failure-session');
    Object.assign(session, {
        ownerPublicKey,
        profileId: 'profile-reset-failure',
        workspaceKey: 'reset-failure-workspace',
        deferredThreads: [],
        attachments: new Map(),
        limits: { ...DEFAULT_AI_DEV_LIMITS }
    });
    try {
        const started = await host._startThread(session, { mode: 'module' });
        host.authorizedProfiles.add(ownerPublicKey);
        const adapter = await host._getAdapter();
        adapter.deleteThread = async () => {
            throw new Error('simulated Codex delete failure');
        };

        await assert.rejects(
            host._clearProfileData(session),
            /Could not delete 1 saved Codex thread/
        );

        assert.equal(session.threads.has(started.threadId), true);
        assert.equal(host.threads.has(started.threadId), true);
        assert.equal(host.persistedProfiles.has(ownerPublicKey), true);
        assert.equal(host.authorizedProfiles.has(ownerPublicKey), true);
        const saved = JSON.parse(await fs.readFile(
            path.join(dataDir, '.addons', 'ai-dev', 'threads.json'),
            'utf8'
        ));
        assert.deepEqual(saved.profiles[0].threads.map((thread) => thread.id), [
            started.threadId
        ]);
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('sandbox mode presents expanded-access requests for an explicit turn-scoped user decision', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-permission-denial-'));
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const session = createHostSession(host);
    try {
        const started = await host._startThread(session, { mode: 'module' });
        const responses = [];
        host.adapter.respond = (id, result) => responses.push({ id, result });

        host._onAdapterRequest({
            id: 'permission-request-1',
            method: 'item/permissions/requestApproval',
            params: {
                threadId: started.threadId,
                turnId: 'turn-permission-1',
                itemId: 'item-permission-1',
                permissions: {
                    filesystem: { write: ['/tmp/outside-module-workspace'] },
                    network: { enabled: true }
                },
                availableDecisions: ['accept', 'acceptForSession', 'decline']
            }
        });

        assert.deepEqual(responses, [], 'no automatic user decision is fabricated');
        assert.equal(host.pendingApprovals.size, 1);
        const thread = host.threads.get(started.threadId);
        const event = thread.events.find(event => event.kind === 'approval-requested');
        assert.equal(event.approvalType, 'permissions');
        assert.equal(event.turnId, 'turn-permission-1');
        assert.deepEqual(event.availableDecisions, ['accept', 'decline']);
        assert.deepEqual(event.permissions, { filesystem: { write: ['/tmp/outside-module-workspace'] }, network: { enabled: true } });
        await assert.rejects(host._respondApproval(session, { requestId: event.requestId, decision: 'acceptForSession' }), /not available/);
        assert.equal(responses.length, 0);
        await host._respondApproval(session, { requestId: event.requestId, decision: 'accept' });
        assert.deepEqual(responses, [{ id: 'permission-request-1', result: {
            permissions: event.permissions, scope: 'turn'
        } }]);
        assert.equal(host.pendingApprovals.size, 0);
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('workspace data APIs expose bounded regular files without following links', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-workspace-data-'));
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const session = createHostSession(host);
    let symlinkCreated = false;
    let directorySymlinkCreated = false;
    try {
        const workspace = host._ensureWorkspace(session);
        await fs.mkdir(path.join(workspace, 'assets'), { recursive: true });
        await fs.mkdir(path.join(workspace, 'imports'), { recursive: true });
        await fs.writeFile(path.join(workspace, 'assets', 'pixel.png'), Buffer.from([0x89, 0x50, 0x00, 0xff]));
        await fs.writeFile(path.join(workspace, 'imports', 'notes.txt'), 'safe notes', 'utf8');
        await fs.writeFile(
            path.join(workspace, 'assets', 'large.txt'),
            Buffer.alloc(1024 * 1024 + 1, 0x61)
        );
        await fs.writeFile(
            path.join(workspace, 'assets', 'too-large.bin'),
            Buffer.alloc(10 * 1024 * 1024 + 1)
        );
        await fs.writeFile(path.join(workspace, '.hidden.txt'), 'hidden', 'utf8');

        const outside = path.join(dataDir, 'outside.js');
        const outsideDirectory = path.join(dataDir, 'outside-directory');
        await fs.writeFile(outside, 'TOP_SECRET', 'utf8');
        await fs.mkdir(outsideDirectory);
        await fs.writeFile(path.join(outsideDirectory, 'nested-secret.js'), 'NESTED_SECRET', 'utf8');
        try {
            await fs.symlink(outside, path.join(workspace, 'leak.js'));
            symlinkCreated = true;
            await fs.symlink(
                outsideDirectory,
                path.join(workspace, 'linked-directory'),
                process.platform === 'win32' ? 'junction' : 'dir'
            );
            directorySymlinkCreated = true;
        } catch (error) {
            if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error?.code)) {
                t.diagnostic('Skipping symlink assertions because Windows denied symlink creation');
            } else {
                throw error;
            }
        }

        const listing = await host._listWorkspace(session);
        const image = listing.files.find((file) => file.path === 'assets/pixel.png');
        assert.deepEqual(
            {
                name: image?.name,
                size: image?.size,
                mimeType: image?.mimeType,
                category: image?.category
            },
            {
                name: 'pixel.png',
                size: 4,
                mimeType: 'image/png',
                category: 'workspace'
            }
        );
        assert.equal(typeof image.modifiedAt, 'number');
        assert.equal(
            listing.files.find((file) => file.path === 'imports/notes.txt')?.category,
            'import'
        );
        assert.equal(listing.files.some((file) => file.path === '.hidden.txt'), false);
        assert.equal(listing.files.some((file) => file.path === 'leak.js'), false);
        assert.equal(
            listing.files.some((file) => file.path === 'linked-directory/nested-secret.js'),
            false
        );

        const reviewed = await host._readWorkspaceFile(session, 'imports/notes.txt');
        assert.equal(reviewed.source, 'safe notes');
        assert.equal(Buffer.from(reviewed.data, 'base64').toString('utf8'), 'safe notes');
        assert.equal(reviewed.mimeType, 'text/plain');
        assert.match(reviewed.integrity, /^sha256-[a-f0-9]{64}$/);

        const binary = await host._readWorkspaceFile(session, 'assets/pixel.png');
        assert.equal('source' in binary, false);
        assert.deepEqual(Buffer.from(binary.data, 'base64'), Buffer.from([0x89, 0x50, 0x00, 0xff]));

        const largeText = await host._readWorkspaceFile(session, 'assets/large.txt');
        assert.equal('source' in largeText, false, 'review source stays under 1 MiB');
        assert.equal(Buffer.from(largeText.data, 'base64').length, 1024 * 1024 + 1);

        await fs.writeFile(
            path.join(workspace, 'module.js'),
            Buffer.alloc(1024 * 1024 + 1, 0x61)
        );
        const oversizedModuleListing = await host._listWorkspace(session);
        assert.ok(oversizedModuleListing.files.some((file) => file.path === 'module.js'));
        const oversizedModule = await host._readWorkspaceFile(session, 'module.js');
        assert.equal('source' in oversizedModule, false);
        assert.equal(Buffer.from(oversizedModule.data, 'base64').length, 1024 * 1024 + 1);

        await assert.rejects(
            host._readWorkspaceFile(session, '../outside.js'),
            /outside|choose/i
        );
        if (symlinkCreated) {
            await assert.rejects(
                host._readWorkspaceFile(session, 'leak.js'),
                /symbolic link|outside/i
            );
        }
        if (directorySymlinkCreated) {
            await assert.rejects(
                host._readWorkspaceFile(session, 'linked-directory/nested-secret.js'),
                /symbolic link|outside/i
            );
        }
        await assert.rejects(
            host._readWorkspaceFile(session, 'assets/too-large.bin'),
            /10 MiB/i
        );

        const racePath = path.join(workspace, 'assets', 'race.txt');
        const replacementPath = path.join(workspace, 'assets', 'race-replacement.txt');
        await fs.writeFile(racePath, 'original', 'utf8');
        await fs.writeFile(replacementPath, 'replacement', 'utf8');
        const originalOpenSync = syncFs.openSync;
        let swapped = false;
        syncFs.openSync = function(filename, ...args) {
            if (!swapped && filename === racePath) {
                syncFs.unlinkSync(racePath);
                syncFs.renameSync(replacementPath, racePath);
                swapped = true;
            }
            return originalOpenSync.call(this, filename, ...args);
        };
        try {
            await assert.rejects(
                host._readWorkspaceFile(session, 'assets/race.txt'),
                /changed while it was being opened/i
            );
        } finally {
            syncFs.openSync = originalOpenSync;
        }

        await Promise.all(Array.from({ length: 510 }, (_, index) =>
            fs.writeFile(
                path.join(workspace, `import-bulk-${String(index).padStart(4, '0')}.bin`),
                ''
            )
        ));
        const crowdedListing = await host._listWorkspace(session);
        assert.equal(crowdedListing.files.length, 500);
        assert.equal(crowdedListing.truncated, true);
        assert.ok(crowdedListing.files.some((file) => file.path === 'module.js'));
        assert.ok(crowdedListing.files.some((file) => file.path === 'README.md'));
        assert.ok(crowdedListing.files.some((file) =>
            file.path === 'references/MODULE_SYSTEM.md'));

        if (symlinkCreated) {
            await fs.unlink(path.join(workspace, 'leak.js'));
            await fs.unlink(path.join(workspace, 'AGENTS.md'));
            await fs.symlink(outside, path.join(workspace, 'AGENTS.md'));
            await assert.rejects(
                host._listWorkspace(session),
                /regular workspace file|regular files/i
            );
            assert.equal(await fs.readFile(outside, 'utf8'), 'TOP_SECRET');
        }
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('workspace delete removes one sandbox file and reset restores the default scaffold', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-workspace-reset-'));
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const session = createHostSession(host);
    try {
        const workspace = host._ensureWorkspace(session);
        await fs.mkdir(path.join(workspace, 'assets'), { recursive: true });
        await fs.writeFile(path.join(workspace, 'assets', 'notes.txt'), 'scratch', 'utf8');
        await fs.writeFile(path.join(workspace, 'module.js'), 'export default { edited: true };', 'utf8');

        assert.deepEqual(
            await host._deleteWorkspaceFile(session, 'assets/notes.txt'),
            { path: 'assets/notes.txt', deleted: true, droppedAttachmentIds: [] }
        );
        await assert.rejects(
            fs.stat(path.join(workspace, 'assets', 'notes.txt')),
            { code: 'ENOENT' }
        );
        assert.equal((await fs.stat(path.join(workspace, 'assets'))).isDirectory(), true,
            'deleting a file leaves its containing workspace directory in place');

        for (const managed of ['AGENTS.md', 'README.md']) {
            await assert.rejects(
                host._deleteWorkspaceFile(session, managed),
                /managed AI Dev guidance/i
            );
            assert.equal((await fs.stat(path.join(workspace, managed))).isFile(), true);
        }
        await assert.rejects(
            host._deleteWorkspaceFile(session, '../authorized-profiles.json'),
            /outside|choose/i
        );
        await assert.rejects(
            host._deleteWorkspaceFile(session, 'assets'),
            /not a regular file/i
        );
        await assert.rejects(
            host._deleteWorkspaceFile(session, 'assets/notes.txt'),
            /does not exist/i
        );

        const attachment = await host._uploadAttachment(session, {
            name: 'dropped.txt',
            mimeType: 'text/plain',
            size: 7,
            data: Buffer.from('dropped', 'utf8').toString('base64')
        });
        assert.equal(session.attachments.size, 1);
        const deletedImport = await host._deleteWorkspaceFile(
            session,
            `import-${attachment.attachmentId}-dropped.txt`
        );
        assert.equal(session.attachments.size, 0,
            'a deleted import no longer counts as a pending attachment');
        assert.deepEqual(deletedImport.droppedAttachmentIds, [attachment.attachmentId],
            'the client is told which composer chips the delete invalidated');

        const outside = path.join(dataDir, 'outside-reset.txt');
        await fs.writeFile(outside, 'KEEP_ME', 'utf8');
        let symlinkCreated = false;
        try {
            await fs.symlink(outside, path.join(workspace, 'leak.txt'));
            symlinkCreated = true;
        } catch (error) {
            if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error?.code)) {
                t.diagnostic('Skipping symlink assertions because Windows denied symlink creation');
            } else {
                throw error;
            }
        }
        await fs.mkdir(path.join(workspace, 'generated', 'nested'), { recursive: true });
        await fs.writeFile(path.join(workspace, 'generated', 'nested', 'deep.js'), 'export default {};', 'utf8');
        await host._uploadAttachment(session, {
            name: 'still-pending.txt',
            mimeType: 'text/plain',
            size: 7,
            data: Buffer.from('pending', 'utf8').toString('base64')
        });

        const reset = await host._resetWorkspace(session);
        assert.equal(reset.reset, true);
        assert.ok(reset.removed >= 4, `removed ${reset.removed} top-level entries`);
        assert.equal(session.attachments.size, 0);
        assert.equal(session.workspace, workspace, 'the workspace keeps its canonical path');
        await assert.rejects(fs.stat(path.join(workspace, 'generated')), { code: 'ENOENT' });
        await assert.rejects(fs.stat(path.join(workspace, 'assets')), { code: 'ENOENT' });
        if (symlinkCreated) {
            await assert.rejects(fs.lstat(path.join(workspace, 'leak.txt')), { code: 'ENOENT' });
            assert.equal(await fs.readFile(outside, 'utf8'), 'KEEP_ME',
                'reset unlinks a planted symlink instead of following it');
        }

        const restored = await host._listWorkspace(session);
        for (const expected of [
            'AGENTS.md',
            'README.md',
            'module.js',
            'references/API_QUICK_REFERENCE.md',
            'references/NATIVE_AUTHORING.md',
            'references/hello-grid.js',
            'references/MODULE_SYSTEM.md',
            'references/HOT_RELOAD.md'
        ]) {
            assert.ok(restored.files.some((file) => file.path === expected), expected);
        }
        assert.equal(restored.files.length, 8, 'reset leaves only the default scaffold');
        assert.match(
            await fs.readFile(path.join(workspace, 'module.js'), 'utf8'),
            /ext\.ai-dev-workspace/,
            'reset restores the starter module rather than the edited source'
        );

        const resetThread = {
            id: 'thread-reset',
            sessionId: session.id,
            activeTurnId: null,
            // _startTurn sets this before awaiting the adapter and only learns
            // the turn id when that await returns; a reset arriving in that
            // window must not clear the cwd under a starting turn.
            turnStarting: true,
            events: []
        };
        host.threads.set('thread-reset', resetThread);
        session.threads.add('thread-reset');
        await assert.rejects(
            host._resetWorkspace(session),
            /Stop the active Codex turn/i,
            'a turn that has not yet returned its id still blocks reset'
        );

        resetThread.turnStarting = false;
        resetThread.activeTurnId = 'turn-reset';
        await assert.rejects(
            host._resetWorkspace(session),
            /Stop the active Codex turn/i
        );
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('module workspace requests review, syntax-check, and integrity-pin source without executing it', async () => {
    const previousAdapter = process.env.GRID_AI_DEV_ADAPTER;
    process.env.GRID_AI_DEV_ADAPTER = 'mock';
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-workspace-api-'));
    const started = await startServer(44740, dataDir);
    const client = new AgentClient(`ws://127.0.0.1:${started.port}/api/addons/ai-dev`);
    try {
        await client.open();
        await client.connect();
        const largeAttachmentBytes = Buffer.alloc(300 * 1024, 0x61);
        const largeAttachment = await client.request('attachment/upload', {
            name: 'large-reference.bin',
            mimeType: 'application/octet-stream',
            size: largeAttachmentBytes.length,
            data: largeAttachmentBytes.toString('base64')
        });
        assert.equal(largeAttachment.ok, true);
        const files = await client.request('workspace/list');
        assert.equal(files.ok, true);
        assert.ok(files.value.files.some((file) => file.path === 'module.js'));
        assert.ok(files.value.files.some((file) =>
            file.name === 'large-reference.bin' &&
            file.size === largeAttachmentBytes.length &&
            file.category === 'import'));
        for (const reference of [
            'references/API_QUICK_REFERENCE.md',
            'references/hello-grid.js',
            'references/MODULE_SYSTEM.md',
            'references/HOT_RELOAD.md'
        ]) {
            assert.ok(files.value.files.some((file) => file.path === reference), reference);
        }
        const removedAttachment = await client.request('attachment/remove', {
            attachmentId: largeAttachment.value.attachmentId
        });
        assert.equal(removedAttachment.ok, true);
        assert.equal(removedAttachment.value.removed, true);

        const reviewed = await client.request('workspace/read', { path: 'module.js' });
        assert.equal(reviewed.ok, true);
        assert.match(reviewed.value.source, /export default/);
        assert.equal(
            Buffer.from(reviewed.value.data, 'base64').toString('utf8'),
            reviewed.value.source
        );
        assert.equal(reviewed.value.mimeType, 'text/javascript');
        assert.match(reviewed.value.integrity, /^sha256-[a-f0-9]{64}$/);

        const checked = await client.request('workspace/test', { path: 'module.js' });
        assert.equal(checked.ok, true);
        assert.equal(checked.value.ok, true, checked.value.output);
        assert.equal(checked.value.size, reviewed.value.size);

        const sideEffectPath = path.join(dataDir, 'syntax-check-executed.txt');
        const source = [
            "import fs from 'node:fs';",
            `fs.writeFileSync(${JSON.stringify(sideEffectPath)}, 'executed');`,
            'export default {};'
        ].join('\n');
        const directCheck = await client.request('module/check', { source });
        assert.equal(directCheck.ok, true);
        assert.equal(directCheck.value.ok, true, directCheck.value.output);
        await assert.rejects(fs.stat(sideEffectPath), { code: 'ENOENT' });

        const pinnedCheck = await client.request('module/check', {
            source,
            integrity: directCheck.value.integrity
        });
        assert.equal(pinnedCheck.ok, true);
        assert.equal(pinnedCheck.value.ok, true, pinnedCheck.value.output);

        const largeValidSource = `// ${'a'.repeat(300 * 1024)}\nexport default {};`;
        const largeValidCheck = await client.request('module/check', {
            source: largeValidSource
        });
        assert.equal(largeValidCheck.ok, true);
        assert.equal(largeValidCheck.value.ok, true, largeValidCheck.value.output);

        const oversizedCheck = await client.request('module/check', {
            source: `// ${'a'.repeat(1024 * 1024)}\nexport default {};`
        });
        assert.equal(oversizedCheck.ok, false);
        assert.match(oversizedCheck.error.message, /1 MiB/i);
        assert.equal((await client.request('status/read')).ok, true,
            'an over-limit module check must not close the socket');

        const tamperedCheck = await client.request('module/check', {
            source: `${source}\n// tampered`,
            integrity: directCheck.value.integrity
        });
        assert.equal(tamperedCheck.ok, false);
        assert.match(tamperedCheck.error.message, /integrity/i);

        const invalid = await client.request('module/check', { source: 'export default {' });
        assert.equal(invalid.ok, true);
        assert.equal(invalid.value.ok, false);

        const traversal = await client.request('workspace/read', { path: '../profile_vault.json' });
        assert.equal(traversal.ok, false);
        assert.match(traversal.error.message, /outside|choose/i);

        const deletedManaged = await client.request('workspace/delete', { path: 'AGENTS.md' });
        assert.equal(deletedManaged.ok, false);
        assert.match(deletedManaged.error.message, /managed AI Dev guidance/i);

        const deleted = await client.request('workspace/delete', {
            path: 'references/HOT_RELOAD.md'
        });
        assert.equal(deleted.ok, true);
        assert.deepEqual(deleted.value, {
            path: 'references/HOT_RELOAD.md',
            deleted: true,
            droppedAttachmentIds: []
        });
        const afterDelete = await client.request('workspace/list');
        assert.equal(
            afterDelete.value.files.some((file) => file.path === 'references/HOT_RELOAD.md'),
            false
        );

        const reset = await client.request('workspace/reset');
        assert.equal(reset.ok, true);
        assert.equal(reset.value.reset, true);
        const afterReset = await client.request('workspace/list');
        assert.ok(afterReset.value.files.some((file) => file.path === 'references/HOT_RELOAD.md'));
        assert.ok(afterReset.value.files.some((file) => file.path === 'module.js'));

        const oversizedDefaultClosed = new Promise((resolve) => {
            client.socket.once('close', (code) => resolve(code));
        });
        client.send('status/read', { padding: 'x'.repeat((256 * 1024) + 1) });
        assert.equal(await oversizedDefaultClosed, 1009);
    } finally {
        await client.close();
        await closeStarted(started);
        await fs.rm(dataDir, { recursive: true, force: true });
        if (previousAdapter === undefined) delete process.env.GRID_AI_DEV_ADAPTER;
        else process.env.GRID_AI_DEV_ADAPTER = previousAdapter;
    }
});

test('AI Dev route activates on first trusted use without a startup feature flag', async () => {
    const previousEnabled = process.env.GRID_AI_DEV;
    const previousAdapter = process.env.GRID_AI_DEV_ADAPTER;
    delete process.env.GRID_AI_DEV;
    process.env.GRID_AI_DEV_ADAPTER = 'mock';
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-on-demand-'));
    const started = await startServer(44710, dataDir);
    const client = new AgentClient(`ws://127.0.0.1:${started.port}/api/addons/ai-dev`);
    try {
        assert.deepEqual(started.addonHost.active, []);
        assert.equal(started.addonHost.status.find((entry) => entry.id === 'ext.ai-dev')?.state, 'dormant');
        await client.open();
        await client.waitFor((message) => message.type === 'session/challenge');
        assert.equal(started.addonHost.active.some((entry) => entry.id === 'ext.ai-dev'), true);
        assert.equal(started.addonHost.status.find((entry) => entry.id === 'ext.ai-dev')?.state, 'active');
    } finally {
        await client.close();
        await closeStarted(started);
        await fs.rm(dataDir, { recursive: true, force: true });
        if (previousEnabled === undefined) delete process.env.GRID_AI_DEV;
        else process.env.GRID_AI_DEV = previousEnabled;
        if (previousAdapter === undefined) delete process.env.GRID_AI_DEV_ADAPTER;
        else process.env.GRID_AI_DEV_ADAPTER = previousAdapter;
    }
});

test('AI Dev requires a trusted local browser Origin', async () => {
    const previousAdapter = process.env.GRID_AI_DEV_ADAPTER;
    process.env.GRID_AI_DEV_ADAPTER = 'mock';
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-origin-'));
    const started = await startServer(44720, dataDir);
    try {
        assert.equal(started.addonHost.status.find((entry) => entry.id === 'ext.ai-dev')?.state, 'dormant');
        const status = await new Promise((resolve, reject) => {
            const socket = new WebSocket(`ws://127.0.0.1:${started.port}/api/addons/ai-dev`, {
                headers: { Origin: 'https://attacker.example' }
            });
            socket.once('unexpected-response', (_request, response) => {
                response.resume();
                resolve(response.statusCode);
            });
            socket.once('open', () => reject(new Error('Untrusted Origin opened AI Dev')));
            socket.once('error', () => { /* unexpected-response is authoritative */ });
        });
        assert.equal(status, 403);
        assert.equal(started.addonHost.status.find((entry) => entry.id === 'ext.ai-dev')?.state, 'dormant');
        assert.deepEqual(started.addonHost.active, []);
    } finally {
        await closeStarted(started);
        await fs.rm(dataDir, { recursive: true, force: true });
        if (previousAdapter === undefined) delete process.env.GRID_AI_DEV_ADAPTER;
        else process.env.GRID_AI_DEV_ADAPTER = previousAdapter;
    }
});

test('AI Dev isolates threads, events, and approvals between capability sessions', async () => {
    const previousAdapter = process.env.GRID_AI_DEV_ADAPTER;
    process.env.GRID_AI_DEV_ADAPTER = 'mock';
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-isolation-'));
    const started = await startServer(44730, dataDir);
    const alice = new AgentClient(`ws://127.0.0.1:${started.port}/api/addons/ai-dev`);
    const bob = new AgentClient(`ws://127.0.0.1:${started.port}/api/addons/ai-dev`);
    try {
        await Promise.all([alice.open(), bob.open()]);
        const [aliceReady, bobReady] = await Promise.all([alice.connect(), bob.connect()]);
        assert.notEqual(aliceReady.payload.sessionId, bobReady.payload.sessionId);
        assert.ok(aliceReady.payload.sessionSecret);
        assert.ok(bobReady.payload.sessionSecret);

        const aliceThreadResult = await alice.request('thread/start', { mode: 'module' });
        const bobThreadResult = await bob.request('thread/start', { mode: 'module' });
        assert.equal(aliceThreadResult.ok, true);
        assert.equal(bobThreadResult.ok, true);
        const aliceThread = aliceThreadResult.value.threadId;

        const crossTurn = await bob.request('turn/start', {
            threadId: aliceThread,
            prompt: 'This must not be accepted'
        });
        assert.equal(crossTurn.ok, false);
        assert.match(crossTurn.error.message, /not found/i);

        const startedTurn = await alice.request('turn/start', {
            threadId: aliceThread,
            prompt: 'Please test this [approve-command]'
        });
        assert.equal(startedTurn.ok, true);
        const approval = await alice.waitFor((message) =>
            message.type === 'thread/event' &&
            message.payload?.kind === 'approval-requested' &&
            message.payload?.threadId === aliceThread);

        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(bob.messages.some((message) =>
            message.type === 'thread/event' && message.payload?.threadId === aliceThread), false);

        const crossApproval = await bob.request('approval/respond', {
            requestId: approval.payload.requestId,
            decision: 'accept'
        });
        assert.equal(crossApproval.ok, false);

        const ownApproval = await alice.request('approval/respond', {
            requestId: approval.payload.requestId,
            decision: 'accept'
        });
        assert.equal(ownApproval.ok, true);
        const completed = await alice.waitFor((message) =>
            message.type === 'thread/event' &&
            message.payload?.kind === 'turn-completed' &&
            message.payload?.threadId === aliceThread);
        assert.equal(completed.payload.status, 'completed');

        const questionTurn = await alice.request('turn/start', {
            threadId: aliceThread,
            prompt: 'Ask the owner only [ask-user]'
        });
        assert.equal(questionTurn.ok, true);
        const question = await alice.waitFor((message) =>
            message.type === 'thread/event' &&
            message.payload?.kind === 'user-input-requested' &&
            message.payload?.turnId === questionTurn.value.turnId);
        const crossAnswer = await bob.request('user-input/respond', {
            requestId: question.payload.requestId,
            answers: { direction: ['Fast'] }
        });
        assert.equal(crossAnswer.ok, false);
        const ownAnswer = await alice.request('user-input/respond', {
            requestId: question.payload.requestId,
            answers: { direction: ['Safe'] }
        });
        assert.equal(ownAnswer.ok, true);
        await alice.waitFor((message) =>
            message.type === 'thread/event' &&
            message.payload?.kind === 'turn-completed' &&
            message.payload?.turnId === questionTurn.value.turnId);

        const spaceTurn = await alice.request('turn/start', {
            threadId: aliceThread,
            prompt: 'Look around this Grid space [grid-observe]'
        });
        assert.equal(spaceTurn.ok, true);
        const spaceRequest = await alice.waitFor((message) =>
            message.type === 'space/tool/request' &&
            message.payload?.turnId === spaceTurn.value.turnId);
        assert.equal(spaceRequest.payload.tool, 'grid_observe_space');
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal(bob.messages.some((message) =>
            message.type === 'space/tool/request' &&
            message.payload?.threadId === aliceThread), false);
        const spaceResult = await alice.request('space/tool/respond', {
            requestId: spaceRequest.payload.requestId,
            success: true,
            result: { context: { type: 'personal' }, entities: [] },
            summary: 'Observed the active space'
        });
        assert.equal(spaceResult.ok, true);
        await alice.waitFor((message) =>
            message.type === 'thread/event' &&
            message.payload?.kind === 'turn-completed' &&
            message.payload?.turnId === spaceTurn.value.turnId);

        const bobThread = bobThreadResult.value.threadId;
        assert.equal(alice.messages.some((message) =>
            message.type === 'thread/event' && message.payload?.threadId === bobThread), false);
    } finally {
        await Promise.all([alice.close(), bob.close()]);
        await closeStarted(started);
        await fs.rm(dataDir, { recursive: true, force: true });
        if (previousAdapter === undefined) delete process.env.GRID_AI_DEV_ADAPTER;
        else process.env.GRID_AI_DEV_ADAPTER = previousAdapter;
    }
});

test('AI Dev refreshes bounded versioned Workspace guidance without following swaps', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-workspace-'));
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const session = createHostSession(host);
    try {
        const workspace = host._ensureWorkspace(session);
        const agentsPath = path.join(workspace, 'AGENTS.md');
        const modulePath = path.join(workspace, 'module.js');
        const readmePath = path.join(workspace, 'README.md');
        for (const reference of [
            'references/API_QUICK_REFERENCE.md',
            'references/hello-grid.js',
            'references/MODULE_SYSTEM.md',
            'references/HOT_RELOAD.md'
        ]) {
            assert.equal(await fs.stat(path.join(workspace, reference)).then(() => true), true);
        }
        const initialAgents = await fs.readFile(agentsPath, 'utf8');
        assert.match(initialAgents, /Managed guidance version: 9/);
        assert.match(initialAgents, /Workspace -> Review -> Syntax test -> Load for session/);
        assert.match(initialAgents, /Load & install/);
        assert.match(initialAgents, /Never claim[\s\S]*loaded[\s\S]*installed/i);
        assert.match(initialAgents, /Never invent or refer to invisible controls/i);
        assert.doesNotMatch(await fs.readFile(modulePath, 'utf8'), /review/i);
        assert.match(
            await fs.readFile(readmePath, 'utf8'),
            /Workspace -> Review -> Syntax test -> Load for session/
        );

        await fs.writeFile(
            agentsPath,
            initialAgents
                .replace(
                    /<!-- grid-ai-dev-managed-guidance:start -->[\s\S]*?<!-- grid-ai-dev-managed-guidance:end -->/,
                    '<!-- grid-ai-dev-managed-guidance:start -->\n' +
                    'Managed guidance version: 1\n\n' +
                    'The DEV window is open. Click its invisible Review button.\n' +
                    '<!-- grid-ai-dev-managed-guidance:end -->'
                ) +
                '\nUser-authored AGENTS note.\n',
            'utf8'
        );
        await fs.writeFile(
            modulePath,
            (await fs.readFile(modulePath, 'utf8'))
                .replace(
                    "description: 'Starter code for the sandboxed AI Dev workspace.'",
                    "description: 'Generated in Grid and loaded only after review.'"
                ) +
                '\n// user-authored change\n',
            'utf8'
        );
        await fs.writeFile(
            readmePath,
            '# Grid AI Dev workspace\n\n' +
            'Review and syntax-check `module.js` in Grid before loading it.\n\n' +
            'User-authored README note.\n',
            'utf8'
        );
        const cachedWorkspace = session.workspace;
        host._ensureWorkspace(session);
        assert.equal(session.workspace, cachedWorkspace);

        const refreshedAgents = await fs.readFile(agentsPath, 'utf8');
        assert.match(refreshedAgents, /Managed guidance version: 9/);
        assert.match(refreshedAgents, /Workspace -> Review -> Syntax test -> Load for session/);
        assert.match(refreshedAgents, /Load & install/);
        assert.match(refreshedAgents, /User-authored AGENTS note/);
        assert.doesNotMatch(refreshedAgents, /DEV window is open|invisible Review button/i);
        assert.equal(
            refreshedAgents.match(/<!-- grid-ai-dev-managed-guidance:start -->/g)?.length,
            1
        );

        const refreshedReadme = await fs.readFile(readmePath, 'utf8');
        assert.match(refreshedReadme, /Workspace -> Review -> Syntax test -> Load for session/);
        assert.match(refreshedReadme, /Load & install/);
        assert.match(refreshedReadme, /User-authored README note/);

        const refreshedModule = await fs.readFile(modulePath, 'utf8');
        assert.match(refreshedModule, /A small, reload-safe window with profile-local state/);
        assert.match(refreshedModule, /user-authored change/);

        await fs.writeFile(
            agentsPath,
            `# Grid external-module workspace

This directory is a dedicated, sandboxed workspace for Grid's ai_dev module.

- Build native-ESM external Grid modules. The primary candidate is \`module.js\`.
- You may edit and syntax-check candidates here. Grid loads code only after the user reviews and explicitly approves it.

User-authored legacy AGENTS note.
`,
            'utf8'
        );
        host._ensureWorkspace(session);
        const migratedLegacyAgents = await fs.readFile(agentsPath, 'utf8');
        assert.match(migratedLegacyAgents, /^# Grid AI Dev sandbox/);
        assert.match(migratedLegacyAgents, /Workspace -> Review -> Syntax test -> Load for session/);
        assert.match(migratedLegacyAgents, /User-authored legacy AGENTS note/);

        await fs.writeFile(
            agentsPath,
            migratedLegacyAgents.replace(
                /<!-- grid-ai-dev-managed-guidance:start -->[\s\S]*?<!-- grid-ai-dev-managed-guidance:end -->/,
                '<!-- grid-ai-dev-managed-guidance:start -->\n' +
                'Damaged managed block without an end marker.\n' +
                'User-authored tail after damaged marker.\n'
            ),
            'utf8'
        );
        host._ensureWorkspace(session);
        host._ensureWorkspace(session);
        const repairedAgents = await fs.readFile(agentsPath, 'utf8');
        assert.match(repairedAgents, /Damaged managed block without an end marker/);
        assert.match(repairedAgents, /User-authored tail after damaged marker/);
        assert.match(repairedAgents, /Workspace -> Review -> Syntax test -> Load for session/);
        assert.equal(
            repairedAgents.match(/<!-- grid-ai-dev-managed-guidance:start -->/g)?.length,
            1
        );

        if (process.platform === 'win32') {
            t.diagnostic('Skipping the guidance swap assertion on Windows');
        } else {
            const outsideGuidance = path.join(dataDir, 'outside-guidance.md');
            await fs.writeFile(outsideGuidance, 'DO NOT CHANGE', 'utf8');
            const originalOpenSync = syncFs.openSync;
            let swapped = false;
            syncFs.openSync = function(filename, ...args) {
                if (!swapped && filename === agentsPath) {
                    syncFs.unlinkSync(agentsPath);
                    syncFs.symlinkSync(outsideGuidance, agentsPath);
                    swapped = true;
                }
                return originalOpenSync.call(this, filename, ...args);
            };
            try {
                assert.throws(
                    () => host._ensureWorkspace(session),
                    /symbolic|regular workspace file|workspace entries must be regular files|ELOOP/i
                );
            } finally {
                syncFs.openSync = originalOpenSync;
            }
            assert.equal(await fs.readFile(outsideGuidance, 'utf8'), 'DO NOT CHANGE');
            await fs.unlink(agentsPath);
            await fs.writeFile(agentsPath, repairedAgents, 'utf8');
            host._ensureWorkspace(session);
        }

        await fs.writeFile(
            agentsPath,
            Buffer.alloc((256 * 1024) + 1, 0x61)
        );
        assert.throws(
            () => host._ensureWorkspace(session),
            /256 KiB safety limit/i
        );
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('scene and avatar captures use native image content only for capture tools', async () => {
    const host = Object.create(AgentHost.prototype);
    const replies = [];
    host.adapter = { respond: (id, response) => replies.push(response) };
    const screenshot = { mimeType: 'image/jpeg', scope: '3d-scene-only', width: 640, height: 360, data: Buffer.from([255,216,255,0]).toString('base64') };
    host._respondSpaceToolUpstream('image', true, screenshot, 'grid_capture_scene');
    assert.deepEqual(replies[0].contentItems.map(i => i.type), ['inputText','inputImage']);
    assert.equal(replies[0].contentItems[1].imageUrl, `data:image/jpeg;base64,${screenshot.data}`);
    host._respondSpaceToolUpstream('pov', true, { ...screenshot, viewpoint: 'avatar' }, 'grid_capture_avatar_pov');
    assert.equal(replies.at(-1).contentItems[1].imageUrl, `data:image/jpeg;base64,${screenshot.data}`);
    assert.doesNotMatch(replies[0].contentItems[0].text, /"data"/);
    host._respondSpaceToolUpstream('ordinary', true, screenshot, 'grid_observe_space');
    assert.deepEqual(replies[2].contentItems.map(i => i.type), ['inputText']);
    host._respondSpaceToolUpstream('bad', true, { ...screenshot, data: 'not-an-image' }, 'grid_capture_scene');
    assert.equal(replies[3].success, false);
});

test('world-action enforcement honors a saved 4,000-action budget', (t) => {
    const host = Object.create(AgentHost.prototype);
    const responses = [], sent = [];
    const session = { id: 's', limits: normalizeAiDevLimits({ maxSpaceActionsPerTurn: 4000 }), sockets: new Set() };
    const socket = { readyState: 1, aiSession: session, send: raw => sent.push(JSON.parse(raw)) };
    session.sockets.add(socket);
    const thread = { id: 't', sessionId: 's', controllerSocket: socket, spaceToolCallsByTurn: new Map([['turn', 3999]]) };
    Object.assign(host, {
        threads: new Map([['t', thread]]), sessions: new Map([['s', session]]),
        pendingSpaceTools: new Map(), adapter: { respond: (id, response) => responses.push(response) }
    });
    t.after(() => {
        for (const pending of host.pendingSpaceTools.values()) clearTimeout(pending.timer);
    });
    const params = { threadId: 't', turnId: 'turn', tool: 'grid_spawn_primitive', arguments: { primitive: 'cube' } };
    host._queueSpaceToolRequest({ id: 1, params });
    assert.equal(sent.length, 1, 'the 4,000th action reaches the owning window');
    assert.equal(thread.spaceToolCallsByTurn.get('turn'), 4000);
    host._queueSpaceToolRequest({ id: 2, params });
    assert.equal(sent.length, 1, 'the 4,001st action is blocked');
    assert.equal(responses[0].success, false);
    assert.match(responses[0].contentItems[0].text, /4000 world actions/);
});

test('batch creation and movement locks consume individual world-action allowances', async () => {
    for (const [tool, args] of [
        ['grid_create_batch', { objects: [{}, {}] }],
        ['grid_set_movement_locked', { entityIds: ['a', 'b'], locked: true }],
        ['grid_set_visibility', { entityIds: ['a', 'b'], visible: false }],
        ['grid_duplicate_entities', { action: 'apply', entityIds: ['a'], expectedEntityIds: ['a','child'] }],
        ['grid_history', { action: 'undo', entityIds: ['a'], space: true, expectedEntryId: 'entry' }]
    ]) {
        const host = Object.create(AgentHost.prototype);
        const responses = [], sent = [];
        const session = { id: 's', limits: { maxSpaceActionsPerTurn: 2 }, sockets: new Set() };
        const socket = { readyState: 1, aiSession: session, send: raw => sent.push(JSON.parse(raw)) };
        session.sockets.add(socket);
        const thread = { id: 't', sessionId: 's', controllerSocket: socket, spaceToolCallsByTurn: new Map([['turn', 1]]) };
        Object.assign(host, { threads: new Map([['t',thread]]), sessions: new Map([['s',session]]), adapter: { respond: (id,r) => responses.push(r) } });
        host._queueSpaceToolRequest({ id: 1, params: { threadId: 't', turnId: 'turn', tool, arguments: args } });
        assert.equal(sent.length, 0);
        assert.equal(responses[0].success, false);
        assert.match(responses[0].contentItems[0].text, /world actions/);
    }
});


test('Windows Codex discovery follows npm shims without running them', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid npm & test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const prefix = path.join(root, 'custom prefix');
    const appData = path.join(root, 'Roaming');
    const fallback = path.join(appData, 'npm');
    const env = { PATH: ['.', '"' + prefix + '"', prefix].join(path.delimiter), APPDATA: appData };
    const options = { platform: 'win32', arch: 'x64', env };
    const install = async (base, relative) => {
        const file = path.join(base, relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, '');
        return file;
    };
    const x64 = await install(prefix,
        'node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe');
    const arm = await install(prefix,
        'node_modules/@openai/codex-win32-arm64/vendor/aarch64-pc-windows-msvc/bin/codex.exe');
    const legacy = await install(fallback,
        'node_modules/@openai/codex/vendor/x86_64-pc-windows-msvc/codex/codex.exe');
    assert.deepEqual(codexBinaryCandidates(null, options), ['codex']);
    await install(prefix, 'codex.cmd');
    await install(fallback, 'codex.cmd');
    const override = path.join(root, 'preferred.exe');
    assert.deepEqual(codexBinaryCandidates(override, options), [override, 'codex', x64, arm, legacy]);
    assert.deepEqual(codexBinaryCandidates(null, { ...options, arch: 'arm64' }), ['codex', arm, x64, legacy]);
    assert.deepEqual(codexBinaryCandidates(null, { ...options, env: { APPDATA: appData } }), ['codex', legacy]);

    // Use Node as a working --version executable after a broken platform package.
    const adapter = new CodexAppServerAdapter();
    assert.deepEqual(await adapter._resolveBinary([x64, process.execPath]), {
        binary: process.execPath, version: process.version
    });
});

test('Codex discovery supports current and legacy macOS bundles without relying on shell PATH', () => {
    const candidates = codexBinaryCandidates('/custom/codex', { platform: 'darwin', homeDir: '/Users/test' });
    assert.deepEqual(candidates.slice(0, 2), ['/custom/codex', 'codex']);
    assert.ok(candidates.includes('/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex'));
    assert.ok(candidates.includes('/Applications/Codex.app/Contents/Resources/codex'));
    assert.ok(candidates.includes('/Users/test/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex'));
    assert.ok(candidates.includes('/opt/homebrew/bin/codex'));
    assert.ok(candidates.includes('/usr/local/bin/codex'));
    assert.equal(codexBinaryCandidates('codex', { platform: 'darwin', homeDir: '/Users/test' }).filter(value => value === 'codex').length, 1);
    assert.deepEqual(codexBinaryCandidates('/custom/codex', { platform: 'linux' }), ['/custom/codex', 'codex']);
});


test('object inspection uses read allowances and mutations account for every inspected target', () => {
    for (const [tool,args] of [
        ['grid_inspect_object_properties',{entityId:'a'}],
        ['grid_duplicate_entities',{action:'inspect',entityIds:['a']}],
        ['grid_history',{action:'inspect'}]
    ]) {
        assert.equal(spaceToolIsReadOnly(tool,args),true);
        assert.equal(spaceToolEditCost(tool,args),0);
    }
    assert.equal(spaceToolEditCost('grid_duplicate_entities',{action:'apply',entityIds:['root'],expectedEntityIds:['root','child']}),2);
    assert.equal(spaceToolEditCost('grid_set_visibility',{entityIds:['a','b']}),2);
    assert.equal(spaceToolEditCost('grid_history',{action:'undo',entityIds:['a','b'],space:true}),3);
    assert.equal(spaceToolEditCost('grid_history',{action:'redo',entityIds:[],space:true}),1);
    assert.equal(spaceToolEditCost('grid_set_object_properties',{entityId:'a',properties:{visible:false,opacity:.5}}),1);
});
