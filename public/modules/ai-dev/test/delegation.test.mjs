// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { AgentHost } from '../server/index.js';
import { callGrid, readConnection, serveMcp, TOOLS } from '../mcp/index.mjs';

async function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-delegation-'));
    const host = new AgentHost({ dataDir: root, adapterName: 'mock' });
    const session = {
        id: 'owner-session', ownerPublicKey: `04${'a'.repeat(128)}`, workspaceKey: 'a'.repeat(40),
        sockets: new Set(), threads: new Set(), attachments: new Map(),
        createdAt: Date.now(), lastSeenAt: Date.now()
    };
    host.sessions.set(session.id, session);
    const socket = new EventEmitter();
    socket.readyState = 1;
    socket.sent = [];
    socket.send = (raw) => socket.sent.push(JSON.parse(raw));
    socket.close = () => { socket.readyState = 3; socket.emit('close'); };
    host.attachSocket(socket);
    socket.aiSession = session;
    session.sockets.add(socket);
    t.after(async () => { await host.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const status = await host._setDelegation(socket, { enabled: true });
    return { root, host, session, socket, status, bridge: host.delegations.get(session.id), file: status.connectionFile };
}

function replacementSocket(host, session) {
    const socket = new EventEmitter();
    socket.readyState = 1;
    socket.send = () => {};
    socket.close = () => { socket.readyState = 3; socket.emit('close'); };
    host.attachSocket(socket);
    socket.aiSession = session;
    session.sockets.add(socket);
    return socket;
}

test('a deliberate core reload resumes the same endpoint and grants exactly once', async (t) => {
    const { host, session, socket, bridge, file } = await fixture(t);
    bridge.coreImagesEnabled = true;
    const connection = fs.readFileSync(file, 'utf8');
    const handoff = bridge.prepareReload();
    const pending = bridge.invoke('core_image', { action: 'status' });
    const rejected = assert.rejects(pending, /disconnected/);
    socket.close();
    await rejected;
    assert.equal(bridge.closed, false);
    assert.equal(bridge.publicStatus().enabled, false);
    await assert.rejects(callGrid(file, 'context', {}), /disconnected/);
    const next = replacementSocket(host, session);
    await host._handleMessage(next, { type: 'delegation/reload-resume', payload: { token: handoff.token } });
    assert.equal(bridge.controllerSocket, next);
    assert.equal(bridge.publicStatus().coreImagesEnabled, true);
    assert.equal(fs.readFileSync(file, 'utf8'), connection, 'MCP keeps the same endpoint and credential');
    assert.throws(() => bridge.resumeReload(next, handoff.token), /invalid or expired/);
    next.close();
    assert.equal(bridge.closed, true, 'an ordinary disconnect still revokes');
    assert.equal(fs.existsSync(file), false);
});

test('reload handoffs reject another session, wrong tokens, expiry, and explicit revocation', async (t) => {
    const { host, session, socket, bridge } = await fixture(t);
    const handoff = bridge.prepareReload();
    assert.throws(() => bridge.resumeReload(socket, handoff.token), /invalid or expired/,
        'the old controller must disconnect first');
    socket.close();
    const foreign = replacementSocket(host, { ...session, id: 'foreign', sockets: new Set() });
    assert.throws(() => bridge.resumeReload(foreign, handoff.token), /invalid or expired/);
    const next = replacementSocket(host, session);
    assert.throws(() => bridge.resumeReload(next, '0'.repeat(64)), /invalid or expired/);
    bridge.reloadHandoff.expiresAt = Date.now() - 1;
    assert.throws(() => bridge.resumeReload(next, handoff.token), /invalid or expired/);
    host._revokeDelegation(session);
    assert.throws(() => bridge.resumeReload(next, handoff.token), /invalid or expired/);
});

test('abandoned reload handoffs expire and a resumed connection cannot gain core-image opt-in', async (t) => {
    const { host, session, socket, bridge, file } = await fixture(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const handoff = bridge.prepareReload();
    socket.close();
    const next = replacementSocket(host, session);
    bridge.resumeReload(next, handoff.token);
    assert.equal(bridge.publicStatus().coreImagesEnabled, false);
    bridge.prepareReload();
    next.close();
    t.mock.timers.tick(120_001);
    assert.equal(bridge.closed, true);
    assert.equal(host.delegations.has(session.id), false);
    assert.equal(fs.existsSync(file), false);
});

function mcpClient(t, file, capabilities = { elicitation: {} }) {
    const input = new PassThrough();
    const output = new PassThrough();
    const messages = [];
    const bus = new EventEmitter();
    let buffer = '';
    output.on('data', (chunk) => {
        buffer += chunk.toString();
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
            const message = JSON.parse(buffer.slice(0, index));
            buffer = buffer.slice(index + 1);
            messages.push(message);
            bus.emit('message', message);
        }
    });
    serveMcp(file, input, output);
    const send = (message) => input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const next = async (predicate) => {
        const found = messages.find(predicate);
        if (found) return found;
        return await new Promise((resolve, reject) => {
            const handler = (message) => {
                if (!predicate(message)) return;
                clearTimeout(timer); bus.off('message', handler); resolve(message);
            };
            const timer = setTimeout(() => { bus.off('message', handler); reject(new Error('MCP response timed out')); }, 5000);
            bus.on('message', handler);
        });
    };
    send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities } });
    t.after(() => input.end());
    return { send, next, messages };
}

