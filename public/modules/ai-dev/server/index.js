// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { WebSocketServer } from 'ws';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import {
    CodexAppServerAdapter,
    GRID_SPACE_DYNAMIC_TOOLS,
    GRID_TOOLSET_VERSION,
    spaceToolIsReadOnly,
    spaceToolEditCost,
    boundedText,
    minimalChildEnvironment
} from './CodexAppServerAdapter.js';
import { WORKSPACE_DEFAULTS, LEGACY_DEFAULT_HASHES, WORKSPACE_GUIDANCE_START, WORKSPACE_GUIDANCE_END, managedGuidance } from './workspaceDefaults.js';
import { MockAgentAdapter } from './MockAgentAdapter.js';
import { ensureLocalNodeRuntime } from './LocalRuntime.js';
import { Conversations } from './Conversations.js';
import { FollowupMessages } from './FollowupMessages.js';
import { DelegationBridge } from './DelegationBridge.js';
import { normalizeMessageBranches } from './MessageVersions.js';
import { subagentFields, threadSummary, subagentHostMethods, MAX_TRACKED_THREADS, conversationFields } from './SubAgents.js';
// Pure reducer exported by the self-contained client entry (no DOM on import).
import { createChatHistory, appendChatHistory, inputLimitMessage } from '../index.js';

const AGENT_PATH = '/api/addons/ai-dev';
const MAX_SESSIONS = 16;
const MAX_THREADS_PER_SESSION = 6;
const MAX_EVENTS_PER_THREAD = 500;
const MAX_EVENT_BYTES_PER_THREAD = 1024 * 1024;
const MAX_PROMPT_CHARS = 64 * 1024;
const MAX_PENDING_ATTACHMENTS = 20;
const MAX_ATTACHMENT_BYTES_HARD = 25 * 1024 * 1024;
const MAX_WORKSPACE_REVIEW_BYTES = 1024 * 1024;
const MAX_WORKSPACE_EXPORT_BYTES = 10 * 1024 * 1024;
const MAX_MANAGED_GUIDANCE_BYTES = 256 * 1024;
const MAX_WORKSPACE_FILES = 500;
const MAX_WORKSPACE_ENTRIES = 5_000;
const MAX_WORKSPACE_DEPTH = 16;
const MAX_DEFAULT_MESSAGE_BYTES = 256 * 1024;
const MAX_MODULE_CHECK_MESSAGE_BYTES = (6 * MAX_WORKSPACE_REVIEW_BYTES) + (64 * 1024);
const MAX_ATTACHMENT_MESSAGE_BYTES = Math.ceil(MAX_ATTACHMENT_BYTES_HARD * 4 / 3) + (64 * 1024);
const SESSION_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const DISCONNECT_GRACE_MS = 15_000;
const SPACE_TOOL_TIMEOUT_MS = 30_000;
const MAX_SPACE_TOOL_ARGUMENT_BYTES = 64 * 1024;
const MAX_SPACE_TOOL_RESULT_BYTES = 256 * 1024;
const MAX_SPACE_TOOL_CALLS_PER_TURN = 40;
const MAX_SPACE_READ_CALLS_PER_TURN = 1000;
const BOOTSTRAP_PURPOSE = 'grid-ai-dev-bootstrap-v1';
const REPO_AUTH_PURPOSE = 'grid-ai-dev-repo-v1';
const BOOTSTRAP_TTL_MS = 30_000;
const PAIRING_TTL_MS = 10 * 60 * 1000;
const MAX_BOOTSTRAP_ATTEMPTS = 4;
const THREAD_STATE_VERSION = 1;
const THREAD_STATE_WRITE_DELAY_MS = 250;

function isMissingCodexThreadError(error) {
    const message = String(error?.message || '');
    return /(?:thread[^.\n]*(?:not found|does not exist|unknown)|(?:not found|unknown)[^.\n]*thread)/i
        .test(message);
}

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
    maxSpaceActionsPerTurn: Object.freeze({ min: 1, max: 10000 }),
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

const WORKSPACE_TEXT_EXTENSIONS = new Set([
    '.js', '.mjs', '.cjs', '.json', '.md', '.css', '.txt', '.html', '.htm',
    '.xml', '.csv', '.yaml', '.yml', '.svg', '.glsl', '.vert', '.frag'
]);
const WORKSPACE_MIME_TYPES = new Map([
    ['.js', 'text/javascript'],
    ['.mjs', 'text/javascript'],
    ['.cjs', 'text/javascript'],
    ['.json', 'application/json'],
    ['.md', 'text/markdown'],
    ['.css', 'text/css'],
    ['.txt', 'text/plain'],
    ['.html', 'text/html'],
    ['.htm', 'text/html'],
    ['.xml', 'application/xml'],
    ['.csv', 'text/csv'],
    ['.yaml', 'application/yaml'],
    ['.yml', 'application/yaml'],
    ['.svg', 'image/svg+xml'],
    ['.glsl', 'text/plain'],
    ['.vert', 'text/plain'],
    ['.frag', 'text/plain'],
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.gif', 'image/gif'],
    ['.webp', 'image/webp'],
    ['.avif', 'image/avif'],
    ['.pdf', 'application/pdf'],
    ['.zip', 'application/zip'],
    ['.wasm', 'application/wasm'],
    ['.gltf', 'model/gltf+json'],
    ['.glb', 'model/gltf-binary'],
    ['.vrm', 'model/gltf-binary'],
    ['.mp3', 'audio/mpeg'],
    ['.wav', 'audio/wav'],
    ['.ogg', 'audio/ogg'],
    ['.mp4', 'video/mp4'],
    ['.webm', 'video/webm']
]);

// Grid owns these two files: every workspace request rewrites their managed
// guidance block, so a piecemeal delete would silently reappear. Reset rebuilds
// the whole sandbox instead.
const WORKSPACE_MANAGED_FILES = new Set(['AGENTS.md', 'README.md']);

const WORKSPACE_AGENTS = WORKSPACE_DEFAULTS.get('AGENTS.md');
const WORKSPACE_README = WORKSPACE_DEFAULTS.get('README.md');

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
    if (item.type === 'subAgentActivity') result.text = `${item.kind === 'started' ? 'Started' : item.kind === 'completed' ? 'Completed' : item.kind === 'interrupted' ? 'Stopped' : 'Updated'} sub-agent ${boundedText(item.agentPath?.split('/').filter(Boolean).at(-1) || 'task', 80)}`;
    if (item.type === 'collabAgentToolCall') result.text = `${({ spawnAgent: 'Delegate task', wait: 'Wait for agents', closeAgent: 'Close agent', interruptAgent: 'Stop agent', sendMessage: 'Message agent', followupTask: 'Follow up with agent', sendInput: 'Follow up with agent' })[item.tool] || 'Coordinate agents'} · ${item.status || 'working'}`;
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
    if (item.type === 'reasoning' && Array.isArray(item.summary)) result.summary = item.summary.slice(0,100).map(text=>boundedText(String(text),16000));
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
        case 'item/reasoning/summaryTextDelta':
            return { ...base,kind:'reasoning-summary',itemId:params?.itemId||null,
                summaryIndex:Number.isSafeInteger(params?.summaryIndex)&&params.summaryIndex>=0 ? Math.min(params.summaryIndex,100) : 0,
                delta:boundedText(params?.delta||'',16000) };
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

function workspaceMimeType(filename) {
    return WORKSPACE_MIME_TYPES.get(path.extname(filename).toLowerCase()) ||
        'application/octet-stream';
}

function workspaceCategory(relativePath) {
    const [root] = relativePath.split('/');
    if (root === 'references') return 'reference';
    if (root === 'imports' || root.startsWith('import-')) return 'import';
    return 'workspace';
}

function workspaceFileName(relativePath) {
    const basename = path.posix.basename(relativePath);
    const imported = basename.match(
        /^import-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}-(.+)$/i
    );
    return imported?.[1] || basename;
}

function workspaceIntegrity(bytes) {
    return `sha256-${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

function workspaceTextSource(bytes, filename) {
    if (bytes.length > MAX_WORKSPACE_REVIEW_BYTES ||
        !WORKSPACE_TEXT_EXTENSIONS.has(path.extname(filename).toLowerCase())) {
        return null;
    }
    try {
        const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return source.includes('\0') ? null : source;
    } catch {
        return null;
    }
}

function readBoundedDescriptor(descriptor, size, limit, label) {
    if (!Number.isSafeInteger(size) || size < 0 || size > limit) {
        throw new Error(`${label} exceeds Grid's ${Math.floor(limit / 1024)} KiB safety limit`);
    }
    const bounded = Buffer.allocUnsafe(size + 1);
    let offset = 0;
    while (offset < bounded.length) {
        const read = fs.readSync(
            descriptor,
            bounded,
            offset,
            bounded.length - offset,
            offset
        );
        if (read === 0) break;
        offset += read;
    }
    if (offset > size || offset > limit) {
        throw new Error(`${label} changed or exceeded its safety limit while being read`);
    }
    return bounded.subarray(0, offset);
}

function updateBoundedWorkspaceFile(filename, {
    fallback = null,
    limit,
    label,
    skipInvalidUtf8 = false,
    skipOversized = false,
    transform
}) {
    const noFollow = process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW || 0);
    let validated;
    try {
        validated = fs.lstatSync(filename);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        if (fallback == null) return;
        const initial = Buffer.from(fallback, 'utf8');
        if (initial.length > limit) throw new Error(`${label} fallback exceeds its safety limit`);
        let created;
        try {
            created = fs.openSync(
                filename,
                fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
                0o600
            );
            fs.writeSync(created, initial, 0, initial.length, 0);
        } catch (createError) {
            if (createError?.code !== 'EEXIST') throw createError;
        } finally {
            if (created !== undefined) fs.closeSync(created);
        }
        validated = fs.lstatSync(filename);
    }
    if (validated.isSymbolicLink() || !validated.isFile()) {
        throw new Error(`${label} must be a regular workspace file`);
    }
    if (validated.size > limit) {
        if (skipOversized) return;
        throw new Error(`${label} exceeds Grid's ${Math.floor(limit / 1024)} KiB safety limit`);
    }

    let descriptor;
    try {
        descriptor = fs.openSync(filename, fs.constants.O_RDWR | noFollow);
        const opened = fs.fstatSync(descriptor);
        if (!opened.isFile() || opened.dev !== validated.dev || opened.ino !== validated.ino) {
            throw new Error(`${label} changed while it was being opened`);
        }
        const bytes = readBoundedDescriptor(descriptor, opened.size, limit, label);
        let current;
        try {
            current = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
            if (skipInvalidUtf8) return;
            throw new Error(`${label} must contain valid UTF-8 text`);
        }
        const next = transform(current);
        if (next === current) return;
        const nextBytes = Buffer.from(next, 'utf8');
        if (nextBytes.length > limit) {
            throw new Error(`${label} exceeds Grid's ${Math.floor(limit / 1024)} KiB safety limit`);
        }
        const beforeUpdate = fs.fstatSync(descriptor);
        if (beforeUpdate.size !== opened.size ||
            beforeUpdate.mtimeMs !== opened.mtimeMs ||
            beforeUpdate.ctimeMs !== opened.ctimeMs) {
            throw new Error(`${label} changed before its managed update`);
        }
        const currentPath = fs.lstatSync(filename);
        if (currentPath.isSymbolicLink() || !currentPath.isFile() ||
            currentPath.dev !== opened.dev || currentPath.ino !== opened.ino) {
            throw new Error(`${label} changed before its managed update`);
        }
        fs.ftruncateSync(descriptor, 0);
        let written = 0;
        while (written < nextBytes.length) {
            written += fs.writeSync(
                descriptor,
                nextBytes,
                written,
                nextBytes.length - written,
                written
            );
        }
        fs.fchmodSync(descriptor, 0o600);
        const updated = fs.fstatSync(descriptor);
        if (updated.size !== nextBytes.length) {
            throw new Error(`${label} could not be updated safely`);
        }
        const updatedPath = fs.lstatSync(filename);
        if (updatedPath.isSymbolicLink() || !updatedPath.isFile() ||
            updatedPath.dev !== updated.dev || updatedPath.ino !== updated.ino) {
            throw new Error(`${label} changed during its managed update`);
        }
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
    }
}

