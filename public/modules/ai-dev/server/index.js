import { WebSocketServer } from 'ws';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
    CodexAppServerAdapter,
    GRID_SPACE_DYNAMIC_TOOLS,
    boundedText
} from './CodexAppServerAdapter.js';
import { MockAgentAdapter } from './MockAgentAdapter.js';

const AGENT_PATH = '/api/addons/ai-dev';
const MAX_SESSIONS = 16;
const MAX_THREADS_PER_SESSION = 6;
const MAX_EVENTS_PER_THREAD = 500;
const MAX_EVENT_BYTES_PER_THREAD = 1024 * 1024;
const MAX_PROMPT_CHARS = 64 * 1024;
const MAX_PENDING_ATTACHMENTS = 20;
const MAX_ATTACHMENT_BYTES_HARD = 25 * 1024 * 1024;
const SESSION_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const DISCONNECT_GRACE_MS = 15_000;
const SPACE_TOOL_TIMEOUT_MS = 30_000;
const MAX_SPACE_TOOL_ARGUMENT_BYTES = 16 * 1024;
const MAX_SPACE_TOOL_RESULT_BYTES = 64 * 1024;
const MAX_SPACE_TOOL_CALLS_PER_TURN = 40;
const BOOTSTRAP_PURPOSE = 'grid-ai-dev-bootstrap-v1';
const REPO_AUTH_PURPOSE = 'grid-ai-dev-repo-v1';
const BOOTSTRAP_TTL_MS = 30_000;
const PAIRING_TTL_MS = 10 * 60 * 1000;
const MAX_BOOTSTRAP_ATTEMPTS = 4;

export const DEFAULT_AI_DEV_LIMITS = Object.freeze({
    approvalTimeoutSeconds: 120,
    turnTimeoutMinutes: 0,
    maxSpaceActionsPerTurn: MAX_SPACE_TOOL_CALLS_PER_TURN,
    maxAttachmentsPerTurn: 5,
    maxAttachmentSizeMb: 10
});

export const AI_DEV_LIMIT_RANGES = Object.freeze({
    approvalTimeoutSeconds: Object.freeze({ min: 30, max: 600 }),
    turnTimeoutMinutes: Object.freeze({ min: 0, max: 120 }),
    maxSpaceActionsPerTurn: Object.freeze({ min: 1, max: 100 }),
    maxAttachmentsPerTurn: Object.freeze({ min: 1, max: 10 }),
    maxAttachmentSizeMb: Object.freeze({ min: 1, max: 25 })
});

function boundedInteger(value, fallback, { min, max }) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(min, Math.min(max, Math.round(number)));
}

export function normalizeAiDevLimits(value = {}, fallback = DEFAULT_AI_DEV_LIMITS) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_AI_DEV_LIMITS;
    return Object.fromEntries(Object.entries(AI_DEV_LIMIT_RANGES).map(([key, range]) => [
        key,
        boundedInteger(source[key], base[key] ?? DEFAULT_AI_DEV_LIMITS[key], range)
    ]));
}

const APPROVAL_METHODS = new Set([
    'item/commandExecution/requestApproval',
    'item/fileChange/requestApproval',
    'item/permissions/requestApproval',
    'execCommandApproval',
    'applyPatchApproval'
]);
const USER_INPUT_METHOD = 'item/tool/requestUserInput';
const SPACE_TOOL_METHOD = 'item/tool/call';
const SPACE_TOOL_NAMES = new Set(GRID_SPACE_DYNAMIC_TOOLS.map((tool) => tool.name));

const WORKSPACE_AGENTS = `# Grid AI Dev sandbox

This directory is a dedicated coding sandbox for Grid's AI Dev.

- Build, explain, and test self-contained Grid code. \`module.js\` is a starter, not a required workflow.
- Read \`references/hello-grid.js\` and \`references/MODULE_SYSTEM.md\` before relying on an API.
- Keep module state serializable and follow the hot-reload cleanup rules in the references.
- Do not place secrets in module source, entity data, window params, or logs.
- Do not install dependencies or access the network. External modules must be self-contained.
- Use repository mode only when the user intentionally wants changes applied to the Grid checkout.
`;

const STARTER_MODULE = `/**
 * Grid AI Dev sandbox starter.
 * Ask Codex to replace this starter with the module you want.
 */
export const manifest = {
    id: 'ext.ai-dev-workspace',
    name: 'AI Dev Workspace Module',
    version: '0.1.0',
    description: 'Starter code for the sandboxed AI Dev workspace.'
};

export default {
    onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        console.log('AI Dev workspace module loaded');
    },

    onUnload() {
        this.grid = null;
        this.ctx = null;
    }
};
`;

// Packaged Grid builds do not contain the repository's docs tree. Keep a
// compact, executable reference set inside the add-on so sandbox mode remains
// useful when the macOS app is launched from Finder or /Applications.
const WORKSPACE_HELLO_GRID = `export const manifest = {
    id: 'ext.hello-workspace',
    name: 'Hello Workspace',
    version: '1.0.0',
    dependencies: ['core.entities', 'core.console']
};

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.spawnedIds = new Set();
        const consoleApi = grid.modules.get('core.console')?.api;
        ctx.use(consoleApi?.registerCommand?.('hello_workspace', async () => {
            const entity = await grid.modules.get('core.entities')?.api?.spawn?.('core:cube', {
                position: { x: 0, y: 1, z: -3 }
            });
            if (entity) this.spawnedIds.add(entity.id);
        }, 'Spawn a cube owned by this example', { owner: grid.moduleId }));
    },

    onUnload(grid) {
        const entities = grid.modules.get('core.entities');
        for (const id of this.spawnedIds || []) entities?.api?.remove?.(id);
        this.spawnedIds?.clear?.();
        this.grid = null;
    }
};
`;

const WORKSPACE_MODULE_SYSTEM = `# Grid external module reference

External modules are native ES modules. Export a manifest with an ext.* id,
version, and dependency ids, plus a default lifecycle definition.

Supported lifecycle methods:
- onLoad(grid, ctx)
- onReady(grid)
- onUpdate(deltaTime)
- onUnload(grid, { reloading })
- onEnable(grid) and onDisable(grid)
- onSpaceEnter(space) and onSpaceLeave(space)

The supplied grid facade is scoped to the module. Use grid.moduleId for
ownership, grid.modules.get(id) to resolve live dependencies, grid.modules.on
for owned bus listeners, and ctx.hooks for owned hooks.

Useful current APIs:
- core.entities: registerType, spawn, get, getAll, remove
- core.ui: createWindow and windowManager.registerKind
- core.console: registerCommand and log
- core.input: registerAction and keybinding helpers
- core.files: content-addressed file manifests and transfer helpers
- core.spaces: active context, layer lifecycle, and persistence commits
- core.storage: profile-scoped preferences and server-backed documents

Keep entity data and window params JSON-serializable. Register a stable managed
window kind for anything that can be placed or restored. Shared anchors must
never contain secrets, transcripts, filesystem paths, or capability tokens.

Generated source is trusted renderer JavaScript, so execute it only through an
explicit Grid install or load action. Do not fetch dependencies or embed credentials.
`;

const WORKSPACE_HOT_RELOAD = `# Grid hot-reload checklist

1. Make onLoad safe to run repeatedly.
2. Register bus listeners with grid.modules.on.
3. Register DOM listeners, timers, RAF, hooks, and cleanup through ctx.
4. Store and remove handlers attached to foreign emitters.
5. Resolve dependency modules live instead of caching their instances.
6. Guard asynchronous completion with ctx.signal or a destroyed flag.
7. Preserve reload state through onUnload(..., { reloading: true }) and
   ctx.previousState; destroy resources on a real unload.
8. Tag shared registrations with grid.moduleId and keep their unregister
   disposer.
9. Dispose geometry, materials, textures, media nodes, and DOM surfaces.
10. Reload the module twice, then reload its core dependencies and test
    disable, enable, and real unload for duplicates or stale references.
`;

