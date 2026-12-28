// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentHost } from '../server/index.js';
import { MockAgentAdapter } from '../server/MockAgentAdapter.js';
import { CodexAppServerAdapter, codexRuntimeFingerprint } from '../server/CodexAppServerAdapter.js';

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

class UpdatingAdapter extends MockAgentAdapter {
    constructor() {
        super();
        this.diskVersion = 'codex-1';
        this.version = null;
        this.starts = 0;
        this.stops = 0;
        this.resumes = [];
        this.turns = [];
        this.failResume = new Set();
    }
    async start() {
        this.starts++;
        await this.startBarrier;
        if (this.failStart) throw new Error('Codex installation is not ready');
        this.version = this.diskVersion;
        return { version: this.version };
    }
    async stop() { this.stops++; await super.stop(); }
    async hasRuntimeUpdate() { await this.probeBarrier; return this.diskVersion !== this.version; }
    async getStatus() { return { ...await super.getStatus(), version: this.version }; }
    async resumeThread(params) {
        this.resumes.push(params);
        if (this.failResume.has(params.threadId)) throw new Error('thread not found');
        return await super.resumeThread(params);
    }
    async startTurn(params) { this.turns.push(params); return await super.startTurn(params); }
}

async function fixture(t, adapter = new UpdatingAdapter()) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-codex-update-'));
    const host = new AgentHost({ dataDir: dir, adapterFactory: () => adapter });
    t.after(async () => { await host.close(); await fs.rm(dir, { recursive: true, force: true }); });
    const sessions = ['11', '22'].map((key, index) => {
        const session = { id: `session-${index}`, ownerPublicKey: `04${key.repeat(64)}`,
            profileId: `profile-${index}`, secret: `secret-${index}`, sockets: new Set(), threads: new Set(),
            createdAt: Date.now(), lastSeenAt: Date.now(), attachments: new Map() };
        const socket = { aiSession: session, readyState: 1, sent: [],
            send(raw) { this.sent.push(JSON.parse(raw)); }, close() { this.readyState = 3; } };
        session.sockets.add(socket);
        host.sessions.set(session.id, session);
        return { session, socket };
    });
    async function make(index = 0) {
        const { session, socket } = sessions[index];
        const started = await host._startThread(session, { model: 'mock-codex' }, socket);
        return host.threads.get(started.threadId);
    }
    return { dir, host, adapter, sessions, make };
}

test('runtime detection probes the selected executable and ignores an unavailable installation', async () => {
    const adapter = new CodexAppServerAdapter();
    adapter.child = {};
    adapter.binary = process.execPath;
    adapter.version = process.version;
    adapter.runtimeFingerprint = codexRuntimeFingerprint(process.execPath);
    assert.ok(adapter.runtimeFingerprint);
    assert.equal(await adapter.hasRuntimeUpdate(), false);
    adapter.version = 'previous-release';
    assert.equal(await adapter.hasRuntimeUpdate(), true);
    adapter.binary = path.join(os.tmpdir(), 'grid-missing-codex-executable');
    assert.equal(await adapter.hasRuntimeUpdate(), false);
});

test('unchanged macOS launcher still detects replacement of its CLI or code-mode helper',
    { skip: process.platform === 'win32' }, async t => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-codex-launcher-'));
        t.after(() => fs.rm(dir, { recursive: true, force: true }));
        const bin = path.join(dir, 'bin');
        const runtime = path.join(dir, 'CodexCLI.app', 'Contents', 'MacOS');
        await fs.mkdir(bin, { recursive: true });
        await fs.mkdir(runtime, { recursive: true });
        const launcher = path.join(bin, 'codex');
        await fs.writeFile(launcher, '#!/bin/sh\nprintf "%s\\n" "codex-cli fixture-1"\n', { mode: 0o700 });
        await fs.writeFile(path.join(runtime, 'codex'), 'original-cli');
        await fs.writeFile(path.join(bin, 'codex-code-mode-host'), 'original-helper');
        const adapter = new CodexAppServerAdapter();
        Object.assign(adapter, { child: {}, binary: launcher, version: 'codex-cli fixture-1',
            runtimeFingerprint: codexRuntimeFingerprint(launcher) });
        assert.equal(await adapter.hasRuntimeUpdate(), false);
        await fs.writeFile(path.join(bin, 'codex-code-mode-host'), 'new-helper-same-cli-version');
        assert.equal(await adapter.hasRuntimeUpdate(), true);
        adapter.runtimeFingerprint = codexRuntimeFingerprint(launcher);
        await fs.writeFile(path.join(runtime, 'replacement'), 'new-cli-same-version');
        await fs.rename(path.join(runtime, 'replacement'), path.join(runtime, 'codex'));
        assert.equal(await adapter.hasRuntimeUpdate(), true);
        await fs.rm(launcher);
        assert.equal(await adapter.hasRuntimeUpdate(), false);
    });

