// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import fs from 'node:fs';
import path from 'node:path';

const inside = (child, parent, paths = path) => {
    const relative = paths.relative(parent, child);
    return relative === '' || (!relative.startsWith('..') && !paths.isAbsolute(relative));
};

/**
 * Whether a folder may be opened at all. Refused: Grid's own data, a drive or
 * system folder, and any folder that would include the whole home folder.
 */
export function folderRefusal(folder, { home, dataDir, platform = process.platform, env = process.env }) {
    const paths = platform === 'win32' ? path.win32 : path.posix;
    if (typeof folder !== 'string' || !paths.isAbsolute(folder)) return 'Grid could not tell which folder this is.';
    if (paths.parse(folder).root === folder) return 'Choose a folder on this drive, not all of it.';
    if (inside(folder, dataDir, paths) || inside(dataDir, folder, paths)) return 'This folder holds Grid’s own data.';
    if (inside(home, folder, paths)) return 'Choose a folder inside your home folder, not all of it.';
    const system = platform === 'win32'
        ? [env.SystemRoot || 'C:\\Windows', env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramData].filter(Boolean)
        : platform === 'darwin'
            ? ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/private/etc', path.join(home, 'Library')]
            : ['/usr', '/bin', '/sbin', '/etc', '/boot', '/dev', '/proc', '/sys', '/lib', '/lib64'];
    return system.some((entry) => inside(folder, entry, paths)) ? 'This is a system folder.' : null;
}

/**
 * Decides folder access for Grid's own windows. The page can only ask; the
 * question and the switch that stops it are both native, because anything
 * running in the page, an external module included, could click a page button.
 *
 * Every other permission is granted exactly as Electron does with no handler.
 */
export function registerFolderAccess({
    ipcMain, session, dialog, auth, isGridContents, windowFor, preferencesPath, home, dataDir,
    realpath = (folder) => fs.realpathSync.native(folder), platform = process.platform, refusalMs = 1000
}) {
    let ask = true;
    try {
        ask = JSON.parse(fs.readFileSync(preferencesPath, 'utf8')).ask !== false;
    } catch { /* New installations and unreadable preferences keep asking. */ }

    // Until Grid quits. One entry per folder, with one shared question while
    // several requests for it are waiting.
    const answers = new Map();

    async function decide(contents, requested) {
        let folder;
        try {
            folder = realpath(requested);
        } catch {
            return false;
        }
        const refusal = folderRefusal(folder, { home, dataDir, platform });
        const owner = windowFor(contents);
        const show = (options) => owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options);
        if (refusal) {
            await show({ type: 'warning', buttons: ['OK'], noLink: true, title: 'Folder not opened',
                message: 'Grid cannot open this folder.', detail: `${refusal}\n\n${folder}` });
            return false;
        }
        if (!ask) return true;
        if (answers.has(folder)) return await answers.get(folder);
        for (const [allowed, answer] of answers) {
            if (inside(folder, allowed) && await answer) return true;
        }
        const answer = show({
            type: 'question', buttons: ['Allow', 'Don’t Allow'], defaultId: 1, cancelId: 1, noLink: true,
            title: 'Open a folder in Grid',
            message: `Allow Grid to read and change files in “${path.basename(folder)}”?`,
            detail: `${folder}\n\nFiles change only when you save, rename, create or delete them in Grid Editor. `
                + 'Modules you have installed share this access. Grid asks again after a restart.'
        }).then(({ response }) => response === 0, () => false);
        answers.set(folder, answer);
        const allowed = await answer;
        // Chromium asks for reading and then for writing. One "no" answers
        // both; the next click asks again.
        if (!allowed) setTimeout(() => answers.delete(folder), refusalMs).unref?.();
        return allowed;
    }

    session.setPermissionRequestHandler((contents, permission, callback, details = {}) => {
        if (permission !== 'fileSystem' || !details.isDirectory || !isGridContents(contents)) return callback(true);
        decide(contents, details.filePath).then(callback, () => callback(false));
    });

    ipcMain.handle('grid:folder-access', async (event, payload = {}) => {
        const win = auth(event);
        if (!win) throw new Error('Not authorized');
        if (payload?.action === 'status') return { ask };
        if (payload?.action !== 'set-ask' || typeof payload.ask !== 'boolean') throw new Error('Invalid folder preference');
        if (!payload.ask && ask) {
            const { response } = await dialog.showMessageBox(win, {
                type: 'warning', buttons: ['Stop Asking', 'Keep Asking'], defaultId: 1, cancelId: 1, noLink: true,
                title: 'Stop asking about folders?',
                message: 'Grid will open folders without asking you first.',
                detail: 'Any module you install could then read and change files in every folder you have opened '
                    + 'in Grid Editor, without you seeing a question. Only do this if you trust all of your modules.'
            });
            if (response !== 0) return { ask };
        }
        fs.mkdirSync(path.dirname(preferencesPath), { recursive: true });
        const temporary = `${preferencesPath}.tmp`;
        fs.writeFileSync(temporary, `${JSON.stringify({ ask: payload.ask })}\n`);
        fs.renameSync(temporary, preferencesPath);
        ask = payload.ask;
        return { ask };
    });
}
