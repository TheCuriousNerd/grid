// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// The renderer selects an id, never an arbitrary URL or System Settings pane.
const PANES = new Map([
    ['microphone', 'Privacy_Microphone'],
    ['camera', 'Privacy_Camera'],
    ['screen', 'Privacy_ScreenCapture'],
    ['local-network', 'Privacy_LocalNetwork'],
    ['files', 'Privacy_FilesAndFolders']
]);
const MEDIA = new Set(['microphone', 'camera', 'screen']);
const STATUSES = new Set(['granted', 'denied', 'restricted', 'not-determined', 'unknown']);

export function registerSystemPermissionsIpc({ ipcMain, auth, systemPreferences, shell,
    platform = process.platform }) {
    ipcMain.handle('grid:system-permissions-status', (event) => {
        if (!auth(event)) throw new Error('System permissions are not authorized');
        const supported = platform === 'darwin';
        const permissions = {};
        for (const id of PANES.keys()) {
            let status = 'unknown';
            if (supported && MEDIA.has(id)) {
                try {
                    const value = systemPreferences.getMediaAccessStatus(id);
                    if (STATUSES.has(value)) status = value;
                } catch { /* An unavailable check must not imply permission. */ }
            }
            permissions[id] = status;
        }
        return { supported, permissions };
    });
    ipcMain.handle('grid:system-permissions-open', async (event, id) => {
        if (!auth(event)) throw new Error('System permissions are not authorized');
        if (platform !== 'darwin') throw new Error('These shortcuts require macOS');
        if (!PANES.has(id)) throw new Error('Unknown system permission');
        await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${PANES.get(id)}`);
        return true;
    });
}