test('idle update reconnects both profiles without changing chats, bindings, settings or authority', async t => {
    const f = await fixture(t);
    const alice = await f.make(0), bob = await f.make(1), archived = await f.make(0), lazy = await f.make(1);
    archived.archived = true;
    lazy.providerResumePending = true;
    alice.providerThreadId = 'edited-provider';
    f.adapter.providerThreads.set(alice.providerThreadId, { model: alice.model, activeTurn: null });
    f.adapter.bindThread(alice.id, alice.providerThreadId);
    alice.serviceTier = 'priority';
    alice.effort = 'high';
    alice.messageBranches = { activeId: 'kept-branch', branches: [] };
    f.host._appendEvent(alice, { kind: 'user-message', text: 'Keep this history' });
    const history = structuredClone(alice.chatHistory);
    const branch = alice.messageBranches;
    const controller = alice.controllerSocket;
    const delegation = { assertActive() {} };
    alice.delegation = delegation;
    f.adapter.diskVersion = 'codex-2';
    assert.equal(await f.host._checkCodexUpdate({ force: true }), true);
    assert.equal(f.adapter.starts, 2);
    assert.equal(f.adapter.stops, 1);
    assert.equal(f.adapter.version, 'codex-2');
    assert.equal(f.adapter.turns.length, 0, 'no prompts are replayed');
    assert.equal(f.host.threads.get(alice.id), alice);
    assert.deepEqual(alice.chatHistory, history);
    assert.equal(alice.messageBranches, branch);
    assert.equal(alice.controllerSocket, controller);
    assert.equal(alice.delegation, delegation);
    assert.equal(alice.effort, 'high');
    assert.equal(alice.serviceTier, 'priority');
    assert.equal(alice.providerResumePending, false);
    assert.equal(f.adapter.threadBindings.get(alice.id), 'edited-provider');
    assert.deepEqual(f.adapter.resumes.map(p => p.threadId), [alice.id, bob.id]);
    for (const thread of [alice, bob]) {
        const resumed = f.adapter.resumes.find(p => p.threadId === thread.id);
        assert.equal(resumed.providerThreadId, thread.providerThreadId || thread.id);
        assert.equal(resumed.cwd, thread.cwd);
        assert.equal(resumed.mode, thread.mode);
        assert.deepEqual(resumed.runtimeWorkspaceRoots, thread.runtimeWorkspaceRoots);
    }
    assert.notEqual(alice.cwd, bob.cwd, 'profile workspaces stay isolated');
    assert.equal(lazy.providerResumePending, true, 'restored archive waits for explicit send');
    assert.equal(archived.archived, true);
    assert.equal(await f.host._checkCodexUpdate({ force: true }), false);
    assert.equal(f.adapter.stops, 1, 'the same update restarts only once');
});

test('update waits for turns, child activity, approvals, world tools, login and in-flight requests', async t => {
    const f = await fixture(t), thread = await f.make();
    f.adapter.diskVersion = 'codex-2';
    const blockers = [
        [thread, 'activeTurnId', 'running-turn'], [thread, 'turnStarting', true],
        [thread, 'maintenance', true], [thread, 'watching', true],
        [f.adapter, 'requestsInFlight', 1], [f.adapter, 'loginPending', true],
        [f.host, 'adapterOperations', 1], [f.sessions[0].session, 'pendingThreadStarts', 1],
        [f.sessions[0].session, 'restorePromise', Promise.resolve()]
    ];
    for (const [target, key, value] of blockers) {
        target[key] = value;
        assert.equal(await f.host._checkCodexUpdate({ force: true }), false, key);
        assert.equal(f.adapter.stops, 0, key);
        delete target[key];
    }
    for (const pending of [f.host.pendingApprovals, f.host.pendingSpaceTools]) {
        pending.set('pending', {});
        assert.equal(await f.host._checkCodexUpdate({ force: true }), false);
        pending.clear();
    }
    const child = { id: 'child', parentThreadId: thread.id, rootThreadId: thread.id,
        sessionId: thread.sessionId, activeTurnId: 'child-turn' };
    f.host.threads.set(child.id, child);
    assert.equal(await f.host._checkCodexUpdate({ force: true }), false);
    f.host.threads.delete(child.id);
    assert.equal(await f.host._checkCodexUpdate(), true, 'remembered update refreshes as soon as idle');
    assert.equal(f.adapter.stops, 1);
});

