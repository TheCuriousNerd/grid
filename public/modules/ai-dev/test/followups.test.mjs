// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentHost } from '../server/index.js';
import { CodexAppServerAdapter } from '../server/CodexAppServerAdapter.js';
import aiDev, { conversationExport, messageDeliveries, projectTranscriptEvents } from '../index.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-followups-'));
    const host = new AgentHost({ dataDir: dir });
    host._scheduleThreadStatePersist = () => {};
    const socket = { readyState: 1, send() {}, close() {} };
    const session = { id: 'owner', ownerPublicKey: '04' + 'a'.repeat(128), sockets: new Set([socket]),
        threads: new Set(['a', 'b']), attachments: new Map() };
    socket.aiSession = session;
    host.sessions.set(session.id, session);
    for (const id of session.threads) host.threads.set(id, { id, sessionId: session.id, cwd: dir, mode: 'module',
        controllerSocket: socket, activeTurnId: 'original', completedTurnIds: new Set(),
        events: [], eventBytes: 0, spaceToolCallsByTurn: new Map([['original', 7]]) });
    const calls = [], stops = [], steers = [];
    const adapter = { startTurn: async args => { calls.push(args); return { turnId: `next-${calls.length}` }; },
        steerTurn: async args => { steers.push(args); return { turnId: args.expectedTurnId }; },
        interruptTurn: async (...args) => { stops.push(args); return { interrupted: true }; } };
    host._getAdapter = async () => adapter;
    const send = (id, delivery = 'queue', extra = {}) => host.followups.send(session,
        { threadId: 'a', messageId: id, prompt: id, delivery, ...extra }, socket);
    const complete = (turnId, status = 'completed') => host._onAdapterNotification({ method: 'turn/completed',
        params: { threadId: 'a', turn: { id: turnId, status } } });
    t.after(async () => { await host.close(); await fs.rm(dir, { recursive: true, force: true }); });
    return { host, session, socket, adapter, thread: host.threads.get('a'), calls, steers, stops, send, complete, dir };
}

test('queued follow-ups run FIFO once, after completion, with current thread settings', async t => {
    const f = await fixture(t);
    await f.send('first'); await f.send('second'); await f.send('first');
    assert.equal(f.calls.length, 0);
    f.thread.model = 'new-model'; f.thread.effort = 'high'; f.thread.serviceTier = 'priority';
    f.complete('original'); await settle();
    assert.deepEqual(f.calls.map(c => c.prompt), ['first']);
    assert.equal(f.calls[0].serviceTier, 'priority');
    assert.equal(f.calls[0].model, 'new-model');
    f.complete('next-1'); await settle();
    assert.deepEqual(f.calls.map(c => c.prompt), ['first', 'second']);
    assert.equal(f.thread.events.filter(e => e.kind === 'user-message').length, 2);
    assert.deepEqual([...messageDeliveries(f.thread.events).values()].map(e => e.delivery), ['sent', 'sent']);
});

test('steering targets the existing turn without resetting budgets or overriding settings', async t => {
    const f = await fixture(t);
    await f.send('color', 'steer', { prompt: 'change color', cwd: '/foreign', model: 'foreign' }); await settle();
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.steers[0], { threadId: 'a', expectedTurnId: 'original', prompt: 'change color', attachments: [] });
    assert.equal(f.thread.activeTurnId, 'original');
    assert.equal(f.thread.spaceToolCallsByTurn.get('original'), 7);
    const adapter = new CodexAppServerAdapter();
    let request;
    adapter.request = async (...args) => { request = args; return {}; };
    await adapter.steerTurn({ threadId: 'a', expectedTurnId: 'original', prompt: 'steer',
        attachments: [{ path: '/private/fixture.png', mimeType: 'image/png' }] });
    assert.equal(request[0], 'turn/steer');
    assert.deepEqual(Object.keys(request[1]).sort(), ['expectedTurnId', 'input', 'threadId']);
    assert.equal(request[1].input[1].type, 'localImage');
});

test('queue ownership, limits, receipt identity, and removing pending messages are enforced', async t => {
    const f = await fixture(t);
    await assert.rejects(f.host.followups.send({ id: 'foreign', sockets: new Set([f.socket]) },
        { threadId: 'a' }, f.socket), /not found/);
    const other = { readyState: 1 }; f.session.sockets.add(other);
    await assert.rejects(f.host.followups.send(f.session,
        { threadId: 'a', messageId: 'foreign', prompt: 'x', delivery: 'steer' }, other), /controlling/);
    await f.send('same');
    await assert.rejects(f.send('same', 'queue', { prompt: 'different' }), /already used/);
    for (let i = 1; i < 8; i++) await f.send(`q${i}`);
    await assert.rejects(f.send('overflow'), /At most 8/);
    assert.equal(f.host.followups.remove(f.session, { threadId: 'a', messageId: 'q3' }, f.socket).cancelled, true);
    assert.equal(messageDeliveries(f.thread.events).get('q3').delivery, 'cancelled');
    f.complete('original'); await settle();
    assert.equal(f.calls[0].prompt, 'same');
    assert.equal(f.host.threads.get('b').events.length, 0);
});