test('native delegation creates visible sandbox tasks and routes world calls only to the chosen Grid socket', async (t) => {
    const { host, session, socket, file, bridge, status } = await fixture(t);
    assert.equal(bridge.server.address().address, '127.0.0.1');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(JSON.stringify(status), new RegExp(readConnection(file).token));
    const observer = { readyState: 1, aiSession: session, sent: [], send(raw) { this.sent.push(JSON.parse(raw)); }, close() {} };
    session.sockets.add(observer);
    const args = { prompt: '[grid-observe] Describe the current space', requestId: 'observe-1' };
    const [task, retry] = await Promise.all([callGrid(file, 'delegate', args), callGrid(file, 'delegate', args)]);
    assert.deepEqual(task, retry);
    assert.equal(session.threads.size, 1);
    const thread = host.threads.get(task.taskId);
    assert.equal(thread.mode, 'module');
    assert.equal(thread.controllerSocket, socket);
    assert.equal(thread.delegated, true);
    assert.equal(host._serializeThread(thread).delegated, true);
    const request = socket.sent.find((message) => message.type === 'space/tool/request');
    assert.equal(request.payload.tool, 'grid_observe_space');
    assert.ok(socket.sent.some((message) => message.type === 'delegation/task'));
    assert.ok(!observer.sent.some((message) => message.type === 'space/tool/request'));
    const progress = await callGrid(file, 'read', { taskId: task.taskId });
    assert.equal(progress.status, 'running');
    const waiting = callGrid(file, 'read', { taskId: task.taskId, afterSequence: progress.nextSequence, waitMs: 5000 });
    await host._respondSpaceTool(session, socket, { requestId: request.payload.requestId, success: true, result: { total: 3 }, summary: 'Observed three objects' });
    const result = await waiting;
    assert.equal(result.status, 'completed');
    assert.ok(result.events.some((event) => event.text?.includes('observed')));
    assert.equal((await callGrid(file, 'status')).tasks.length, 1);
    await assert.rejects(callGrid(file, 'delegate', { ...args, prompt: 'different' }), /already used/);
    const follow = await callGrid(file, 'follow_up', { taskId: task.taskId, prompt: 'Thanks', requestId: 'follow-1' });
    assert.equal(follow.taskId, task.taskId);
    assert.equal(session.threads.size, 1);
});

test('delegation cannot access personal conversations, repo mode, approval bypasses, or foreign tasks', async (t) => {
    const { host, session, socket, file } = await fixture(t);
    const personal = await host._startThread(session, {}, socket);
    await assert.rejects(callGrid(file, 'read', { taskId: personal.threadId }), /not a delegated/);
    await assert.rejects(callGrid(file, 'read', { taskId: 'foreign' }), /thread/i);
    await assert.rejects(callGrid(file, 'auth/logout'), /unsupported/i);
    await assert.rejects(callGrid(file, 'approval/respond', { decision: 'accept' }), /unsupported/i);
    const task = await callGrid(file, 'delegate', { prompt: 'hello', requestId: 'module-only', mode: 'repo' });
    assert.equal(host.threads.get(task.taskId).mode, 'module');
    assert.ok(!TOOLS.some((tool) => /approv|respond/.test(tool.name)));
});

