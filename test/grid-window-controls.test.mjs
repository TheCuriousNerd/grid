// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gridApplicationMenuTemplate, registerGridWindowControls } from '../electron/grid-window-controls.js';

function fixture(t, { platform = 'win32', contents } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-window-controls-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const preferencesPath = path.join(dir, 'window-preferences.json');
    if (contents !== undefined) fs.writeFileSync(preferencesPath, contents);
    const handlers = new Map(), windows = new Set(), opened = [];
    const register = () => registerGridWindowControls({
        ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
        auth: event => event.trusted,
        windows, createWindow: options => opened.push(options), preferencesPath, platform
    });
    const controls = register();
    const call = payload => handlers.get('grid:window-preferences')({ trusted: true }, payload);
    const addWindow = () => {
        const window = {
            visible: null, autoHide: null, messages: [],
            isDestroyed: () => false,
            setAutoHideMenuBar(value) { this.autoHide = value; },
            setMenuBarVisibility(value) { this.visible = value; },
            webContents: { send: (...args) => window.messages.push(args) }
        };
        windows.add(window);
        controls.apply(window);
        return window;
    };
    return { handlers, windows, opened, register, call, addWindow, preferencesPath };
}

test('File → New Window and its shortcut request a fresh profile picker on every desktop platform', () => {
    for (const platform of ['win32', 'darwin', 'linux']) {
        const opened = [];
        const template = gridApplicationMenuTemplate({ platform, createWindow: options => opened.push(options) });
        const file = template.find(item => item.label === '&File');
        assert.equal(file.submenu[0].label, 'New Window');
        assert.equal(file.submenu[0].accelerator, 'CmdOrCtrl+N');
        file.submenu[0].click();
        assert.deepEqual(opened, [{ pickProfile: true }]);
        assert.ok(template.some(item => item.role === 'editMenu'));
        assert.ok(template.some(item => item.role === 'viewMenu'));
        assert.equal(template.some(item => item.role === 'appMenu'), platform === 'darwin');
    }
});

test('native window commands reject unauthorized frames and invalid payloads', t => {
    const f = fixture(t);
    for (const name of ['grid:new-window', 'grid:window-preferences']) {
        assert.throws(() => f.handlers.get(name)({}), /authorized/);
    }
    for (const payload of [null, {}, { action: 'set-menu-bar-hidden', hidden: 'true' }, { action: 'other' }]) {
        assert.throws(() => f.call(payload), /Invalid/);
    }
    assert.deepEqual(f.opened, []);
    assert.equal(fs.existsSync(f.preferencesPath), false);
    assert.deepEqual(f.handlers.get('grid:new-window')({ trusted: true }), { ok: true });
    assert.deepEqual(f.opened, [{ pickProfile: true }]);
});

test('Windows menu visibility follows the saved preference in current and future Grid windows', t => {
    const f = fixture(t), first = f.addWindow(), second = f.addWindow();
    assert.equal(first.visible, true);
    assert.deepEqual(f.call({ action: 'status' }), { canHideMenuBar: true, menuBarHidden: false });
    assert.deepEqual(f.call({ action: 'set-menu-bar-hidden', hidden: true }), {
        canHideMenuBar: true, menuBarHidden: true
    });
    for (const win of [first, second, f.addWindow()]) {
        assert.equal(win.visible, false);
        assert.equal(win.autoHide, false, 'Alt does not automatically reveal the menu');
    }
    assert.equal(first.messages.at(-1)[1].menuBarHidden, true);
    assert.equal(second.messages.at(-1)[1].menuBarHidden, true);
    const restarted = f.register();
    const next = f.addWindow();
    restarted.apply(next);
    assert.equal(next.visible, false, 'the main process restores the preference after restart');
    f.call({ action: 'set-menu-bar-hidden', hidden: false });
    assert.equal(first.visible, true);
    assert.equal(next.visible, true);
});

test('missing or corrupt preferences keep Windows menus visible', t => {
    for (const contents of [undefined, '{broken', 'null', '{"menuBarHidden":"true"}']) {
        const f = fixture(t, { contents });
        assert.equal(f.addWindow().visible, true);
    }
});

test('a failed preference write leaves visibility and reported state unchanged', t => {
    const f = fixture(t), win = f.addWindow();
    fs.mkdirSync(`${f.preferencesPath}.tmp`);
    assert.throws(() => f.call({ action: 'set-menu-bar-hidden', hidden: true }));
    assert.equal(win.visible, true);
    assert.equal(win.messages.length, 0);
    assert.equal(f.call({ action: 'status' }).menuBarHidden, false);
});

test('macOS and Linux menus ignore saved Windows preferences', t => {
    for (const platform of ['darwin', 'linux']) {
        const f = fixture(t, { platform, contents: '{"menuBarHidden":true}' });
        assert.deepEqual(f.call({ action: 'status' }), { canHideMenuBar: false, menuBarHidden: false });
        assert.equal(f.addWindow().visible, null);
        assert.throws(() => f.call({ action: 'set-menu-bar-hidden', hidden: true }), /Windows/);
    }
});