function writeHttpRejection(socket, status, message) {
    if (!socket?.writable) return;
    const body = `${message}\n`;
    socket.write(
        `HTTP/1.1 ${status} ${status === 404 ? 'Not Found' : 'Forbidden'}\r\n` +
        'Connection: close\r\n' +
        'Content-Type: text/plain; charset=utf-8\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    );
    socket.destroy();
}

function isExpectedRendererOrigin(request, isTrustedBrowserOrigin) {
    const origin = request?.headers?.origin || '';
    if (!isTrustedBrowserOrigin(origin)) return false;
    try {
        const originUrl = new URL(origin);
        const requestHost = new URL(`http://${request.headers.host || 'localhost'}`);
        const explicit = String(process.env.GRID_AI_DEV_ORIGINS || '')
            .split(',').map((value) => value.trim()).filter(Boolean);
        const allowed = new Set([
            'http://localhost:5173', 'http://127.0.0.1:5173',
            'http://localhost:4173', 'http://127.0.0.1:4173',
            `${originUrl.protocol}//localhost:${requestHost.port}`,
            `${originUrl.protocol}//127.0.0.1:${requestHost.port}`,
            ...explicit
        ]);
        return allowed.has(originUrl.origin);
    } catch {
        return false;
    }
}

function equalSecret(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const aa = Buffer.from(a);
    const bb = Buffer.from(b);
    return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function normalizedPublicKey(value) {
    const key = typeof value === 'string' ? value.toLowerCase() : '';
    return /^04[a-f0-9]{128}$/.test(key) ? key : null;
}

async function verifyBootstrapSignature(proof, expectedData) {
    const signer = normalizedPublicKey(proof?.signer);
    const signature = typeof proof?.signature === 'string' && /^[a-f0-9]{128}$/i.test(proof.signature)
        ? proof.signature.toLowerCase()
        : null;
    if (!signer || !signature || !proof?.data || JSON.stringify(proof.data) !== JSON.stringify(expectedData)) {
        return null;
    }
    try {
        const publicKey = await crypto.webcrypto.subtle.importKey(
            'raw',
            Buffer.from(signer, 'hex'),
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['verify']
        );
        const valid = await crypto.webcrypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            publicKey,
            Buffer.from(signature, 'hex'),
            new TextEncoder().encode(JSON.stringify(expectedData))
        );
        return valid ? signer : null;
    } catch {
        return null;
    }
}

function boundedJson(value, limit = 64 * 1024) {
    if (value == null) return null;
    try {
        const serialized = JSON.stringify(value);
        if (Buffer.byteLength(serialized, 'utf8') > limit) {
            return { truncated: true, summary: 'Structured details exceeded Grid\'s display limit' };
        }
        return JSON.parse(serialized);
    } catch {
        return { truncated: true, summary: 'Structured details could not be displayed' };
    }
}

function sanitizeItem(item) {
    if (!item || typeof item !== 'object') return null;
    const result = {
        id: item.id || null,
        type: item.type || null,
        status: item.status || null
    };
    if (item.name) result.name = boundedText(item.name, 500);
    if (item.command) result.command = Array.isArray(item.command)
        ? item.command.slice(0, 50).map((part) => boundedText(String(part), 2_000))
        : boundedText(String(item.command), 8_000);
    if (item.cwd) result.cwd = boundedText(String(item.cwd), 4_000);
    if (item.aggregatedOutput) result.output = boundedText(item.aggregatedOutput);
    if (item.output) result.output = boundedText(
        typeof item.output === 'string' ? item.output : JSON.stringify(item.output)
    );
    if (item.text) result.text = boundedText(item.text);
    if (item.changes) {
        // Never truncate serialized JSON and then try to parse it: a large,
        // otherwise valid file-change item would turn the truncation marker
        // into malformed JSON and throw through the app-server stdout event.
        // Detailed patches arrive through the bounded patch/diff events, so a
        // large item summary can safely omit this duplicate payload.
        try {
            const serialized = JSON.stringify(item.changes);
            if (Buffer.byteLength(serialized, 'utf8') <= 256 * 1024) {
                result.changes = JSON.parse(serialized);
            } else {
                result.changes = [];
                result.changesTruncated = true;
            }
        } catch {
            result.changes = [];
            result.changesTruncated = true;
        }
    }
    return result;
}

function normalizeNotification(method, params) {
    const base = {
        threadId: params?.threadId || params?.thread?.id || null,
        turnId: params?.turnId || params?.turn?.id || null
    };
    switch (method) {
        case 'thread/started':
            return { ...base, kind: 'thread-started' };
        case 'turn/started':
            return { ...base, kind: 'turn-started', status: params?.turn?.status || 'inProgress' };
        case 'item/agentMessage/delta':
            return {
                ...base,
                kind: 'assistant-delta',
                itemId: params?.itemId || null,
                delta: boundedText(params?.delta || '')
            };
        case 'item/commandExecution/outputDelta':
            return {
                ...base,
                kind: 'command-output',
                itemId: params?.itemId || null,
                delta: boundedText(params?.delta || '')
            };
        case 'item/started':
            return { ...base, kind: 'item-started', item: sanitizeItem(params?.item) };
        case 'item/completed':
            return { ...base, kind: 'item-completed', item: sanitizeItem(params?.item) };
        case 'turn/diff/updated':
            return { ...base, kind: 'diff-updated', diff: boundedText(params?.diff || '', 512 * 1024) };
        case 'item/fileChange/patchUpdated':
            return {
                ...base,
                kind: 'patch-updated',
                itemId: params?.itemId || null,
                changes: Array.isArray(params?.changes)
                    ? params.changes.slice(0, 100).map((change) => ({
                        path: boundedText(change?.path || '', 4_000),
                        kind: change?.kind || null,
                        diff: boundedText(change?.diff || '', 128 * 1024)
                    }))
                    : []
            };
        case 'turn/completed':
            return {
                ...base,
                kind: 'turn-completed',
                status: params?.turn?.status || params?.status || 'completed',
                error: params?.turn?.error?.message || params?.error?.message || null
            };
        case 'serverRequest/resolved':
            return { ...base, kind: 'approval-resolved', requestId: params?.requestId || null };
        default:
            return null;
    }
}

function looksLikeGridRepository(candidate) {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(candidate, 'package.json'), 'utf8'));
        return pkg?.name === 'grid' &&
            fs.existsSync(path.join(candidate, 'src', 'main.js')) &&
            fs.existsSync(path.join(candidate, 'server', 'server.js'));
    } catch {
        return false;
    }
}

function safeAttachmentName(value) {
    const basename = path.basename(String(value || 'attachment'))
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[^a-zA-Z0-9._() -]/g, '_')
        .trim()
        .slice(0, 140);
    return basename && basename !== '.' && basename !== '..' ? basename : 'attachment';
}

function publicAttachment(attachment) {
    return {
        attachmentId: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        size: attachment.size
    };
}

export class AgentHost {
    constructor({
        dataDir,
        repoDir = process.cwd(),
        enabled = true,
        adapterName = process.env.GRID_AI_DEV_ADAPTER || 'codex',
        adapterFactory = null,
        authorizedProfiles = null,
        pairingCode = process.env.GRID_AI_DEV_PAIRING_CODE || null
    }) {
        this.enabled = enabled === true;
        this.adapterName = adapterName === 'mock' ? 'mock' : 'codex';
        this.adapterFactory = adapterFactory;
        this.dataDir = dataDir;
        this.stateRoot = path.join(dataDir, '.addons', 'ai-dev');
        this.workspaceRoot = path.join(this.stateRoot, 'workspaces');
        this.authorizedProfilesFile = path.join(this.stateRoot, 'authorized-profiles.json');
        this.authorizedProfiles = new Set();
        const configuredProfiles = authorizedProfiles || String(process.env.GRID_AI_DEV_PROFILE || '')
            .split(',').map((value) => value.trim()).filter(Boolean);
        for (const value of configuredProfiles) {
            const key = normalizedPublicKey(value);
            if (key) this.authorizedProfiles.add(key);
        }
        this.staticPairingCode = typeof pairingCode === 'string' && pairingCode.length >= 8
            ? pairingCode
            : null;
        const repoSetting = process.env.GRID_AI_DEV_REPO;
        const configuredRepo = repoSetting === 'true'
            ? repoDir
            : repoSetting && repoSetting !== 'false'
                ? repoSetting
                : null;
        this.repoDir = configuredRepo && looksLikeGridRepository(configuredRepo)
            ? fs.realpathSync(configuredRepo)
            : null;
        this.sessions = new Map();
        this.threads = new Map();
        this.pendingApprovals = new Map();
        this.pendingSpaceTools = new Map();
        this.adapter = null;
        this.adapterReady = null;
        this.closed = false;
        this.nextSequence = 1;
        this.sweepTimer = setInterval(() => this._sweepSessions(), 60_000);
        this.sweepTimer.unref?.();
        if (this.enabled) {
            fs.mkdirSync(this.workspaceRoot, { recursive: true, mode: 0o700 });
            this._loadAuthorizedProfiles();
        }
    }

    _loadAuthorizedProfiles() {
        try {
            const parsed = JSON.parse(fs.readFileSync(this.authorizedProfilesFile, 'utf8'));
            for (const value of parsed?.publicKeys || []) {
                const key = normalizedPublicKey(value);
                if (key) this.authorizedProfiles.add(key);
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                console.warn(`[AI Dev] Could not read paired-profile state: ${error.message}`);
            }
        }
    }

