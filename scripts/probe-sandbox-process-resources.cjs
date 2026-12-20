// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Isolated Electron 43 resource-boundary probe. Run from this checkout with
// node_modules/.bin/electron scripts/probe-sandbox-process-resources.cjs.
// It launches only disposable hidden windows and never uses Grid profile data.
const { app, BrowserWindow, ipcMain, session, webContents } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-sandbox-resource-'));
app.setPath('userData', dataRoot);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
function check(name, pass, detail) {
    results.push({ name, pass: !!pass, ...(detail === undefined ? {} : { detail }) });
    if (!pass) throw new Error(name + (detail === undefined ? '' : ': ' + JSON.stringify(detail)));
}
function metric(pid) { return app.getAppMetrics().find(item => item.pid === pid) || null; }
async function waitFor(predicate, timeoutMs, progress) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        progress?.();
        const value = predicate();
        if (value) return value;
        await delay(50);
    }
    throw new Error(`Timed out after ${timeoutMs} ms`);
}
const stopTimer = setTimeout(() => { console.error('Resource probe global timeout'); app.exit(2); }, 45_000);
app.whenReady().then(async () => {
    const { registerSandboxProcessIpc, SANDBOX_PROCESS_IPC, SANDBOX_PROCESS_LIMITS } =
        await import(pathToFileURL(path.join(__dirname, '..', 'electron', 'sandbox-process.js')).href);
    const host = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    await host.loadURL('data:text/html,<meta charset=utf-8><title>Disposable Grid resource host</title>');
    const events = [];
    const rawWorkerLengths = [];
    ipcMain.on(SANDBOX_PROCESS_IPC.workerMessage, (_event, payload) => {
        try { rawWorkerLengths.push(JSON.stringify(payload?.message)?.length ?? -1); }
        catch { rawWorkerLengths.push(Infinity); }
    });
    const originalSend = host.webContents.send.bind(host.webContents);
    host.webContents.send = (channel, payload) => {
        if (channel === SANDBOX_PROCESS_IPC.message) events.push({ at: Date.now(), ...payload });
        return originalSend(channel, payload);
    };
    const handlers = new Map();
    const ipc = {
        handle(name, handler) { handlers.set(name, handler); ipcMain.handle(name, handler); },
        removeHandler(name) { handlers.delete(name); ipcMain.removeHandler(name); },
        on: ipcMain.on.bind(ipcMain),
        removeListener: ipcMain.removeListener.bind(ipcMain)
    };
    const supervisor = registerSandboxProcessIpc({ ipcMain: ipc, BrowserWindowClass: BrowserWindow,
        session, app, webContentsModule: webContents,
        auth: event => event?.sender === host.webContents ? host : null });
    const event = { sender: host.webContents, senderFrame: host.webContents.mainFrame };
    const invoke = (name, payload) => handlers.get(name)(event, payload);
    const start = moduleId => invoke(SANDBOX_PROCESS_IPC.start, { moduleId });
    const activate = (sessionId, code) => invoke(SANDBOX_PROCESS_IPC.activate,
        { sessionId, code, previousState: null, permissions: ['ui.text'] });
    const stop = sessionId => invoke(SANDBOX_PROCESS_IPC.stop, { sessionId });
    const report = sessionId => events.find(item => item.sessionId === sessionId && item.message?.op === 'ui.open');
    const ready = sessionId => events.find(item => item.sessionId === sessionId && item.message?.ready === true);
    const stopped = sessionId => events.find(item => item.sessionId === sessionId && item.stopped === true);
    const replied = new Set();
    const replyToReports = () => {
        for (const item of events) {
            const request = item.message?.request;
            if (!Number.isSafeInteger(request) || item.message?.op !== 'ui.open') continue;
            const key = `${item.sessionId}:${request}`;
            if (replied.has(key)) continue;
            replied.add(key);
            invoke(SANDBOX_PROCESS_IPC.send, { sessionId: item.sessionId,
                message: { request, ok: true, value: 'probe-handle' } });
        }
    };
    const snapshots = [];
    const sampleTimer = setInterval(() => {
        snapshots.push({ at: Date.now(), metrics: app.getAppMetrics().map(item => ({ pid: item.pid,
            type: item.type, creationTime: item.creationTime, rssKiB: item.memory?.workingSetSize,
            cpuSeconds: item.cpu?.cumulativeCPUUsage, cpuPercent: item.cpu?.percentCPUUsage })) });
    }, 200);
    let peer, malicious, cpu, memory;
    try {
        peer = await start('ext.resource-peer');
        check('peer gets a unique sandboxed process', peer.pid !== host.webContents.getOSProcessId() && metric(peer.pid)?.sandboxed === true,
            { peerPid: peer.pid, hostPid: host.webContents.getOSProcessId() });
        const boundaryCode = `export default { async onLoad(api) {
            const r = {origin:self.origin, process:typeof process, window:typeof window, document:typeof document};
            try { await fetch('data:text/plain,grid-resource-probe'); r.fetch='allowed'; }
            catch(error) { r.fetch=error.name; }
            await api.ui.open('Boundary probe', JSON.stringify(r));
        } };`;
        activate(peer.sessionId, boundaryCode);
        const boundaryItem = await waitFor(() => report(peer.sessionId), 6_000, replyToReports);
        const boundary = JSON.parse(boundaryItem.message.args.text);
        check('dedicated Worker retains opaque CSP boundary', boundary.origin === 'null' &&
            boundary.process === 'undefined' && boundary.window === 'undefined' &&
            boundary.document === 'undefined' && boundary.fetch !== 'allowed', boundary);
        await waitFor(() => ready(peer.sessionId), 6_000, replyToReports);

        malicious = await start('ext.resource-malicious');
        const maliciousCode = `export default { async onLoad(api) {
            JSON.stringify = () => '{}';
            JSON.parse = () => ({ request: 1, op: 'ui.open', args: { title: 'forged', text: 'forged' } });
            let result = 'oversized call was accepted';
            try { await api.ui.open('too large', 'X'.repeat(250000)); }
            catch (error) { result = String(error.message); }
            await api.ui.open('Result', result);
        } };`;
        activate(malicious.sessionId, maliciousCode);
        const maliciousReport = await waitFor(() => report(malicious.sessionId), 6_000, replyToReports);
        check('malicious JSON replacement cannot bypass pre-clone Worker size check',
            /request size exceeded/i.test(maliciousReport.message.args.text),
            maliciousReport.message.args.text);
        await waitFor(() => ready(malicious.sessionId), 6_000, replyToReports);
        check('no oversized Worker message crossed runner-to-main IPC',
            rawWorkerLengths.length > 0 && rawWorkerLengths.every(length => length >= 0 && length <= 20000),
            { maximumCharacters: Math.max(...rawWorkerLengths) });
        check('malicious source leaves host and benign peer responsive',
            !stopped(peer.sessionId) && await host.webContents.executeJavaScript('5 + 5') === 10);
        stop(malicious.sessionId);

        cpu = await start('ext.resource-cpu');
        check('CPU runner has a process distinct from peer and host',
            cpu.pid !== peer.pid && cpu.pid !== host.webContents.getOSProcessId(),
            { cpuPid: cpu.pid, peerPid: peer.pid, hostPid: host.webContents.getOSProcessId() });
        const cpuBefore = metric(cpu.pid)?.cpu?.cumulativeCPUUsage || 0;
        const cpuCode = `export default { onLoad() {
            setInterval(() => { const end = performance.now() + 92; while (performance.now() < end) {} }, 100);
        } };`;
        activate(cpu.sessionId, cpuCode);
        await waitFor(() => ready(cpu.sessionId), 6_000, replyToReports);
        const cpuStop = await waitFor(() => stopped(cpu.sessionId), 12_000, replyToReports);
        const cpuSamples = snapshots.flatMap(item => item.metrics.filter(process => process.pid === cpu.pid));
        const cpuPeak = Math.max(cpuBefore, ...cpuSamples.map(item => item.cpuSeconds || 0));
        check('yielding high-duty Worker reaches CPU budget in its own PID',
            /CPU threshold/i.test(cpuStop.reason) && cpuPeak - cpuBefore > 1,
            { reason: cpuStop.reason, cpuSecondsDelta: cpuPeak - cpuBefore });
        check('CPU stop preserves benign peer and host', !stopped(peer.sessionId) &&
            !!metric(peer.pid) && await host.webContents.executeJavaScript('2 + 2') === 4);

        memory = await start('ext.resource-memory');
        check('memory runner has a process distinct from peer and host',
            memory.pid !== peer.pid && memory.pid !== host.webContents.getOSProcessId());
        const memoryBefore = metric(memory.pid)?.memory?.workingSetSize || 0;
        const memoryCode = `const retained=[]; export default { onLoad() {
            setInterval(() => { const bytes=new Uint8Array(16 * 1024 * 1024); bytes.fill(1); retained.push(bytes); }, 200);
        } };`;
        activate(memory.sessionId, memoryCode);
        await waitFor(() => ready(memory.sessionId), 6_000, replyToReports);
        const memoryStop = await waitFor(() => stopped(memory.sessionId), 20_000, replyToReports);
        const memorySamples = snapshots.flatMap(item => item.metrics.filter(process => process.pid === memory.pid));
        const memoryPeak = Math.max(memoryBefore, ...memorySamples.map(item => item.rssKiB || 0));
        check('retained Worker memory reaches sampled budget in its own PID',
            /memory threshold/i.test(memoryStop.reason) && memoryPeak - memoryBefore > 100_000 &&
            memoryPeak > SANDBOX_PROCESS_LIMITS.workingSetKiB,
            { reason: memoryStop.reason, rssDeltaKiB: memoryPeak - memoryBefore, rssPeakKiB: memoryPeak });
        check('memory stop preserves benign peer and host', !stopped(peer.sessionId) &&
            !!metric(peer.pid) && await host.webContents.executeJavaScript('3 + 3') === 6);
        const activePids = app.getAppMetrics().map(item => item.pid);
        check('only benign peer remains among test runners', activePids.includes(peer.pid) &&
            !activePids.includes(cpu.pid) && !activePids.includes(memory.pid), activePids);
    } finally {
        clearInterval(sampleTimer);
        for (const item of [memory, cpu, malicious, peer]) {
            if (item?.sessionId) { try { stop(item.sessionId); } catch { /* Already gone. */ } }
        }
        supervisor.dispose();
        host.destroy();
    }
    const summary = { electron: process.versions.electron, chromium: process.versions.chrome,
        limits: SANDBOX_PROCESS_LIMITS, checks: results, passed: results.every(item => item.pass) };
    const resultPath = path.join(__dirname, '..', 'output', 'playwright', 'sandbox-resource-results.json');
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(resultPath, JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
    clearTimeout(stopTimer);
    app.exit(results.every(item => item.pass) ? 0 : 1);
}).catch(error => {
    console.error(JSON.stringify({ error: String(error?.stack || error), checks: results }, null, 2));
    clearTimeout(stopTimer);
    app.exit(1);
});
