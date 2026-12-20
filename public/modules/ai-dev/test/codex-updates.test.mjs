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

async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-codex-update-'));
    const adapter = new UpdatingAdapter();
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