    _persistAuthorizedProfiles() {
        fs.mkdirSync(this.stateRoot, { recursive: true, mode: 0o700 });
        const temp = `${this.authorizedProfilesFile}.${crypto.randomUUID()}.tmp`;
        fs.writeFileSync(temp, JSON.stringify({
            version: 1,
            publicKeys: [...this.authorizedProfiles].sort()
        }, null, 2), { mode: 0o600 });
        fs.renameSync(temp, this.authorizedProfilesFile);
        try { fs.chmodSync(this.authorizedProfilesFile, 0o600); } catch { /* non-POSIX filesystem */ }
    }

    _createPairingConfirmation(ws, signer, profileId) {
        const confirmation = {
            token: crypto.randomBytes(24).toString('base64url'),
            signer,
            profileId,
            expiresAt: Date.now() + PAIRING_TTL_MS
        };
        // This bearer is deliberately scoped to one socket as well as the
        // signed Grid identity and profile id. It is sent only to that private
        // window and is useful only after a fresh signed bootstrap challenge.
        ws.aiPairingConfirmation = confirmation;
        return confirmation;
    }

    async _getAdapter() {
        if (this.adapterReady) return await this.adapterReady;
        let startingAdapter = null;
        this.adapterReady = (async () => {
            const adapter = this.adapterFactory
                ? await this.adapterFactory()
                : this.adapterName === 'mock'
                    ? new MockAgentAdapter()
                    : new CodexAppServerAdapter();
            startingAdapter = adapter;
            this.adapter = adapter;
            adapter.on('notification', (message) => this._onAdapterNotification(message));
            adapter.on('server-request', (request) => this._onAdapterRequest(request));
            adapter.on('error', (error) => this._onAdapterError(error));
            await adapter.start();
            return adapter;
        })();
        try {
            return await this.adapterReady;
        } catch (error) {
            if (startingAdapter) {
                startingAdapter.removeAllListeners?.();
                try { await startingAdapter.stop?.(); } catch { /* original start error wins */ }
            }
            this.adapterReady = null;
            if (this.adapter === startingAdapter) this.adapter = null;
            throw error;
        }
    }

    attachSocket(ws) {
        if (!this.enabled || this.closed) {
            ws.close(1013, 'AI Dev is unavailable');
            return;
        }
        ws.aiSession = null;
        ws.aiBootstrapAttempts = 0;
        ws.aiPairingConfirmation = null;
        ws.aiConnecting = false;
        const connectTimer = setTimeout(() => {
            if (!ws.aiSession) ws.close(1008, 'Connect an AI Dev session first');
        }, 30_000);
        connectTimer.unref?.();
        this._issueBootstrapChallenge(ws);

        ws.on('error', () => { /* close handler owns cleanup */ });
        ws.on('message', (raw) => {
            let message;
            try { message = JSON.parse(raw.toString('utf8')); } catch {
                ws.close(1008, 'Malformed AI Dev message');
                return;
            }
            if (raw.length > 256 * 1024 && message?.type !== 'attachment/upload') {
                ws.close(1009, 'Message is too large');
                return;
            }
            if (!ws.aiSession) {
                if (message?.type !== 'session/connect') {
                    ws.close(1008, 'Connect an AI Dev session first');
                    return;
                }
                if (ws.aiConnecting) {
                    ws.close(1008, 'AI Dev session connection is already in progress');
                    return;
                }
                ws.aiConnecting = true;
                void this._connectSession(ws, message.payload || {}).then(() => {
                    if (ws.aiSession) clearTimeout(connectTimer);
                }).catch(() => {
                    ws.close(1008, 'AI Dev profile proof was rejected');
                }).finally(() => {
                    ws.aiConnecting = false;
                });
                return;
            }
            void this._handleMessage(ws, message).catch((error) => {
                this._result(ws, message?.requestId, false, null, error);
            });
        });
        ws.once('close', () => {
            clearTimeout(connectTimer);
            ws.aiChallenge = null;
            ws.aiPairingConfirmation = null;
            const session = ws.aiSession;
            if (!session) return;
            this._failSpaceToolsForSocket(ws, 'The Grid window handling this action disconnected');
            session.sockets.delete(ws);
            for (const threadId of session.threads) {
                const thread = this.threads.get(threadId);
                if (thread?.controllerSocket === ws) thread.controllerSocket = null;
            }
            if (session.sockets.size === 1) {
                const replacement = session.sockets.values().next().value;
                for (const threadId of session.threads) {
                    const thread = this.threads.get(threadId);
                    if (thread && !thread.controllerSocket) thread.controllerSocket = replacement;
                }
            }
            session.lastSeenAt = Date.now();
            if (session.sockets.size === 0) this._scheduleDisconnectedSession(session);
        });
    }

    _issueBootstrapChallenge(ws) {
        const challenge = {
            purpose: BOOTSTRAP_PURPOSE,
            challengeId: crypto.randomUUID(),
            nonce: crypto.randomBytes(32).toString('base64url'),
            expiresAt: Date.now() + BOOTSTRAP_TTL_MS
        };
        ws.aiChallenge = challenge;
        this._send(ws, { type: 'session/challenge', payload: challenge });
        return challenge;
    }

    async _connectSession(ws, payload) {
        let session = null;
        let issuedSecret = null;
        if (payload.sessionId || payload.sessionSecret) {
            const candidate = this.sessions.get(payload.sessionId);
            if (!candidate || !equalSecret(candidate.secret, payload.sessionSecret)) {
                ws.close(1008, 'AI Dev session is no longer valid');
                return;
            }
            session = candidate;
        } else {
            const challenge = ws.aiChallenge;
            // Consume before async signature verification so the same proof
            // cannot race itself on one socket.
            ws.aiChallenge = null;
            if (!challenge || challenge.expiresAt < Date.now()) {
                throw new Error('AI Dev bootstrap challenge expired');
            }
            const profileId = typeof payload.profileId === 'string' &&
                /^[a-zA-Z0-9-]{8,64}$/.test(payload.profileId)
                ? payload.profileId
                : null;
            const expectedData = { ...challenge, profileId };
            const signer = await verifyBootstrapSignature(payload.proof, expectedData);
            if (!signer) throw new Error('AI Dev profile signature is invalid');

            if (!this.authorizedProfiles.has(signer)) {
                let paired = false;
                if (this.staticPairingCode) {
                    const suppliedPairingCode = typeof payload.pairingCode === 'string'
                        ? payload.pairingCode
                        : '';
                    paired = equalSecret(suppliedPairingCode, this.staticPairingCode);
                    if (!paired) {
                        if (suppliedPairingCode) ws.aiBootstrapAttempts += 1;
                        if (ws.aiBootstrapAttempts >= MAX_BOOTSTRAP_ATTEMPTS) {
                            throw new Error('AI Dev pairing failed too many times');
                        }
                        this._send(ws, {
                            type: 'session/pairing-required',
                            payload: {
                                mode: 'code',
                                message: 'Enter the AI Dev pairing code configured for this Grid server.',
                                attemptsRemaining: MAX_BOOTSTRAP_ATTEMPTS - ws.aiBootstrapAttempts
                            }
                        });
                        this._issueBootstrapChallenge(ws);
                        return;
                    }
                } else {
                    const suppliedToken = typeof payload.confirmationToken === 'string'
                        ? payload.confirmationToken
                        : '';
                    const confirmation = ws.aiPairingConfirmation;
                    paired = !!confirmation &&
                        confirmation.expiresAt >= Date.now() &&
                        confirmation.signer === signer &&
                        confirmation.profileId === profileId &&
                        equalSecret(suppliedToken, confirmation.token);
                    if (!paired) {
                        if (suppliedToken) ws.aiBootstrapAttempts += 1;
                        ws.aiPairingConfirmation = null;
                        if (ws.aiBootstrapAttempts >= MAX_BOOTSTRAP_ATTEMPTS) {
                            throw new Error('AI Dev pairing failed too many times');
                        }
                        const nextConfirmation = this._createPairingConfirmation(ws, signer, profileId);
                        this._send(ws, {
                            type: 'session/pairing-required',
                            payload: {
                                mode: 'confirm',
                                confirmationToken: nextConfirmation.token,
                                expiresAt: nextConfirmation.expiresAt,
                                message: 'Authorize AI Dev for this unlocked Grid profile.',
                                attemptsRemaining: MAX_BOOTSTRAP_ATTEMPTS - ws.aiBootstrapAttempts
                            }
                        });
                        this._issueBootstrapChallenge(ws);
                        return;
                    }
                }
                ws.aiPairingConfirmation = null;
                ws.aiBootstrapAttempts = 0;
                this.authorizedProfiles.add(signer);
                this._persistAuthorizedProfiles();
            }
            ws.aiPairingConfirmation = null;

            this._pruneForCapacity();
            if (this.sessions.size >= MAX_SESSIONS) {
                ws.close(1013, 'Too many AI Dev sessions');
                return;
            }
            const sessionId = crypto.randomUUID();
            issuedSecret = crypto.randomBytes(32).toString('base64url');
            session = {
                id: sessionId,
                secret: issuedSecret,
                ownerPublicKey: signer,
                profileId,
                workspaceKey: crypto.createHash('sha256').update(signer).digest('hex').slice(0, 40),
                sockets: new Set(),
                threads: new Set(),
                pendingThreadStarts: 0,
                createdAt: Date.now(),
                lastSeenAt: Date.now(),
                disconnectTimer: null,
                workspace: null,
                attachments: new Map(),
                limits: { ...DEFAULT_AI_DEV_LIMITS }
            };
            this.sessions.set(sessionId, session);
        }

        clearTimeout(session.disconnectTimer);
        session.disconnectTimer = null;
        if (!(session.attachments instanceof Map)) session.attachments = new Map();
        session.limits = normalizeAiDevLimits(session.limits);
        session.sockets.add(ws);
        session.lastSeenAt = Date.now();
        ws.aiSession = session;
        if (session.sockets.size === 1) {
            for (const threadId of session.threads) {
                const thread = this.threads.get(threadId);
                if (thread && thread.controllerSocket?.readyState !== 1) {
                    thread.controllerSocket = ws;
                }
            }
        }
        this._send(ws, {
            type: 'session/ready',
            payload: {
                sessionId: session.id,
                ...(issuedSecret ? { sessionSecret: issuedSecret } : {}),
                ownerPublicKey: session.ownerPublicKey,
                adapter: this.adapterName,
                repoAvailable: !!this.repoDir,
                limits: session.limits,
                limitRanges: AI_DEV_LIMIT_RANGES,
                threads: [...session.threads].map((id) => {
                    const thread = this.threads.get(id);
                    return thread ? {
                        threadId: thread.id,
                        mode: thread.mode,
                        model: thread.model,
                        effort: thread.effort,
                        activeTurnId: thread.activeTurnId
                    } : null;
                }).filter(Boolean)
            }
        });
        for (const threadId of session.threads) {
            const thread = this.threads.get(threadId);
            if (thread?.events?.length) {
                this._send(ws, {
                    type: 'thread/snapshot',
                    payload: { threadId, events: thread.events }
                });
            }
        }
        void this._pushStatus(session);
    }