test('stop and failed turns cancel queued work rather than automatically restarting it', async t => {
    const f = await fixture(t);
    f.host._appendEvent(f.thread, { kind: 'user-input-requested', requestId: 'question', questions: [] });
    f.host.pendingApprovals.set('question', { publicId: 'question', upstreamId: 'upstream', method: 'item/tool/requestUserInput', threadId: 'a' });
    await f.send('queued');
    await f.host._interruptTurn(f.session, { threadId: 'a' });
    f.complete('original', 'interrupted'); await settle();
    assert.equal(f.calls.length, 0);
    assert.equal(messageDeliveries(f.thread.events).get('queued').delivery, 'cancelled');
    assert.equal(projectTranscriptEvents(f.thread.events).some(e => e.type === 'question'), false);
    f.thread.activeTurnId = 'failing'; await f.send('after-failure');
    f.complete('failing', 'failed'); await settle();
    assert.equal(f.calls.length, 0);
    assert.equal(messageDeliveries(f.thread.events).get('after-failure').delivery, 'cancelled');
});

test('stop during a starting turn interrupts the eventual provider turn and drains nothing else', async t => {
    const f = await fixture(t);
    f.thread.activeTurnId = null;
    let finish;
    f.adapter.startTurn = () => new Promise(resolve => { finish = resolve; });
    await f.send('starting'); await settle();
    await f.send('later');
    await f.host._interruptTurn(f.session, { threadId: 'a' });
    finish({ turnId: 'late-provider-turn' }); await settle();
    assert.deepEqual(f.stops, [['a', 'late-provider-turn']]);
    assert.ok([...messageDeliveries(f.thread.events).values()].every(e => e.delivery === 'cancelled'));
});

test('a revoked window cannot start queued work after asynchronous adapter preparation', async t => {
    const f = await fixture(t);
    f.thread.activeTurnId = null;
    let finish;
    f.host._getAdapter = () => new Promise(resolve => { finish = resolve; });
    await f.send('pending');
    f.socket.readyState = 3;
    f.host.followups.cancel(f.thread, 'Disconnected');
    finish(f.adapter); await settle();
    assert.equal(f.calls.length, 0);
    assert.equal(messageDeliveries(f.thread.events).get('pending').delivery, 'cancelled');
});

test('a steering failure is visible and never retried as a fresh turn', async t => {
    const f = await fixture(t);
    f.adapter.steerTurn = async () => { throw new Error('Active turn changed'); };
    await f.send('steer-race', 'steer'); await settle();
    assert.equal(f.calls.length, 0);
    assert.equal(messageDeliveries(f.thread.events).get('steer-race').delivery, 'failed');
    assert.equal(projectTranscriptEvents(f.thread.events).find(e => e.role === 'user').deliveryReason, 'Active turn changed');
    const exported = JSON.parse(conversationExport({ events: f.thread.events }, 'json').text);
    assert.equal(exported.transcript.find(e => e.role === 'user').delivery, 'failed');
    assert.match(conversationExport({ events: f.thread.events }).text, /Delivery: failed/);
});

test('completion notifications before the start response still drain later queued messages', async t => {
    const f = await fixture(t);
    f.thread.activeTurnId = null;
    let finish;
    f.adapter.startTurn = async args => {
        f.calls.push(args);
        if (f.calls.length === 1) return await new Promise(resolve => { finish = resolve; });
        return { turnId: 'second-turn' };
    };
    await f.send('first'); await settle(); await f.send('second');
    f.complete('early-complete');
    finish({ turnId: 'early-complete' }); await settle();
    assert.deepEqual(f.calls.map(c => c.prompt), ['first', 'second']);
    assert.equal(f.thread.activeTurnId, 'second-turn');
});

test('attachments are reserved privately and revalidated when a queued message starts', async t => {
    const f = await fixture(t);
    const uploaded = await f.host._uploadAttachment(f.session, { name: 'reference.txt', mimeType: 'text/plain', size: 3, data: 'YWJj' });
    await f.send('with-file', 'queue', { attachmentIds: [uploaded.attachmentId] });
    await assert.rejects(f.send('reuse', 'queue', { attachmentIds: [uploaded.attachmentId] }), /already queued/);
    assert.equal(JSON.stringify(f.thread.events).includes(f.dir), false, 'private host paths never enter events');
    f.complete('original'); await settle();
    assert.equal(f.calls[0].attachments[0].name, 'reference.txt');
    assert.equal(f.session.attachments.has(uploaded.attachmentId), false);
    const changed = await f.host._uploadAttachment(f.session, { name: 'changed.txt', mimeType: 'text/plain', size: 3, data: 'YWJj' });
    await f.send('changed-file', 'queue', { attachmentIds: [changed.attachmentId] });
    await fs.appendFile(f.session.attachments.get(changed.attachmentId).path, 'tampered');
    f.complete('next-1'); await settle();
    assert.equal(f.calls.length, 1);
    assert.equal(messageDeliveries(f.thread.events).get('changed-file').delivery, 'failed');
});

