// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const { contextBridge, ipcRenderer } = require('electron');

// Toolbar bridge for the external browser shell page. The shell only issues
// navigation commands for its own window and receives state pushes; the main
// process validates the sender against the shells it created, so this bridge
// grants no authority beyond the window's own chrome.
contextBridge.exposeInMainWorld('gridBrowserShell', Object.freeze({
    async command(action, payload = {}) {
        const details = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? payload
            : { url: payload };
        return await ipcRenderer.invoke('grid:browser-shell-command', { action, ...details });
    },
    onState(callback) {
        if (typeof callback !== 'function') return () => {};
        const handler = (_event, state) => callback(state);
        ipcRenderer.on('grid:browser-shell-state', handler);
        return () => ipcRenderer.removeListener('grid:browser-shell-state', handler);
    },
    onPageActivated(callback) {
        if (typeof callback !== 'function') return () => {};
        const handler = () => callback();
        ipcRenderer.on('grid:browser-shell-page-activated', handler);
        return () => ipcRenderer.removeListener('grid:browser-shell-page-activated', handler);
    },
    onShortcut(callback) {
        if (typeof callback !== 'function') return () => {};
        const handler = (_event, shortcut) => callback(shortcut);
        ipcRenderer.on('grid:browser-shell-shortcut', handler);
        return () => ipcRenderer.removeListener('grid:browser-shell-shortcut', handler);
    }
}));