test('update rechecks idleness after a slow probe and coalesces simultaneous checks', async t => {
    const f = await fixture(t), thread = await f.make();
    const probe = deferred();
    f.adapter.probeBarrier = probe.promise;
    f.adapter.diskVersion = 'codex-2';
    const checks = [f.host._checkCodexUpdate({ force: true }), f.host._checkCodexUpdate({ force: true })];
    thread.activeTurnId = 'started-during-probe';
    probe.resolve();
    assert.deepEqual(await Promise.all(checks), [false, false]);
    assert.equal(f.adapter.stops, 0);
    thread.activeTurnId = null;
    const resumed = await Promise.all([f.host._checkCodexUpdate(), f.host._checkCodexUpdate()]);
    assert.deepEqual(resumed, [true, true]);
    assert.equal(f.adapter.stops, 1);
});

test('new socket requests wait for reconnect and restoration, including preflight before sending', async t => {
    const f = await fixture(t), thread = await f.make();
    f.adapter.diskVersion = 'codex-2';
    const start = deferred();
    f.adapter.startBarrier = start.promise;
    const checking = f.host._checkCodexUpdate({ force: true });
    await Promise.resolve();
    await Promise.resolve();
    const { socket } = f.sessions[0];
    const request = f.host._handleMessage(socket, { type: 'status/read', requestId: 'waited' });
    assert.equal(socket.sent.some(m => m.requestId === 'waited'), false);
    start.resolve();
    assert.equal(await checking, true);
    await request;
    assert.ok(socket.sent.some(m => m.requestId === 'waited' && m.ok));
    assert.ok(f.adapter.resumes.some(p => p.threadId === thread.id));
    f.adapter.diskVersion = 'codex-3';
    await f.host._handleMessage(socket, { type: 'turn/start', requestId: 'send',
        payload: { threadId: thread.id, prompt: 'A single prompt after update' } });
    assert.equal(f.adapter.version, 'codex-3', 'send probes even inside the polling interval');
    assert.equal(f.adapter.stops, 2);
    assert.equal(f.adapter.turns.length, 1);
    assert.equal(f.adapter.turns[0].prompt, 'A single prompt after update');
});

test('failed resume retains transcript and durable recovery gate until an explicit send', async t => {
    const f = await fixture(t), thread = await f.make();
    f.host._appendEvent(thread, { kind: 'user-message', text: 'Earlier user message' });
    const before = structuredClone(thread.chatHistory);
    f.adapter.failResume.add(thread.id);
    f.adapter.diskVersion = 'codex-2';
    assert.equal(await f.host._checkCodexUpdate({ force: true }), true);
    assert.equal(thread.providerResumePending, true);
    assert.deepEqual(thread.chatHistory, before);
    const persisted = JSON.parse(await fs.readFile(f.host.threadStateFile));
    assert.equal(persisted.profiles[0].threads[0].providerResumePending, true);
    assert.equal(f.adapter.turns.length, 0);
    f.adapter.failResume.clear();
    await f.host._startTurn(f.sessions[0].session, { threadId: thread.id, prompt: 'Continue once' }, f.sessions[0].socket);
    assert.equal(thread.providerResumePending, false);
    assert.equal(f.adapter.turns.length, 1);
});

test('a queued turn reconnects after the finishing tool response, without resending either prompt', { timeout: 5000 }, async t => {
    const f = await fixture(t), thread = await f.make();
    const { session, socket } = f.sessions[0];
    await f.host._startTurn(session, { threadId: thread.id, prompt: '[grid-observe]' }, socket);
    assert.equal(f.host.pendingSpaceTools.size, 1);
    f.adapter.diskVersion = 'codex-2';
    assert.equal(await f.host._checkCodexUpdate({ force: true }), false);
    await f.host._handleMessage(socket, { type: 'message/send', requestId: 'queued', payload: {
        threadId: thread.id, messageId: 'queued-next', delivery: 'queue', prompt: 'Continue after reconnect' } });
    const request = [...f.host.pendingSpaceTools.values()][0];
    const sent = deferred();
    const startTurn = f.adapter.startTurn.bind(f.adapter);
    f.adapter.startTurn = async params => {
        assert.equal(f.adapter.version, 'codex-2');
        const result = await startTurn(params);
        sent.resolve();
        return result;
    };
    await f.host._handleMessage(socket, { type: 'space/tool/respond', requestId: 'response', payload: {
        requestId: request.publicId, success: true, result: { entities: [] } } });
    await sent.promise;
    assert.equal(f.adapter.stops, 1);
    assert.deepEqual(f.adapter.turns.map(turn => turn.prompt), ['[grid-observe]', 'Continue after reconnect']);
    assert.equal(thread.chatHistory.events.filter(e => e.kind === 'user-message').length, 2);
});

