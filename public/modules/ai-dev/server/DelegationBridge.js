// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { validateWorldAction, worldActionLimit, WORLD_ACTION_GRANT_TTL } from '../index.js';

const MAX_BYTES = 256 * 1024;
const RELOAD_TTL = 120_000;
const text = (value, max = 4000) => typeof value === 'string' ? value.slice(0, max) : null;

// Native, local capability endpoint. Only the stdio MCP companion reads its
// credential file. Renderer sockets never receive the token, and native clients
// never join the renderer session or answer its world-tool callbacks.
export class DelegationBridge extends EventEmitter {
    constructor(host, session, controllerSocket) {
        super();
        this.host = host;
        this.session = session;
        this.controllerSocket = controllerSocket;
        this.closed = false;
        this.coreImagesEnabled = false;
        this.worldActionsEnabled = false;
        this.worldActionGrantId = null;
        this.worldActionRequests = new Set();
        this.worldActionCount = 0;
        this.worldActionMode = 'short';
        this.worldActionExpiresAt = null;
        this.worldActionEnableIntent = null;
        this.worldActionEnableIntents = new Set();
        this.worldActionBusy = false;
        this.token = crypto.randomBytes(32).toString('hex');
        this.connectionId = crypto.randomUUID();
        this.inspections = new Map();
        this.file = path.join(host.stateRoot, 'delegation', `${session.workspaceKey}.json`);
        this.mcpFile = path.join(host.stateRoot, 'delegation', 'grid-dev.mjs');
        this.requests = new Map();
        this.inFlight = 0;
        this.server = http.createServer((req, res) => void this._handle(req, res));
        this.server.requestTimeout = 10_000;
        this.server.headersTimeout = 10_000;
        this.server.maxConnections = 16;
    }

    assertActive() {
        if (this.closed || this.host.closed || this.controllerSocket?.readyState !== 1 ||
            this.controllerSocket.aiSession !== this.session ||
            !this.session.sockets.has(this.controllerSocket)) {
            throw new Error('Grid delegation is disconnected. Enable it again in the owning AI Dev window.');
        }
    }

    prepareReload() {
        this.assertActive();
        this.setWorldActions(false);
        clearTimeout(this.reloadTimer);
        this.reloadHandoff = { token: crypto.randomBytes(32).toString('hex'), expiresAt: Date.now() + RELOAD_TTL };
        this.reloadTimer = setTimeout(() => {
            this.reloadHandoff = null;
            if (!this.controllerSocket) this.host._revokeDelegation(this.session);
        }, RELOAD_TTL);
        this.reloadTimer.unref?.();
        return { ...this.reloadHandoff };
    }

    detachForReload(ws) {
        if (this.closed || this.controllerSocket !== ws || !this.reloadHandoff
            || this.reloadHandoff.expiresAt <= Date.now()) return false;
        this.controllerSocket = null;
        this._cancelWork();
        return true;
    }