    async _handleMessage(ws, message) {
        const session = ws.aiSession;
        session.lastSeenAt = Date.now();
        const payload = message?.payload && typeof message.payload === 'object'
            ? message.payload
            : {};
        switch (message?.type) {
            case 'status/read':
                this._result(ws, message.requestId, true, await this._status());
                break;
            case 'auth/login/start': {
                const adapter = await this._getAdapter();
                this._result(ws, message.requestId, true, await adapter.startLogin({
                    deviceCode: payload.deviceCode === true
                }));
                break;
            }
            case 'auth/login/cancel': {
                const adapter = await this._getAdapter();
                this._result(ws, message.requestId, true, await adapter.cancelLogin(payload.loginId));
                break;
            }
            case 'auth/logout': {
                const adapter = await this._getAdapter();
                this._result(ws, message.requestId, true, await adapter.logout());
                break;
            }
            case 'models/list': {
                const adapter = await this._getAdapter();
                this._result(ws, message.requestId, true, { models: await adapter.listModels() });
                break;
            }
            case 'limits/update':
                session.limits = normalizeAiDevLimits(payload.limits, session.limits);
                this._result(ws, message.requestId, true, { limits: session.limits });
                break;
            case 'attachment/upload':
                this._result(ws, message.requestId, true, await this._uploadAttachment(session, payload));
                break;
            case 'attachment/remove':
                this._result(ws, message.requestId, true, await this._removeAttachment(session, payload));
                break;
            case 'thread/start':
                this._result(ws, message.requestId, true, await this._startThread(session, payload, ws));
                break;
            case 'repo/authorization/challenge':
                this._result(ws, message.requestId, true, this._issueRepoAuthorization(session));
                break;
            case 'thread/close':
                this._result(ws, message.requestId, true, await this._closeThread(session, payload));
                break;
            case 'turn/start':
                this._result(ws, message.requestId, true, await this._startTurn(session, payload, ws));
                break;
            case 'turn/interrupt':
                this._result(ws, message.requestId, true, await this._interruptTurn(session, payload));
                break;
            case 'approval/respond':
                this._result(ws, message.requestId, true, await this._respondApproval(session, payload));
                break;
            case 'user-input/respond':
                this._result(ws, message.requestId, true, await this._respondUserInput(session, payload));
                break;
            case 'space/tool/respond':
                this._result(ws, message.requestId, true, await this._respondSpaceTool(session, ws, payload));
                break;
            default:
                throw new Error('Unsupported AI Dev request');
        }
    }

    async _status() {
        try {
            const adapter = await this._getAdapter();
            return await adapter.getStatus();
        } catch (error) {
            return {
                authenticated: false,
                requiresOpenaiAuth: false,
                adapter: this.adapterName,
                unavailable: true,
                error: boundedText(error.message || 'Codex is unavailable', 2_000)
            };
        }
    }

    async _pushStatus(session) {
        this._broadcastSession(session, { type: 'status/updated', payload: await this._status() });
    }

    _issueRepoAuthorization(session) {
        if (!this.repoDir) throw new Error('Repository mode is unavailable in this Grid build');
        const challenge = {
            purpose: REPO_AUTH_PURPOSE,
            sessionId: session.id,
            challengeId: crypto.randomUUID(),
            nonce: crypto.randomBytes(32).toString('base64url'),
            expiresAt: Date.now() + BOOTSTRAP_TTL_MS
        };
        session.repoChallenge = challenge;
        return challenge;
    }

    async _consumeRepoAuthorization(session, proof) {
        const challenge = session.repoChallenge;
        session.repoChallenge = null;
        if (!challenge || challenge.expiresAt < Date.now()) {
            throw new Error('Repository authorization expired; confirm repository mode again');
        }
        const signer = await verifyBootstrapSignature(proof, challenge);
        if (!signer || signer !== session.ownerPublicKey) {
            throw new Error('Repository authorization signature is invalid');
        }
    }

    async _uploadAttachment(session, payload) {
        if (!(session.attachments instanceof Map)) session.attachments = new Map();
        session.limits = normalizeAiDevLimits(session.limits);
        if (session.attachments.size >= MAX_PENDING_ATTACHMENTS) {
            throw new Error('Remove or send pending AI Dev attachments before adding more');
        }
        const encoded = typeof payload.data === 'string' ? payload.data : null;
        if (encoded == null || !/^[a-zA-Z0-9+/]*={0,2}$/.test(encoded)) {
            throw new Error('The dropped file payload is invalid');
        }
        const estimatedBytes = Math.floor(encoded.length * 3 / 4);
        const configuredBytes = session.limits.maxAttachmentSizeMb * 1024 * 1024;
        const allowedBytes = Math.min(configuredBytes, MAX_ATTACHMENT_BYTES_HARD);
        if (estimatedBytes > allowedBytes + 2) {
            throw new Error(`Dropped files are limited to ${session.limits.maxAttachmentSizeMb} MB each`);
        }
        const bytes = Buffer.from(encoded, 'base64');
        const declaredSize = Number(payload.size);
        if (bytes.length > allowedBytes || bytes.toString('base64') !== encoded ||
            !Number.isSafeInteger(declaredSize) || declaredSize !== bytes.length) {
            throw new Error(`Dropped files are limited to ${session.limits.maxAttachmentSizeMb} MB each`);
        }
        const name = safeAttachmentName(payload.name);
        const mimeType = typeof payload.mimeType === 'string'
            ? boundedText(payload.mimeType.trim().toLowerCase(), 200)
            : '';
        const workspace = this._ensureWorkspace(session);
        const imports = path.join(workspace, 'imports');
        fs.mkdirSync(imports, { recursive: true, mode: 0o700 });
        const id = crypto.randomUUID();
        const filename = path.join(imports, `${Date.now()}-${id.slice(0, 8)}-${name}`);
        fs.writeFileSync(filename, bytes, { flag: 'wx', mode: 0o600 });
        const attachment = { id, name, mimeType, size: bytes.length, path: filename };
        session.attachments.set(id, attachment);
        return publicAttachment(attachment);
    }