test('simultaneous queued inputs share one reconnect rather than keeping each other busy', { timeout: 5000 }, async t => {
    const f = await fixture(t);
    const roots = [await f.make(0), await f.make(1)];
    f.adapter.diskVersion = 'codex-2';
    const sent = deferred();
    const startTurn = f.adapter.startTurn.bind(f.adapter);
    let started = 0;
    f.adapter.startTurn = async params => {
        assert.equal(f.adapter.version, 'codex-2');
        const result = await startTurn(params);
        if (++started === 2) sent.resolve();
        return result;
    };
    await Promise.all(roots.map((thread, index) => f.host.followups.send(f.sessions[index].session, {
        threadId: thread.id, messageId: `queue-${index}`, delivery: 'queue', prompt: `Input ${index}`
    }, f.sessions[index].socket)));
    await sent.promise;
    assert.equal(f.adapter.stops, 1);
    assert.deepEqual(f.adapter.turns.map(turn => turn.prompt).sort(), ['Input 0', 'Input 1']);
});

test('incomplete update retries without losing a chat or replaying a prompt', async t => {
    const f = await fixture(t), thread = await f.make();
    f.adapter.diskVersion = 'codex-2';
    f.adapter.failStart = true;
    assert.equal(await f.host._checkCodexUpdate({ force: true }), false);
    assert.equal(f.host.threads.get(thread.id), thread);
    assert.equal(thread.providerResumePending, true);
    assert.equal(f.host.codexUpdatePending, true);
    f.adapter.failStart = false;
    assert.equal(await f.host._checkCodexUpdate(), true);
    assert.equal(f.adapter.version, 'codex-2');
    assert.equal(f.adapter.turns.length, 0);
});

test('failed persistence keeps the old connection and reverses only the staged recovery flags', async t => {
    const f = await fixture(t), thread = await f.make();
    f.adapter.diskVersion = 'codex-2';
    const persist = f.host._persistThreadStateNow;
    f.host._persistThreadStateNow = () => { throw new Error('disk is full'); };
    assert.equal(await f.host._checkCodexUpdate({ force: true }), false);
    assert.equal(f.adapter.stops, 0);
    assert.equal(thread.providerResumePending, false);
    f.host._persistThreadStateNow = persist;
});

test('background poll refreshes an idle connection automatically', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    const f = await fixture(t);
    await f.make();
    f.adapter.diskVersion = 'codex-2';
    t.mock.timers.tick(30_000);
    await f.host.adapterUpdateCheck;
    assert.equal(f.adapter.version, 'codex-2');
    assert.equal(f.adapter.stops, 1);
});

test('shutdown during update detection cannot resurrect the Codex connection', async t => {
    const f = await fixture(t);
    await f.make();
    const probe = deferred();
    f.adapter.probeBarrier = probe.promise;
    f.adapter.diskVersion = 'codex-2';
    const checking = f.host._checkCodexUpdate({ force: true });
    const closing = f.host.close();
    probe.resolve();
    assert.equal(await checking, false);
    await closing;
    assert.equal(f.adapter.starts, 1);
    assert.equal(f.adapter.stops, 1);
    assert.equal(await f.host._checkCodexUpdate({ force: true }), false);
});

test('shutdown during reconnect stops the replacement child and does not resume chats', async t => {
    const f = await fixture(t);
    await f.make();
    const start = deferred();
    f.adapter.startBarrier = start.promise;
    f.adapter.diskVersion = 'codex-2';
    const checking = f.host._checkCodexUpdate({ force: true });
    await Promise.resolve();
    await Promise.resolve();
    const closing = f.host.close();
    start.resolve();
    assert.equal(await checking, false);
    await closing;
    assert.equal(f.adapter.resumes.length, 0);
    assert.equal(f.adapter.threads.size, 0);
});