test('host restart preserves pending message text but cancels automatic delivery', async t => {
    const f = await fixture(t);
    await f.send('survive-restart');
    f.host._persistThreadStateNow();
    const restored = new AgentHost({ dataDir: f.dir });
    try {
        restored._getAdapter = async () => ({ resumeThread: async args => ({ threadId: args.threadId }) });
        const session = { id: 'restored', ownerPublicKey: f.session.ownerPublicKey, threads: new Set(), sockets: new Set() };
        restored.sessions.set(session.id, session);
        await restored._restoreSessionThreads(session);
        const thread = restored.threads.get('a');
        const message = messageDeliveries(thread.chatHistory.events).get('survive-restart');
        assert.equal(message.text, 'survive-restart');
        assert.equal(message.delivery, 'cancelled');
        assert.equal(thread.followupQueue, undefined);
    } finally { await restored.close(); }
});

test('steering while the provider turn is starting waits for its exact ID', async t => {
    const f = await fixture(t);
    f.thread.activeTurnId = null; f.thread.turnStarting = true;
    await f.send('early-steer', 'steer'); await settle();
    assert.equal(f.steers.length, 0);
    f.thread.activeTurnId = 'just-started'; f.thread.turnStarting = false;
    f.host.followups.drain(f.thread); await settle();
    assert.equal(f.steers[0].expectedTurnId, 'just-started');
});

test('composer sends while busy, guards double-submit and preserves text edited before acknowledgement', async () => {
    const errors = [], requests = [];
    let finish;
    const instance = Object.assign({}, aiDev, { busy: true, supportsFollowups: true,
        threads: new Map([['a', { threadId: 'a', mode: 'module', activeTurnId: 'running' }]]),
        currentThreadId: 'a', _renderAll() {}, _syncThreadBusy() {}, _notify: e => errors.push(e),
        _request: async (method, payload) => { requests.push([method, payload]); return await new Promise(resolve => { finish = resolve; }); } });
    const view = { prompt: { value: 'change color', style: {} }, attachments: [], mode: { value: 'module' },
        deliveryMode: { value: 'steer' }, model: { value: 'model' }, effort: { value: 'high' } };
    const pending = instance._sendPrompt(view);
    await instance._sendPrompt(view);
    assert.equal(requests.length, 1);
    assert.equal(requests[0][0], 'message/send');
    assert.equal(requests[0][1].delivery, 'steer');
    instance.currentThreadId = 'b'; view.prompt.value = 'new draft';
    finish({ delivery: 'queued' }); await pending;
    assert.equal(view.prompt.value, 'new draft');
    assert.equal(requests[0][1].threadId, 'a');
    assert.deepEqual(errors, []);
});

test('an uncertain composer acknowledgement preserves the draft and reuses its receipt on retry', async () => {
    const requests = [], errors = [];
    const instance = Object.assign({}, aiDev, { busy: true, supportsFollowups: true,
        threads: new Map([['a', { threadId: 'a', mode: 'module' }]]), currentThreadId: 'a',
        _renderAll() {}, _syncThreadBusy() {}, _notify: e => errors.push(e),
        _request: async (_method, payload) => {
            requests.push(payload);
            if (requests.length === 1) throw new Error('Acknowledgement timed out');
            return { delivery: 'sent' };
        } });
    const view = { prompt: { value: 'steer me', style: {} }, attachments: [], mode: { value: 'module' },
        model: { value: '' }, effort: { value: '' }, deliveryMode: { value: 'steer' } };
    await instance._sendPrompt(view);
    assert.equal(view.prompt.value, 'steer me');
    await instance._sendPrompt(view);
    assert.equal(requests[0].messageId, requests[1].messageId);
    assert.equal(view.prompt.value, '');
    assert.deepEqual(errors, ['Acknowledgement timed out']);
});

test('provider disconnect clears stale UI work and aborts pending actions through status recovery', async () => {
    const thread = { threadId: 'a', activeTurnId: 'dead', turnStarting: true, pendingInputs: new Map([['q', {}]]) };
    const ui = Object.assign({}, aiDev, { threads: new Map([['a', thread]]), busy: true,
        providerActions: new AbortController(), _renderAll() {}, _ownedEmbodiment: () => null });
    await ui._onSocketMessage(JSON.stringify({ type: 'agent/error', payload: { disconnected: true, message: 'Reconnecting' } }));
    assert.equal(ui.providerActions.signal.aborted, true);
    assert.equal(ui.status.unavailable, true);
    await ui._onSocketMessage(JSON.stringify({ type: 'status/updated', payload: { authenticated: true } }));
    ui._syncThreadBusy();
    assert.equal(ui.busy, false);
    assert.equal(thread.activeTurnId, null);
    assert.equal(thread.pendingInputs.size, 0);
    assert.equal(ui.status.message, 'Connected');
});
