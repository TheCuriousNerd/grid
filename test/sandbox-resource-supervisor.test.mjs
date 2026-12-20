// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { registerSandboxProcessIpc, SANDBOX_PROCESS_IPC, SANDBOX_PROCESS_LIMITS } from '../electron/sandbox-process.js';

function fixture({ runnerPids = [301, 302, 303], metricsPresent = true } = {}) {
    const handlers = new Map();
    const ipcMain = new EventEmitter();
    ipcMain.handle = (name, handler) => handlers.set(name, handler);
    ipcMain.removeHandler = name => handlers.delete(name);
    let time = 10_000;
    let tick = null;
    let nextPid = 0;
    const windows = [];
    const partitions = [];
    const metrics = new Map();
    function makeContents(pid) {
        const contents = new EventEmitter();
        contents.mainFrame = { frames: [], osProcessId: pid };
        contents.messages = [];
        contents.dead = false;
        contents.getOSProcessId = () => pid;
        contents.isDestroyed = () => contents.dead;
        contents.send = (name, payload) => contents.messages.push({ name, payload });
        contents.setWindowOpenHandler = handler => { contents.windowOpenHandler = handler; };
        return contents;
    }
    function makeOwner(pid) {
        const webContents = makeContents(pid);
        const owner = { webContents, dead: false, isDestroyed() { return this.dead; } };
        return { owner, event: { sender: webContents, senderFrame: webContents.mainFrame } };
    }
    const a = makeOwner(101);
    const b = makeOwner(102);
    class FakeBrowserWindow extends EventEmitter {
        constructor(options) {
            super();
            this.options = options;
            this.dead = false;
            this.pid = runnerPids[nextPid++] ?? 400 + nextPid;
            this.webContents = makeContents(this.pid);
            windows.push(this);
            metrics.set(this.pid, { pid: this.pid, type: 'Tab', sandboxed: true, creationTime: this.pid * 100,
                memory: { workingSetSize: 100_000 }, cpu: { percentCPUUsage: 0, cumulativeCPUUsage: 0 } });
        }
        async loadURL(url) { this.url = url; }
        isDestroyed() { return this.dead; }
        destroy() {
            if (this.dead) return;
            this.dead = true;
            this.webContents.dead = true;
            this.emit('closed');
        }
    }
    const session = { fromPartition(partition) {
        const item = {
            partition, webRequest: { onBeforeRequest(handler) { item.beforeRequest = handler; } },
            setPermissionRequestHandler(handler) { item.permissionRequest = handler; },
            setPermissionCheckHandler(handler) { item.permissionCheck = handler; },
            setDevicePermissionHandler(handler) { item.devicePermission = handler; },
            clearStorageData: async () => {}, clearCache: async () => {}
        };
        partitions.push(item);
        return item;
    } };
    const app = { getAppMetrics: () => metricsPresent ? [...metrics.values()] : [] };
    const supervisor = registerSandboxProcessIpc({
        ipcMain, BrowserWindowClass: FakeBrowserWindow, session, app,
        webContentsModule: { getAllWebContents: () => [a.owner.webContents, b.owner.webContents, ...windows.map(win => win.webContents)] },
        auth: event => event?.sender === a.owner.webContents ? a.owner : event?.sender === b.owner.webContents ? b.owner : null,
        now: () => time,
        setIntervalFn: handler => { tick = handler; return { unref() {} }; },
        clearIntervalFn: () => { tick = null; },
        setTimeoutFn: handler => { handler(); return 1; }
    });
    const call = (name, event, payload) => handlers.get(name)(event, payload);
    const start = (event = a.event, moduleId = 'ext.resource-test') => call(SANDBOX_PROCESS_IPC.start, event, { moduleId });
    const activate = (sessionId, event = a.event, code = 'export default {onLoad(){}}') => call(SANDBOX_PROCESS_IPC.activate, event, {
        sessionId, code, previousState: null, permissions: []
    });
    const message = (win, sessionId, value) => ipcMain.emit(SANDBOX_PROCESS_IPC.workerMessage,
        { sender: win.webContents, senderFrame: win.webContents.mainFrame }, { sessionId, message: value });
    return {
        handlers, ipcMain, windows, partitions, metrics, a, b, supervisor, start, activate, message, call,
        advance(ms) { time += ms; tick?.(); },
        get now() { return time; },
        get ticking() { return !!tick; }
    };
}

function stopNotice(owner, sessionId) {
    return owner.webContents.messages.find(entry => entry.name === SANDBOX_PROCESS_IPC.message &&
        entry.payload.sessionId === sessionId && entry.payload.stopped === true)?.payload;
}

