// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { workerBootstrap } from '../shared/module-sandbox-worker-runtime.js';

// A sandbox Worker gets its own opaque, sandboxed renderer process in Electron.
// The broker and capability decisions remain in the authenticated Grid renderer.
// These sampled limits are a circuit breaker, not OS hard resource quotas.
export const SANDBOX_PROCESS_IPC = Object.freeze({
    start: 'grid:sandbox-process-start',
    activate: 'grid:sandbox-process-activate',
    send: 'grid:sandbox-process-send',
    stop: 'grid:sandbox-process-stop',
    message: 'grid:sandbox-process-message',
    workerMessage: 'grid:sandbox-runner-message',
    runnerActivate: 'grid:sandbox-runner-activate',
    runnerSend: 'grid:sandbox-runner-send',
    runnerStop: 'grid:sandbox-runner-stop'
});

export const SANDBOX_PROCESS_LIMITS = Object.freeze({
    maxRunnersPerOwner: 8,
    sourceBytes: 1024 * 1024,
    workerMessageCharacters: 20000,
    // 64 KiB text may expand to six JSON characters per control character.
    hostMessageCharacters: 409600,
    workingSetKiB: 512 * 1024,
    cpuCorePercent: 80,
    cpuConsecutiveSamples: 3,
    cpuGraceMs: 3000,
    sampleIntervalMs: 1000,
    heartbeatTimeoutMs: 2000,
    bootTimeoutMs: 5000,
    metricReadyRetries: 20,
    metricReadyDelayMs: 100
});

const RUNNER_HTML = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src blob: data:; worker-src blob:; connect-src \'none\'; child-src \'none\'; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'">';
const RUNNER_URL = `data:text/html;charset=utf-8,${encodeURIComponent(RUNNER_HTML)}`;
const DEFAULT_PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sandbox-runner-preload.cjs');