test('native endpoint rejects browser origins and bad credentials and revokes on disconnect', async (t) => {
    const { socket, file, bridge } = await fixture(t);
    const connection = readConnection(file);
    const request = async (headers) => await new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: connection.port, path: '/delegate', method: 'POST', headers }, (res) => {
            res.resume(); res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject); req.end(JSON.stringify({ method: 'status' }));
    });
    assert.equal(await request({ authorization: 'Bearer wrong' }), 403);
    assert.equal(await request({ authorization: `Bearer ${connection.token}`, origin: 'http://localhost' }), 403);
    socket.close();
    assert.equal(bridge.closed, true);
    assert.equal(fs.existsSync(file), false);
    await assert.rejects(callGrid(file, 'status'), /not connected/);
});

test('Codex native approval settles the same request and resolves the Grid card', async (t) => {
    const { host, session, socket, file } = await fixture(t);
    const task = await callGrid(file, 'delegate', { prompt: '[approve-command]', requestId: 'approval' });
    const client = mcpClient(t, file);
    client.send({ id: 1, method: 'tools/call', params: { name: 'grid_dev_read', arguments: { taskId: task.taskId } } });
    const form = await client.next((message) => message.method === 'elicitation/create');
    assert.match(form.params.message, /node/);
    assert.match(form.params.message, /module.js/);
    assert.ok(form.params.requestedSchema.properties.decision.enum.includes('accept'));
    const pending = [...host.pendingApprovals.values()][0];
    client.send({ id: form.id, result: { action: 'accept', content: { decision: 'accept' } } });
    const response = await client.next((message) => message.id === 1);
    assert.equal(response.result.isError, undefined);
    const result = JSON.parse(response.result.content[0].text);
    assert.equal(result.status, 'completed');
    assert.equal(host.pendingApprovals.size, 0);
    assert.ok(socket.sent.some((message) => message.payload?.kind === 'approval-resolved' && message.payload.decision === 'accept'));
    await assert.rejects(host._respondApproval(session, { requestId: pending.publicId, decision: 'decline' }), /no longer available/);
});

test('answering in Grid cancels Codex elicitation and a late second answer cannot override it', async (t) => {
    const { host, session, file } = await fixture(t);
    const task = await callGrid(file, 'delegate', { prompt: '[approve-command]', requestId: 'grid-first' });
    const client = mcpClient(t, file);
    client.send({ id: 2, method: 'tools/call', params: { name: 'grid_dev_read', arguments: { taskId: task.taskId } } });
    const form = await client.next((message) => message.method === 'elicitation/create');
    const pending = [...host.pendingApprovals.values()][0];
    await host._respondApproval(session, { requestId: pending.publicId, decision: 'decline' });
    const cancelled = await client.next((message) => message.method === 'notifications/cancelled');
    assert.equal(cancelled.params.requestId, form.id);
    assert.equal((await client.next((message) => message.id === 2)).result.isError, undefined);
    client.send({ id: form.id, result: { action: 'accept', content: { decision: 'accept' } } });
    const duplicate = await callGrid(file, 'approval_respond', { taskId: task.taskId, requestId: pending.publicId, decision: 'accept' });
    assert.equal(duplicate.alreadyResolved, true);
    const events = host.threads.get(task.taskId).events.filter((event) => event.kind === 'approval-resolved');
    assert.equal(events.length, 1);
    assert.equal(events[0].decision, 'decline');
});

test('cancelled native forms leave approval available in Grid and non-elicitation clients keep the fallback', async (t) => {
    const { host, file } = await fixture(t);
    const task = await callGrid(file, 'delegate', { prompt: '[approve-command]', requestId: 'later' });
    const client = mcpClient(t, file);
    client.send({ id: 3, method: 'tools/call', params: { name: 'grid_dev_read', arguments: { taskId: task.taskId } } });
    const form = await client.next((message) => message.method === 'elicitation/create');
    client.send({ id: form.id, result: { action: 'cancel' } });
    const result = JSON.parse((await client.next((message) => message.id === 3)).result.content[0].text);
    assert.equal(result.status, 'waiting_for_user');
    assert.equal(host.pendingApprovals.size, 1);
    const fallback = mcpClient(t, file, {});
    fallback.send({ id: 4, method: 'tools/call', params: { name: 'grid_dev_read', arguments: { taskId: task.taskId } } });
    const unsupported = JSON.parse((await fallback.next((message) => message.id === 4)).result.content[0].text);
    assert.equal(unsupported.needsUserAction, true);
    assert.equal(unsupported.approvalClientAvailable, false);
    assert.equal(unsupported.approvals, undefined);
});