test('unexpected exit ends active work across profiles, gates concurrent sends and never replays the queue', async t => {
    const f = await fixture(t);
    const a = await f.make(), b = await f.make(1);
    const { session, socket } = f.sessions[0];
    const child = f.host._trackSubagent(a, { id: 'child' });
    const watched = [];
    f.adapter.watchSubagent = async (id, options) => {
        watched.push([id, options.resumeOnly]);
        return { turns: [{ id: 'old-child', status: 'inProgress' }] };
    };
    a.providerThreadId = 'edited';
    for (const thread of [a, b, child]) {
        f.host._onAdapterNotification({ method: 'turn/started',
            params: { threadId: thread.id, turn: { id: 'old-' + thread.id } } });
    }
    const upload = await f.host._uploadAttachment(session, {
        name: 'notes.txt', mimeType: 'text/plain', size: 3, data: 'YWJj'
    });
    const queued = { threadId: a.id, prompt: 'Do not replay', messageId: 'queued', delivery: 'queue',
        attachmentIds: [upload.attachmentId] };
    await f.host.followups.send(session, queued, socket);
    f.host.pendingApprovals.set('approval', { publicId: 'approval', threadId: child.id, upstreamId: 1 });
    f.host.pendingSpaceTools.set('action', { publicId: 'action', threadId: a.id, upstreamId: 2 });
    f.host._scheduleTurnTimeout(a, a.activeTurnId, { turnTimeoutMinutes: 5 });
    const barrier = deferred();
    f.adapter.startBarrier = barrier.promise;
    t.after(() => barrier.resolve());
    f.adapter.emit('error', new Error('Codex app-server exited (1)'));
    const waiting = [f.host._getAdapter(), f.host._getAdapter()];
    barrier.resolve();
    await Promise.all(waiting);
    for (const thread of [a, b, child]) {
        assert.equal(thread.activeTurnId, null);
        assert.ok(thread.events.some(e => e.kind === 'turn-completed' && e.status === 'interrupted'));
    }
    assert.equal(child.agentStatus, 'interrupted');
    assert.equal(f.host.pendingApprovals.size, 0);
    assert.equal(f.host.pendingSpaceTools.size, 0);
    assert.equal(a.turnTimeout, null);
    assert.deepEqual(watched, [[child.id, true]]);
    assert.equal(f.adapter.starts, 2);
    assert.deepEqual(f.adapter.resumes.map(p => p.providerThreadId), ['edited', b.id]);
    assert.equal((await f.host.followups.send(session, queued, socket)).delivery, 'cancelled');
    assert.ok(a.chatHistory.events.some(e => e.text === queued.prompt));
    assert.ok(session.attachments.has(upload.attachmentId));
    assert.equal(f.adapter.turns.length, 0);
    await assert.rejects(f.host._interruptTurn(session, { threadId: a.id, turnId: 'old-' + a.id }), /No active turn/);
    await f.host.followups.send(session, { threadId: a.id, prompt: 'Continue', messageId: 'fresh', delivery: 'steer' }, socket);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.adapter.turns.map(turn => turn.prompt), ['Continue']);
});

test('failed automatic resume isolates the affected conversation until explicit retry', async t => {
    const f = await fixture(t), a = await f.make(), b = await f.make();
    f.adapter.failResume.add(a.id);
    f.adapter.emit('error', new Error('unexpected exit'));
    await f.host._getAdapter();
    assert.equal(a.providerResumePending, true);
    assert.equal(b.providerResumePending, false);
    assert.equal(f.adapter.turns.length, 0);
    await assert.rejects(f.host._startTurn(f.sessions[0].session,
        { threadId: a.id, prompt: 'Do not replace' }, f.sessions[0].socket), /thread not found/);
    assert.equal(f.adapter.turns.length, 0);
    f.adapter.failResume.clear();
    await f.host._startTurn(f.sessions[0].session, { threadId: a.id, prompt: 'Continue' }, f.sessions[0].socket);
    assert.equal(a.providerResumePending, false);
    assert.equal(f.adapter.turns.length, 1);
});