function safeJsonLength(value, maximum) {
    let length;
    try { length = JSON.stringify(value)?.length; } catch { return false; }
    return Number.isSafeInteger(length) && length <= maximum;
}
function validSessionId(value) { return typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value); }
function validModuleId(value) { return typeof value === 'string' && /^ext\.[a-zA-Z0-9._-]{1,100}$/.test(value); }
function plainObject(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function exactKeys(value, keys) {
    return plainObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();
}
function metricFor(metrics, pid) {
    if (!Array.isArray(metrics)) return null;
    return metrics.find(metric => metric?.pid === pid) || null;
}
function finiteNonnegative(value) { return Number.isFinite(value) && value >= 0; }

export function registerSandboxProcessIpc({
    ipcMain, BrowserWindowClass, session, app, webContentsModule, auth,
    preloadPath = DEFAULT_PRELOAD,
    getMetrics = () => app.getAppMetrics(),
    getAllWebContents = () => webContentsModule.getAllWebContents(),
    now = () => Date.now(),
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    setTimeoutFn = setTimeout,
    logicalCpuCount = Math.max(1, os.availableParallelism?.() || os.cpus().length),
    platform = process.platform,
    limits = SANDBOX_PROCESS_LIMITS
} = {}) {
    if (!ipcMain?.handle || !ipcMain?.on || !BrowserWindowClass || !session?.fromPartition ||
        !app?.getAppMetrics || !webContentsModule?.getAllWebContents || typeof auth !== 'function') {
        throw new TypeError('Sandbox process dependencies are incomplete');
    }
    const records = new Map();
    const byOwner = new Map();
    let monitor = null;
    let disposed = false;

    function notify(record, payload) {
        try {
            const wc = record.owner.webContents;
            if (!wc.isDestroyed?.()) wc.send(SANDBOX_PROCESS_IPC.message, { sessionId: record.sessionId, ...payload });
        } catch { /* The authenticated owner may already be closing. */ }
    }
    function stop(record, reason = 'Sandbox process stopped') {
        if (!record || record.stopped) return false;
        record.stopped = true;
        records.delete(record.sessionId);
        const owned = byOwner.get(record.owner);
        owned?.delete(record);
        if (owned?.size === 0) byOwner.delete(record.owner);
        try { record.win?.webContents?.send?.(SANDBOX_PROCESS_IPC.runnerStop, { sessionId: record.sessionId }); } catch { /* Gone. */ }
        try { record.win?.destroy?.(); } catch { try { record.win?.close?.(); } catch { /* Gone. */ } }
        // A non-persistent partition should never hold user data, but clear
        // transient web storage/cache so stopping also releases temporary state.
        try { void record.ses?.clearStorageData?.().catch?.(() => {}); } catch { /* Best effort after kill. */ }
        try { void record.ses?.clearCache?.().catch?.(() => {}); } catch { /* Best effort after kill. */ }
        notify(record, { stopped: true, reason: String(reason).slice(0, 200) });
        if (!records.size && monitor) { clearIntervalFn(monitor); monitor = null; }
        return true;
    }
    function stopForOwner(owner, reason = 'Grid window generation ended') {
        const owned = [...(byOwner.get(owner) || [])];
        for (const record of owned) stop(record, reason);
        return owned.length;
    }
    function authorized(event) {
        const owner = auth(event);
        const sender = event?.sender;
        if (disposed || !owner || owner.webContents !== sender || sender?.isDestroyed?.() ||
            event.senderFrame !== sender.mainFrame || owner.isDestroyed?.()) {
            throw new Error('Sandbox process request is not authorized');
        }
        return owner;
    }
    function ownedRecord(event, payload) {
        const owner = authorized(event);
        if (!plainObject(payload) || !validSessionId(payload.sessionId)) throw new Error('Invalid sandbox process session');
        const record = records.get(payload.sessionId);
        if (!record || record.owner !== owner || record.sender !== event.sender || record.frame !== event.senderFrame || record.stopped) {
            throw new Error('Sandbox process session is not owned by caller');
        }
        return record;
    }
    function distinctPid(record) {
        const wc = record.win?.webContents;
        const pid = wc?.getOSProcessId?.();
        if (!Number.isSafeInteger(pid) || pid <= 0 || pid !== record.pid) return false;
        // The trusted data page contains no frames. A surprise child frame
        // could run in an OOPIF absent from getAllWebContents().
        if (!wc.mainFrame || wc.mainFrame.osProcessId !== pid ||
            !Array.isArray(wc.mainFrame.frames) || wc.mainFrame.frames.length) return false;
        let all;
        try { all = getAllWebContents(); } catch { return false; }
        if (!Array.isArray(all)) return false;
        for (const other of all) {
            if (other === wc || other?.isDestroyed?.()) continue;
            let otherPid;
            try { otherPid = other.getOSProcessId?.(); } catch { return false; }
            if (!Number.isSafeInteger(otherPid) || otherPid < 0) return false;
            if (otherPid === pid) return false;
        }
        return true;
    }
    function sandboxMetricValid(metric) {
        return ['darwin', 'win32'].includes(platform)
            ? metric?.sandboxed === true
            : metric?.sandboxed !== false;
    }
    function metricValid(record, metric) {
        return metric && sandboxMetricValid(metric) && Number.isFinite(metric.creationTime) &&
            metric.creationTime === record.creationTime && finiteNonnegative(metric.memory?.workingSetSize) &&
            finiteNonnegative(metric.cpu?.percentCPUUsage);
    }
    function sample() {
        if (!records.size) return;
        let metrics;
        try { metrics = getMetrics(); } catch { metrics = null; }
        const timestamp = now();
        for (const record of [...records.values()]) {
            if (record.stopped || !record.pid || record.creationTime === null) continue;
            if (!distinctPid(record)) { stop(record, 'Sandbox renderer process is no longer isolated'); continue; }
            const metric = metricFor(metrics, record.pid);
            if (!metricValid(record, metric)) { stop(record, 'Sandbox process metrics unavailable'); continue; }
            if (metric.memory.workingSetSize > limits.workingSetKiB) {
                stop(record, 'Sandbox sampled memory threshold exceeded'); continue;
            }
            if (record.activatedAt === null) continue;
            if (record.readyAt === null && timestamp - record.activatedAt > limits.bootTimeoutMs) {
                stop(record, 'Sandbox process bootstrap deadline exceeded'); continue;
            }
            if (timestamp - record.lastHeartbeat > limits.heartbeatTimeoutMs) {
                stop(record, 'Sandbox Worker heartbeat deadline exceeded'); continue;
            }
            let corePercent;
            const cumulative = metric.cpu.cumulativeCPUUsage;
            if (finiteNonnegative(cumulative)) {
                const elapsed = (timestamp - record.lastCpuAt) / 1000;
                corePercent = finiteNonnegative(record.lastCpuTime) && elapsed > 0
                    ? Math.max(0, (cumulative - record.lastCpuTime) / elapsed * 100) : 0;
                record.lastCpuTime = cumulative;
                record.lastCpuAt = timestamp;
            } else {
                // Chromium's percentage is normalized across logical CPUs on
                // macOS. This fallback is approximate; the cumulative counter
                // is preferred when the platform provides it.
                corePercent = metric.cpu.percentCPUUsage * logicalCpuCount;
            }
            if (timestamp - record.activatedAt < limits.cpuGraceMs) continue;
            record.highCpuSamples = corePercent > limits.cpuCorePercent ? record.highCpuSamples + 1 : 0;
            if (record.highCpuSamples >= limits.cpuConsecutiveSamples) {
                stop(record, 'Sandbox sampled CPU threshold exceeded');
            }
        }
    }
    function ensureMonitor() {
        if (monitor || !records.size) return;
        monitor = setIntervalFn(sample, limits.sampleIntervalMs);
        monitor?.unref?.();
    }
    async function awaitMetric(record) {
        for (let attempt = 0; attempt <= limits.metricReadyRetries; attempt++) {
            if (record.stopped) throw new Error('Sandbox process ended during startup');
            const pid = record.win.webContents.getOSProcessId?.();
            if (Number.isSafeInteger(pid) && pid > 0) {
                record.pid = pid;
                if (!distinctPid(record)) throw new Error('Sandbox renderer process is shared');
                let metrics;
                try { metrics = getMetrics(); } catch { metrics = null; }
                const metric = metricFor(metrics, pid);
                if (metric && sandboxMetricValid(metric) && Number.isFinite(metric.creationTime) && finiteNonnegative(metric.memory?.workingSetSize) &&
                    finiteNonnegative(metric.cpu?.percentCPUUsage)) {
                    record.creationTime = metric.creationTime;
                    if (metric.memory.workingSetSize > limits.workingSetKiB) throw new Error('Sandbox process starts above sampled memory threshold');
                    return;
                }
            }
            if (attempt < limits.metricReadyRetries) await new Promise(resolve => setTimeoutFn(resolve, limits.metricReadyDelayMs));
        }
        throw new Error('Sandbox process metrics unavailable before source evaluation');
    }
    function hardenSession(ses) {
        if (!ses?.setPermissionRequestHandler || !ses?.setPermissionCheckHandler || !ses?.webRequest?.onBeforeRequest) {
            throw new Error('Sandbox session denial hooks unavailable');
        }
        ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
        ses.setPermissionCheckHandler(() => false);
        ses.setDevicePermissionHandler?.(() => false);
        ses.on?.('will-download', event => event.preventDefault());
        ses.webRequest.onBeforeRequest((details, callback) => {
            let allowed = false;
            try { allowed = ['data:', 'blob:', 'about:'].includes(new URL(details.url).protocol); } catch { /* Deny. */ }
            callback({ cancel: !allowed });
        });
    }
    ipcMain.handle(SANDBOX_PROCESS_IPC.start, async (event, payload) => {
        const owner = authorized(event);
        if (!exactKeys(payload, ['moduleId']) || !validModuleId(payload.moduleId)) throw new Error('Invalid sandbox module ID');
        const owned = byOwner.get(owner) || new Set();
        if (owned.size >= limits.maxRunnersPerOwner) throw new Error('Sandbox process count limit exceeded');
        if ([...owned].some(record => record.moduleId === payload.moduleId && !record.stopped)) throw new Error('Sandbox module already has a process');
        const sessionId = crypto.randomUUID();
        const partition = `grid-module-sandbox-${sessionId}`; // No persist: prefix.
        const ses = session.fromPartition(partition);
        hardenSession(ses);
        const record = { sessionId, moduleId: payload.moduleId, owner, sender: event.sender, frame: event.senderFrame,
            ses, win: null, pid: 0, creationTime: null, activatedAt: null, readyAt: null, lastHeartbeat: 0,
            lastCpuTime: null, lastCpuAt: null, highCpuSamples: 0, stopped: false };
        records.set(sessionId, record);
        owned.add(record); byOwner.set(owner, owned);
        ensureMonitor();
        try {
            const win = new BrowserWindowClass({ show: false, skipTaskbar: true, width: 1, height: 1,
                webPreferences: { session: ses, sandbox: true, contextIsolation: true,
                    nodeIntegration: false, nodeIntegrationInWorker: false,
                    webviewTag: false, plugins: false, backgroundThrottling: false,
                    preload: preloadPath } });
            record.win = win;
            const wc = win.webContents;
            if (!wc?.setWindowOpenHandler || !wc?.on || !wc?.getOSProcessId || !win.loadURL) {
                throw new Error('Sandbox renderer controls unavailable');
            }
            wc.setWindowOpenHandler(() => ({ action: 'deny' }));
            for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
                wc.on(name, event => event.preventDefault());
            }
            wc.on('will-attach-webview', event => event.preventDefault());
            wc.on('render-process-gone', (_event, detail = {}) => stop(record, `Sandbox renderer exited: ${String(detail.reason || 'unknown').slice(0, 60)}`));
            wc.on('unresponsive', () => stop(record, 'Sandbox renderer became unresponsive'));
            wc.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => { if (isMainFrame) stop(record, 'Sandbox runner page failed to load'); });
            wc.on('did-navigate', (_event, url) => { if (url !== RUNNER_URL) stop(record, 'Sandbox runner navigated'); });
            win.on?.('closed', () => stop(record, 'Sandbox runner window closed'));
            await win.loadURL(RUNNER_URL);
            if (record.stopped || disposed || auth(event) !== owner || event.sender?.isDestroyed?.() || event.senderFrame !== event.sender.mainFrame) {
                throw new Error('Sandbox owner changed during process startup');
            }
            await awaitMetric(record);
            if (record.stopped) throw new Error('Sandbox process ended during startup');
            return { sessionId, pid: record.pid, limits: {
                processIsolated: true,
                sampledWorkingSetKiB: limits.workingSetKiB,
                sampledCpuCorePercent: limits.cpuCorePercent,
                heartbeatTimeoutMs: limits.heartbeatTimeoutMs,
                hardMemoryLimit: false,
                hardCpuLimit: false
            } };
        } catch (error) {
            stop(record, error?.message || 'Sandbox process startup failed');
            throw error;
        }
    });
    ipcMain.handle(SANDBOX_PROCESS_IPC.activate, (event, payload) => {
        const record = ownedRecord(event, payload);
        if (!exactKeys(payload, ['sessionId', 'code', 'previousState', 'permissions']) || record.activatedAt !== null) {
            throw new Error('Invalid sandbox process activation');
        }
        if (typeof payload.code !== 'string' || Buffer.byteLength(payload.code, 'utf8') > limits.sourceBytes ||
            !Array.isArray(payload.permissions) || payload.permissions.length > 16 ||
            payload.permissions.some(value => typeof value !== 'string' || value.length > 64) ||
            !safeJsonLength(payload.previousState, 8192)) throw new Error('Invalid sandbox process source or state');
        if (!distinctPid(record)) { stop(record, 'Sandbox renderer process is no longer isolated'); throw new Error('Sandbox renderer process is shared'); }
        let metrics;
        try { metrics = getMetrics(); } catch { metrics = null; }
        if (!metricValid(record, metricFor(metrics, record.pid))) {
            stop(record, 'Sandbox process metrics unavailable'); throw new Error('Sandbox process metrics unavailable');
        }
        const activationMetric = metricFor(metrics, record.pid);
        record.activatedAt = now();
        record.lastHeartbeat = record.activatedAt;
        record.lastCpuTime = finiteNonnegative(activationMetric.cpu.cumulativeCPUUsage)
            ? activationMetric.cpu.cumulativeCPUUsage : null;
        record.lastCpuAt = record.activatedAt;
        record.win.webContents.send(SANDBOX_PROCESS_IPC.runnerActivate, {
            sessionId: record.sessionId, code: payload.code,
            previousState: payload.previousState, permissions: payload.permissions,
            bootstrap: `(${workerBootstrap.toString()})()`
        });
        return { activated: true };
    });
    ipcMain.handle(SANDBOX_PROCESS_IPC.send, (event, payload) => {
        const record = ownedRecord(event, payload);
        if (!exactKeys(payload, ['sessionId', 'message']) || record.activatedAt === null ||
            !safeJsonLength(payload.message, limits.hostMessageCharacters)) throw new Error('Invalid sandbox process message');
        record.win.webContents.send(SANDBOX_PROCESS_IPC.runnerSend, { sessionId: record.sessionId, message: payload.message });
        return { sent: true };
    });
    ipcMain.handle(SANDBOX_PROCESS_IPC.stop, (event, payload) => {
        const owner = authorized(event);
        if (!exactKeys(payload, ['sessionId']) || !validSessionId(payload.sessionId)) throw new Error('Invalid sandbox process stop request');
        const record = records.get(payload.sessionId);
        if (!record) return { stopped: false };
        if (record.owner !== owner || record.sender !== event.sender || record.frame !== event.senderFrame) throw new Error('Sandbox process session is not owned by caller');
        return { stopped: stop(record, 'Sandbox stopped by owner') };
    });
    const onWorkerMessage = (event, payload) => {
        if (!exactKeys(payload, ['sessionId', 'message']) || !validSessionId(payload.sessionId)) return;
        const record = records.get(payload.sessionId);
        if (!record || record.stopped || record.activatedAt === null || event.sender !== record.win?.webContents ||
            event.senderFrame !== event.sender?.mainFrame) return;
        const message = payload.message;
        if (!safeJsonLength(message, limits.workerMessageCharacters)) {
            stop(record, 'Sandbox Worker message limit exceeded'); return;
        }
        if (message?.heartbeat === true && Object.keys(message).length === 1) record.lastHeartbeat = now();
        if (message?.ready === true && Object.keys(message).length === 1) record.readyAt = now();
        if (typeof message?.failed === 'string') { stop(record, `Sandbox failed: ${message.failed.slice(0, 160)}`); return; }
        notify(record, { message });
    };
    ipcMain.on(SANDBOX_PROCESS_IPC.workerMessage, onWorkerMessage);
    return {
        stopForOwner,
        dispose() {
            if (disposed) return;
            disposed = true;
            for (const record of [...records.values()]) stop(record, 'Sandbox process manager disposed');
            for (const channel of [SANDBOX_PROCESS_IPC.start, SANDBOX_PROCESS_IPC.activate, SANDBOX_PROCESS_IPC.send, SANDBOX_PROCESS_IPC.stop]) ipcMain.removeHandler?.(channel);
            ipcMain.removeListener?.(SANDBOX_PROCESS_IPC.workerMessage, onWorkerMessage);
            if (monitor) { clearIntervalFn(monitor); monitor = null; }
        }
    };
}