test('start establishes a unique hidden sandboxed process before activation', async t => {
    const h = fixture(); t.after(() => h.supervisor.dispose());
    const first = await h.start();
    const second = await h.start(h.b.event, 'ext.peer-test');
    assert.notEqual(first.pid, second.pid);
    assert.notEqual(first.pid, h.a.owner.webContents.getOSProcessId());
    assert.notEqual(second.pid, h.b.owner.webContents.getOSProcessId());
    assert.notEqual(first.sessionId, second.sessionId);
    assert.equal(h.windows.length, 2);
    for (const win of h.windows) {
        assert.equal(win.options.show, false);
        assert.equal(win.options.webPreferences.sandbox, true);
        assert.equal(win.options.webPreferences.contextIsolation, true);
        assert.equal(win.options.webPreferences.nodeIntegration, false);
        assert.equal(win.options.webPreferences.backgroundThrottling, false);
        assert.equal(win.webContents.windowOpenHandler().action, 'deny');
        assert.match(win.url, /^data:text\/html/);
        assert.equal(win.webContents.messages.length, 0, 'module source is absent before activation');
    }
    assert.equal(h.partitions.length, 2);
    assert.notEqual(h.partitions[0].partition, h.partitions[1].partition);
    assert.equal(h.partitions.every(item => !item.partition.startsWith('persist:')), true);
    assert.equal(h.partitions.every(item => item.permissionCheck() === false && item.devicePermission() === false), true);
    assert.equal(h.ticking, true);
});

test('shared process or missing metrics fails closed before source evaluation', async t => {
    for (const options of [{ runnerPids: [101] }, { runnerPids: [301, 301] }, { metricsPresent: false }]) {
        const h = fixture(options); t.after(() => h.supervisor.dispose());
        if (options.runnerPids?.[1]) await h.start();
        await assert.rejects(h.start(h.b.event, 'ext.shared-test'), /shared|metrics|isolated/i);
        const failed = h.windows.at(-1);
        assert.equal(failed.dead, true);
        assert.equal(failed.webContents.messages.some(item => item.name === SANDBOX_PROCESS_IPC.runnerActivate), false);
    }
});

test('owner and top-frame checks protect every process control operation', async t => {
    const h = fixture(); t.after(() => h.supervisor.dispose());
    await assert.rejects(h.start({ ...h.a.event, senderFrame: {} }), /authorized/i);
    const { sessionId } = await h.start();
    assert.throws(() => h.activate(sessionId, h.b.event), /owned|authorized/i);
    assert.throws(() => h.call(SANDBOX_PROCESS_IPC.send, h.b.event, { sessionId, message: {} }), /owned|authorized/i);
    assert.throws(() => h.call(SANDBOX_PROCESS_IPC.stop, h.b.event, { sessionId }), /owned|authorized/i);
    assert.throws(() => h.call(SANDBOX_PROCESS_IPC.stop, { ...h.a.event, senderFrame: {} }, { sessionId }), /authorized/i);
    assert.equal(h.windows[0].dead, false);
    assert.deepEqual(h.activate(sessionId), { activated: true });
    await assert.rejects(Promise.resolve().then(() => h.activate(sessionId)), /activation/i);
    assert.deepEqual(h.call(SANDBOX_PROCESS_IPC.stop, h.a.event, { sessionId }), { stopped: true });
    assert.equal(h.windows[0].dead, true);
});

test('sampled memory threshold stops only the offending process and preserves a peer', async t => {
    const h = fixture(); t.after(() => h.supervisor.dispose());
    const first = await h.start(); const peer = await h.start(h.b.event, 'ext.peer-test');
    h.activate(first.sessionId); h.activate(peer.sessionId, h.b.event);
    h.message(h.windows[0], first.sessionId, { ready: true });
    h.message(h.windows[1], peer.sessionId, { ready: true });
    h.metrics.get(first.pid).memory.workingSetSize = SANDBOX_PROCESS_LIMITS.workingSetKiB + 1;
    h.advance(SANDBOX_PROCESS_LIMITS.sampleIntervalMs);
    assert.match(stopNotice(h.a.owner, first.sessionId)?.reason || '', /memory/i);
    assert.equal(h.windows[0].dead, true);
    assert.equal(h.windows[1].dead, false);
    assert.equal(stopNotice(h.b.owner, peer.sessionId), undefined);
    assert.equal(h.ticking, true);
});

