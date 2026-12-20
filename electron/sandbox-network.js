// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { requestSandboxNetwork } from '../server/sandbox-network.js';
import { normalizeNetworkRequest, normalizeNetworkOrigins } from '../shared/module-sandbox-network.js';

export const SANDBOX_NETWORK_IPC = Object.freeze({
    request: 'grid:sandbox-network-request', cancel: 'grid:sandbox-network-cancel',
});

function validId(value) { return typeof value === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(value); }
function exact(value, names) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== names.length || names.some(name => !Object.hasOwn(value, name))) throw new Error('Invalid sandbox network IPC payload');
}

// No Electron singleton import. auth(event) must return the owning Grid window.
// The module runtime separately checks declared grants and lifecycle/profile.
export function registerSandboxNetworkIpc({ ipcMain, auth, requestNetwork = requestSandboxNetwork } = {}) {
    if (!ipcMain?.handle || typeof auth !== 'function' || typeof requestNetwork !== 'function') throw new TypeError('Sandbox network IPC dependencies are incomplete');
    const byContents = new WeakMap();
    const active = new Set();
    let disposed = false;
    const authorized = event => {
        const owner = auth(event);
        const sender = event?.sender;
        if (disposed || !owner || owner.webContents !== sender || owner.isDestroyed?.() === true || sender?.isDestroyed?.() === true ||
            !sender?.mainFrame || event.senderFrame !== sender.mainFrame) throw new Error('Sandbox network request is not authorized');
        return { owner, sender, frame: event.senderFrame };
    };
    ipcMain.handle(SANDBOX_NETWORK_IPC.request, async (event, payload) => {
        const { owner, sender, frame } = authorized(event);
        exact(payload, ['requestId', 'request', 'networkOrigins']);
        if (!validId(payload.requestId)) throw new Error('Invalid sandbox network request ID');
        const origins = normalizeNetworkOrigins(payload.networkOrigins);
        const request = normalizeNetworkRequest(payload.request, origins);
        let requests = byContents.get(sender);
        if (!requests) { requests = new Map(); byContents.set(sender, requests); }
        if (requests.has(payload.requestId)) throw new Error('Sandbox network duplicate request ID');
        if (requests.size >= 2) throw new Error('Sandbox network window concurrency quota exceeded');
        const controller = new AbortController();
        const token = { sender, requestId: payload.requestId, controller };
        const abort = () => controller.abort();
        const navigation = (_event, _url, _inPlace, mainFrame) => { if (mainFrame !== false) abort(); };
        sender.on('destroyed', abort);
        sender.on('did-start-navigation', navigation);
        requests.set(payload.requestId, token); active.add(token);
        try {
            const result = await requestNetwork(request, { networkOrigins: origins, signal: controller.signal });
            if (controller.signal.aborted || disposed || owner.isDestroyed?.() === true || sender.isDestroyed?.() === true ||
                sender.mainFrame !== frame || auth(event) !== owner) throw new Error('Sandbox network request revoked');
            return result;
        } finally {
            controller.abort();
            sender.removeListener('destroyed', abort);
            sender.removeListener('did-start-navigation', navigation);
            requests.delete(payload.requestId); active.delete(token);
        }
    });
    ipcMain.handle(SANDBOX_NETWORK_IPC.cancel, (event, payload) => {
        const { sender } = authorized(event);
        exact(payload, ['requestId']);
        if (!validId(payload.requestId)) throw new Error('Invalid sandbox network request ID');
        const token = byContents.get(sender)?.get(payload.requestId);
        if (!token) return false;
        token.controller.abort();
        return true;
    });
    return () => {
        if (disposed) return;
        disposed = true;
        for (const token of active) token.controller.abort();
        ipcMain.removeHandler?.(SANDBOX_NETWORK_IPC.request);
        ipcMain.removeHandler?.(SANDBOX_NETWORK_IPC.cancel);
    };
}
