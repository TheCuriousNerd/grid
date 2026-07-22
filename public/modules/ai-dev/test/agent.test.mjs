import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

import {
    AgentHost,
    DEFAULT_AI_DEV_LIMITS,
    SPACE_TOOL_METHOD,
    normalizeAiDevLimits,
    normalizeNotification
} from '../server/index.js';
import {
    AI_DEV_PERMISSION_CONFIG,
    AI_DEV_PERMISSION_PROFILE,
    CodexAppServerAdapter,
    GRID_SPACE_DYNAMIC_TOOLS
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
    constructor(url, origin = 'http://localhost:5173') {
        this.url = url;
        this.origin = origin;
        this.socket = null;
        this.messages = [];
        this.counter = 1;
        this.identity = createIdentity();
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
        const pairing = await this.waitFor((message) => message.type === 'session/pairing-required');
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

    const adapter = new CodexAppServerAdapter();
    adapter.permissionProfileId = AI_DEV_PERMISSION_PROFILE;
    const requests = [];
    adapter.request = async (method, params) => {
        requests.push({ method, params });
        if (method === 'thread/start') {
            return { thread: { id: 'thread-1' }, model: 'test-model' };
        }
        if (method === 'turn/start') {
            return { turn: { id: 'turn-1', status: 'inProgress' } };
        }
        if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
        return {};
    };

    await adapter.startThread({ cwd: '/tmp/isolated-grid-module', mode: 'module' });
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
    const turnStart = requests.find((entry) => entry.method === 'turn/start').params;
    for (const params of [threadStart, turnStart]) {
        assert.equal(params.permissions, AI_DEV_PERMISSION_PROFILE);
        assert.equal(params.sandbox, undefined);
        assert.equal(params.sandboxPolicy, undefined);
    }
    assert.deepEqual(threadStart.runtimeWorkspaceRoots, ['/tmp/isolated-grid-module']);
    assert.deepEqual(threadStart.dynamicTools, GRID_SPACE_DYNAMIC_TOOLS);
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
            'grid_observe_space',
            'grid_move_self',
            'grid_spawn_primitive',
            'grid_transform_entity',
            'grid_rename_entity',
            'grid_interact_entity'
        ]
    );
    assert.match(threadStart.developerInstructions, /embodied as DEV/i);
    assert.ok(requests.some((entry) => entry.method === 'thread/backgroundTerminals/clean'));
    assert.ok(requests.some((entry) => entry.method === 'thread/unsubscribe'));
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
});

test('dropped files are copied into the private workspace and consumed by id', async () => {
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

test('sandbox mode denies app-server permission expansion requests without prompting', async () => {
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

        assert.deepEqual(responses, [{
            id: 'permission-request-1',
            result: { permissions: {}, scope: 'turn' }
        }]);
        assert.equal(host.pendingApprovals.size, 0);
        const thread = host.threads.get(started.threadId);
        assert.ok(thread.events.some((event) =>
            event.kind === 'approval-denied-policy' &&
            event.turnId === 'turn-permission-1' &&
            event.approvalType === 'permissions'));
        assert.equal(thread.events.some((event) => event.kind === 'approval-requested'), false);
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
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

test('AI Dev sandbox guidance migrates the removed review workflow without replacing user code', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-ai-dev-workspace-'));
    const host = new AgentHost({ dataDir, enabled: true, adapterName: 'mock' });
    const session = createHostSession(host);
    try {
        const workspace = host._ensureWorkspace(session);
        const agentsPath = path.join(workspace, 'AGENTS.md');
        const modulePath = path.join(workspace, 'module.js');
        const readmePath = path.join(workspace, 'README.md');
        for (const reference of [
            'references/hello-grid.js',
            'references/MODULE_SYSTEM.md',
            'references/HOT_RELOAD.md'
        ]) {
            assert.equal(await fs.stat(path.join(workspace, reference)).then(() => true), true);
        }
        assert.doesNotMatch(await fs.readFile(agentsPath, 'utf8'), /review/i);
        assert.doesNotMatch(await fs.readFile(modulePath, 'utf8'), /review/i);
        assert.doesNotMatch(await fs.readFile(readmePath, 'utf8'), /review/i);

        await fs.appendFile(modulePath, '\n// user-authored change\n', 'utf8');
        await fs.writeFile(
            readmePath,
            '# Grid AI Dev workspace\n\nReview and syntax-check `module.js` in Grid before loading it.\n',
            'utf8'
        );
        session.workspace = null;
        host._ensureWorkspace(session);
        assert.doesNotMatch(await fs.readFile(readmePath, 'utf8'), /review/i);
        assert.match(await fs.readFile(modulePath, 'utf8'), /user-authored change/);
    } finally {
        await host.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});
