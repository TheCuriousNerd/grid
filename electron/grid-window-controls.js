// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import fs from 'node:fs';
import path from 'node:path';

// This is an installation preference: all Grid windows share it, regardless
// of which profile each renderer unlocks. Browsed-content windows are excluded.
export function registerGridWindowControls({
    ipcMain, auth, windows, createWindow, preferencesPath,
    platform = process.platform
}) {
    let menuBarHidden = false;
    try {
        menuBarHidden = JSON.parse(fs.readFileSync(preferencesPath, 'utf8')).menuBarHidden === true;
    } catch { /* New installations and unreadable preferences keep the menu visible. */ }

    const status = () => ({
        canHideMenuBar: platform === 'win32',
        menuBarHidden: platform === 'win32' && menuBarHidden
    });
    const apply = (win) => {
        if (platform !== 'win32') return;
        // Hiding is explicit, rather than auto-hide (which Alt would reveal).
        win.setAutoHideMenuBar(false);
        win.setMenuBarVisibility(!menuBarHidden);
    };
    ipcMain.handle('grid:new-window', (event) => {
        if (!auth(event)) throw new Error('Not authorized');
        createWindow({ pickProfile: true });
        return { ok: true };
    });
    ipcMain.handle('grid:window-preferences', (event, payload = {}) => {
        if (!auth(event)) throw new Error('Not authorized');
        if (payload?.action === 'status') return status();
        if (payload?.action !== 'set-menu-bar-hidden' || typeof payload.hidden !== 'boolean') {
            throw new Error('Invalid window preference');
        }
        if (platform !== 'win32') throw new Error('Menu bar hiding is only available on Windows');

        // Commit before applying, so a failed write leaves the current state intact.
        fs.mkdirSync(path.dirname(preferencesPath), { recursive: true });
        const temporary = `${preferencesPath}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify({ menuBarHidden: payload.hidden }) + '\n');
        fs.renameSync(temporary, preferencesPath);
        menuBarHidden = payload.hidden;
        for (const win of windows) {
            if (win.isDestroyed()) continue;
            apply(win);
            win.webContents.send('grid:window-preferences-changed', status());
        }
        return status();
    });
    return { apply };
}

export function gridApplicationMenuTemplate({ createWindow, platform = process.platform }) {
    const mac = platform === 'darwin';
    return [
        ...(mac ? [{ role: 'appMenu' }] : []),
        {
            label: '&File',
            submenu: [
                {
                    label: 'New Window',
                    accelerator: 'CmdOrCtrl+N',
                    click: () => createWindow({ pickProfile: true })
                },
                { type: 'separator' },
                { role: 'close' },
                ...(!mac ? [{ role: 'quit' }] : [])
            ]
        },
        { role: 'editMenu' },
        { role: 'viewMenu' },
        { role: 'windowMenu' },
        { role: 'help', submenu: [] }
    ];
}
