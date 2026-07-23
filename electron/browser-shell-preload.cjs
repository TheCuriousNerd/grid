const { contextBridge, ipcRenderer } = require('electron');

// Toolbar bridge for the external browser shell page. The shell only issues
// navigation commands for its own window and receives state pushes; the main
// process validates the sender against the shells it created, so this bridge
// grants no authority beyond the window's own chrome.
contextBridge.exposeInMainWorld('gridBrowserShell', Object.freeze({
    async command(action, url = null) {
        return await ipcRenderer.invoke('grid:browser-shell-command', { action, url });
    },
    onState(callback) {
        if (typeof callback !== 'function') return;
        ipcRenderer.on('grid:browser-shell-state', (_event, state) => callback(state));
    }
}));