    async _removeAttachment(session, payload) {
        const id = typeof payload.attachmentId === 'string' ? payload.attachmentId : '';
        const attachment = session.attachments?.get(id);
        if (!attachment) return { removed: false };
        session.attachments.delete(id);
        try { fs.unlinkSync(attachment.path); } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
        }
        return { removed: true };
    }

    _takeTurnAttachments(session, payload) {
        const ids = Array.isArray(payload.attachmentIds)
            ? payload.attachmentIds.filter((id) => typeof id === 'string')
            : [];
        session.limits = normalizeAiDevLimits(session.limits);
        if (ids.length > session.limits.maxAttachmentsPerTurn) {
            throw new Error(`A turn can include at most ${session.limits.maxAttachmentsPerTurn} attachments`);
        }
        if (new Set(ids).size !== ids.length) throw new Error('Duplicate AI Dev attachment');
        const attachments = ids.map((id) => session.attachments?.get(id));
        if (attachments.some((attachment) => !attachment)) {
            throw new Error('One of the dropped files is no longer available');
        }
        for (const attachment of attachments) session.attachments.delete(attachment.id);
        return attachments;
    }

    async _startThread(session, payload, controllerSocket = null) {
        if (session.threads.size + (session.pendingThreadStarts || 0) >= MAX_THREADS_PER_SESSION) {
            throw new Error('Close an AI Dev thread before starting another');
        }
        session.pendingThreadStarts = (session.pendingThreadStarts || 0) + 1;
        try {
            const mode = payload.mode === 'repo' ? 'repo' : 'module';
            if (mode === 'repo' && !this.repoDir) {
                throw new Error('Repository mode is unavailable in this Grid build');
            }
            if (mode === 'repo') await this._consumeRepoAuthorization(session, payload.repoProof);
            const cwd = mode === 'repo' ? this.repoDir : this._ensureWorkspace(session);
            const attachmentRoot = this._ensureWorkspace(session);
            const runtimeWorkspaceRoots = [...new Set([cwd, attachmentRoot])];
            const adapter = await this._getAdapter();
            const started = await adapter.startThread({
                cwd,
                model: typeof payload.model === 'string' ? payload.model : null,
                mode,
                runtimeWorkspaceRoots
            });
            if (!started?.threadId) throw new Error('Codex did not return a thread id');
            const thread = {
                id: started.threadId,
                sessionId: session.id,
                mode,
                cwd,
                runtimeWorkspaceRoots,
                model: started.model || null,
                effort: started.effort || null,
                activeTurnId: null,
                turnStarting: false,
                completedTurnIds: new Set(),
                completedUnknownTurnWhileStarting: false,
                controllerSocket,
                spaceToolCallsByTurn: new Map(),
                events: [],
                eventBytes: 0,
                turnTimeout: null,
                createdAt: Date.now()
            };
            this.threads.set(thread.id, thread);
            session.threads.add(thread.id);
            return {
                threadId: thread.id,
                mode,
                model: thread.model,
                effort: thread.effort
            };
        } finally {
            session.pendingThreadStarts = Math.max(0, (session.pendingThreadStarts || 1) - 1);
        }
    }

    async _closeThread(session, payload) {
        const thread = this._ownedThread(session, payload.threadId);
        this._clearTurnTimeout(thread);
        if (thread.activeTurnId) {
            const adapter = await this._getAdapter();
            await adapter.interruptTurn(thread.id, thread.activeTurnId);
        }
        this._clearThreadApprovals(thread.id, 'cancel');
        this._clearThreadSpaceTools(thread.id, 'The Grid thread was closed');
        const adapter = await this._getAdapter();
        await adapter.closeThread?.(thread.id);
        session.threads.delete(thread.id);
        this.threads.delete(thread.id);
        return { threadId: thread.id, closed: true };
    }

    async _startTurn(session, payload, controllerSocket = null) {
        const thread = this._ownedThread(session, payload.threadId);
        if (thread.activeTurnId || thread.turnStarting) {
            throw new Error('That thread already has an active turn');
        }
        const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
        if (!prompt) throw new Error('Enter a prompt for Codex');
        if (prompt.length > MAX_PROMPT_CHARS) throw new Error('Prompt is too large');
        const attachments = this._takeTurnAttachments(session, payload);
        // The Grid window that starts a turn owns its world-action callbacks.
        // This safely recovers a thread after its original window disconnects,
        // even when other same-profile windows remain connected, without ever
        // broadcasting a tool request across tabs.
        if (controllerSocket) thread.controllerSocket = controllerSocket;
        this._appendEvent(thread, {
            kind: 'user-message',
            text: prompt,
            attachments: attachments.map(publicAttachment)
        });
        thread.turnStarting = true;
        thread.completedUnknownTurnWhileStarting = false;
        try {
            const adapter = await this._getAdapter();
            const started = await adapter.startTurn({
                threadId: thread.id,
                prompt,
                cwd: thread.cwd,
                mode: thread.mode,
                model: typeof payload.model === 'string' ? payload.model : thread.model,
                effort: typeof payload.effort === 'string' ? payload.effort : null,
                attachments,
                runtimeWorkspaceRoots: thread.runtimeWorkspaceRoots || [thread.cwd]
            });
            if (!started?.turnId) throw new Error('Codex did not return a turn id');

            // App-server notifications can arrive before the request response.
            // A very fast turn may already have emitted turn/completed here;
            // do not resurrect it as active after that completion was handled.
            const alreadyCompleted = thread.completedTurnIds.has(started.turnId) ||
                thread.completedUnknownTurnWhileStarting;
            if (!alreadyCompleted) {
                thread.activeTurnId = started.turnId;
                this._scheduleTurnTimeout(thread, started.turnId, session.limits);
            }
            return { threadId: thread.id, turnId: started.turnId, status: started.status };
        } catch (error) {
            if (!(session.attachments instanceof Map)) session.attachments = new Map();
            for (const attachment of attachments) {
                if (fs.existsSync(attachment.path)) session.attachments.set(attachment.id, attachment);
            }
            throw error;
        } finally {
            thread.turnStarting = false;
            thread.completedUnknownTurnWhileStarting = false;
        }
    }

    async _interruptTurn(session, payload) {
        const thread = this._ownedThread(session, payload.threadId);
        const turnId = payload.turnId || thread.activeTurnId;
        if (!turnId) throw new Error('No active turn to stop');
        this._clearTurnTimeout(thread);
        this._clearThreadSpaceTools(thread.id, 'The user stopped the Codex turn');
        const adapter = await this._getAdapter();
        return await adapter.interruptTurn(thread.id, turnId);
    }

    _scheduleTurnTimeout(thread, turnId, limits) {
        this._clearTurnTimeout(thread);
        const minutes = normalizeAiDevLimits(limits).turnTimeoutMinutes;
        if (!minutes) return;
        thread.turnTimeout = setTimeout(() => {
            thread.turnTimeout = null;
            if (thread.activeTurnId !== turnId) return;
            this._appendEvent(thread, {
                kind: 'turn-limit-reached',
                turnId,
                reason: `Turn stopped after the configured ${minutes} minute limit`
            });
            void this.adapter?.interruptTurn?.(thread.id, turnId).catch((error) => {
                this._appendEvent(thread, {
                    kind: 'turn-completed',
                    turnId,
                    status: 'failed',
                    error: boundedText(error?.message || 'Codex could not be stopped', 2_000)
                });
            });
        }, minutes * 60 * 1000);
        thread.turnTimeout.unref?.();
    }

    _clearTurnTimeout(thread) {
        if (!thread?.turnTimeout) return;
        clearTimeout(thread.turnTimeout);
        thread.turnTimeout = null;
    }

    async _respondApproval(session, payload) {
        const pending = this.pendingApprovals.get(payload.requestId);
        if (!pending || pending.sessionId !== session.id) throw new Error('Approval is no longer available');
        const decision = ['accept', 'acceptForSession', 'decline', 'cancel'].includes(payload.decision)
            ? payload.decision
            : 'decline';
        if (pending.availableDecisions && !pending.availableDecisions.includes(decision)) {
            throw new Error('That decision is not available for this approval');
        }
        this.pendingApprovals.delete(pending.publicId);
        clearTimeout(pending.timer);
        const adapter = await this._getAdapter();
        let result;
        if (pending.method === 'item/permissions/requestApproval') {
            result = decision === 'accept' || decision === 'acceptForSession'
                ? {
                    permissions: pending.params.permissions || {},
                    scope: decision === 'acceptForSession' ? 'session' : 'turn'
                }
                : { permissions: {}, scope: 'turn' };
        } else if (pending.method === 'execCommandApproval' || pending.method === 'applyPatchApproval') {
            const legacy = {
                accept: 'approved',
                acceptForSession: 'approved_for_session',
                decline: 'denied',
                cancel: 'abort'
            };
            result = { decision: legacy[decision] };
        } else {
            result = { decision };
        }
        adapter.respond(pending.upstreamId, result);
        this._appendEvent(this.threads.get(pending.threadId), {
            kind: 'approval-resolved',
            requestId: pending.publicId,
            decision
        });
        return { resolved: true };
    }

    async _respondUserInput(session, payload) {
        const pending = this.pendingApprovals.get(payload.requestId);
        if (!pending || pending.sessionId !== session.id || pending.method !== USER_INPUT_METHOD) {
            throw new Error('Question is no longer available');
        }
        const answers = {};
        const provided = payload.answers && typeof payload.answers === 'object'
            ? payload.answers
            : {};
        for (const question of pending.questions || []) {
            const raw = provided[question.id];
            const values = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
            answers[question.id] = {
                answers: values.slice(0, 8).map((value) => boundedText(String(value), 4_000))
            };
        }
        this.pendingApprovals.delete(pending.publicId);
        clearTimeout(pending.timer);
        const adapter = await this._getAdapter();
        adapter.respond(pending.upstreamId, { answers });
        this._appendEvent(this.threads.get(pending.threadId), {
            kind: 'user-input-resolved',
            requestId: pending.publicId
        });
        return { resolved: true };
    }

    async _respondSpaceTool(session, ws, payload) {
        const pending = this.pendingSpaceTools.get(payload.requestId);
        if (!pending || pending.sessionId !== session.id || pending.controllerSocket !== ws) {
            throw new Error('That Grid space action is no longer available');
        }
        this.pendingSpaceTools.delete(pending.publicId);
        clearTimeout(pending.timer);
        const success = payload.success === true;
        const safeResult = success
            ? boundedJson(payload.result ?? {}, MAX_SPACE_TOOL_RESULT_BYTES)
            : {
                error: boundedText(
                    typeof payload.error === 'string' ? payload.error : 'Grid could not complete the action',
                    4_000
                )
            };
        this._respondSpaceToolUpstream(pending.upstreamId, success, safeResult);
        if (success) {
            this._appendEvent(this.threads.get(pending.threadId), {
                kind: 'space-action',
                turnId: pending.turnId,
                tool: pending.tool,
                summary: boundedText(payload.summary || `Used ${pending.tool}`, 500)
            });
        }
        return { resolved: true };
    }

    _ownedThread(session, threadId) {
        const thread = this.threads.get(threadId);
        if (!thread || thread.sessionId !== session.id) throw new Error('AI Dev thread not found');
        return thread;
    }

    _ensureWorkspace(session) {
        if (session.workspace) return session.workspace;
        // The capability session is intentionally ephemeral, while the module
        // workspace belongs to the paired Grid profile. Losing a socket secret
        // or restarting Grid must not strand generated source in an orphaned
        // UUID directory.
        const workspace = path.join(this.workspaceRoot, session.workspaceKey || session.id);
        const references = path.join(workspace, 'references');
        fs.mkdirSync(references, { recursive: true, mode: 0o700 });
        const writeOnce = (filename, value) => {
            if (!fs.existsSync(filename)) fs.writeFileSync(filename, value, { mode: 0o600 });
        };
        const migrateGuidance = (filename, replacements) => {
            if (!fs.existsSync(filename)) return;
            const current = fs.readFileSync(filename, 'utf8');
            const next = replacements.reduce(
                (value, [before, after]) => value.replace(before, after),
                current
            );
            if (next !== current) fs.writeFileSync(filename, next, { mode: 0o600 });
        };
        const agentsPath = path.join(workspace, 'AGENTS.md');
        const modulePath = path.join(workspace, 'module.js');
        const readmePath = path.join(workspace, 'README.md');
        const workspaceReadme = '# Grid AI Dev sandbox\n\n' +
            'Ask Codex to inspect, edit, and test files here. Use repository mode only when you intentionally want changes applied to the Grid checkout.\n';
        writeOnce(agentsPath, WORKSPACE_AGENTS);
        writeOnce(modulePath, STARTER_MODULE);
        writeOnce(readmePath, workspaceReadme);
        // Migrate only the exact guidance phrases shipped by older AI Dev
        // builds. User-authored workspace content remains untouched.
        migrateGuidance(agentsPath, [
            ['# Grid external-module workspace', '# Grid AI Dev sandbox'],
            ["This directory is a dedicated, sandboxed workspace for Grid's ai_dev module.",
                "This directory is a dedicated coding sandbox for Grid's AI Dev."],
            ['- Build native-ESM external Grid modules. The primary candidate is `module.js`.',
                '- Build, explain, and test self-contained Grid code. `module.js` is a starter, not a required workflow.'],
            ['- You may edit and syntax-check candidates here. Grid loads code only after the user reviews and explicitly approves it.',
                '- Use repository mode only when the user intentionally wants changes applied to the Grid checkout.']
        ]);
        migrateGuidance(modulePath, [[
            "description: 'Generated in Grid and loaded only after review.'",
            "description: 'Starter code for the sandboxed AI Dev workspace.'"
        ]]);
        migrateGuidance(readmePath, [[
            '# Grid AI Dev workspace\n\nReview and syntax-check `module.js` in Grid before loading it.\n',
            workspaceReadme
        ]]);
        if (this.repoDir) {
            const referenceFiles = [
                ['public/modules/hello-grid.js', 'hello-grid.js'],
                ['docs/MODULE_SYSTEM.md', 'MODULE_SYSTEM.md'],
                ['docs/HOT_RELOAD.md', 'HOT_RELOAD.md']
            ];
            for (const [source, target] of referenceFiles) {
                const sourcePath = path.join(this.repoDir, source);
                const targetPath = path.join(references, target);
                if (fs.existsSync(sourcePath) && !fs.existsSync(targetPath)) {
                    fs.copyFileSync(sourcePath, targetPath);
                    fs.chmodSync(targetPath, 0o600);
                }
            }
        }
        const bundledReferences = [
            ['hello-grid.js', WORKSPACE_HELLO_GRID],
            ['MODULE_SYSTEM.md', WORKSPACE_MODULE_SYSTEM],
            ['HOT_RELOAD.md', WORKSPACE_HOT_RELOAD]
        ];
        for (const [target, contents] of bundledReferences) {
            writeOnce(path.join(references, target), contents);
        }
        session.workspace = fs.realpathSync(workspace);
        return session.workspace;
    }

    _onAdapterNotification({ method, params }) {
        if (method.startsWith('account/')) {
            for (const session of this.sessions.values()) void this._pushStatus(session);
            return;
        }
        const event = normalizeNotification(method, params || {});
        if (!event?.threadId) return;
        const thread = this.threads.get(event.threadId);
        if (!thread) return;
        if (event.kind === 'turn-started' && event.turnId) thread.activeTurnId = event.turnId;
        if (event.kind === 'turn-completed' && (!event.turnId || thread.activeTurnId === event.turnId)) {
            this._clearTurnTimeout(thread);
            thread.activeTurnId = null;
            this._clearThreadApprovals(thread.id, 'cancel');
            this._clearThreadSpaceTools(thread.id, 'The Codex turn ended before Grid completed the action');
            if (event.turnId) thread.spaceToolCallsByTurn?.delete(event.turnId);
        }
        if (event.kind === 'turn-completed') {
            if (event.turnId) {
                thread.completedTurnIds.add(event.turnId);
                while (thread.completedTurnIds.size > 16) {
                    thread.completedTurnIds.delete(thread.completedTurnIds.values().next().value);
                }
            } else if (thread.turnStarting) {
                thread.completedUnknownTurnWhileStarting = true;
            }
        }
        this._appendEvent(thread, event);
    }

    _onAdapterRequest(request) {
        if (request.method === SPACE_TOOL_METHOD) {
            this._queueSpaceToolRequest(request);
            return;
        }
        if (!APPROVAL_METHODS.has(request.method) && request.method !== USER_INPUT_METHOD) {
            this.adapter?.respond(request.id, null, {
                code: -32601,
                message: 'Grid does not support this Codex server request'
            });
            return;
        }
        const threadId = request.params?.threadId;
        const thread = this.threads.get(threadId);
        const session = thread && this.sessions.get(thread.sessionId);
        if (!thread || !session) {
            this._denyUpstreamRequest(request);
            return;
        }
        if (request.method === USER_INPUT_METHOD) {
            this._queueUserInputRequest(request, thread, session);
            return;
        }
        const asksForExpandedAuthority = request.method === 'item/permissions/requestApproval' || !!(
            request.params?.additionalPermissions ||
            request.params?.grantRoot ||
            request.params?.networkApprovalContext ||
            request.params?.proposedExecpolicyAmendment ||
            (Array.isArray(request.params?.proposedNetworkPolicyAmendments) &&
                request.params.proposedNetworkPolicyAmendments.length)
        );
        if (thread.mode === 'module' && asksForExpandedAuthority) {
            this._denyUpstreamRequest(request);
            this._appendEvent(thread, {
                kind: 'approval-denied-policy',
                turnId: request.params?.turnId || null,
                itemId: request.params?.itemId || null,
                approvalType: request.method.includes('file') ? 'file-change' : 'permissions',
                reason: 'Sandbox mode cannot expand filesystem, execution, or network authority.'
            });
            return;
        }
        const publicId = crypto.randomUUID();
        const pending = {
            publicId,
            upstreamId: request.id,
            method: request.method,
            params: request.params || {},
            sessionId: session.id,
            threadId,
            availableDecisions: Array.isArray(request.params?.availableDecisions)
                ? request.params.availableDecisions.filter((decision) =>
                    ['accept', 'acceptForSession', 'decline', 'cancel'].includes(decision))
                : null,
            timer: null
        };
        pending.timer = setTimeout(() => {
            if (!this.pendingApprovals.has(publicId)) return;
            this.pendingApprovals.delete(publicId);
            this._denyUpstreamRequest(request);
            this._appendEvent(thread, { kind: 'approval-expired', requestId: publicId });
        }, normalizeAiDevLimits(session.limits).approvalTimeoutSeconds * 1000);
        pending.timer.unref?.();
        this.pendingApprovals.set(publicId, pending);
        if (asksForExpandedAuthority && pending.availableDecisions) {
            pending.availableDecisions = pending.availableDecisions.filter(
                (decision) => decision !== 'acceptForSession'
            );
        }
        const approval = {
            kind: 'approval-requested',
            requestId: publicId,
            approvalType: request.method.includes('permissions')
                ? 'permissions'
                : request.method.includes('file') || request.method === 'applyPatchApproval'
                    ? 'file-change'
                    : 'command',
            threadId,
            turnId: request.params?.turnId || null,
            itemId: request.params?.itemId || null,
            reason: boundedText(request.params?.reason || '', 4_000),
            command: Array.isArray(request.params?.command)
                ? request.params.command.slice(0, 50).map((part) => boundedText(String(part), 2_000))
                : boundedText(String(request.params?.command || ''), 8_000),
            cwd: boundedText(request.params?.cwd || '', 4_000),
            permissions: request.method.includes('permissions')
                ? boundedJson(request.params?.permissions || {})
                : null,
            additionalPermissions: boundedJson(request.params?.additionalPermissions),
            grantRoot: request.params?.grantRoot
                ? boundedText(String(request.params.grantRoot), 4_000)
                : null,
            networkApprovalContext: boundedJson(request.params?.networkApprovalContext),
            proposedExecpolicyAmendment: boundedJson(request.params?.proposedExecpolicyAmendment),
            proposedNetworkPolicyAmendments: boundedJson(
                request.params?.proposedNetworkPolicyAmendments
            ),
            availableDecisions: pending.availableDecisions || [
                'accept', ...(asksForExpandedAuthority ? [] : ['acceptForSession']), 'decline', 'cancel'
            ]
        };
        this._appendEvent(thread, approval);
    }

    _queueSpaceToolRequest(request) {
        const threadId = request.params?.threadId;
        const thread = this.threads.get(threadId);
        const session = thread && this.sessions.get(thread.sessionId);
        if (!thread || !session) {
            this._respondSpaceToolUpstream(request.id, false, {
                error: 'The owning Grid thread is no longer available'
            });
            return;
        }
        const namespace = typeof request.params?.namespace === 'string'
            ? request.params.namespace
            : '';
        const rawTool = typeof request.params?.tool === 'string' ? request.params.tool : '';
        const tool = SPACE_TOOL_NAMES.has(rawTool)
            ? rawTool
            : namespace && SPACE_TOOL_NAMES.has(`${namespace}_${rawTool}`)
                ? `${namespace}_${rawTool}`
                : '';
        if (!tool) {
            this._respondSpaceToolUpstream(request.id, false, {
                error: 'Grid rejected an unsupported space action'
            });
            return;
        }
        const args = request.params?.arguments;
        let argumentBytes = Infinity;
        try { argumentBytes = Buffer.byteLength(JSON.stringify(args), 'utf8'); } catch { /* invalid */ }
        if (!args || typeof args !== 'object' || Array.isArray(args) ||
            argumentBytes > MAX_SPACE_TOOL_ARGUMENT_BYTES) {
            this._respondSpaceToolUpstream(request.id, false, {
                error: 'Grid rejected invalid or oversized space-action arguments'
            });
            return;
        }
        const controllerSocket = thread.controllerSocket;
        if (!controllerSocket || controllerSocket.readyState !== 1 ||
            controllerSocket.aiSession !== session || !session.sockets.has(controllerSocket)) {
            this._respondSpaceToolUpstream(request.id, false, {
                error: 'Open the owning DEV window before asking Codex to act in Grid'
            });
            return;
        }
        const turnId = request.params?.turnId || thread.activeTurnId || 'unknown';
        const used = thread.spaceToolCallsByTurn?.get(turnId) || 0;
        const maxActions = normalizeAiDevLimits(session.limits).maxSpaceActionsPerTurn;
        if (used >= maxActions) {
            this._respondSpaceToolUpstream(request.id, false, {
                error: `Grid stopped this turn after ${maxActions} world actions`
            });
            return;
        }
        if (!thread.spaceToolCallsByTurn) thread.spaceToolCallsByTurn = new Map();
        thread.spaceToolCallsByTurn.set(turnId, used + 1);

        const publicId = crypto.randomUUID();
        const pending = {
            publicId,
            upstreamId: request.id,
            sessionId: session.id,
            threadId: thread.id,
            turnId,
            tool,
            controllerSocket,
            timer: null
        };
        pending.timer = setTimeout(() => {
            if (!this.pendingSpaceTools.has(publicId)) return;
            this.pendingSpaceTools.delete(publicId);
            this._respondSpaceToolUpstream(request.id, false, {
                error: 'Grid timed out while completing the space action'
            });
        }, SPACE_TOOL_TIMEOUT_MS);
        pending.timer.unref?.();
        this.pendingSpaceTools.set(publicId, pending);
        this._send(controllerSocket, {
            type: 'space/tool/request',
            payload: {
                requestId: publicId,
                threadId: thread.id,
                turnId,
                tool,
                arguments: args
            }
        });
    }

    _respondSpaceToolUpstream(upstreamId, success, value) {
        const safeValue = boundedJson(value, MAX_SPACE_TOOL_RESULT_BYTES) || {};
        this.adapter?.respond(upstreamId, {
            contentItems: [{
                type: 'inputText',
                text: JSON.stringify(safeValue)
            }],
            success: success === true
        });
    }

    _queueUserInputRequest(request, thread, session) {
        const questions = Array.isArray(request.params?.questions)
            ? request.params.questions.slice(0, 3).map((question, index) => ({
                id: boundedText(question?.id || `question-${index + 1}`, 200),
                header: boundedText(question?.header || 'Question', 200),
                question: boundedText(question?.question || '', 4_000),
                isSecret: question?.isSecret === true,
                isOther: question?.isOther === true,
                options: Array.isArray(question?.options)
                    ? question.options.slice(0, 12).map((option) => ({
                        label: boundedText(option?.label || '', 500),
                        description: boundedText(option?.description || '', 1_000)
                    }))
                    : []
            }))
            : [];
        if (!questions.length) {
            this.adapter?.respond(request.id, { answers: {} });
            return;
        }
        const publicId = crypto.randomUUID();
        const pending = {
            publicId,
            upstreamId: request.id,
            method: request.method,
            params: request.params || {},
            sessionId: session.id,
            threadId: thread.id,
            questions,
            timer: null
        };
        const requestedTimeout = Number(request.params?.autoResolutionMs);
        const approvalTimeoutMs = normalizeAiDevLimits(session.limits).approvalTimeoutSeconds * 1000;
        const timeoutMs = Number.isSafeInteger(requestedTimeout) && requestedTimeout >= 1_000
            ? Math.min(approvalTimeoutMs, requestedTimeout)
            : approvalTimeoutMs;
        pending.timer = setTimeout(() => {
            if (!this.pendingApprovals.has(publicId)) return;
            this.pendingApprovals.delete(publicId);
            this.adapter?.respond(request.id, { answers: {} });
            this._appendEvent(thread, { kind: 'user-input-expired', requestId: publicId });
        }, timeoutMs);
        pending.timer.unref?.();
        this.pendingApprovals.set(publicId, pending);
        this._appendEvent(thread, {
            kind: 'user-input-requested',
            requestId: publicId,
            turnId: request.params?.turnId || null,
            itemId: request.params?.itemId || null,
            questions
        });
    }

    _denyUpstreamRequest(request, decision = 'decline') {
        if (request.method === USER_INPUT_METHOD) {
            this.adapter?.respond(request.id, { answers: {} });
        } else if (request.method === 'item/permissions/requestApproval') {
            this.adapter?.respond(request.id, { permissions: {}, scope: 'turn' });
        } else if (request.method === 'execCommandApproval' || request.method === 'applyPatchApproval') {
            this.adapter?.respond(request.id, { decision: decision === 'cancel' ? 'abort' : 'denied' });
        } else {
            this.adapter?.respond(request.id, { decision });
        }
    }

    _onAdapterError(error) {
        for (const threadId of this.threads.keys()) {
            this._clearThreadSpaceTools(threadId, 'Codex stopped before Grid completed the action');
        }
        const message = {
            type: 'agent/error',
            payload: { message: boundedText(error?.message || 'Codex stopped unexpectedly', 2_000) }
        };
        for (const session of this.sessions.values()) this._broadcastSession(session, message);
    }

    _appendEvent(thread, event) {
        if (!thread) return;
        const entry = {
            threadId: thread.id,
            ...event,
            sequence: this.nextSequence++,
            at: Date.now()
        };
        const bytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
        thread.events.push(entry);
        thread.eventBytes += bytes;
        while (thread.events.length > MAX_EVENTS_PER_THREAD ||
            thread.eventBytes > MAX_EVENT_BYTES_PER_THREAD) {
            const removed = thread.events.shift();
            thread.eventBytes -= Buffer.byteLength(JSON.stringify(removed), 'utf8');
        }
        const session = this.sessions.get(thread.sessionId);
        if (session) this._broadcastSession(session, { type: 'thread/event', payload: entry });
    }

    _clearThreadApprovals(threadId, decision = 'cancel') {
        for (const pending of [...this.pendingApprovals.values()]) {
            if (pending.threadId !== threadId) continue;
            this.pendingApprovals.delete(pending.publicId);
            clearTimeout(pending.timer);
            this._denyUpstreamRequest({
                id: pending.upstreamId,
                method: pending.method,
                params: pending.params
            }, decision);
        }
    }

    _clearThreadSpaceTools(threadId, reason = 'The Grid space action was cancelled') {
        for (const pending of [...this.pendingSpaceTools.values()]) {
            if (pending.threadId !== threadId) continue;
            this.pendingSpaceTools.delete(pending.publicId);
            clearTimeout(pending.timer);
            this._respondSpaceToolUpstream(pending.upstreamId, false, { error: reason });
        }
    }

    _failSpaceToolsForSocket(ws, reason) {
        for (const pending of [...this.pendingSpaceTools.values()]) {
            if (pending.controllerSocket !== ws) continue;
            this.pendingSpaceTools.delete(pending.publicId);
            clearTimeout(pending.timer);
            this._respondSpaceToolUpstream(pending.upstreamId, false, { error: reason });
        }
    }

    _scheduleDisconnectedSession(session) {
        clearTimeout(session.disconnectTimer);
        session.disconnectTimer = setTimeout(() => {
            if (session.sockets.size) return;
            for (const threadId of session.threads) {
                const thread = this.threads.get(threadId);
                if (thread?.activeTurnId) {
                    void this.adapter?.interruptTurn?.(thread.id, thread.activeTurnId).catch(() => {});
                }
                this._clearThreadApprovals(threadId, 'cancel');
                this._clearThreadSpaceTools(threadId, 'The owning DEV window disconnected');
            }
        }, DISCONNECT_GRACE_MS);
        session.disconnectTimer.unref?.();
    }

    _sweepSessions() {
        const cutoff = Date.now() - SESSION_IDLE_TTL_MS;
        for (const session of this.sessions.values()) {
            if (session.sockets.size || session.lastSeenAt >= cutoff) continue;
            this._removeSession(session);
        }
    }

    _pruneForCapacity() {
        this._sweepSessions();
        if (this.sessions.size < MAX_SESSIONS) return;
        const idle = [...this.sessions.values()]
            .filter((session) => session.sockets.size === 0)
            .sort((a, b) => a.lastSeenAt - b.lastSeenAt);
        if (idle[0]) this._removeSession(idle[0]);
    }

    _removeSession(session) {
        clearTimeout(session.disconnectTimer);
        for (const threadId of session.threads) {
            this._clearTurnTimeout(this.threads.get(threadId));
            this._clearThreadApprovals(threadId, 'cancel');
            this._clearThreadSpaceTools(threadId, 'The Grid session ended');
            this.threads.delete(threadId);
            void this.adapter?.closeThread?.(threadId).catch(() => {});
        }
        for (const attachment of session.attachments?.values?.() || []) {
            try { fs.unlinkSync(attachment.path); } catch { /* best-effort cleanup of unsent copies */ }
        }
        session.attachments?.clear?.();
        session.threads.clear();
        this.sessions.delete(session.id);
    }

    _send(ws, message) {
        if (ws?.readyState !== 1) return;
        try { ws.send(JSON.stringify(message)); } catch { /* closing */ }
    }

    _broadcastSession(session, message) {
        for (const ws of session.sockets) this._send(ws, message);
    }

    _result(ws, requestId, ok, value = null, error = null) {
        if (!requestId) return;
        this._send(ws, {
            type: 'request/result',
            requestId,
            ok,
            ...(ok ? { value } : {
                error: { message: boundedText(error?.message || 'AI Dev request failed', 4_000) }
            })
        });
    }

    async close() {
        if (this.closed) return;
        this.closed = true;
        clearInterval(this.sweepTimer);
        for (const pending of [...this.pendingApprovals.values()]) {
            clearTimeout(pending.timer);
            this._denyUpstreamRequest({
                id: pending.upstreamId,
                method: pending.method,
                params: pending.params
            }, 'cancel');
        }
        this.pendingApprovals.clear();
        for (const pending of [...this.pendingSpaceTools.values()]) {
            clearTimeout(pending.timer);
            this._respondSpaceToolUpstream(pending.upstreamId, false, {
                error: 'Grid is shutting down'
            });
        }
        this.pendingSpaceTools.clear();
        for (const session of this.sessions.values()) {
            clearTimeout(session.disconnectTimer);
            for (const ws of session.sockets) {
                try { ws.close(1001, 'Grid is shutting down'); } catch { /* already closed */ }
            }
        }
        if (this.adapter?.closeThread) {
            await Promise.allSettled(
                [...this.threads.keys()].map((threadId) => this.adapter.closeThread(threadId))
            );
        }
        for (const thread of this.threads.values()) this._clearTurnTimeout(thread);
        this.threads.clear();
        await this.adapter?.stop?.();
    }
}