test('real stdio exit rejects in-flight steer and replacement negotiates permissions before resume',
    { skip: process.platform === 'win32', timeout: 10000 }, async t => {
        const adapter = new CodexAppServerAdapter();
        const f = await fixture(t, adapter);
        const binary = path.join(f.dir, 'fake.cjs');
        await fs.writeFile(binary, `#!${process.execPath}
const fs = require('node:fs');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const {id, method} = JSON.parse(line);
    fs.appendFileSync(__filename + '.log', process.pid + ' ' + method + '\\n');
    if (method === 'turn/steer') {
        fs.writeSync(2, 'panicked: SECRET /private/path');
        process.exit(17);
    }
    if (id === undefined) return;
    const result = {
        'permissionProfile/list': { data: [{id:'grid_ai_dev_restricted', allowed:true}] },
        'thread/start': {thread:{id:'persisted'}},
        'turn/start': {turn:{id:'turn-' + process.pid}}
    }[method] || {};
    console.log(JSON.stringify({id, result}));
});`, { mode: 0o700 });
        adapter._resolveBinary = async () => ({ binary, version: 'fixture' });
        adapter.hasRuntimeUpdate = async () => false;
        const warnings = t.mock.method(console, 'warn', () => {});
        const a = await f.make();
        const { session, socket } = f.sessions[0];
        await f.host._startTurn(session, { threadId: a.id, prompt: 'Original' }, socket);
        const old = a.activeTurnId;
        const pid = adapter.child.pid;
        await assert.rejects(adapter.steerTurn({ threadId: a.id, expectedTurnId: old, prompt: 'Lost' }), /exited/);
        assert.equal(a.activeTurnId, null);
        const send = () => f.host._handleMessage(socket, { type: 'message/send', requestId: 'retry',
            payload: { threadId: a.id, prompt: 'Continue', delivery: 'steer', messageId: 'once' } });
        await Promise.all([send(), send()]);
        for (let i = 0; !a.activeTurnId && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
        assert.ok(a.activeTurnId);
        assert.notEqual(pid, adapter.child.pid);
        const calls = (await fs.readFile(binary + '.log', 'utf8')).trim().split('\n')
            .filter(line => line.startsWith(adapter.child.pid + ' ')).map(line => line.split(' ')[1]);
        assert.deepEqual(calls.filter(m => m !== 'account/read'),
            ['initialize', 'initialized', 'permissionProfile/list', 'thread/resume', 'turn/start']);
        const diagnostics = warnings.mock.calls.map(call => call.arguments);
        assert.equal(diagnostics[0][1].code, 17);
        assert.doesNotMatch(JSON.stringify(diagnostics), /SECRET|private\/path/);
    });

test('late turn response cannot resurrect work after exit, even when reconnect fails', async t => {
    const f = await fixture(t), thread = await f.make();
    const started = deferred(), response = deferred();
    f.adapter.startTurn = () => { started.resolve(); return response.promise; };
    const turn = f.host._startTurn(f.sessions[0].session, { threadId: thread.id, prompt: 'Start' });
    await started.promise;
    f.adapter.failStart = true;
    f.adapter.emit('error', new Error('exit'));
    const recovery = assert.rejects(f.host.adapterRestartPromise, /not ready/);
    response.resolve({ turnId: 'stale' });
    await recovery;
    await assert.rejects(turn, /disconnected/);
    assert.equal(thread.turnStarting, false);
    assert.equal(thread.activeTurnId, null);
    assert.equal(f.adapter.starts, 2);
    f.adapter.failStart = false;
    await f.host._getAdapter();
    assert.equal(thread.providerResumePending, false);
    assert.equal(f.adapter.starts, 3);
});

test('Grid protocol termination reports its cause once without leaking stderr or starting a child for stale RPCs', async t => {
    const adapter = new CodexAppServerAdapter();
    const log = t.mock.method(console, 'warn', () => {});
    let kills = 0, exits = 0;
    adapter.child = { pid: 7, kill() { kills++; } };
    adapter.startedAt = Date.now();
    adapter.on('error', () => exits++);
    adapter._onStderr('x'.repeat(300000));
    adapter._onStderr('out of memory: private-prompt');
    adapter._onStdout('malformed\n');
    adapter._onExit(new Error('killed'), null, 'SIGKILL');
    adapter._onExit(new Error('duplicate'));
    assert.equal(kills, 1);
    assert.equal(exits, 1);
    const diagnostic = log.mock.calls[0].arguments[1];
    assert.match(diagnostic.reason, /malformed/);
    assert.equal(diagnostic.signal, 'SIGKILL');
    assert.deepEqual(diagnostic.stderr, ['out of memory']);
    assert.doesNotMatch(JSON.stringify(diagnostic), /private-prompt/);
    const start = t.mock.method(adapter, 'start', () => {});
    await assert.rejects(adapter.interruptTurn('old', 'old-turn'));
    await assert.rejects(adapter.steerTurn({ threadId: 'old', expectedTurnId: 'old-turn', prompt: 'stale' }));
    assert.equal(start.mock.callCount(), 0);
});