test('incoming MCP cancellation names the read request, not the outgoing approval form', async (t) => {
    const { host, file, bridge } = await fixture(t);
    const task = await callGrid(file, 'delegate', { prompt: '[approve-command]', requestId: 'cancel-read' });
    const client = mcpClient(t, file);
    client.send({ id: 'read', method: 'tools/call', params: { name: 'grid_dev_read', arguments: { taskId: task.taskId } } });
    const form = await client.next(message => message.method === 'elicitation/create');
    client.send({ method: 'notifications/cancelled', params: { requestId: form.id } });
    client.send({ id: 'barrier', method: 'ping' });
    await client.next(message => message.id === 'barrier');
    assert.ok(!client.messages.some(message => message.method === 'notifications/cancelled'));
    client.send({ method: 'notifications/cancelled', params: { requestId: 'read' } });
    const cancelled = await client.next(message => message.method === 'notifications/cancelled');
    assert.equal(cancelled.params.requestId, form.id);
    assert.equal((await client.next(message => message.id === 'read')).result.isError, true);
    assert.equal(host.pendingApprovals.size, 1, 'cancelling a read never answers the Grid approval');
    client.send({ id: form.id, result: { action: 'accept', content: { decision: 'accept' } } });
    client.send({ id: 'after', method: 'ping' });
    await client.next(message => message.id === 'after');
    assert.equal(host.pendingApprovals.size, 1, 'late form answers cannot revive a cancelled read');
    // The watcher HTTP socket also closes rather than retaining a long-poll waiter.
    const deadline = Date.now() + 5000;
    while (bridge.listenerCount('progress')) {
        assert.ok(Date.now() < deadline);
        await new Promise(resolve => setTimeout(resolve, 5));
    }
});

test('revocation cancels native approval forms and blocks queued world actions', async (t) => {
    const { host, session, socket, file, bridge } = await fixture(t);
    const task = await callGrid(file, 'delegate', { prompt: '[approve-command]', requestId: 'revoke' });
    const client = mcpClient(t, file);
    client.send({ id: 5, method: 'tools/call', params: { name: 'grid_dev_read', arguments: { taskId: task.taskId } } });
    await client.next((message) => message.method === 'elicitation/create');
    await host._setDelegation(socket, { enabled: false });
    assert.equal(bridge.closed, true);
    await client.next((message) => message.method === 'notifications/cancelled');
    assert.equal((await client.next((message) => message.id === 5)).result.isError, true);
    assert.equal(host.pendingApprovals.size, 0);
    const sentBefore = socket.sent.filter((message) => message.type === 'space/tool/request').length;
    host._queueSpaceToolRequest({ id: 'late-world-action', params: {
        threadId: task.taskId, tool: 'grid_observe_space', arguments: {}
    } });
    assert.equal(socket.sent.filter((message) => message.type === 'space/tool/request').length, sentBefore);
    assert.equal(host.delegations.has(session.id), false);
});

test('dismissing an approval watcher releases its wait without resolving the approval', async (t) => {
    const { host, file, bridge } = await fixture(t);
    const task = await callGrid(file, 'delegate', { prompt: '[approve-command]', requestId: 'dismiss-watcher' });
    const requestId = [...host.pendingApprovals.keys()][0];
    const controller = new AbortController();
    const waiting = bridge.invoke('approval_wait', { taskId: task.taskId, requestId }, controller.signal);
    assert.equal(bridge.listenerCount('progress'), 1);
    controller.abort();
    assert.deepEqual(await waiting, { pending: true });
    assert.equal(bridge.listenerCount('progress'), 0);
    assert.equal(host.pendingApprovals.size, 1);
});

