// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Dedicated sandbox renderer preload. It exposes no API to the page and never
// evaluates module source. The opaque data page's CSP is inherited by the Blob
// Worker, where the trusted bootstrap imports the module as a data URL.
const { ipcRenderer } = require('electron');
const CHANNELS = Object.freeze({
    activate: 'grid:sandbox-runner-activate',
    send: 'grid:sandbox-runner-send',
    stop: 'grid:sandbox-runner-stop',
    message: 'grid:sandbox-runner-message'
});
let activeSession = null;
let worker = null;
let port = null;
function report(sessionId, message) {
    if (sessionId !== activeSession) return;
    try {
        const size = JSON.stringify(message)?.length;
        if (!Number.isSafeInteger(size) || size > 20000) throw new Error('Sandbox Worker message limit exceeded');
        ipcRenderer.send(CHANNELS.message, { sessionId, message });
    } catch {
        ipcRenderer.send(CHANNELS.message, { sessionId, message: { failed: 'Sandbox Worker message limit exceeded' } });
    }
}
function release() {
    try { worker?.terminate(); } catch { /* Already gone. */ }
    try { port?.close(); } catch { /* Already gone. */ }
    worker = null;
    port = null;
    activeSession = null;
}
ipcRenderer.on(CHANNELS.activate, (_event, payload) => {
    if (activeSession || typeof payload?.sessionId !== 'string') return;
    activeSession = payload.sessionId;
    try {
        const url = URL.createObjectURL(new Blob([payload.bootstrap], { type: 'text/javascript' }));
        try { worker = new Worker(url); } finally { URL.revokeObjectURL(url); }
        const channel = new MessageChannel();
        port = channel.port1;
        port.onmessage = event => report(payload.sessionId, event.data);
        worker.onerror = () => report(payload.sessionId, { failed: 'Sandbox Worker bootstrap failed' });
        worker.onmessageerror = () => report(payload.sessionId, { failed: 'Sandbox Worker message failed to deserialize' });
        worker.postMessage({ code: payload.code, previousState: payload.previousState, permissions: payload.permissions }, [channel.port2]);
    } catch (error) {
        report(payload.sessionId, { failed: String(error?.message || error).slice(0, 160) });
        release();
    }
});
ipcRenderer.on(CHANNELS.send, (_event, payload) => {
    if (!port || payload?.sessionId !== activeSession) return;
    try { port.postMessage(payload.message); }
    catch { report(activeSession, { failed: 'Sandbox host message failed to serialize' }); }
});
ipcRenderer.on(CHANNELS.stop, (_event, payload) => {
    if (payload?.sessionId === activeSession) release();
});
