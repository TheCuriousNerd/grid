// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { folderRefusal, registerFolderAccess } from '../electron/folder-access.js';

function setup(t, { answers = [], saved } = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-folders-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const preferencesPath = path.join(directory, 'data', '.folder-access.json');
    if (saved !== undefined) {
        fs.mkdirSync(path.dirname(preferencesPath));
        fs.writeFileSync(preferencesPath, saved);
    }
    const shown = [];
    let request;
    let ipc;
    const grid = { id: 'grid' };
    registerFolderAccess({
        ipcMain: { handle: (channel, handler) => { assert.equal(channel, 'grid:folder-access'); ipc = handler; } },
        session: { setPermissionRequestHandler: (handler) => { request = handler; } },
        dialog: { showMessageBox: async (...args) => { shown.push(args.at(-1)); return { response: answers.shift() ?? 1 }; } },
        auth: (event) => event.trusted ? { id: 'window' } : null,
        isGridContents: (contents) => contents === grid,
        windowFor: () => ({ id: 'window' }),
        preferencesPath, home: '/home/me', dataDir: '/home/me/.config/grid/grid_data',
        realpath: (folder) => { if (folder.includes('gone')) throw new Error('ENOENT'); return folder.replace('/link', '/home/me'); },
        platform: 'linux', refusalMs: 20
    });
    const ask = (filePath, { contents = grid, permission = 'fileSystem', isDirectory = true } = {}) =>
        new Promise((resolve) => request(contents, permission, resolve, { filePath, isDirectory }));
    const set = (payload, trusted = true) => ipc({ trusted }, payload);
    return { ask, set, shown, preferencesPath };
}

test('every permission other than folders is answered as before', async (t) => {
    const { ask, shown } = setup(t);
    for (const permission of ['media', 'notifications', 'pointerLock', 'fullscreen', 'midi']) {
        assert.equal(await ask('/', { permission }), true);
    }
    assert.equal(await ask('/home/me/a.txt', { isDirectory: false }), true);
    assert.equal(shown.length, 0);
});

test('a folder is asked about once until Grid quits, and a refusal is not remembered', async (t) => {
    const { ask, shown } = setup(t, { answers: [1, 0] });
    assert.equal(await ask('/home/me/project'), false);
    assert.equal(await ask('/home/me/project'), false, 'reading and writing are one question');
    assert.equal(shown.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(await ask('/home/me/project'), true);
    assert.equal(await ask('/home/me/project'), true);
    assert.equal(await ask('/home/me/project/src'), true);
    assert.equal(shown.length, 2);
    assert.equal(await ask('/home/me/project-two'), false, 'a similar name is another folder');
    assert.equal(shown.length, 3);
    assert.equal(shown[0].defaultId, 1);
    assert.equal(shown[0].cancelId, 1);
});

test('requests waiting on the same folder share one question', async (t) => {
    const { ask, shown } = setup(t, { answers: [0] });
    assert.deepEqual(await Promise.all([ask('/home/me/p'), ask('/home/me/p')]), [true, true]);
    assert.equal(shown.length, 1);
});

test('home, system folders, Grid’s own data and links to them are refused', async (t) => {
    const { ask, shown } = setup(t, { saved: '{"ask":false}' });
    for (const folder of ['/', '/home', '/home/me', '/etc/ssl', '/home/me/.config/grid/grid_data', '/home/me/.config', '/link', '/gone']) {
        assert.equal(await ask(folder), false, folder);
    }
    assert.ok(shown.every((options) => options.type === 'warning' && options.buttons.length === 1));
    const mac = { home: '/Users/me', dataDir: '/Users/me/Library/Application Support/grid/grid_data', platform: 'darwin' };
    assert.ok(folderRefusal('/Users/me/Library/Preferences', mac));
    assert.equal(folderRefusal('/Users/me/GitHub/project', mac), null);
    assert.equal(folderRefusal('/Volumes/Disk/project', mac), null);
    assert.ok(folderRefusal('relative', mac));
});

test('asking stops only after the native warning, and survives a restart', async (t) => {
    const { ask, set, shown, preferencesPath } = setup(t, { answers: [1, 0] });
    assert.deepEqual(await set({ action: 'status' }), { ask: true });
    assert.deepEqual(await set({ action: 'set-ask', ask: false }), { ask: true }, 'Keep Asking');
    assert.equal(fs.existsSync(preferencesPath), false);
    assert.deepEqual(await set({ action: 'set-ask', ask: false }), { ask: false });
    assert.match(shown[1].detail, /module/i);
    assert.deepEqual(JSON.parse(fs.readFileSync(preferencesPath, 'utf8')), { ask: false });
    assert.equal(await ask('/home/me/project'), true);
    assert.equal(shown.length, 2);
    assert.deepEqual(await set({ action: 'set-ask', ask: true }), { ask: true }, 'turning it back on needs no warning');
    assert.equal(shown.length, 2);
    await assert.rejects(set({ action: 'set-ask', ask: 'no' }), /Invalid/);
    await assert.rejects(set({ action: 'status' }, false), /Not authorized/);
});

test('an unreadable preference keeps asking', async (t) => {
    const { set } = setup(t, { saved: '{broken' });
    assert.deepEqual(await set({ action: 'status' }), { ask: true });
});

test('a whole Windows drive is refused, a folder on it is not', () => {
    const windows = { home: 'C:\\Users\\me', dataDir: 'C:\\Users\\me\\AppData\\Roaming\\grid\\grid_data', platform: 'win32', env: {} };
    for (const folder of ['C:\\', 'D:\\', '\\\\server\\share\\', 'C:\\Users', 'c:\\windows\\System32']) {
        assert.ok(folderRefusal(folder, windows), folder);
    }
    for (const folder of ['D:\\project', 'C:\\Users\\me\\project', '\\\\server\\share\\project']) {
        assert.equal(folderRefusal(folder, windows), null, folder);
    }
});