test('ordinary clarification questions can also be answered through Codex elicitation', async (t) => {
    const { host, file } = await fixture(t);
    const task = await callGrid(file, 'delegate', { prompt: '[ask-user]', requestId: 'question' });
    const client = mcpClient(t, file);
    client.send({ id: 6, method: 'tools/call', params: { name: 'grid_dev_read', arguments: { taskId: task.taskId } } });
    const form = await client.next((message) => message.method === 'elicitation/create');
    assert.deepEqual(form.params.requestedSchema.properties.answer0.enum, ['Safe', 'Fast']);
    client.send({ id: form.id, result: { action: 'accept', content: { answer0: 'Safe' } } });
    const result = JSON.parse((await client.next((message) => message.id === 6)).result.content[0].text);
    assert.equal(result.status, 'completed');
    assert.equal(host.pendingApprovals.size, 0);
    assert.doesNotMatch(JSON.stringify(result), /Mock answer:/, 'raw command output stays inside Grid');
});

test('MCP client configuration launches the standalone companion without Codex registration', { timeout: 5000 }, async (t) => {
    const { file, status } = await fixture(t);
    const config = JSON.parse(JSON.stringify(status.mcpConfig)).mcpServers['grid-dev'];
    assert.equal(config.command, 'node');
    const child = spawn(process.execPath, config.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => child.kill());
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
        stdout += chunk;
        // EOF now cancels in-flight HTTP work; keep stdin open until the call replies.
        if (stdout.split('\n').slice(0, -1).some(line => JSON.parse(line).id === 3)) child.stdin.end();
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exit = new Promise((resolve) => child.on('exit', resolve));
    child.stdin.write([
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'grid_dev_status', arguments: {} } }
    ].map((value) => JSON.stringify(value)).join('\n') + '\n');
    assert.equal(await exit, 0);
    assert.equal(stderr, '');
    const replies = stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(replies.find((reply) => reply.id === 2).result.tools.length, TOOLS.length);
    assert.equal(JSON.parse(replies.find((reply) => reply.id === 3).result.content[0].text).connected, true);
    assert.doesNotMatch(stdout, new RegExp(readConnection(file).token));
});

test('direct inspections use only the granting socket, need no agent task, and return MCP images', async (t) => {
    const { host, session, socket, file, bridge } = await fixture(t);
    const originalSend = socket.send;
    socket.send = (raw) => {
        originalSend(raw);
        const message = JSON.parse(raw);
        if (message.type !== 'inspection/request') return;
        const payload = message.payload;
        assert.throws(() => bridge.respondInspection({}, { ...payload, success: true, result: {} }), /no longer/);
        assert.throws(() => bridge.respondInspection(socket, { ...payload, connectionId: 'stale', success: true, result: {} }), /no longer/);
        const result = payload.method === 'screenshot'
            ? { data: Buffer.from([255, 216, 255, 217]).toString('base64'), mimeType: 'image/jpeg', scope: '3d-scene-only' }
            : { observed: payload.method };
        void host._handleMessage(socket, { type: 'inspection/respond', requestId: 'reply', payload: { ...payload, result, success: true } });
    };
    assert.deepEqual(await callGrid(file, 'context'), { observed: 'context' });
    assert.deepEqual(await callGrid(file, 'diagnostics'), { observed: 'diagnostics' });
    assert.equal(session.threads.size, 0);
    const client = mcpClient(t, file);
    client.send({ id: 9, method: 'tools/call', params: { name: 'grid_dev_screenshot', arguments: {} } });
    const response = await client.next((message) => message.id === 9);
    assert.equal(response.result.content[1].type, 'image');
    assert.equal(response.result.content[1].mimeType, 'image/jpeg');
    assert.equal(JSON.parse(response.result.content[0].text).data, undefined);
    assert.equal(bridge.inspections.size, 0);
});

test('pending inspections stop on abort and revocation; invalid or oversized results fail closed', async (t) => {
    const { bridge, socket } = await fixture(t);
    const cancelled = new AbortController();
    const waiting = bridge.invoke('context', {}, cancelled.signal);
    cancelled.abort();
    await assert.rejects(waiting, /cancelled/);
    assert.equal(bridge.inspections.size, 0);
    for (const [method, result] of [['screenshot', { mimeType: 'text/plain', data: 'secret' }],
        ['context', { text: 'x'.repeat(128 * 1024) }]]) {
        const pending = bridge.invoke(method, {});
        const request = socket.sent.at(-1).payload;
        bridge.respondInspection(socket, { ...request, success: true, result });
        await assert.rejects(pending, /Invalid|limit/);
    }
    const pending = bridge.invoke('diagnostics', {});
    bridge.close();
    await assert.rejects(pending, /disconnected/);
    assert.equal(bridge.inspections.size, 0);
});