export function createAgentHost(options) {
    const host = new AgentHost(options);
    // Base64 expands the largest allowed 25 MB attachment to about 34 MB.
    // The host validates the decoded size again before retaining any bytes.
    const wss = new WebSocketServer({ noServer: true, maxPayload: 36 * 1024 * 1024 });
    wss.on('connection', (ws) => host.attachSocket(ws));
    host.wss = wss;

    host.handleUpgrade = (request, socket, head, { isLoopbackAddress, isTrustedBrowserOrigin }) => {
        if (!host.enabled) {
            writeHttpRejection(socket, 404, 'AI Dev is disabled');
            return;
        }
        if (!isLoopbackAddress(request.socket.remoteAddress) ||
            !isTrustedBrowserOrigin(request.headers.origin || '')) {
            writeHttpRejection(socket, 403, 'AI Dev is available only to this local Grid renderer');
            return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
    };

    const closeHost = host.close.bind(host);
    let wssClosed = false;
    host.close = async () => {
        await closeHost();
        if (wssClosed) return;
        wssClosed = true;
        for (const client of wss.clients) {
            try { client.terminate(); } catch { /* already closed */ }
        }
        await new Promise((resolve) => {
            if (wss.clients.size === 0) wss.close(() => resolve());
            else {
                wss.close(() => resolve());
                setTimeout(resolve, 1_000).unref?.();
            }
        });
    };
    return host;
}

// Generic Grid server addons export this factory. All AI-specific server code
// remains inside the addon package; Grid core only discovers the manifest,
// validates the namespaced route, and delegates upgrades/lifecycle here.
export async function createServerAddon({
    dataDir,
    repoDir,
    isLoopbackAddress,
    isTrustedBrowserOrigin
}) {
    const host = createAgentHost({ dataDir, repoDir, enabled: true });
    return {
        host,
        handleUpgrade(request, socket, head) {
            if (!isExpectedRendererOrigin(request, isTrustedBrowserOrigin)) {
                writeHttpRejection(socket, 403, 'AI Dev accepts only the configured local Grid renderer');
                return;
            }
            host.handleUpgrade(request, socket, head, {
                isLoopbackAddress,
                isTrustedBrowserOrigin
            });
        },
        async close() {
            await host.close();
        }
    };
}

export {
    AGENT_PATH,
    SPACE_TOOL_METHOD,
    normalizeNotification
};
