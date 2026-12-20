// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSystemPermissionsIpc } from '../electron/system-permissions.js';

function fixture(platform = 'darwin') {
    const handlers = new Map();
    const opened = [];
    const checked = [];
    registerSystemPermissionsIpc({
        ipcMain: { handle: (id, fn) => handlers.set(id, fn) },
        auth: (event) => event.trusted,
        platform,
        shell: { openExternal: async (url) => opened.push(url) },
        systemPreferences: { getMediaAccessStatus: (id) => {
            checked.push(id);
            if (id === 'screen') throw new Error('unavailable');
            return id === 'camera' ? 'denied' : 'granted';
        } }
    });
    return { handlers, opened, checked };
}

test('permission checks preserve unknown status and never request access', () => {
    const f = fixture();
    const state = f.handlers.get('grid:system-permissions-status')({ trusted: true });
    assert.deepEqual(state, { supported: true, permissions: {
        microphone: 'granted', camera: 'denied', screen: 'unknown',
        'local-network': 'unknown', files: 'unknown'
    } });
    assert.deepEqual(f.checked, ['microphone', 'camera', 'screen']);
    assert.deepEqual(f.opened, []);
});

test('permission shortcuts require a trusted Grid frame and a fixed pane id', async () => {
    const f = fixture();
    const open = f.handlers.get('grid:system-permissions-open');
    assert.throws(() => f.handlers.get('grid:system-permissions-status')({}), /authorized/);
    await assert.rejects(open({}, 'camera'), /authorized/);
    for (const id of ['https://example.com', '__proto__', 'constructor', null, {}]) {
        await assert.rejects(open({ trusted: true }, id), /Unknown/);
    }
    assert.deepEqual(f.opened, []);
    await open({ trusted: true }, 'local-network');
    assert.deepEqual(f.opened, ['x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork']);
});

test('other platforms do not call macOS APIs or open settings URLs', async () => {
    const f = fixture('linux');
    assert.equal(f.handlers.get('grid:system-permissions-status')({ trusted: true }).supported, false);
    await assert.rejects(f.handlers.get('grid:system-permissions-open')({ trusted: true }, 'camera'), /macOS/);
    assert.deepEqual(f.checked, []);
    assert.deepEqual(f.opened, []);
});