function refreshManagedGuidance(filename, fallback, replacements = []) {
    const guidance = managedGuidance(fallback);
    updateBoundedWorkspaceFile(filename, {
        fallback,
        limit: MAX_MANAGED_GUIDANCE_BYTES,
        label: 'Managed AI Dev guidance',
        transform(current) {
            let next = current;
            for (const [before, after] of replacements) next = next.replace(before, after);

            const start = next.indexOf(WORKSPACE_GUIDANCE_START);
            const end = next.indexOf(WORKSPACE_GUIDANCE_END);
            if (start >= 0 && end >= start) {
                next = `${next.slice(0, start)}${guidance}` +
                    `${next.slice(end + WORKSPACE_GUIDANCE_END.length)}`;
            } else {
                // A partially edited marker must never make the server discard
                // user-authored instructions after it. Make malformed markers
                // inert, preserve all surrounding text, and append one valid
                // managed block.
                next = next
                    .replaceAll(
                        WORKSPACE_GUIDANCE_START,
                        '<!-- malformed grid-ai-dev guidance start preserved -->'
                    )
                    .replaceAll(
                        WORKSPACE_GUIDANCE_END,
                        '<!-- malformed grid-ai-dev guidance end preserved -->'
                    );
                next = `${next.trimEnd()}\n\n${guidance}\n`;
            }
            return next;
        }
    });
}

function moduleSyntaxEnvironment(
    source = process.env,
    electronVersion = process.versions.electron
) {
    const env = minimalChildEnvironment(source);
    // In a packaged app process.execPath points at Grid's Electron executable,
    // not a standalone Node binary. This flag applies only to the syntax-check
    // child and makes that executable honor Node's --check/stdin behavior.
    if (electronVersion) env.ELECTRON_RUN_AS_NODE = '1';
    return env;
}