test('heartbeat and process identity loss stop a runner without killing the owner', async t => {
    const h = fixture(); t.after(() => h.supervisor.dispose());
    const first = await h.start(); h.activate(first.sessionId);
    h.message(h.windows[0], first.sessionId, { ready: true });
    h.advance(SANDBOX_PROCESS_LIMITS.heartbeatTimeoutMs + 1);
    assert.match(stopNotice(h.a.owner, first.sessionId)?.reason || '', /heartbeat/i);
    assert.equal(h.a.owner.isDestroyed(), false);
    assert.equal(h.ticking, false);
    const second = await h.start(); h.activate(second.sessionId);
    h.metrics.get(second.pid).creationTime++;
    h.advance(SANDBOX_PROCESS_LIMITS.sampleIntervalMs);
    assert.match(stopNotice(h.a.owner, second.sessionId)?.reason || '', /metrics/i);
    assert.equal(h.windows[1].dead, true);
});

test('owner teardown and disposer remove only owned runners and handlers', async () => {
    const h = fixture();
    const first = await h.start(); const peer = await h.start(h.b.event, 'ext.peer-test');
    assert.equal(h.supervisor.stopForOwner(h.a.owner), 1);
    assert.equal(h.windows[0].dead, true);
    assert.equal(h.windows[1].dead, false);
    assert.equal(stopNotice(h.b.owner, peer.sessionId), undefined);
    h.supervisor.dispose();
    assert.equal(h.windows[1].dead, true);
    assert.equal(h.handlers.size, 0);
    assert.equal(h.ipcMain.listenerCount(SANDBOX_PROCESS_IPC.workerMessage), 0);
    assert.equal(h.ticking, false);
    assert.match(stopNotice(h.a.owner, first.sessionId)?.reason || '', /generation|window/i);
});

test('CPU budget counts one busy core and stops only that runner', async t => {
    const h = fixture(); t.after(() => h.supervisor.dispose());
    const offender = await h.start(); const peer = await h.start(h.b.event, 'ext.peer-test');
    h.activate(offender.sessionId); h.activate(peer.sessionId, h.b.event);
    h.message(h.windows[0], offender.sessionId, { ready: true });
    h.message(h.windows[1], peer.sessionId, { ready: true });
    for (let i = 1; i <= 5; i++) {
        h.message(h.windows[0], offender.sessionId, { heartbeat: true });
        h.message(h.windows[1], peer.sessionId, { heartbeat: true });
        h.metrics.get(offender.pid).cpu.cumulativeCPUUsage = i * 0.9;
        h.metrics.get(peer.pid).cpu.cumulativeCPUUsage = i * 0.05;
        h.advance(1000);
    }
    assert.match(stopNotice(h.a.owner, offender.sessionId)?.reason || '', /CPU threshold/i);
    assert.equal(h.windows[0].dead, true);
    assert.equal(h.windows[1].dead, false);
    assert.equal(stopNotice(h.b.owner, peer.sessionId), undefined);
});

test('runner child frame or oversized Worker message fails closed', async t => {
    const h = fixture(); t.after(() => h.supervisor.dispose());
    const first = await h.start(); h.activate(first.sessionId);
    h.windows[0].webContents.mainFrame.frames.push({ osProcessId: 500 });
    h.advance(1000);
    assert.match(stopNotice(h.a.owner, first.sessionId)?.reason || '', /isolated/i);
    const second = await h.start(); h.activate(second.sessionId);
    h.message(h.windows[1], second.sessionId, { request: 1, op: 'ui.open', args: { text: 'X'.repeat(21_000) } });
    assert.match(stopNotice(h.a.owner, second.sessionId)?.reason || '', /message limit/i);
    assert.equal(h.a.owner.webContents.messages.some(entry => entry.payload?.message?.args?.text?.length > 20_000), false);
});

test('host-to-runner envelope preserves a valid 64 KiB escaped text reply', async t => {
    const h = fixture(); t.after(() => h.supervisor.dispose());
    const { sessionId } = await h.start(); h.activate(sessionId);
    const escapedText = '\u0000'.repeat(65_536);
    const accepted = { sessionId, message: { request: 1, ok: true, value: { text: escapedText } } };
    assert.ok(JSON.stringify(accepted.message).length < SANDBOX_PROCESS_LIMITS.hostMessageCharacters);
    assert.deepEqual(h.call(SANDBOX_PROCESS_IPC.send, h.a.event, accepted), { sent: true });
    assert.equal(h.windows[0].webContents.messages.at(-1).payload.message.value.text.length, 65_536);
    const oversized = { sessionId, message: { request: 2, ok: true, value: { text: '\u0000'.repeat(70_000) } } };
    assert.ok(JSON.stringify(oversized.message).length > SANDBOX_PROCESS_LIMITS.hostMessageCharacters);
    assert.throws(() => h.call(SANDBOX_PROCESS_IPC.send, h.a.event, oversized), /Invalid sandbox process message/);
});