    resumeReload(ws, token) {
        const expected = this.reloadHandoff;
        if (this.closed || this.host.closed || !expected || expected.expiresAt <= Date.now()
            || this.controllerSocket || ws.readyState !== 1 || ws.aiSession !== this.session
            || !this.session.sockets.has(ws) || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)
            || token.length !== expected.token.length
            || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected.token))) {
            throw new Error('Grid reload connection handoff is invalid or expired');
        }
        clearTimeout(this.reloadTimer);
        this.reloadHandoff = null; // One use; the native MCP endpoint stays the same.
        this.controllerSocket = ws;
        return this.publicStatus();
    }

    async start() {
        await new Promise((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(0, '127.0.0.1', () => {
                this.server.off('error', reject);
                resolve();
            });
        });
        try {
            this.assertActive();
            const directory = path.dirname(this.file);
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('Invalid delegation directory');
            const scriptTemp = `${this.mcpFile}.${crypto.randomUUID()}.tmp`;
            try {
                fs.writeFileSync(scriptTemp, fs.readFileSync(new URL('../mcp/index.mjs', import.meta.url)),
                    { mode: 0o600, flag: 'wx' });
                fs.renameSync(scriptTemp, this.mcpFile);
            } finally { fs.rmSync(scriptTemp, { force: true }); }
            const temp = `${this.file}.${crypto.randomUUID()}.tmp`;
            try {
                fs.writeFileSync(temp, JSON.stringify({
                    version: 1, port: this.server.address().port, token: this.token
                }), { mode: 0o600, flag: 'wx' });
                fs.renameSync(temp, this.file);
            } finally {
                fs.rmSync(temp, { force: true });
            }
            return this.publicStatus();
        } catch (error) {
            this.close();
            this.server.close(); // Also handles revocation while listen was starting.
            throw error;
        }
    }

    publicStatus(platform = process.platform) {
        this._expireWorldActions();
        const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
        const shellQuote = platform === 'win32'
            ? (value) => `'${value.replaceAll("'", "''")}'` : quote;
        const mcpCommand = this.closed ? null :
            `node ${shellQuote(this.mcpFile)} --connection-file ${shellQuote(this.file)}`;
        return {
            setupShell: platform === 'win32' ? 'PowerShell' : 'a POSIX shell',
            enabled: !this.closed && !!this.controllerSocket,
            coreImagesEnabled: !this.closed && !!this.controllerSocket && this.coreImagesEnabled,
            worldActionsEnabled: !this.closed && !!this.controllerSocket && this.worldActionsEnabled,
            worldActionGrantId: this.worldActionGrantId,
            worldActionMode: this.worldActionMode,
            worldActionLimit: worldActionLimit(this.worldActionMode),
            worldActionExpiresAt: this.worldActionExpiresAt,
            worldActionEnableIntent: this.worldActionEnableIntent,
            remainingWorldActions: this.worldActionsEnabled ? worldActionLimit(this.worldActionMode) - this.worldActionCount : 0,
            connectionId: this.connectionId,
            connectionFile: this.closed ? null : this.file,
            mcpCommand,
            mcpConfig: this.closed ? null : {
                mcpServers: {
                    'grid-dev': { command: 'node', args: [this.mcpFile, '--connection-file', this.file] }
                }
            },
            setupCommand: this.closed ? null :
                `codex mcp add grid-dev -- ${mcpCommand}`
        };
    }

    async _handle(req, res) {
        const reply = (code, value) => {
            if (res.destroyed) return;
            res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify(value));
        };
        const token = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, ''));
        const expected = Buffer.from(this.token);
        if (this.closed || req.headers.origin !== undefined || req.method !== 'POST' ||
            req.url !== '/delegate' || req.headers.host !== `127.0.0.1:${this.server.address()?.port}` ||
            token.length !== expected.length || !crypto.timingSafeEqual(token, expected)) {
            req.resume();
            reply(403, { error: 'Grid delegation authorization was rejected' });
            return;
        }
        if (this.inFlight >= 8) {
            req.resume();
            reply(429, { error: 'Too many pending delegation requests' });
            return;
        }
        this.inFlight++;
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        try {
            const chunks = [];
            let bytes = 0;
            for await (const chunk of req) {
                bytes += chunk.length;
                if (bytes > MAX_BYTES) throw new Error('Delegation request is too large');
                chunks.push(chunk);
            }
            const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const result = await this.invoke(request.method, request.params || {}, controller.signal);
            this.assertActive();
            reply(200, { result });
        } catch (error) {
            reply(400, { error: text(error.message) || 'Grid delegation failed' });
        } finally {
            this.inFlight--;
        }
    }

    _task(taskId) {
        const thread = this.host._ownedThread(this.session, taskId);
        if (!thread.delegated || thread.mode !== 'module') throw new Error('This is not a delegated Grid task');
        return thread;
    }

    _snapshot(thread, after = 0) {
        const pending = [...this.host.pendingApprovals.values()].filter((item) => item.threadId === thread.id);
        const lastTurn = thread.events.findLast((event) => event.kind === 'turn-completed');
        const remaining = thread.events.filter((event) => event.sequence > after);
        // Export only task conversation/progress, never raw approvals, file
        // changes, command output, workspace bytes, or another conversation.
        const events = [];
        let bytes = 0;
        for (const event of remaining.slice(0, 30)) {
            const message = event.text || (event.kind === 'assistant-delta' ? event.delta : null) ||
                event.summary || event.reason || (event.item?.type === 'agentMessage' ? event.item.text : null);
            const entry = {
                sequence: event.sequence, kind: event.kind, at: event.at,
                ...(event.turnId ? { turnId: event.turnId } : {}),
                text: text(message, 32_000), textTruncated: typeof message === 'string' && message.length > 32_000,
                status: text(event.status, 80), error: text(event.error, 1000)
            };
            const size = Buffer.byteLength(JSON.stringify(entry));
            if (events.length && bytes + size > 128 * 1024) break;
            events.push(entry);
            bytes += size;
        }
        return {
            taskId: thread.id,
            status: pending.length ? 'waiting_for_user' : thread.turnStarting || thread.activeTurnId || thread.followupSending || thread.followupQueue?.length
                ? 'running' : lastTurn?.status || 'idle',
            activeTurnId: thread.activeTurnId,
            needsUserAction: pending.length > 0,
            approvals: pending.slice(0, 1).map((item) => item.publicRequest).filter(Boolean),
            events,
            nextSequence: events.at(-1)?.sequence ?? after,
            hasMore: remaining.length > events.length,
            historyTruncated: after > 0 && after < (thread.events[0]?.sequence || 0) - 1
        };
    }

    async invoke(method, params, signal) {
        this.assertActive();
        this._expireWorldActions();
        if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('Invalid delegation arguments');
        if (method === 'world_action') {
            validateWorldAction(params);
            if (!this.worldActionsEnabled) throw new Error('Enable direct world actions in this AI Dev window first');
            if (this.worldActionBusy) throw new Error('A direct world action is already pending; no queue is available');
            if (this.worldActionRequests.has(params.requestId)) throw new Error('Direct world action requestId replay rejected; inspect before new work');
            if (this.worldActionRequests.size >= 100000) throw new Error('Reconnect before submitting more direct world actions');
            if (this.worldActionCount >= worldActionLimit(this.worldActionMode)) throw new Error('Direct world action budget exhausted; disable and re-enable explicitly');
            this.worldActionRequests.add(params.requestId);
            this.worldActionCount++;
            this.worldActionBusy = true;
            const grantId = this.worldActionGrantId;
            try {
                const result = await this.inspect(method, { ...params, grantId }, signal);
                this.assertActive();
                this._expireWorldActions();
                if (!this.worldActionsEnabled || this.worldActionGrantId !== grantId) throw new Error('Direct world action grant revoked');
                return { ...result, remainingActions: worldActionLimit(this.worldActionMode) - this.worldActionCount };
            } finally { this.worldActionBusy = false; }
        }
        if (method === 'core_image') {
            if (!this.coreImagesEnabled) throw new Error('Enable core image testing in AI Dev Options first');
            const fields = { status: [], install: ['path'], activate: ['imageId'], bundled: [], reload: [] };
            const allowed = Object.hasOwn(fields, params.action) ? fields[params.action] : null;
            if (!allowed || Object.keys(params).some(key => key !== 'action' && !allowed.includes(key))) {
                throw new Error('Invalid core image action or arguments');
            }
            const args = { ...params };
            if (params.action === 'install') {
                if (typeof params.path !== 'string' || !path.isAbsolute(params.path) || !params.path.endsWith('.gridcore')) {
                    throw new Error('Supply an absolute local .gridcore path');
                }
                const fd = fs.openSync(params.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
                try {
                    const stat = fs.fstatSync(fd);
                    if (!stat.isFile() || stat.size > 70 * 1024 * 1024) throw new Error('Core image file exceeds the 70 MiB limit');
                    args.artifact = JSON.parse(fs.readFileSync(fd, 'utf8'));
                    delete args.path;
                } finally { fs.closeSync(fd); }
            }
            if (params.action === 'activate' && !/^sha256-[a-f0-9]{64}$/.test(params.imageId || '')) {
                throw new Error('Supply a valid core image ID');
            }
            return await this.inspect(method, args, signal);
        }
        if (['context', 'screenshot', 'diagnostics'].includes(method)) {
            return await this.inspect(method, params, signal);
        }
        if (method === 'status') {
            return {
                connected: true,
                worldActionsEnabled: this.worldActionsEnabled,
                worldActionMode: this.worldActionMode,
                worldActionLimit: worldActionLimit(this.worldActionMode),
                worldActionExpiresAt: this.worldActionExpiresAt,
                remainingWorldActions: this.worldActionsEnabled ? worldActionLimit(this.worldActionMode) - this.worldActionCount : 0,
                tasks: [...this.session.threads].map((id) => this.host.threads.get(id))
                    .filter((thread) => thread?.delegated && thread.mode === 'module')
                    .map((thread) => {
                        const { taskId, status, needsUserAction } = this._snapshot(thread);
                        return { taskId, status, needsUserAction };
                    })
            };
        }
        if (method === 'read') {
            const thread = this._task(params.taskId);
            const after = params.afterSequence ?? 0;
            const waitMs = params.waitMs ?? 0;
            if (!Number.isSafeInteger(after) || after < 0 ||
                !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 25_000) {
                throw new Error('Invalid progress cursor or wait time');
            }
            let snapshot = this._snapshot(thread, after);
            if (waitMs && snapshot.status === 'running' && !snapshot.events.length) {
                await new Promise((resolve) => {
                    const done = (id) => {
                        if (id && id !== thread.id) return;
                        clearTimeout(timer);
                        this.off('progress', done);
                        signal?.removeEventListener('abort', cancel);
                        resolve();
                    };
                    const cancel = () => done();
                    const timer = setTimeout(done, waitMs);
                    this.on('progress', done);
                    signal?.addEventListener('abort', cancel, { once: true });
                    if (signal?.aborted) cancel();
                });
                this.assertActive();
                snapshot = this._snapshot(this._task(params.taskId), after);
            }
            return snapshot;
        }
        if (method === 'approval_wait' || method === 'approval_respond') {
            const thread = this._task(params.taskId);
            const getPending = () => {
                const pending = this.host.pendingApprovals.get(params.requestId);
                return pending?.threadId === thread.id && pending.sessionId === this.session.id ? pending : null;
            };
            if (method === 'approval_wait') {
                if (getPending()) {
                    await new Promise((resolve) => {
                        const finish = () => {
                            clearTimeout(timer);
                            this.off('progress', done);
                            signal?.removeEventListener('abort', finish);
                            resolve();
                        };
                        const done = () => {
                            if (this.closed || !getPending()) finish();
                        };
                        const timer = setTimeout(finish, 25_000);
                        this.on('progress', done);
                        signal?.addEventListener('abort', finish, { once: true });
                        if (signal?.aborted) finish();
                    });
                }
                this.assertActive();
                return { pending: !!getPending() };
            }
            const pending = getPending();
            if (!pending) return { resolved: false, alreadyResolved: true };
            if (pending.questions) {
                if (pending.questions.some((question) => question.isSecret)) {
                    throw new Error('Answer sensitive questions in Grid');
                }
                return await this.host._respondUserInput(this.session, {
                    requestId: params.requestId, answers: params.answers
                });
            }
            const decisions = pending.publicRequest?.availableDecisions || [];
            if (!decisions.includes(params.decision)) throw new Error('That approval decision is unavailable');
            return await this.host._respondApproval(this.session, {
                requestId: params.requestId, decision: params.decision
            });
        }
        if (method === 'interrupt') {
            const thread = this._task(params.taskId);
            if (thread.turnStarting) throw new Error('Task is starting; read its status and retry shortly');
            if (thread.activeTurnId) await this.host._interruptTurn(this.session, { threadId: thread.id });
            return this._snapshot(thread);
        }
        if (!['delegate', 'follow_up'].includes(method)) throw new Error('Unsupported delegation method');
        if (typeof params.prompt !== 'string' || !params.prompt.trim() || params.prompt.length > 64 * 1024 ||
            typeof params.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(params.requestId)) {
            throw new Error('Supply a prompt and a stable requestId for safe retries');
        }
        const signature = JSON.stringify([method, params.taskId || null, params.prompt]);
        const previous = this.requests.get(params.requestId);
        if (previous) {
            if (previous.signature !== signature) throw new Error('requestId was already used for different work');
            return await previous.promise;
        }
        if (this.requests.size >= 100) throw new Error('Reconnect delegation before sending more requests');
        // Store before awaiting so concurrent retries cannot create two turns.
        const promise = this._submit(method, params);
        this.requests.set(params.requestId, { signature, promise });
        return await promise;
    }

    async _submit(method, params) {
        let thread;
        if (method === 'delegate') {
            const started = await this.host._startThread(this.session, { mode: 'module' }, this.controllerSocket);
            thread = this.host.threads.get(started.threadId);
            thread.delegated = true;
            this.host._persistThreadStateNow();
            this.host._broadcastSession(this.session, {
                type: 'delegation/task', payload: { ...started, delegated: true }
            });
        } else {
            thread = this._task(params.taskId);
        }
        this.assertActive();
        const started = await this.host._startTurn(this.session, {
            threadId: thread.id, prompt: params.prompt
        }, this.controllerSocket, this);
        if (this.closed) {
            await this.host._interruptTurn(this.session, { threadId: thread.id }).catch(() => {});
            this.assertActive();
        }
        return { taskId: thread.id, turnId: started.turnId, status: this._snapshot(thread).status };
    }

    _expireWorldActions() {
        if (this.worldActionsEnabled && this.worldActionExpiresAt <= Date.now()) this.setWorldActions(false);
    }

    setWorldActions(enabled, mode = 'short', enableIntent) {
        this.assertActive();
        if (typeof enabled !== 'boolean') throw new Error('Choose whether to enable direct world actions');
        if (enabled) {
            worldActionLimit(mode);
            if (this.worldActionsEnabled && mode !== this.worldActionMode) throw new Error('Revoke direct actions before changing mode');
        }
        if (enabled === this.worldActionsEnabled) return;
        if (enabled) {
            if (typeof enableIntent !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(enableIntent) ||
                this.worldActionEnableIntents.has(enableIntent)) throw new Error('Fresh explicit renderer enable intent required');
            if (this.worldActionEnableIntents.size >= 1000) throw new Error('Reconnect before granting more direct actions');
            this.worldActionEnableIntents.add(enableIntent);
            this.worldActionMode = mode;
        }
        clearTimeout(this.worldActionTimer);
        this.worldActionsEnabled = enabled;
        this.worldActionGrantId = enabled ? crypto.randomUUID() : null;
        this.worldActionEnableIntent = enabled ? enableIntent : null;
        this.worldActionExpiresAt = enabled ? Date.now() + WORLD_ACTION_GRANT_TTL : null;
        if (enabled) {
            this.worldActionTimer = setTimeout(() => {
                this.setWorldActions(false);
                this.host._broadcastSession(this.session, { type: 'delegation/updated', payload: this.publicStatus() });
            }, WORLD_ACTION_GRANT_TTL);
            this.worldActionTimer.unref?.();
        }
        if (enabled) this.worldActionCount = 0;
        // Replay IDs stay intact for the endpoint lifetime, including re-grants.
        for (const pending of this.inspections.values()) {
            if (pending.method === 'world_action') pending.finish(new Error('Direct world actions revoked'));
        }
    }

    inspect(method, args, signal) {
        this.assertActive();
        if (this.inspections.size >= 4) throw new Error('Too many pending Grid inspections');
        if (signal?.aborted) throw new Error('Grid inspection cancelled');
        return new Promise((resolve, reject) => {
            const requestId = crypto.randomUUID();
            const finish = (error, value) => {
                if (!this.inspections.has(requestId)) return;
                if (error && method === 'world_action') {
                    try { this.controllerSocket?.send(JSON.stringify({ type: 'inspection/cancel', payload: { requestId } })); } catch { /* disconnected */ }
                }
                clearTimeout(timer);
                signal?.removeEventListener('abort', abort);
                this.inspections.delete(requestId);
                if (error) reject(error); else resolve(value);
            };
            const abort = () => finish(new Error('Grid inspection cancelled'));
            const timer = setTimeout(() => finish(new Error('Grid inspection timed out')), method === 'core_image' ? 30_000 : 10_000);
            this.inspections.set(requestId, { method, finish });
            signal?.addEventListener('abort', abort, { once: true });
            try {
                this.controllerSocket.send(JSON.stringify({ type: 'inspection/request', payload: {
                    requestId, connectionId: this.connectionId, method, arguments: args, expiresAt: Date.now() + 10_000
                } }));
            } catch (error) { finish(error); }
        });
    }

    respondInspection(ws, payload) {
        this.assertActive();
        const pending = this.inspections.get(payload.requestId);
        if (ws !== this.controllerSocket || payload.connectionId !== this.connectionId || !pending) {
            throw new Error('That Grid inspection is no longer available');
        }
        if (payload.success !== true) {
            pending.finish(new Error(text(payload.error) || 'Grid inspection failed'));
            return { resolved: true };
        }
        try {
            const result = payload.result;
            const bytes = Buffer.byteLength(JSON.stringify(result) || '');
            if (!result || bytes > (pending.method === 'screenshot' ? 800_000 : 128 * 1024)) {
                throw new Error('Grid inspection exceeded its result limit');
            }
            if (pending.method === 'screenshot' && (result.mimeType !== 'image/jpeg' ||
                typeof result.data !== 'string' || result.data.length > 750_000 ||
                !/^[A-Za-z0-9+/]+={0,2}$/.test(result.data) ||
                !Buffer.from(result.data, 'base64').subarray(0, 3).equals(Buffer.from([255, 216, 255])))) {
                throw new Error('Invalid Grid screenshot');
            }
            pending.finish(null, result);
        } catch (error) { pending.finish(error); }
        return { resolved: true };
    }

    _cancelWork() {
        for (const pending of this.inspections.values()) pending.finish(new Error('Grid delegation disconnected'));
        this.emit('progress');
        for (const id of this.session.threads) {
            const thread = this.host.threads.get(id);
            if (thread?.delegation !== this) continue;
            this.host._clearThreadApprovals(id, 'cancel');
            this.host._clearThreadSpaceTools(id, 'Codex delegation was disconnected');
            if (thread.activeTurnId) void this.host._interruptTurn(this.session, { threadId: id }).catch(() => {});
        }
    }

    close() {
        if (this.closed) return;
        this.closed = true; // Revoke synchronously before any asynchronous stop.
        clearTimeout(this.worldActionTimer);
        clearTimeout(this.reloadTimer);
        this.reloadHandoff = null;
        this._cancelWork();
        try { fs.unlinkSync(this.file); } catch { /* already removed */ }
        this.server.close();
        this.server.closeAllConnections();
    }
}