function checkModuleSyntax(source) {
    return new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        let settled = false;
        let child;
        let timer;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        try {
            child = spawn(process.execPath, ['--input-type=module', '--check'], {
                shell: false,
                stdio: ['pipe', 'pipe', 'pipe'],
                env: moduleSyntaxEnvironment()
            });
        } catch (error) {
            finish({ ok: false, output: boundedText(error?.message || 'Syntax check failed', 32_768) });
            return;
        }
        timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* already exited */ }
            finish({ ok: false, output: 'Syntax check timed out' });
        }, 5_000);
        timer.unref?.();
        child.stdout.on('data', (chunk) => {
            stdout = boundedText(stdout + chunk.toString('utf8'), 32_768);
        });
        child.stderr.on('data', (chunk) => {
            stderr = boundedText(stderr + chunk.toString('utf8'), 32_768);
        });
        child.once('error', (error) => finish({
            ok: false,
            output: boundedText(error?.message || 'Syntax check failed', 32_768)
        }));
        child.once('exit', (code) => finish({
            ok: code === 0,
            output: boundedText(
                stderr || stdout || (code === 0 ? 'Syntax is valid' : `Exited ${code}`),
                32_768
            )
        }));
        child.stdin.on('error', (error) => finish({
            ok: false,
            output: boundedText(error?.message || 'Syntax check failed', 32_768)
        }));
        child.stdin.end(source);
    });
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
        this.threadStateFile = path.join(this.stateRoot, 'threads.json');
        this.authorizedProfiles = new Set();
        this.persistedProfiles = new Map();
        this.threadStatePersistTimer = null;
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
        this.followups = new FollowupMessages(this);
        this.conversations = new Conversations(this);
        this.pendingApprovals = new Map();
        this.pendingSpaceTools = new Map();
        this.delegations = new Map();
        this.adapter = null;
        this.adapterReady = null;
        this.adapterGeneration = 0;
        this.adapterOperations = 0;
        this.adapterOperationWaiters = new Set();
        this.adapterUpdateCheck = null;
        this.adapterRestartPromise = null;
        this.codexUpdatePending = false;
        this.lastCodexUpdateCheck = 0;
        this.closed = false;
        this.nextSequence = 1;
        this.sweepTimer = setInterval(() => this._sweepSessions(), 60_000);
        this.sweepTimer.unref?.();
        this.codexUpdateTimer = setInterval(() => {
            void this._checkCodexUpdate().catch(error => {
                if (!this.closed) console.warn(`[AI Dev] Codex update check failed: ${error.message}`);
            });
        }, 30_000);
        this.codexUpdateTimer.unref?.();
        if (this.enabled) {
            fs.mkdirSync(this.workspaceRoot, { recursive: true, mode: 0o700 });
            this._loadAuthorizedProfiles();
            this._loadThreadState();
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

    _loadThreadState() {
        try {
            const parsed = JSON.parse(fs.readFileSync(this.threadStateFile, 'utf8'));
            if (parsed?.version !== THREAD_STATE_VERSION || !Array.isArray(parsed.profiles)) {
                throw new Error('unsupported AI Dev thread-state format');
            }
            for (const profile of parsed.profiles) {
                const ownerPublicKey = normalizedPublicKey(profile?.ownerPublicKey);
                if (!ownerPublicKey || !Array.isArray(profile?.threads)) continue;
                const threads = profile.threads.slice(0, MAX_TRACKED_THREADS)
                    .map((thread) => this._normalizePersistedThread(thread))
                    .filter(Boolean);
                if (!threads.length && !profile.chatAccess) continue;
                this.persistedProfiles.set(ownerPublicKey, {
                    ownerPublicKey,
                    chatAccess: profile.chatAccess === true,
                    profileId: typeof profile.profileId === 'string'
                        ? profile.profileId.slice(0, 128)
                        : null,
                    threads
                });
                for (const thread of threads) {
                    for (const event of [...thread.events,...(thread.chatHistory?.events||[]),...(thread.messageBranches?.branches||[]).flatMap(b=>b.history?.events||[])]) {
                        this.nextSequence = Math.max(
                            this.nextSequence,
                            Number(event.sequence || 0) + 1
                        );
                    }
                }
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                console.warn(`[AI Dev] Could not read persisted threads: ${error.message}`);
            }
        }
    }

    _normalizePersistedThread(value) {
        if (!value || typeof value !== 'object' ||
            typeof value.id !== 'string' || value.id.length > 160) {
            return null;
        }
        const mode = value.mode === 'repo' ? 'repo' : 'module';
        const events = Array.isArray(value.events)
            ? value.events.slice(-MAX_EVENTS_PER_THREAD).filter((event) =>
                event && typeof event === 'object' && !Array.isArray(event))
            : [];
        let eventBytes = 0;
        const boundedEvents = [];
        for (const event of events) {
            let bytes;
            try { bytes = Buffer.byteLength(JSON.stringify(event), 'utf8'); } catch { continue; }
            if (bytes > MAX_EVENT_BYTES_PER_THREAD) continue;
            boundedEvents.push(event);
            eventBytes += bytes;
            while (eventBytes > MAX_EVENT_BYTES_PER_THREAD && boundedEvents.length) {
                const removed = boundedEvents.shift();
                eventBytes -= Buffer.byteLength(JSON.stringify(removed), 'utf8');
            }
        }
        return {
            id: value.id,
            providerResumePending: value.providerResumePending === true,
            messageBranches: normalizeMessageBranches(value.messageBranches),
            providerThreadId: typeof value.providerThreadId === 'string' ? value.providerThreadId.slice(0,160) : value.id,
            ...subagentFields(value),
            ...conversationFields(value),
            delegated: value.delegated === true,
            mode,
            toolsetVersion: Number.isSafeInteger(value.toolsetVersion) ? value.toolsetVersion : 1,
            model: typeof value.model === 'string' ? value.model.slice(0, 160) : null,
            effort: typeof value.effort === 'string' ? value.effort.slice(0, 40) : null,
            serviceTier: value.serviceTier === 'priority' ? 'priority' : 'default',
            createdAt: Number.isFinite(value.createdAt) ? value.createdAt : Date.now(),
            events: boundedEvents,
            chatHistory: createChatHistory(value.chatHistory?.events || events, value.chatHistory?.truncated === true)
        };
    }

    _serializeThread(thread) {
        return {
            id: thread.id,
            providerResumePending: thread.providerResumePending === true,
            providerThreadId: thread.providerThreadId || thread.id,
            messageBranches: thread.messageBranches || null,
            ...subagentFields(thread),
            ...conversationFields(thread),
            delegated: thread.delegated === true,
            mode: thread.mode,
            toolsetVersion: thread.toolsetVersion || 1,
            model: thread.model || null,
            effort: thread.effort || null,
            serviceTier: thread.serviceTier || 'default',
            createdAt: thread.createdAt || Date.now(),
            events: thread.events || [],
            chatHistory: thread.chatHistory || createChatHistory(thread.events || [])
        };
    }

    _syncSessionThreadState(session) {
        if (!session?.ownerPublicKey) return;
        const threads = [...session.threads]
            .map((id) => this.threads.get(id))
            .filter(Boolean)
            .map((thread) => this._serializeThread(thread))
            .concat(Array.isArray(session.deferredThreads) ? session.deferredThreads : [])
            .slice(0, MAX_TRACKED_THREADS);
        if (!threads.length && !session.chatAccess) {
            this.persistedProfiles.delete(session.ownerPublicKey);
            return;
        }
        this.persistedProfiles.set(session.ownerPublicKey, {
            ownerPublicKey: session.ownerPublicKey,
            chatAccess: session.chatAccess === true,
            profileId: session.profileId || null,
            threads
        });
    }

    _persistThreadStateNow() {
        clearTimeout(this.threadStatePersistTimer);
        this.threadStatePersistTimer = null;
        for (const session of this.sessions.values()) {
            this._syncSessionThreadState(session);
        }
        fs.mkdirSync(this.stateRoot, { recursive: true, mode: 0o700 });
        const temp = `${this.threadStateFile}.${crypto.randomUUID()}.tmp`;
        fs.writeFileSync(temp, JSON.stringify({
            version: THREAD_STATE_VERSION,
            profiles: [...this.persistedProfiles.values()]
        }, null, 2), { mode: 0o600 });
        fs.renameSync(temp, this.threadStateFile);
        try { fs.chmodSync(this.threadStateFile, 0o600); } catch { /* non-POSIX filesystem */ }
    }

    _scheduleThreadStatePersist() {
        clearTimeout(this.threadStatePersistTimer);
        this.threadStatePersistTimer = setTimeout(() => {
            try {
                this._persistThreadStateNow();
            } catch (error) {
                console.warn(`[AI Dev] Could not persist thread state: ${error.message}`);
            }
        }, THREAD_STATE_WRITE_DELAY_MS);
        this.threadStatePersistTimer.unref?.();
    }

    async _restoreSessionThreads(session, controllerSocket = null) {
        const profile = this.persistedProfiles.get(session.ownerPublicKey);
        session.chatAccess = profile?.chatAccess === true;
        session.deferredThreads = [];
        if (!profile?.threads?.length) return;

        // Archived history is local data, independent of provider availability.
        let adapter;
        for (const saved of profile.threads.slice(0, MAX_TRACKED_THREADS)) {
            const mode = saved.mode === 'repo' ? 'repo' : 'module';
            if (mode === 'repo' && !this.repoDir) {
                session.deferredThreads.push(saved);
                continue;
            }
            const cwd = mode === 'repo' ? this.repoDir : this._ensureWorkspace(session);
            const attachmentRoot = this._ensureWorkspace(session);
            const runtimeWorkspaceRoots = [...new Set([cwd, attachmentRoot])];
            try {
                const resumed = saved.parentThreadId || saved.archived || saved.providerResumePending ? { threadId: saved.id, model: saved.model } : await this.conversations.resumeSaved(saved,{
                    threadId: saved.id,
                    providerThreadId: saved.providerThreadId || saved.id,
                    cwd,
                    model: saved.model,
                    mode,
                    runtimeWorkspaceRoots,
                    conversationContext:this.conversations.editContext(saved)
                },adapter ||= await this._getAdapter());
                const events = Array.isArray(saved.events) ? saved.events : [];
                const thread = {
                    id: saved.id,
                    providerResumePending: !saved.parentThreadId && (saved.archived === true || saved.providerResumePending === true),
                    providerThreadId: saved.providerThreadId || saved.id,
                    messageBranches:saved.messageBranches || null,
                    ...subagentFields(saved),
                    ...conversationFields(saved),
                    delegated: saved.delegated === true,
                    toolsetVersion: saved.toolsetVersion || 1,
                    sessionId: session.id,
                    mode,
                    cwd,
                    runtimeWorkspaceRoots,
                    model: resumed.model || saved.model || null,
                    effort: saved.effort || resumed.effort || null,
                    serviceTier: saved.serviceTier || 'default',
                    activeTurnId: null,
                    turnStarting: false,
                    completedTurnIds: new Set(),
                    completedUnknownTurnWhileStarting: false,
                    controllerSocket,
                    spaceToolCallsByTurn: new Map(),
                    events,
                    chatHistory: saved.chatHistory || createChatHistory(events),
                    eventBytes: events.reduce((total, event) =>
                        total + Buffer.byteLength(JSON.stringify(event), 'utf8'), 0),
                    turnTimeout: null,
                    createdAt: saved.createdAt || Date.now()
                };
                this.threads.set(thread.id, thread);
                session.threads.add(thread.id);
                // Old pending input is history, never authority to resume work
                // automatically in a new host session.
                const pending = new Set((thread.chatHistory?.events || events)
                    .filter(e => e.kind === 'user-message' && e.messageId && e.delivery === 'queued').map(e => e.messageId));
                for (const e of thread.chatHistory?.events || events) {
                    if (e.kind === 'message-delivery' && !['queued', 'sending'].includes(e.delivery)) pending.delete(e.messageId);
                }
                for (const messageId of pending) this._appendEvent(thread, { kind: 'message-delivery', messageId,
                    delivery: 'cancelled', reason: 'Grid restarted; resend this message when ready' });
            } catch (error) {
                // Keep the record instead of converting a transient app-server
                // failure into data loss. A later Grid restart can retry it.
                session.deferredThreads.push(saved);
                console.warn(
                    `[AI Dev] Could not resume thread ${saved.id}: ${error.message}`
                );
            }
        }
        for (const id of session.threads) {
            const child = this.threads.get(id);
            if (!child?.parentThreadId) continue;
            const parent = this.threads.get(child.parentThreadId);
            if (!parent || parent.sessionId !== session.id) {
                const saved = profile.threads.find(thread => thread.id === id);
                if (saved) session.deferredThreads.push(saved);
                session.threads.delete(id); this.threads.delete(id);
                continue;
            }
            void this._watchSubagent(child);
        }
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
        if (this.adapter) return await this._recoverCodex();
        let startingAdapter = null;
        this.adapterReady = (async () => {
            const adapter = this.adapterFactory
                ? await this.adapterFactory()
                : this.adapterName === 'mock'
                    ? new MockAgentAdapter()
                    : new CodexAppServerAdapter({ localRuntime: ensureLocalNodeRuntime(this.stateRoot) });
            startingAdapter = adapter;
            this.adapter = adapter;
            adapter.on('notification', (message) => this._onAdapterNotification(message));
            adapter.on('server-request', (request) => this._onAdapterRequest(request));
            let initialized = false;
            adapter.on('error', () => {
                if (initialized && this.adapter === adapter && !this.closed) this._onAdapterExit();
            });
            await adapter.start();
            initialized = true;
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

    _codexConnectionIdle() {
        return !this.closed && !this.adapterOperations &&
            !this.adapter?.requestsInFlight && !this.adapter?.loginPending &&
            !this.pendingApprovals.size && !this.pendingSpaceTools.size &&
            ![...this.sessions.values()].some(session => session.restorePromise || session.pendingThreadStarts) &&
            ![...this.threads.values()].some(thread => thread.activeTurnId || thread.turnStarting ||
                thread.maintenance || thread.watching);
    }

    async _waitForAdapterOperations() {
        if (this.adapterOperations) await new Promise(resolve => this.adapterOperationWaiters.add(resolve));
    }

    async _checkCodexUpdate({ force = false } = {}) {
        if (this.closed) return false;
        if (this.adapterUpdateCheck) return await this.adapterUpdateCheck;
        if (this.adapterRestartPromise) return false;
        const adapter = this.adapter;
        if (!adapter?.hasRuntimeUpdate || !this.adapterReady) return false;
        if (!this.codexUpdatePending && !force && Date.now() - this.lastCodexUpdateCheck < 30_000) return false;
        this.adapterUpdateCheck = (async () => {
            if (!this.codexUpdatePending) {
                this.lastCodexUpdateCheck = Date.now();
                const changed = await adapter.hasRuntimeUpdate();
                if (this.closed || this.adapter !== adapter || this.adapterRestartPromise) return false;
                this.codexUpdatePending = changed;
            }
            if (!this.codexUpdatePending || !this._codexConnectionIdle()) return false;
            // Publish the gate synchronously before stopping the old child.
            // New socket requests and adapter lookups wait for restoration.
            const restart = this._restartCodexConnection(adapter);
            this.adapterRestartPromise = restart;
            this.adapterReady = restart;
            try {
                await restart;
                this.codexUpdatePending = false;
                this.lastCodexUpdateCheck = Date.now();
                return true;
            } catch (error) {
                // Keep the same adapter/listeners and durable recovery gates.
                // A later poll or explicit send can retry an incomplete update.
                if (!this.closed) this._onAdapterError(new Error(`Codex updated, but reconnecting failed: ${error.message}`));
                return false;
            } finally {
                if (this.adapterReady === restart) this.adapterReady = Promise.resolve(adapter);
                this.adapterRestartPromise = null;
                if (!this.closed) for (const session of this.sessions.values()) void this._pushStatus(session);
            }
        })();
        try { return await this.adapterUpdateCheck; }
        finally { this.adapterUpdateCheck = null; }
    }

    async _restartCodexConnection(adapter) {
        const roots = [...this.threads.values()].filter(thread =>
            !thread.parentThreadId && !thread.archived && !thread.providerResumePending);
        for (const thread of roots) thread.providerResumePending = true;
        try { this._persistThreadStateNow(); }
        catch (error) {
            for (const thread of roots) thread.providerResumePending = false;
            throw error;
        }
        await adapter.stop();
        return await this._resumeCodex(adapter, roots);
    }

    async _resumeCodex(adapter, roots) {
        const generation = this.adapterGeneration;
        try {
            if (this.closed) throw new Error('Grid is shutting down');
            await adapter.start();
            if (this.closed) throw new Error('Grid is shutting down');
            if (generation !== this.adapterGeneration) throw new Error('Codex disconnected during startup');
        } catch (error) {
            // Failed initialize/permission negotiation can leave a child alive.
            // Stop it before a status read or later poll retries startup.
            await adapter.stop().catch(() => {});
            throw error;
        }
        for (const thread of roots) {
            if (this.closed) throw new Error('Grid is shutting down');
            if (this.threads.get(thread.id) !== thread || thread.archived) continue;
            try {
                await adapter.resumeThread({
                    threadId: thread.id, providerThreadId: thread.providerThreadId || thread.id,
                    cwd: thread.cwd, mode: thread.mode, model: thread.model,
                    runtimeWorkspaceRoots: thread.runtimeWorkspaceRoots || [thread.cwd],
                    conversationContext: this.conversations.editContext(thread)
                });
                if (generation !== this.adapterGeneration) throw new Error('Codex disconnected during resume');
                thread.providerResumePending = false;
                delete thread.recoverAfterExit;
            } catch (error) {
                if (generation !== this.adapterGeneration) throw error;
                console.warn('[AI Dev] Codex thread resume failed', {
                    threadId: thread.id, code: Number.isInteger(error.code) ? error.code : null,
                    missing: /not found|no rollout/i.test(error.message)
                });
                // Keep the transcript and retry recovery on the next explicit
                // send. Never recreate an archived chat or replay a prompt.
            }
        }
        this._persistThreadStateNow();
        for (const thread of this.threads.values()) {
            if (thread.parentThreadId) void this._watchSubagent(thread);
        }
        return adapter;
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
            const maxMessageBytes = message?.type === 'attachment/upload'
                ? MAX_ATTACHMENT_MESSAGE_BYTES
                : message?.type === 'module/check'
                    ? MAX_MODULE_CHECK_MESSAGE_BYTES
                    : MAX_DEFAULT_MESSAGE_BYTES;
            if (raw.length > maxMessageBytes) {
                if (ws.aiSession) this._result(ws,message?.requestId,false,null,new Error(inputLimitMessage(raw.length,maxMessageBytes,'bytes','Request')));
                ws.close(1009,'Message too large');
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
            const delegation = this.delegations.get(session.id);
            if (delegation?.controllerSocket === ws && !delegation.detachForReload(ws)) this._revokeDelegation(session);
            this._failSpaceToolsForSocket(ws, 'The Grid window handling this action disconnected');
            session.sockets.delete(ws);
            for (const threadId of session.threads) {
                const thread = this.threads.get(threadId);
                if (thread?.controllerSocket === ws) {
                    this.followups.cancel(thread, 'The submitting Grid window disconnected');
                    thread.controllerSocket = null;
                }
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

            // The signing key is the durable Grid-profile boundary. A second
            // browser origin can lack the first origin's cached bearer, but a
            // fresh proof from the same key must still join the same live
            // capability session. Otherwise the two sessions independently
            // replace one per-profile thread record on disk.
            session = [...this.sessions.values()].find((candidate) =>
                candidate.ownerPublicKey === signer
            ) || null;
            if (session) {
                issuedSecret = session.secret;
                if (session.restorePromise) await session.restorePromise;
            } else {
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
                    deferredThreads: [],
                    attachments: new Map(),
                    limits: { ...DEFAULT_AI_DEV_LIMITS }
                };
                this.sessions.set(sessionId, session);
                session.restorePromise = this._restoreSessionThreads(session, ws);
                try {
                    await session.restorePromise;
                } finally {
                    session.restorePromise = null;
                }
            }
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
                followupMessages: true,
                conversations: true, messageEditing: true, messageVersions: true, chatAccess: session.chatAccess === true,
                repoAvailable: !!this.repoDir,
                delegation: this.delegations.get(session.id)?.publicStatus() || { enabled: false },
                limits: session.limits,
                limitRanges: AI_DEV_LIMIT_RANGES,
                threads: [...session.threads].map((id) => {
                    const thread = this.threads.get(id);
                    return thread ? threadSummary(thread) : null;
                }).filter(Boolean)
            }
        });
        for (const threadId of session.threads) {
            const thread = this.threads.get(threadId);
            // An empty snapshot completes history hydration too. Without it,
            // restored threads that never started a turn stay unavailable to exports.
            if (thread) {
                this._send(ws, {
                    type: 'thread/snapshot',
                    payload: { threadId, events: thread.chatHistory?.events || thread.events || [],
                        historyTruncated: thread.chatHistory?.truncated === true }
                });
            }
        }
        void this._pushStatus(session);
    }

    async _handleMessage(ws, message) {
        if (['thread/start', 'turn/start', 'message/send'].includes(message?.type)) {
            await this._checkCodexUpdate({ force: true });
        }
        if (this.adapterRestartPromise) await this.adapterRestartPromise;
        if (this.closed || !ws.aiSession || ws.readyState !== 1) {
            throw new Error('AI Dev connection closed');
        }
        this.adapterOperations++;
        try { return await this._dispatchMessage(ws, message); }
        finally {
            if (!--this.adapterOperations) {
                for (const resolve of this.adapterOperationWaiters) resolve();
                this.adapterOperationWaiters.clear();
            }
        }
    }

    async _dispatchMessage(ws, message) {
        const session = ws.aiSession;
        session.lastSeenAt = Date.now();
        const payload = message?.payload && typeof message.payload === 'object'
            ? message.payload
            : {};
        switch (message?.type) {
            case 'delegation/reload-prepare': {
                const bridge = this.delegations.get(session.id);
                if (!bridge || bridge.controllerSocket !== ws) throw new Error('Enable delegation in this window first');
                this._result(ws, message.requestId, true, bridge.prepareReload());
                break;
            }
            case 'delegation/reload-resume': {
                const bridge = this.delegations.get(session.id);
                if (!bridge) throw new Error('Grid reload connection handoff is unavailable');
                this._result(ws, message.requestId, true, bridge.resumeReload(ws, payload.token));
                break;
            }
            case 'inspection/respond': {
                const bridge = this.delegations.get(session.id);
                if (!bridge) throw new Error('Grid delegation is disconnected');
                this._result(ws, message.requestId, true, bridge.respondInspection(ws, payload));
                break;
            }
            case 'delegation/world-actions': {
                const bridge = this.delegations.get(session.id);
                if (!bridge || bridge.controllerSocket !== ws) throw new Error('Enable the MCP connection in this window first');
                bridge.setWorldActions(payload.enabled, payload.mode, payload.enableIntent);
                const status = bridge.publicStatus();
                this._broadcastSession(session, { type: 'delegation/updated', payload: status });
                this._result(ws, message.requestId, true, status);
                break;
            }
            case 'delegation/core-images': {
                const bridge = this.delegations.get(session.id);
                if (!bridge || bridge.controllerSocket !== ws) throw new Error('Enable delegation in this window first');
                bridge.assertActive();
                if (typeof payload.enabled !== 'boolean') throw new Error('Choose whether to enable core image testing');
                bridge.coreImagesEnabled = payload.enabled;
                if (!payload.enabled) {
                    for (const pending of bridge.inspections.values()) {
                        if (pending.method === 'core_image') pending.finish(new Error('Core image testing disabled'));
                    }
                }
                const status = bridge.publicStatus();
                this._broadcastSession(session, { type: 'delegation/updated', payload: status });
                this._result(ws, message.requestId, true, status);
                break;
            }
            case 'delegation/set':
                this._result(ws, message.requestId, true, await this._setDelegation(ws, payload));
                break;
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
            case 'workspace/list':
                this._result(ws, message.requestId, true, await this._listWorkspace(session));
                break;
            case 'workspace/read':
                this._result(
                    ws,
                    message.requestId,
                    true,
                    await this._readWorkspaceFile(session, payload.path)
                );
                break;
            case 'workspace/test':
                this._result(
                    ws,
                    message.requestId,
                    true,
                    await this._testWorkspaceFile(session, payload.path)
                );
                break;
            case 'workspace/delete':
                this._result(
                    ws,
                    message.requestId,
                    true,
                    await this._deleteWorkspaceFile(session, payload.path)
                );
                break;
            case 'workspace/reset':
                this._result(ws, message.requestId, true, await this._resetWorkspace(session));
                break;
            case 'data/clear': {
                const result = await this._clearProfileData(session);
                this._result(ws, message.requestId, true, result);
                this._invalidateClearedSession(session);
                break;
            }
            case 'module/check':
                this._result(ws, message.requestId, true, await this._checkModuleSource(payload));
                break;
            case 'thread/start':
                this._result(ws, message.requestId, true, await this._startThread(session, payload, ws));
                break;
            case 'conversations/access':
                this._result(ws,message.requestId,true,this.conversations.setAccess(session,payload.enabled));
                break;
            case 'thread/archive':
                this._result(ws,message.requestId,true,this.conversations.archive(session,payload.threadId,payload.archived));
                break;
            case 'thread/upgrade':
                this._result(ws,message.requestId,true,await this.conversations.upgrade(session,payload.threadId,ws));
                break;
            case 'thread/edit':
                this._result(ws,message.requestId,true,await this.conversations.edit(session,payload,ws));
                break;
            case 'thread/version':
                this._result(ws,message.requestId,true,await this.conversations.selectVersion(session,payload,ws));
                break;
            case 'thread/settings':
                this._result(ws, message.requestId, true, await this._updateThreadSettings(session, payload));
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
            case 'message/send':
                this._result(ws, message.requestId, true, await this.followups.send(session, payload, ws));
                break;
            case 'message/cancel':
                this._result(ws, message.requestId, true, this.followups.remove(session, payload, ws));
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

    async _setDelegation(ws, payload) {
        const session = ws.aiSession;
        if (typeof payload.enabled !== 'boolean') throw new Error('Choose whether to enable delegation');
        if (!payload.enabled) {
            this._revokeDelegation(session);
            return { enabled: false };
        }
        const existing = this.delegations.get(session.id);
        if (existing) {
            if (existing.controllerSocket !== ws) throw new Error('Disconnect delegation in the other Grid window first');
            await existing.starting;
            return existing.publicStatus();
        }
        const bridge = new DelegationBridge(this, session, ws);
        this.delegations.set(session.id, bridge);
        bridge.starting = bridge.start();
        try {
            const status = await bridge.starting;
            this._broadcastSession(session, { type: 'delegation/updated', payload: status });
            return status;
        } catch (error) {
            if (this.delegations.get(session.id) === bridge) this._revokeDelegation(session);
            throw error;
        }
    }

    _revokeDelegation(session) {
        for (const id of session.threads) {
            const thread = this.threads.get(id);
            if (thread?.delegation) this.followups.cancel(thread, 'Codex delegation was revoked');
        }
        this.delegations.get(session.id)?.close();
        this.delegations.delete(session.id);
        this._broadcastSession(session, { type: 'delegation/updated', payload: { enabled: false } });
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
            throw new Error(inputLimitMessage(Math.max(0,estimatedBytes-(encoded.endsWith('==')?2:encoded.endsWith('=')?1:0)),allowedBytes,'bytes','Attachment'));
        }
        const bytes = Buffer.from(encoded, 'base64');
        const declaredSize = Number(payload.size);
        if (bytes.length > allowedBytes) throw new Error(inputLimitMessage(bytes.length,allowedBytes,'bytes','Attachment'));
        if (bytes.toString('base64') !== encoded ||
            !Number.isSafeInteger(declaredSize) || declaredSize !== bytes.length) {
            throw new Error('Attachment bytes do not match the declared size or encoding');
        }
        const name = safeAttachmentName(payload.name);
        const mimeType = typeof payload.mimeType === 'string'
            ? boundedText(payload.mimeType.trim().toLowerCase(), 200)
            : '';
        const workspace = this._ensureWorkspace(session);
        const workspaceStat = fs.statSync(workspace);
        const id = crypto.randomUUID();
        const basename = `import-${id}-${name}`;
        const filename = path.join(workspace, basename);
        let descriptor;
        let canonical;
        let saved;
        try {
            const noFollow = process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW || 0);
            descriptor = fs.openSync(
                filename,
                fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
                0o600
            );
            const confirmedWorkspace = fs.statSync(workspace);
            if (confirmedWorkspace.dev !== workspaceStat.dev ||
                confirmedWorkspace.ino !== workspaceStat.ino) {
                throw new Error('AI Dev workspace changed while the attachment was being saved');
            }
            fs.writeFileSync(descriptor, bytes);
            const written = fs.fstatSync(descriptor);
            if (!written.isFile() || written.size !== bytes.length) {
                throw new Error('AI Dev could not verify the saved attachment');
            }
            const finalWorkspace = fs.statSync(workspace);
            if (finalWorkspace.dev !== workspaceStat.dev ||
                finalWorkspace.ino !== workspaceStat.ino) {
                throw new Error('AI Dev workspace changed while the attachment was being saved');
            }
            canonical = fs.realpathSync(filename);
            saved = fs.lstatSync(canonical);
            if (saved.isSymbolicLink() || !saved.isFile() ||
                !canonical.startsWith(`${workspace}${path.sep}`) ||
                saved.dev !== written.dev || saved.ino !== written.ino) {
                throw new Error('AI Dev attachment escaped its private workspace');
            }
        } finally {
            if (descriptor !== undefined) fs.closeSync(descriptor);
        }
        const attachment = {
            id,
            name,
            mimeType,
            size: bytes.length,
            path: canonical,
            relativePath: basename,
            integrity: workspaceIntegrity(bytes),
            dev: saved.dev,
            ino: saved.ino
        };
        session.attachments.set(id, attachment);
        return publicAttachment(attachment);
    }

    async _removeAttachment(session, payload) {
        const id = typeof payload.attachmentId === 'string' ? payload.attachmentId : '';
        const attachment = session.attachments?.get(id);
        if (!attachment) return { removed: false };
        try {
            const current = this._readWorkspaceBytes(
                session,
                attachment.relativePath || path.relative(
                    this._ensureWorkspace(session),
                    attachment.path
                ).split(path.sep).join('/'),
                MAX_ATTACHMENT_BYTES_HARD,
                'Dropped file exceeds the server attachment limit'
            );
            if (current.resolved !== attachment.path ||
                current.stat.dev !== attachment.dev ||
                current.stat.ino !== attachment.ino ||
                current.bytes.length !== attachment.size ||
                workspaceIntegrity(current.bytes) !== attachment.integrity) {
                throw new Error('AI Dev attachment changed before removal');
            }
            fs.unlinkSync(current.resolved);
        } catch (error) {
            if (!/does not exist/i.test(error?.message || '')) throw error;
        }
        session.attachments.delete(id);
        return { removed: true };
    }

    _takeTurnAttachments(session, payload, { consume = true } = {}) {
        const ids = Array.isArray(payload.attachmentIds)
            ? payload.attachmentIds.filter((id) => typeof id === 'string')
            : [];
        session.limits = normalizeAiDevLimits(session.limits);
        if (ids.length > session.limits.maxAttachmentsPerTurn) {
            throw new Error(inputLimitMessage(ids.length,session.limits.maxAttachmentsPerTurn,'files','Attachments'));
        }
        if (new Set(ids).size !== ids.length) throw new Error('Duplicate AI Dev attachment');
        const attachments = ids.map((id) => session.attachments?.get(id));
        if (attachments.some((attachment) => !attachment)) {
            throw new Error('One of the dropped files is no longer available');
        }
        const verified = attachments.map((attachment) => {
            const current = this._readWorkspaceBytes(
                session,
                attachment.relativePath,
                MAX_ATTACHMENT_BYTES_HARD,
                'Dropped file exceeds the server attachment limit'
            );
            if (current.resolved !== attachment.path ||
                current.stat.dev !== attachment.dev ||
                current.stat.ino !== attachment.ino ||
                current.bytes.length !== attachment.size ||
                workspaceIntegrity(current.bytes) !== attachment.integrity) {
                throw new Error('One of the dropped files changed before the turn started');
            }
            return { ...attachment, path: current.resolved };
        });
        if (consume) for (const attachment of verified) session.attachments.delete(attachment.id);
        return verified;
    }

    async _startThread(session, payload, controllerSocket = null) {
        if (!this.adapterOperations) await this._checkCodexUpdate({ force: true });
        if ([...session.threads].filter(id => !this.threads.get(id)?.parentThreadId && !this.threads.get(id)?.archived).length + (session.pendingThreadStarts || 0) >= MAX_THREADS_PER_SESSION || session.threads.size + (session.pendingThreadStarts || 0) >= MAX_TRACKED_THREADS) {
            throw new Error('Archive an AI Dev conversation before starting another, or remove a saved chat if storage capacity is reached');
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
            const settings = payload.effort !== undefined || payload.serviceTier !== undefined
                ? await this._validateThreadSettings(payload) : null;
            const started = await adapter.startThread({
                cwd,
                model: settings?.model || (typeof payload.model === 'string' ? payload.model : null),
                mode,
                runtimeWorkspaceRoots
            });
            if (!started?.threadId) throw new Error('Codex did not return a thread id');
            const thread = {
                id: started.threadId,
                toolsetVersion: GRID_TOOLSET_VERSION,
                sessionId: session.id,
                mode,
                cwd,
                runtimeWorkspaceRoots,
                model: started.model || null,
                effort: settings?.effort || started.effort || null,
                serviceTier: settings?.serviceTier || 'default',
                activeTurnId: null,
                turnStarting: false,
                completedTurnIds: new Set(),
                completedUnknownTurnWhileStarting: false,
                controllerSocket,
                spaceToolCallsByTurn: new Map(),
                events: [],
                chatHistory: createChatHistory(),
                eventBytes: 0,
                turnTimeout: null,
                createdAt: Date.now()
            };
            this.threads.set(thread.id, thread);
            session.threads.add(thread.id);
            try {
                this._persistThreadStateNow();
            } catch (error) {
                session.threads.delete(thread.id);
                this.threads.delete(thread.id);
                await adapter.deleteThread?.(thread.id).catch(() => {});
                throw new Error(`Could not persist the new AI Dev thread: ${error.message}`);
            }
            return {
                threadId: thread.id,
                mode,
                toolsetVersion: thread.toolsetVersion,
                model: thread.model,
                effort: thread.effort,
                serviceTier: thread.serviceTier
            };
        } finally {
            session.pendingThreadStarts = Math.max(0, (session.pendingThreadStarts || 1) - 1);
        }
    }

    async _validateThreadSettings(payload) {
        const models = await (await this._getAdapter()).listModels();
        const model = payload.model || null;
        if (model !== null && (typeof model !== 'string' || model.length > 160)) throw new Error('Invalid model');
        const selected = model ? models.find(item => item.id === model) : models.find(item => item.isDefault);
        if (model && !selected) throw new Error('That model is not available');
        const effort = payload.effort || selected?.defaultReasoningEffort || null;
        const allowed = selected?.supportedReasoningEfforts?.length ? selected.supportedReasoningEfforts
            : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
        if (effort !== null && !allowed.includes(effort)) throw new Error('That reasoning level is not supported by this model');
        const serviceTier = payload.serviceTier || 'default';
        if (serviceTier !== 'default' && !(serviceTier === 'priority' && selected?.serviceTiers?.some(tier => tier.id === 'priority'))) {
            throw new Error('Fast mode is not available for this model');
        }
        return { model: selected?.id || model, effort, serviceTier };
    }

    async _updateThreadSettings(session, payload) {
        const thread = this._ownedThread(session, payload.threadId);
        const settings = await this._validateThreadSettings(payload);
        if (this._ownedThread(session, payload.threadId) !== thread) throw new Error('The thread changed');
        const previous = { model: thread.model, effort: thread.effort, serviceTier: thread.serviceTier };
        Object.assign(thread, settings);
        try { this._persistThreadStateNow(); }
        catch (error) { Object.assign(thread, previous); throw error; }
        const result = { threadId: thread.id, ...settings };
        this._broadcastSession(session, { type: 'thread/settings', payload: result });
        return result;
    }

    async _closeThread(session, payload) {
        const thread = this._ownedThread(session, payload.threadId);
        this.followups.cancel(thread, 'The conversation was closed');
        for (const id of [...session.threads]) {
            if (this.threads.get(id)?.parentThreadId === thread.id) await this._closeThread(session, { threadId: id });
        }
        this._clearTurnTimeout(thread);
        if (thread.activeTurnId) {
            const adapter = await this._getAdapter();
            if (thread.activeTurnId) await adapter.interruptTurn(thread.id, thread.activeTurnId);
        }
        this._clearThreadApprovals(thread.id, 'cancel');
        this._clearThreadSpaceTools(thread.id, 'The Grid thread was closed');
        const adapter = await this._getAdapter();
        if (adapter.deleteThread) await this.conversations.deleteProviders(thread,adapter);
        else await adapter.closeThread?.(thread.id);
        session.threads.delete(thread.id);
        this.threads.delete(thread.id);
        session.deferredThreads = (session.deferredThreads || [])
            .filter((saved) => saved.id !== thread.id);
        this._persistThreadStateNow();
        return { threadId: thread.id, closed: true };
    }

    async _clearProfileData(session) {
        this._revokeDelegation(session);
        const adapter = await this._getAdapter();
        if (typeof adapter.deleteThread !== 'function') {
            throw new Error('The active Codex adapter cannot delete saved threads');
        }
        const deferredById = new Map(
            (session.deferredThreads || []).map((thread) => [thread.id, thread])
        );
        const threadIds = [...new Set([...session.threads, ...deferredById.keys()])];
        const failedThreadIds = new Set();
        let deletedThreads = 0;
        for (const threadId of threadIds) {
            const thread = this.threads.get(threadId);
            if (thread) this.followups.cancel(thread, 'AI Dev data was cleared');
            this._clearTurnTimeout(thread);
            if (thread?.activeTurnId) {
                await adapter.interruptTurn?.(thread.id, thread.activeTurnId).catch(() => {});
            }
            this._clearThreadApprovals(threadId, 'cancel');
            this._clearThreadSpaceTools(threadId, 'AI Dev data was cleared');
            try {
                await this.conversations.deleteProviders(thread || deferredById.get(threadId) || {id:threadId},adapter);
            } catch (error) {
                if (!isMissingCodexThreadError(error)) {
                    failedThreadIds.add(threadId);
                    console.warn(`[AI Dev] Could not delete Codex thread ${threadId}: ${error.message}`);
                    continue;
                }
            }
            deletedThreads += 1;
            session.threads.delete(threadId);
            this.threads.delete(threadId);
        }
        session.deferredThreads = [...failedThreadIds]
            .map((threadId) => deferredById.get(threadId))
            .filter(Boolean);
        this._syncSessionThreadState(session);
        this._persistThreadStateNow();
        if (failedThreadIds.size) {
            throw new Error(
                `Could not delete ${failedThreadIds.size} saved Codex ` +
                `thread${failedThreadIds.size === 1 ? '' : 's'}`
            );
        }

        for (const attachment of session.attachments?.values?.() || []) {
            try { fs.unlinkSync(attachment.path); } catch { /* already absent */ }
        }
        session.attachments?.clear?.();

        const root = fs.realpathSync(this.workspaceRoot);
        const workspaceName = String(session.workspaceKey || '');
        if (/^[a-zA-Z0-9_-]{1,160}$/.test(workspaceName)) {
            const candidate = path.join(root, workspaceName);
            try {
                const stat = fs.lstatSync(candidate);
                if (stat.isSymbolicLink()) {
                    fs.unlinkSync(candidate);
                } else if (stat.isDirectory()) {
                    const resolved = fs.realpathSync(candidate);
                    if (!resolved.startsWith(`${root}${path.sep}`)) {
                        throw new Error('AI Dev workspace resolved outside its private root');
                    }
                    fs.rmSync(resolved, { recursive: true, force: true });
                } else {
                    fs.unlinkSync(candidate);
                }
            } catch (error) {
                if (error?.code !== 'ENOENT') throw error;
            }
        }
        session.workspace = null;
        session.limits = { ...DEFAULT_AI_DEV_LIMITS };
        session.chatAccess = false;
        this.persistedProfiles.delete(session.ownerPublicKey);
        this.authorizedProfiles.delete(session.ownerPublicKey);
        this._persistAuthorizedProfiles();
        this._persistThreadStateNow();
        return {
            cleared: true,
            deletedThreads,
            workspaceCleared: true,
            authorizationCleared: true
        };
    }

    _invalidateClearedSession(session) {
        clearTimeout(session.disconnectTimer);
        session.disconnectTimer = null;
        session.secret = null;
        this.sessions.delete(session.id);
        for (const socket of session.sockets) {
            socket.aiSession = null;
            try { socket.close(1000, 'AI Dev data cleared'); } catch { /* already closed */ }
        }
        session.sockets.clear();
    }

    async _startTurn(session, payload, controllerSocket = null, delegation = null, submission = null) {
        // A follow-up can begin inside a tool-response notification. Let that
        // request settle so its update preflight sees the actual idle boundary.
        if (submission?.alreadyLogged) await this._waitForAdapterOperations();
        if (!this.adapterOperations) await this._checkCodexUpdate({ force: true });
        const thread = this._ownedThread(session, payload.threadId);
        if (thread.archived || thread.maintenance) throw new Error('Restore the conversation or wait for its tool upgrade before sending');
        if (thread.activeTurnId || thread.turnStarting) {
            throw new Error('That thread already has an active turn');
        }
        const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
        if (!prompt) throw new Error('Enter a prompt for Codex');
        if (prompt.length > MAX_PROMPT_CHARS) throw new Error(inputLimitMessage(prompt.length,MAX_PROMPT_CHARS));
        const attachments = this._takeTurnAttachments(session, payload);
        // The Grid window that starts a turn owns its world-action callbacks.
        // This safely recovers a thread after its original window disconnects,
        // even when other same-profile windows remain connected, without ever
        // broadcasting a tool request across tabs.
        if (controllerSocket) thread.controllerSocket = controllerSocket;
        thread.delegation = delegation;
        const recoveryHistory = thread.providerResumePending ? structuredClone(thread.chatHistory) : null;
        if (recoveryHistory && submission?.alreadyLogged) {
            const inputIndex = recoveryHistory.events.findIndex(event => event.kind === 'user-message' && event.messageId === submission.messageId);
            if (inputIndex < 0) throw new Error('The pending message is no longer in the saved history');
            recoveryHistory.events = recoveryHistory.events.slice(0, inputIndex);
        }
        // Track direct inputs while recovery can still fail before provider submission.
        const recoveryMessageId = recoveryHistory && !submission?.alreadyLogged ? crypto.randomUUID() : null;
        let providerSubmissionStarted = false;
        if (!submission?.alreadyLogged) this._appendEvent(thread, {
            kind: 'user-message',
            ...(recoveryMessageId ? { messageId: recoveryMessageId, delivery: 'sending' } : {}),
            text: prompt,
            attachments: attachments.map(publicAttachment)
        });
        const generation = this.adapterGeneration;
        const checkConnection = () => {
            if (generation !== this.adapterGeneration) throw new Error('Codex disconnected during submission');
        };
        thread.turnStarting = true;
        thread.completedUnknownTurnWhileStarting = false;
        try {
            const adapter = await this._getAdapter();
            checkConnection();
            if (submission?.isCurrent?.() === false) throw new Error('The pending message was cancelled');
            delegation?.assertActive();
            if (thread.providerResumePending) {
                // Recover only on an explicit send, using history from before
                // this prompt so it is not supplied twice to the provider.
                const saved = { ...thread, chatHistory: recoveryHistory };
                const settings = {
                    threadId: thread.id, providerThreadId: thread.providerThreadId || thread.id,
                    cwd: thread.cwd, mode: thread.mode, model: thread.model,
                    runtimeWorkspaceRoots: thread.runtimeWorkspaceRoots || [thread.cwd],
                    conversationContext: this.conversations.editContext(saved)
                };
                // A live crash does not authorize replacing a persisted binding
                // with a new thread reconstructed from the local transcript.
                if (thread.recoverAfterExit) await adapter.resumeThread(settings);
                else await this.conversations.resumeSaved(saved, settings, adapter);
                checkConnection();
                Object.assign(thread, { providerThreadId: saved.providerThreadId || thread.id,
                    editedFrom: saved.editedFrom, editContextSequence: saved.editContextSequence });
                thread.providerResumePending = false;
                const recovered = thread.recoverAfterExit;
                delete thread.recoverAfterExit;
                if (recovered) {
                    for (const child of this.threads.values()) {
                        if (child.rootThreadId === thread.id && child.parentThreadId) void this._watchSubagent(child);
                    }
                }
                try { this._persistThreadStateNow(); }
                catch (error) { thread.providerResumePending = true; throw error; }
                if (submission?.isCurrent?.() === false) throw new Error('The pending message was cancelled');
                delegation?.assertActive();
            }
            providerSubmissionStarted = true;
            if (recoveryMessageId) this._appendEvent(thread, {
                kind: 'message-delivery', messageId: recoveryMessageId, delivery: 'sent'
            });
            const started = await adapter.startTurn({
                threadId: thread.id,
                prompt,
                cwd: thread.cwd,
                mode: thread.mode,
                model: typeof payload.model === 'string' ? payload.model : thread.model,
                effort: typeof payload.effort === 'string' ? payload.effort : thread.effort,
                serviceTier: thread.serviceTier || 'default',
                attachments,
                runtimeWorkspaceRoots: thread.runtimeWorkspaceRoots || [thread.cwd]
            });
            checkConnection();
            if (!started?.turnId) throw new Error('Codex did not return a turn id');
            if (submission?.isCurrent?.() === false) {
                await adapter.interruptTurn(thread.id, started.turnId);
                throw new Error('The pending message was cancelled');
            }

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
            if (recoveryMessageId && !providerSubmissionStarted) this._appendEvent(thread, {
                kind: 'message-delivery', messageId: recoveryMessageId, delivery: 'failed',
                reason: boundedText(error?.message || 'Provider recovery failed', 2000)
            });
            if (!(session.attachments instanceof Map)) session.attachments = new Map();
            for (const attachment of attachments) {
                if (fs.existsSync(attachment.path)) session.attachments.set(attachment.id, attachment);
            }
            throw error;
        } finally {
            if (generation === this.adapterGeneration) {
                thread.turnStarting = false;
                thread.completedUnknownTurnWhileStarting = false;
                this.followups?.drain(thread);
            }
        }
    }

    async _interruptTurn(session, payload) {
        const thread = this._ownedThread(session, payload.threadId);
        const turnId = thread.activeTurnId;
        if (payload.turnId && payload.turnId !== turnId) throw new Error('No active turn to stop');
        const pending = thread.followupSending || thread.followupQueue?.length;
        this.followups.cancel(thread, 'The user stopped the response');
        let stoppedChild = false;
        for (const id of session.threads) {
            const child = this.threads.get(id);
            if (child?.parentThreadId === thread.id) {
                await this._interruptTurn(session, { threadId: id }).then(() => { stoppedChild = true; }).catch(error => {
                    if (!/No active turn/.test(error.message)) throw error;
                });
            }
        }
        if (!turnId && (stoppedChild || pending)) return { interrupted: true };
        if (!turnId) throw new Error('No active turn to stop');
        this._clearTurnTimeout(thread);
        this._clearThreadSpaceTools(thread.id, 'The user stopped the Codex turn');
        this._clearThreadApprovals(thread.id, 'cancel');
        const adapter = await this._getAdapter();
        if (thread.activeTurnId !== turnId) throw new Error('No active turn to stop');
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
            void this._interruptTurn(this.sessions.get(thread.sessionId), { threadId: thread.id, turnId }).catch((error) => {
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
        const adapter = await this._getAdapter();
        if (!this.pendingApprovals.delete(pending.publicId)) throw new Error('Request is no longer available');
        clearTimeout(pending.timer);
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
        const adapter = await this._getAdapter();
        if (!this.pendingApprovals.delete(pending.publicId)) throw new Error('Request is no longer available');
        clearTimeout(pending.timer);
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
            ? boundedJson(payload.result ?? {}, ['grid_capture_scene', 'grid_capture_avatar_pov'].includes(pending.tool) ? 800_000 : MAX_SPACE_TOOL_RESULT_BYTES)
            : {
                error: boundedText(
                    typeof payload.error === 'string' ? payload.error : 'Grid could not complete the action',
                    4_000
                )
            };
        this._respondSpaceToolUpstream(pending.upstreamId, success, { ...safeResult, budget: this._spaceToolBudget(
            this._rootThread(this.threads.get(pending.threadId)), session, pending.budgetTurnId
        ) }, pending.tool);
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

    _refreshWorkspaceGuidance(workspace, { seedMissing = false } = {}) {
        refreshManagedGuidance(path.join(workspace, 'AGENTS.md'), WORKSPACE_AGENTS, [
            ['# Grid external-module workspace', '# Grid AI Dev sandbox'],
            ["This directory is a dedicated, sandboxed workspace for Grid's ai_dev module.",
                "This directory is a dedicated coding sandbox for Grid's AI Dev."],
            ['- Build native-ESM external Grid modules. The primary candidate is `module.js`.',
                '- Build, explain, and test self-contained Grid code. `module.js` is a starter, not a required workflow.'],
            ['- You may edit and syntax-check candidates here. Grid loads code only after the user reviews and explicitly approves it.\n',
                '']
        ]);
        refreshManagedGuidance(path.join(workspace, 'README.md'), WORKSPACE_README, [[
            '# Grid AI Dev workspace\n\nReview and syntax-check `module.js` in Grid before loading it.\n',
            '# Grid AI Dev sandbox\n\n' +
            'Ask Codex to inspect, edit, and test files here. Use repository mode only when you intentionally want changes applied to the Grid checkout.\n'
        ]]);
        const references = path.join(workspace, 'references');
        fs.mkdirSync(references, { recursive: true, mode: 0o700 });
        const stat = fs.lstatSync(references);
        if (stat.isSymbolicLink() || !stat.isDirectory()
            || !fs.realpathSync(references).startsWith(`${workspace}${path.sep}`)) {
            throw new Error('AI Dev references must be a regular workspace directory');
        }
        for (const [name, contents] of WORKSPACE_DEFAULTS) {
            if (WORKSPACE_MANAGED_FILES.has(name)) continue;
            updateBoundedWorkspaceFile(path.join(workspace, name), {
                fallback: seedMissing ? contents : null, limit: MAX_WORKSPACE_REVIEW_BYTES,
                label: 'AI Dev workspace default', skipInvalidUtf8: true, skipOversized: true,
                transform(current) {
                    const previous = LEGACY_DEFAULT_HASHES[name] || [];
                    if (!previous.length || current === contents) return current;
                    const digest = crypto.createHash('sha256').update(current).digest('hex');
                    return previous.includes(digest) ? contents : current;
                }
            });
        }
    }

    _ensureWorkspace(session) {
        if (session.workspace) {
            try {
                const root = fs.realpathSync(this.workspaceRoot);
                const cached = fs.realpathSync(session.workspace);
                if (cached.startsWith(`${root}${path.sep}`) &&
                    fs.lstatSync(session.workspace).isDirectory() &&
                    !fs.lstatSync(session.workspace).isSymbolicLink()) {
                    this._refreshWorkspaceGuidance(cached);
                    session.workspace = cached;
                    return cached;
                }
            } catch { /* recreate a removed or invalid cached workspace below */ }
            session.workspace = null;
        }
        // The capability session is intentionally ephemeral, while the module
        // workspace belongs to the paired Grid profile. Losing a socket secret
        // or restarting Grid must not strand generated source in an orphaned
        // UUID directory.
        const workspaceName = String(session.workspaceKey || session.id || '');
        if (!/^[a-zA-Z0-9_-]{1,160}$/.test(workspaceName)) {
            throw new Error('AI Dev workspace identity is invalid');
        }
        const root = fs.realpathSync(this.workspaceRoot);
        const workspaceCandidate = path.join(root, workspaceName);
        fs.mkdirSync(workspaceCandidate, { recursive: true, mode: 0o700 });
        const workspaceStat = fs.lstatSync(workspaceCandidate);
        const workspace = fs.realpathSync(workspaceCandidate);
        if (workspaceStat.isSymbolicLink() || !workspaceStat.isDirectory() ||
            !workspace.startsWith(`${root}${path.sep}`)) {
            throw new Error('AI Dev workspace must be a regular private directory');
        }
        this._refreshWorkspaceGuidance(workspace, { seedMissing: true });
        session.workspace = fs.realpathSync(workspace);
        return session.workspace;
    }

    _resolveWorkspacePath(session, relativePath) {
        const workspace = this._ensureWorkspace(session);
        if (typeof relativePath !== 'string' || !relativePath ||
            relativePath.length > 1_024 || relativePath.includes('\0') ||
            path.isAbsolute(relativePath) || /^[a-zA-Z]:[\\/]/.test(relativePath)) {
            throw new Error('Choose a workspace file');
        }
        const segments = relativePath.replace(/\\/g, '/').split('/');
        if (segments.some((segment) =>
            !segment || segment === '.' || segment === '..' ||
            segment.startsWith('.') || segment === 'node_modules')) {
            throw new Error('Workspace path is outside the module sandbox');
        }
        const lexical = path.resolve(workspace, ...segments);
        if (lexical === workspace || !lexical.startsWith(`${workspace}${path.sep}`)) {
            throw new Error('Workspace path is outside the module sandbox');
        }

        let current = workspace;
        for (const segment of segments) {
            current = path.join(current, segment);
            let stat;
            try {
                stat = fs.lstatSync(current);
            } catch (error) {
                if (error?.code === 'ENOENT') throw new Error('Workspace file does not exist');
                throw error;
            }
            if (stat.isSymbolicLink()) {
                throw new Error('Workspace symbolic links cannot be reviewed or exported');
            }
        }
        const canonical = fs.realpathSync(current);
        if (!canonical.startsWith(`${workspace}${path.sep}`)) {
            throw new Error('Workspace path resolves outside the module sandbox');
        }
        const stat = fs.lstatSync(canonical);
        if (!stat.isFile()) throw new Error('Workspace item is not a regular file');
        return {
            workspace,
            resolved: canonical,
            relative: path.relative(workspace, canonical).split(path.sep).join('/'),
            stat
        };
    }

    async _listWorkspace(session) {
        const workspace = this._ensureWorkspace(session);
        const files = [];
        const queue = [{ directory: workspace, depth: 0 }];
        let visitedEntries = 0;
        let truncated = false;
        while (queue.length) {
            const { directory, depth } = queue.shift();
            let entries;
            try {
                entries = fs.readdirSync(directory, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const entry of entries) {
                if (visitedEntries >= MAX_WORKSPACE_ENTRIES) {
                    truncated = true;
                    break;
                }
                visitedEntries += 1;
                if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
                const absolute = path.join(directory, entry.name);
                try {
                    const lstat = fs.lstatSync(absolute);
                    if (lstat.isSymbolicLink()) continue;
                    if (lstat.isDirectory()) {
                        if (depth < MAX_WORKSPACE_DEPTH) {
                            queue.push({ directory: absolute, depth: depth + 1 });
                        } else {
                            truncated = true;
                        }
                        continue;
                    }
                    if (!lstat.isFile()) continue;
                    const canonical = fs.realpathSync(absolute);
                    if (!canonical.startsWith(`${workspace}${path.sep}`)) continue;
                    const relative = path.relative(workspace, canonical).split(path.sep).join('/');
                    if (!relative || relative.length > 1_024) {
                        truncated = true;
                        continue;
                    }
                    const stat = fs.statSync(canonical);
                    files.push({
                        path: relative,
                        name: workspaceFileName(relative),
                        size: stat.size,
                        mimeType: workspaceMimeType(relative),
                        modifiedAt: stat.mtimeMs,
                        category: workspaceCategory(relative)
                    });
                } catch { /* file changed during the bounded scan */ }
            }
            if (truncated && visitedEntries >= MAX_WORKSPACE_ENTRIES) break;
        }
        if (queue.length) truncated = true;
        const corePaths = new Set(['AGENTS.md', 'README.md', 'module.js']);
        const priority = (file) => {
            if (corePaths.has(file.path)) return 0;
            if (file.category === 'reference') return 1;
            if (file.category === 'import') return 3;
            return 2;
        };
        files.sort((a, b) => {
            const priorityDifference = priority(a) - priority(b);
            if (priorityDifference) return priorityDifference;
            if (a.category === 'import' && b.category === 'import' &&
                a.modifiedAt !== b.modifiedAt) {
                return b.modifiedAt - a.modifiedAt;
            }
            return a.path.localeCompare(b.path);
        });
        if (files.length > MAX_WORKSPACE_FILES) truncated = true;
        return { files: files.slice(0, MAX_WORKSPACE_FILES), truncated };
    }

    _readWorkspaceBytes(session, relativePath, limit, tooLargeMessage) {
        const {
            resolved,
            relative,
            stat: validatedStat
        } = this._resolveWorkspacePath(session, relativePath);
        let descriptor;
        let stat;
        let bytes;
        try {
            const noFollow = process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW || 0);
            descriptor = fs.openSync(resolved, fs.constants.O_RDONLY | noFollow);
            stat = fs.fstatSync(descriptor);
            if (!stat.isFile()) throw new Error('Workspace item is not a regular file');
            if (stat.dev !== validatedStat.dev || stat.ino !== validatedStat.ino) {
                throw new Error('Workspace file changed while it was being opened');
            }
            if (stat.size > limit) throw new Error(tooLargeMessage);
            bytes = readBoundedDescriptor(descriptor, stat.size, limit, 'Workspace file');
        } catch (error) {
            if (error?.code === 'ELOOP') {
                throw new Error('Workspace symbolic links cannot be reviewed or exported');
            }
            throw error;
        } finally {
            if (descriptor !== undefined) fs.closeSync(descriptor);
        }
        return { resolved, relative, stat, bytes };
    }

    async _readWorkspaceFile(session, relativePath) {
        const {
            relative,
            stat,
            bytes
        } = this._readWorkspaceBytes(
            session,
            relativePath,
            MAX_WORKSPACE_EXPORT_BYTES,
            'Workspace files are limited to 10 MiB for review or export'
        );
        const source = workspaceTextSource(bytes, relative);
        return {
            path: relative,
            name: workspaceFileName(relative),
            size: bytes.length,
            mimeType: workspaceMimeType(relative),
            modifiedAt: stat.mtimeMs,
            integrity: workspaceIntegrity(bytes),
            ...(source == null ? {} : { source }),
            data: bytes.toString('base64')
        };
    }

    async _testWorkspaceFile(session, relativePath) {
        const reviewed = await this._readWorkspaceFile(session, relativePath);
        if (!['.js', '.mjs'].includes(path.extname(reviewed.path).toLowerCase())) {
            throw new Error('Only JavaScript modules can be syntax checked');
        }
        if (typeof reviewed.source !== 'string') {
            throw new Error('Module source is not safe text or exceeds the 1 MiB review limit');
        }
        return {
            ...await checkModuleSyntax(reviewed.source),
            path: reviewed.path,
            integrity: reviewed.integrity,
            size: reviewed.size
        };
    }

    // `turnStarting` counts: _startTurn sets it before awaiting the adapter and
    // only learns activeTurnId when that await returns. Websocket requests are
    // handled concurrently, so a reset arriving in that window would otherwise
    // pass this check and delete the cwd out from under a starting Codex turn.
    _hasActiveTurn(session) {
        for (const threadId of session.threads) {
            const thread = this.threads.get(threadId);
            if (thread?.activeTurnId || thread?.turnStarting || thread?.followupSending || thread?.followupQueue?.length) return true;
        }
        return false;
    }

    _dropAttachmentsUnder(session, predicate) {
        if (!(session.attachments instanceof Map)) return [];
        const dropped = [];
        for (const [id, attachment] of [...session.attachments]) {
            if (!predicate(attachment)) continue;
            session.attachments.delete(id);
            dropped.push(id);
        }
        return dropped;
    }

    async _deleteWorkspaceFile(session, relativePath) {
        const { resolved, relative, stat } = this._resolveWorkspacePath(session, relativePath);
        if (WORKSPACE_MANAGED_FILES.has(relative)) {
            throw new Error(
                `${relative} is Grid's managed AI Dev guidance and is rewritten on every ` +
                'workspace request. Reset the workspace to rebuild the sandbox.'
            );
        }
        // Re-confirm the exact inode that was validated before unlinking it, so
        // a file swapped in after the sandbox walk is never the one removed.
        const current = fs.lstatSync(resolved);
        if (current.isSymbolicLink() || !current.isFile() ||
            current.dev !== stat.dev || current.ino !== stat.ino) {
            throw new Error('Workspace file changed before it could be deleted');
        }
        fs.unlinkSync(resolved);
        // Report the pending imports that went with the file so the client can
        // drop their composer chips; a tray that kept one would send an
        // attachmentId this session no longer has.
        const droppedAttachmentIds = this._dropAttachmentsUnder(
            session,
            (attachment) => attachment.path === resolved
        );
        return { path: relative, deleted: true, droppedAttachmentIds };
    }

    async _resetWorkspace(session) {
        if (this._hasActiveTurn(session)) {
            throw new Error('Stop the active Codex turn before resetting the workspace');
        }
        const workspace = this._ensureWorkspace(session);
        const root = fs.realpathSync(this.workspaceRoot);
        if (!workspace.startsWith(`${root}${path.sep}`)) {
            throw new Error('AI Dev workspace is outside its private root');
        }
        let removed = 0;
        for (const entry of fs.readdirSync(workspace, { withFileTypes: true })) {
            // Recursive removal never follows a link: a planted symlink entry is
            // unlinked in place and can never delete anything outside the
            // sandbox. The workspace directory itself is kept so its canonical
            // path stays stable for the running Codex thread.
            fs.rmSync(path.join(workspace, entry.name), {
                recursive: true,
                force: true,
                maxRetries: 2
            });
            removed += 1;
        }
        this._dropAttachmentsUnder(session, () => true);
        // Clearing the cache forces the full scaffold path, so module.js and the
        // bundled references come back rather than only the managed guidance.
        session.workspace = null;
        this._ensureWorkspace(session);
        return { reset: true, removed };
    }

    async _checkModuleSource(payload) {
        const source = typeof payload?.source === 'string' ? payload.source : '';
        const bytes = Buffer.from(source, 'utf8');
        if (!source || bytes.length > MAX_WORKSPACE_REVIEW_BYTES) {
            throw new Error('Module source is empty or exceeds the 1 MiB review limit');
        }
        const integrity = workspaceIntegrity(bytes);
        if (payload.integrity && payload.integrity !== integrity) {
            throw new Error('Module source does not match its advertised integrity');
        }
        return { ...await checkModuleSyntax(source), integrity, size: bytes.length };
    }

    _onAdapterNotification({ method, params }) {
        this._observeSubagents(method, params);
        if (method.startsWith('account/')) {
            for (const session of this.sessions.values()) void this._pushStatus(session);
            return;
        }
        const event = normalizeNotification(method, params || {});
        if (!event?.threadId) return;
        const thread = this.threads.get(event.threadId);
        if (!thread) return;
        const completedCurrent = event.kind === 'turn-completed' && (!event.turnId ||
            thread.activeTurnId === event.turnId || (!thread.activeTurnId && thread.turnStarting &&
                !thread.completedTurnIds.has(event.turnId)));
        if (event.kind === 'turn-started' && event.turnId) {
            thread.activeTurnId = event.turnId;
            thread.lastTurnId = event.turnId;
            if (thread.parentThreadId) this._scheduleTurnTimeout(thread, event.turnId, this.sessions.get(thread.sessionId)?.limits);
        }
        if (event.kind === 'turn-completed' && (!event.turnId || thread.activeTurnId === event.turnId)) {
            this._clearTurnTimeout(thread);
            thread.activeTurnId = null;
            this._clearThreadApprovals(thread.id, 'cancel');
            this._clearThreadSpaceTools(thread.id, 'The Codex turn ended before Grid completed the action');
            if (event.turnId) {
                thread.spaceToolCallsByTurn?.delete(event.turnId);
                thread.spaceReadCallsByTurn?.delete(event.turnId);
            }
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
        if (thread.parentThreadId) {
            if (event.kind === 'turn-started') thread.agentStatus = 'running';
            if (event.kind === 'turn-completed') thread.agentStatus = event.error ? 'errored' : event.status === 'interrupted' ? 'interrupted' : 'completed';
            this._publishSubagent(thread);
        }
        this._appendEvent(thread, event);
        if (completedCurrent && !thread.activeTurnId) {
            if (event.error || ['failed', 'error', 'interrupted', 'cancelled'].includes(String(event.status).toLowerCase())) {
                this.followups.cancel(thread, 'The response stopped; resend pending messages when ready');
            } else this.followups.drain(thread);
        }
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
        if (!thread || !session || this._rootThread(thread).delegation?.closed) {
            this._denyUpstreamRequest(request, 'decline', 'The owning Grid conversation or permission grant is no longer available.');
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
            this._denyUpstreamRequest(request, 'decline', 'The approval expired before the user answered.');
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
        pending.publicRequest = approval;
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
        const authority = this._rootThread(thread);
        const controllerSocket = authority.controllerSocket;
        if (authority.delegation?.closed || !controllerSocket || controllerSocket.readyState !== 1 ||
            controllerSocket.aiSession !== session || !session.sockets.has(controllerSocket)) {
            this._respondSpaceToolUpstream(request.id, false, {
                error: 'Open the owning DEV window before asking Codex to act in Grid'
            });
            return;
        }
        const turnId = request.params?.turnId || thread.activeTurnId || 'unknown';
        const budgetTurnId = authority.activeTurnId || authority.lastTurnId || turnId;
        const used = authority.spaceToolCallsByTurn?.get(budgetTurnId) || 0;
        const maxActions = normalizeAiDevLimits(session.limits).maxSpaceActionsPerTurn;
        const cost = spaceToolEditCost(tool, args);
        const readOnly = spaceToolIsReadOnly(tool, args);
        const reads = authority.spaceReadCallsByTurn?.get(budgetTurnId) || 0;
        if (readOnly && reads >= MAX_SPACE_READ_CALLS_PER_TURN) {
            this._respondSpaceToolUpstream(request.id, false, { error: 'Grid reached the bounded inspection allowance for this turn',
                budget: this._spaceToolBudget(authority, session, budgetTurnId) });
            return;
        }
        if (!readOnly && used + cost > maxActions) {
            this._respondSpaceToolUpstream(request.id, false, {
                error: `Grid stopped this turn after ${maxActions} world actions. Inspection and dry-run validation remain available.`,
                budget: this._spaceToolBudget(authority, session, budgetTurnId)
            });
            return;
        }
        if (!authority.spaceToolCallsByTurn) authority.spaceToolCallsByTurn = new Map();
        authority.spaceToolCallsByTurn.set(budgetTurnId, used + cost);
        if (readOnly) {
            authority.spaceReadCallsByTurn ||= new Map();
            authority.spaceReadCallsByTurn.set(budgetTurnId, reads + 1);
        }

        if (tool === 'grid_conversations') {
            try {
                const result = this.conversations.tool(session, thread, args);
                this._respondSpaceToolUpstream(request.id, true, { ...result, budget: this._spaceToolBudget(authority, session, budgetTurnId) });
            } catch (error) { this._respondSpaceToolUpstream(request.id, false, { error: error.message }); }
            return;
        }

        const publicId = crypto.randomUUID();
        const pending = {
            publicId,
            upstreamId: request.id,
            sessionId: session.id,
            threadId: thread.id,
            turnId,
            budgetTurnId,
            tool,
            controllerSocket,
            timer: null
        };
        pending.timer = setTimeout(() => {
            if (!this.pendingSpaceTools.has(publicId)) return;
            this.pendingSpaceTools.delete(publicId);
            this._respondSpaceToolUpstream(request.id, false, {
                error: 'Grid timed out while completing the space action',
                budget: this._spaceToolBudget(authority, session, budgetTurnId)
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

    _spaceToolBudget(thread, session, turnId) {
        const maxEdits = normalizeAiDevLimits(session?.limits).maxSpaceActionsPerTurn;
        return {
            remainingEdits: Math.max(0, maxEdits - (thread?.spaceToolCallsByTurn?.get(turnId) || 0)),
            remainingReads: Math.max(0, MAX_SPACE_READ_CALLS_PER_TURN - (thread?.spaceReadCallsByTurn?.get(turnId) || 0)),
            maxEdits, maxReads: MAX_SPACE_READ_CALLS_PER_TURN
        };
    }

    _respondSpaceToolUpstream(upstreamId, success, value, tool = null) {
        if (success && ['grid_capture_scene', 'grid_capture_avatar_pov'].includes(tool)) {
            const data = value?.data;
            if (value?.mimeType !== 'image/jpeg' || value?.scope !== '3d-scene-only' ||
                typeof data !== 'string' || data.length > 750_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) ||
                !Buffer.from(data, 'base64').subarray(0, 3).equals(Buffer.from([255, 216, 255]))) {
                return this._respondSpaceToolUpstream(upstreamId, false, { error: 'Invalid scene capture' });
            }
            const { data: _, ...metadata } = value;
            this.adapter?.respond(upstreamId, { success: true, contentItems: [
                { type: 'inputText', text: JSON.stringify(metadata) },
                { type: 'inputImage', imageUrl: `data:image/jpeg;base64,${data}` }
            ] });
            return;
        }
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
        const questionRequest = {
            kind: 'user-input-requested',
            requestId: publicId,
            turnId: request.params?.turnId || null,
            itemId: request.params?.itemId || null,
            questions
        };
        pending.publicRequest = questionRequest;
        this._appendEvent(thread, questionRequest);
    }

    _denyUpstreamRequest(request, decision = 'decline', reason = 'Grid could not authorize this request.') {
        if (request.method === USER_INPUT_METHOD) {
            this.adapter?.respond(request.id, { answers: {} });
        } else if (decision === 'decline') {
            // A host policy/timeout is not a user decline. Preserve that
            // distinction on the wire rather than fabricating a decision.
            this.adapter?.respond(request.id, null, {
                code: -32003, message: `${reason} No user approval decision was made.`
            });
        } else if (request.method === 'item/permissions/requestApproval') {
            this.adapter?.respond(request.id, { permissions: {}, scope: 'turn' });
        } else if (request.method === 'execCommandApproval' || request.method === 'applyPatchApproval') {
            this.adapter?.respond(request.id, { decision: decision === 'cancel' ? 'abort' : 'denied' });
        } else {
            this.adapter?.respond(request.id, { decision });
        }
    }

    _onAdapterExit() {
        this.adapterGeneration++;
        const reason = 'Codex stopped unexpectedly. Check any changes before continuing. Pending messages were not replayed.';
        for (const thread of this.threads.values()) {
            if (thread.parentThreadId) thread.recoverAfterExit = true;
            else if (!thread.archived && !thread.providerResumePending) {
                thread.providerResumePending = true;
                thread.recoverAfterExit = true;
            }
            const turnId = thread.activeTurnId;
            const interrupted = turnId || thread.turnStarting || (thread.parentThreadId &&
                ['pendingInit', 'running', 'waitingApproval'].includes(thread.agentStatus));
            this._clearTurnTimeout(thread);
            this._clearThreadApprovals(thread.id);
            this._clearThreadSpaceTools(thread.id, reason);
            this.followups.cancel(thread, reason);
            thread.activeTurnId = null;
            thread.lastTurnId = null;
            thread.turnStarting = false;
            thread.spaceToolCallsByTurn?.clear();
            thread.spaceReadCallsByTurn?.clear();
            if (!interrupted) continue;
            if (turnId) {
                thread.completedTurnIds.add(turnId);
                if (thread.completedTurnIds.size > 16) thread.completedTurnIds.delete(thread.completedTurnIds.values().next().value);
            }
            if (thread.parentThreadId) {
                thread.agentStatus = 'interrupted';
                this._publishSubagent(thread);
            }
            this._appendEvent(thread, { kind: 'turn-completed', turnId, status: 'interrupted', error: reason });
        }
        this._broadcastAdapterError('Codex disconnected. Reconnecting…', true);
        this._scheduleThreadStatePersist();
        // Never loop if the replacement itself fails during initialization.
        if (!this.adapterRestartPromise) void this._recoverCodex();
    }

    _recoverCodex() {
        const roots = [...this.threads.values()].filter(t => !t.parentThreadId && t.recoverAfterExit && !t.archived);
        console.info('[AI Dev] Reconnecting to Codex', { conversations: roots.length });
        const restart = this._resumeCodex(this.adapter, roots);
        this.adapterRestartPromise = this.adapterReady = restart;
        restart.then(() => {
            this.adapterRestartPromise = null;
            if (this.closed) return;
            const pending = roots.filter(t => t.providerResumePending).length;
            console.info('[AI Dev] Codex reconnected', { pending });
            for (const thread of roots) {
                if (this.threads.get(thread.id) !== thread || !thread.providerResumePending) continue;
                this._appendEvent(thread, { kind: 'turn-completed', status: 'failed',
                    error: 'Codex reconnected but could not restore this chat. Send a message to retry.' });
            }
            for (const session of this.sessions.values()) void this._pushStatus(session);
        }, () => {
            this.adapterRestartPromise = this.adapterReady = null;
            console.warn('[AI Dev] Codex reconnection failed');
            if (!this.closed) this._broadcastAdapterError('Codex reconnection failed. Run ai_dev status in the Grid console to retry.');
        });
        return restart;
    }

    _onAdapterError(error) {
        for (const thread of this.threads.values()) this.followups.cancel(thread, 'Codex stopped unexpectedly');
        for (const threadId of this.threads.keys()) {
            this._clearThreadSpaceTools(threadId, 'Codex stopped before Grid completed the action');
        }
        this._broadcastAdapterError(error.message);
    }

    _broadcastAdapterError(text, disconnected = false) {
        const message = {
            type: 'agent/error',
            payload: { message: boundedText(text || 'Codex stopped unexpectedly', 2_000), disconnected }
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
        const versionChanged=this.conversations.recordVersionMessage(thread,entry);
        thread.chatHistory ||= createChatHistory(thread.events || []);
        appendChatHistory(thread.chatHistory, entry);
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
        if (session && versionChanged) this.conversations.publish(session,thread);
        if (session) this.delegations.get(session.id)?.emit('progress', thread.id);
        this._scheduleThreadStatePersist();
    }

    _clearThreadApprovals(threadId, decision = 'cancel') {
        for (const pending of [...this.pendingApprovals.values()]) {
            if (pending.threadId !== threadId) continue;
            this.pendingApprovals.delete(pending.publicId);
            clearTimeout(pending.timer);
            this._appendEvent(this.threads.get(threadId), {
                kind: pending.method === USER_INPUT_METHOD ? 'user-input-expired' : 'approval-expired',
                requestId: pending.publicId,
                reason: 'The response ended or was stopped'
            });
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
        this._revokeDelegation(session);
        clearTimeout(session.disconnectTimer);
        this._syncSessionThreadState(session);
        try {
            this._persistThreadStateNow();
        } catch (error) {
            console.warn(`[AI Dev] Could not persist threads before session cleanup: ${error.message}`);
        }
        for (const threadId of session.threads) {
            const thread = this.threads.get(threadId);
            if (thread) this.followups.cancel(thread, 'The Grid session ended');
            this._clearTurnTimeout(this.threads.get(threadId));
            this._clearThreadApprovals(threadId, 'cancel');
            this._clearThreadSpaceTools(threadId, 'The Grid session ended');
            this.threads.delete(threadId);
            const release = this.adapter?.releaseThread || this.adapter?.closeThread;
            void release?.call(this.adapter, threadId).catch(() => {});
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
        clearInterval(this.codexUpdateTimer);
        for (const resolve of this.adapterOperationWaiters) resolve();
        this.adapterOperationWaiters.clear();
        await this.adapterUpdateCheck?.catch(() => {});
        await this.adapterRestartPromise?.catch(() => {});
        for (const thread of this.threads.values()) this.followups.cancel(thread, 'Grid is shutting down');
        for (const session of this.sessions.values()) this._revokeDelegation(session);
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
            this._syncSessionThreadState(session);
            for (const ws of session.sockets) {
                try { ws.close(1001, 'Grid is shutting down'); } catch { /* already closed */ }
            }
        }
        try {
            this._persistThreadStateNow();
        } catch (error) {
            console.warn(`[AI Dev] Could not persist threads during shutdown: ${error.message}`);
        }
        const releaseThread = this.adapter?.releaseThread || this.adapter?.closeThread;
        if (releaseThread) {
            await Promise.allSettled(
                [...this.threads.keys()].map((threadId) =>
                    releaseThread.call(this.adapter, threadId))
            );
        }
        for (const thread of this.threads.values()) this._clearTurnTimeout(thread);
        this.threads.clear();
        await this.adapter?.stop?.();
    }
}

Object.assign(AgentHost.prototype, subagentHostMethods);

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
    checkModuleSyntax,
    moduleSyntaxEnvironment,
    normalizeNotification
};