test('setup commands quote paths for the explicitly advertised shell', async () => {
    const { DelegationBridge } = await import('../server/DelegationBridge.js');
    const bridge = Object.create(DelegationBridge.prototype);
    Object.assign(bridge, { closed: false, mcpFile: "C:\\Users\\O'Brien $name\\grid-dev.mjs", file: "C:\\Users\\O'Brien $name\\connection.json" });
    const windows = bridge.publicStatus('win32');
    assert.equal(windows.setupShell, 'PowerShell');
    assert.ok(windows.setupCommand.includes("'C:\\Users\\O''Brien $name\\grid-dev.mjs'"));
    assert.ok(windows.setupCommand.includes("'C:\\Users\\O''Brien $name\\connection.json'"));
    assert.equal(windows.setupCommand, `codex mcp add grid-dev -- ${windows.mcpCommand}`);
    assert.deepEqual(windows.mcpConfig.mcpServers['grid-dev'], {
        command: 'node', args: [bridge.mcpFile, '--connection-file', bridge.file]
    });
    assert.equal(bridge.publicStatus('darwin').setupShell, 'a POSIX shell');
    assert.ok(bridge.publicStatus('darwin').setupCommand.includes("O'\\''Brien"));
    assert.equal(bridge.publicStatus('darwin').setupCommand,
        `codex mcp add grid-dev -- ${bridge.publicStatus('darwin').mcpCommand}`);
    bridge.closed = true;
    assert.equal(bridge.publicStatus().mcpConfig, null);
    assert.equal(bridge.publicStatus().mcpCommand, null);
});

test('core image tools require owner opt-in, bound local files, and revoke pending work', async (t) => {
    const { host, socket, bridge, file, root, session } = await fixture(t);
    assert.equal(bridge.publicStatus().coreImagesEnabled, false);
    await assert.rejects(callGrid(file, 'core_image', { action: 'status' }), /Enable core image testing/);
    const other = { aiSession: session, readyState: 1 };
    await assert.rejects(host._handleMessage(other, { type: 'delegation/core-images', payload: { enabled: true } }), /this window/);
    await host._handleMessage(socket, { type: 'delegation/core-images', payload: { enabled: true } });
    assert.equal(bridge.publicStatus().coreImagesEnabled, true);
    await assert.rejects(callGrid(file, 'core_image', { action: 'developer-mode' }), /Invalid/);
    await assert.rejects(callGrid(file, 'core_image', { action: 'install', path: 'relative.gridcore' }), /absolute/);
    await assert.rejects(callGrid(file, 'core_image', { action: 'activate', imageId: 'bad' }), /valid core image ID/);
    const oversized = path.join(root, 'oversized.gridcore');
    fs.writeFileSync(oversized, '');
    fs.truncateSync(oversized, 70 * 1024 * 1024 + 1);
    await assert.rejects(callGrid(file, 'core_image', { action: 'install', path: oversized }), /limit/);
    const artifact = { manifest: { format: 'grid-core-image' }, files: {} };
    const imagePath = path.join(root, 'local.gridcore');
    fs.writeFileSync(imagePath, JSON.stringify(artifact));
    const pending = bridge.invoke('core_image', { action: 'install', path: imagePath });
    const request = socket.sent.findLast(message => message.type === 'inspection/request').payload;
    assert.deepEqual(request.arguments, { action: 'install', artifact });
    bridge.respondInspection(socket, { requestId: request.requestId, connectionId: bridge.connectionId, success: true, result: { installed: true } });
    assert.deepEqual(await pending, { installed: true });
    const cancelled = bridge.invoke('core_image', { action: 'status' });
    const rejected = assert.rejects(cancelled, /disabled/);
    await host._handleMessage(socket, { type: 'delegation/core-images', payload: { enabled: false } });
    await rejected;
    assert.equal(bridge.inspections.size, 0);
    assert.equal(bridge.publicStatus().coreImagesEnabled, false);
    assert.ok(TOOLS.some(tool => tool.name === 'grid_dev_core_image'));
});
