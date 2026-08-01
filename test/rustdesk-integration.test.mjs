import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import {
    RUSTDESK_IPC_CHANNELS,
    createRustDeskAdapter,
    detectRustDeskInstallation,
    registerRustDeskIpc,
    resolveRustDeskCandidates,
    rustDeskLaunchEnvironment,
    setupRustDeskIntegration
} from '../electron/rustdesk.js';

const quietLogger = { warn() {} };

function executablePaths(options) {
    return resolveRustDeskCandidates(options).map(({ executable }) => executable);
}

function spawnedChild() {
    const child = new EventEmitter();
    child.unrefCalls = 0;
    child.unref = () => { child.unrefCalls++; };
    queueMicrotask(() => child.emit('spawn'));
    return child;
}

function fakeIpcMain() {
    const handlers = new Map();
    return {
        handlers,
        handle(channel, handler) {
            if (handlers.has(channel)) throw new Error(`duplicate ${channel}`);
            handlers.set(channel, handler);
        },
        removeHandler(channel) {
            handlers.delete(channel);
        }
    };
}

test('candidate resolution uses only explicit platform installation roots', () => {
    assert.deepEqual(executablePaths({
        platform: 'darwin',
        homeDir: '/Users/alex'
    }), [
        '/Applications/RustDesk.app/Contents/MacOS/RustDesk',
        '/Users/alex/Applications/RustDesk.app/Contents/MacOS/RustDesk'
    ]);

    assert.deepEqual(executablePaths({
        platform: 'win32',
        homeDir: 'C:\\Users\\alex'
    }), [
        'C:\\Program Files\\RustDesk\\rustdesk.exe',
        'C:\\Program Files (x86)\\RustDesk\\rustdesk.exe'
    ]);

    assert.deepEqual(executablePaths({
        platform: 'linux',
        homeDir: '/home/alex'
    }), [
        '/usr/bin/rustdesk',
        '/usr/local/bin/rustdesk',
        '/var/lib/flatpak/exports/bin/com.rustdesk.RustDesk',
        '/home/alex/.local/share/flatpak/exports/bin/com.rustdesk.RustDesk'
    ]);

    assert.deepEqual(resolveRustDeskCandidates({
        platform: 'freebsd',
        homeDir: '/home/alex'
    }), []);
});

test('relative homes cannot expand the executable allowlist', () => {
    assert.deepEqual(executablePaths({
        platform: 'darwin',
        homeDir: 'Applications/Elsewhere'
    }), [
        '/Applications/RustDesk.app/Contents/MacOS/RustDesk'
    ]);
    assert.deepEqual(executablePaths({
        platform: 'linux',
        homeDir: '../attacker-controlled'
    }), [
        '/usr/bin/rustdesk',
        '/usr/local/bin/rustdesk',
        '/var/lib/flatpak/exports/bin/com.rustdesk.RustDesk'
    ]);
});

test('detection selects the first existing allowlisted candidate', () => {
    const checked = [];
    const detected = detectRustDeskInstallation({
        platform: 'linux',
        homeDir: '/home/alex',
        existsSync(path) {
            checked.push(path);
            if (path === '/usr/bin/rustdesk') throw new Error('unreadable');
            return path === '/var/lib/flatpak/exports/bin/com.rustdesk.RustDesk';
        }
    });

    assert.equal(detected.id, 'linux-system-flatpak');
    assert.deepEqual(checked, [
        '/usr/bin/rustdesk',
        '/usr/local/bin/rustdesk',
        '/var/lib/flatpak/exports/bin/com.rustdesk.RustDesk'
    ]);
});

test('status and launch responses never disclose installation paths', async () => {
    const calls = [];
    const installedPath = '/Applications/RustDesk.app/Contents/MacOS/RustDesk';
    const adapter = createRustDeskAdapter({
        platform: 'darwin',
        homeDir: '/Users/alex',
        existsSync: (path) => path === installedPath,
        env: {
            HOME: '/Users/alex',
            USER: 'alex',
            TMPDIR: '/private/tmp/session/',
            GH_TOKEN: 'must-not-leak'
        },
        spawnProcess(executable, args, options) {
            calls.push({ executable, args, options });
            return spawnedChild();
        },
        logger: quietLogger
    });

    const status = adapter.status();
    const launched = await adapter.launch({});
    assert.deepEqual(status, { supported: true, available: true });
    assert.deepEqual(launched, { launched: true });
    assert.ok(!JSON.stringify({ status, launched }).includes('/Applications'));
    assert.deepEqual(calls, [{
        executable: installedPath,
        args: [],
        options: {
            detached: true,
            shell: false,
            stdio: 'ignore',
            cwd: '/Applications/RustDesk.app/Contents/MacOS',
            env: {
                HOME: '/Users/alex',
                USER: 'alex',
                TMPDIR: '/private/tmp/session/',
                PATH: '/usr/bin:/bin:/usr/sbin:/sbin'
            }
        }
    }]);
});

test('launch environment excludes Grid credentials and repo-specific variables', () => {
    const launchEnv = rustDeskLaunchEnvironment({
        platform: 'linux',
        env: {
            HOME: '/home/alex',
            USER: 'alex',
            DISPLAY: ':0',
            XDG_RUNTIME_DIR: '/run/user/1000',
            GH_TOKEN: 'secret',
            GITHUB_TOKEN: 'secret',
            OPENAI_API_KEY: 'secret',
            NODE_OPTIONS: '--require attacker.js',
            npm_config_userconfig: '/tmp/attacker-npmrc'
        }
    });

    assert.deepEqual(launchEnv, {
        HOME: '/home/alex',
        USER: 'alex',
        DISPLAY: ':0',
        XDG_RUNTIME_DIR: '/run/user/1000',
        PATH: '/usr/local/bin:/usr/bin:/bin'
    });
    assert.equal(JSON.stringify(launchEnv).includes('secret'), false);
});

test('launch re-detects and refuses missing installations without spawning', async () => {
    let installed = true;
    let spawnCalls = 0;
    const adapter = createRustDeskAdapter({
        platform: 'linux',
        homeDir: '/home/alex',
        existsSync: (path) => installed && path === '/usr/bin/rustdesk',
        spawnProcess() {
            spawnCalls++;
            return spawnedChild();
        },
        logger: quietLogger
    });

    assert.equal(adapter.status().available, true);
    installed = false;
    assert.deepEqual(await adapter.launch(), {
        launched: false,
        reason: 'not-installed'
    });
    assert.equal(spawnCalls, 0);
});

test('launch accepts no renderer path, remote ID, password, or arguments', async () => {
    let spawnCalls = 0;
    const adapter = createRustDeskAdapter({
        platform: 'win32',
        existsSync: () => true,
        spawnProcess() {
            spawnCalls++;
            return spawnedChild();
        },
        logger: quietLogger
    });

    for (const payload of [
        { path: 'C:\\Temp\\rustdesk.exe' },
        { id: '123 456 789' },
        { password: 'secret' },
        { args: ['--password', 'secret'] },
        ['--get-id']
    ]) {
        await assert.rejects(
            adapter.launch(payload),
            /launch options are not supported/
        );
    }
    assert.equal(spawnCalls, 0);
});

test('launch failures are redacted before reaching the renderer', async () => {
    const installedPath = '/usr/bin/rustdesk';
    const adapter = createRustDeskAdapter({
        platform: 'linux',
        existsSync: (path) => path === installedPath,
        spawnProcess() {
            const child = new EventEmitter();
            queueMicrotask(() => {
                const error = new Error(`EACCES spawning ${installedPath}`);
                error.code = 'EACCES';
                child.emit('error', error);
            });
            return child;
        },
        logger: quietLogger
    });

    await assert.rejects(
        adapter.launch(),
        (error) => {
            assert.equal(error.message, 'RustDesk could not be launched');
            assert.ok(!error.message.includes(installedPath));
            return true;
        }
    );
});

test('IPC registration authorizes both verbs and disposes both handlers', async () => {
    const ipcMain = fakeIpcMain();
    const spawnCalls = [];
    const adapter = createRustDeskAdapter({
        platform: 'linux',
        existsSync: (path) => path === '/usr/bin/rustdesk',
        spawnProcess(executable, args) {
            spawnCalls.push({ executable, args });
            return spawnedChild();
        },
        logger: quietLogger
    });
    const dispose = registerRustDeskIpc({
        ipcMain,
        authorizedGridWindow: (event) => event.sender === 'grid' ? {} : null,
        adapter
    });

    const statusHandler = ipcMain.handlers.get(RUSTDESK_IPC_CHANNELS.status);
    const launchHandler = ipcMain.handlers.get(RUSTDESK_IPC_CHANNELS.launch);
    assert.deepEqual(statusHandler({ sender: 'grid' }), {
        supported: true,
        available: true
    });
    await assert.rejects(
        launchHandler({ sender: 'other' }, {}),
        /not authorized/
    );
    await assert.rejects(
        launchHandler({ sender: 'grid' }, { id: 'remote-id' }),
        /launch options are not supported/
    );
    assert.deepEqual(await launchHandler({ sender: 'grid' }, {}), {
        launched: true
    });
    assert.deepEqual(spawnCalls, [{
        executable: '/usr/bin/rustdesk',
        args: []
    }]);

    dispose();
    assert.equal(ipcMain.handlers.size, 0);
});

test('setup replaces an earlier registration without an old disposer removing it', () => {
    const ipcMain = fakeIpcMain();
    const common = {
        ipcMain,
        authorizedGridWindow: () => ({}),
        platform: 'freebsd',
        existsSync: () => false,
        logger: quietLogger
    };
    const first = setupRustDeskIntegration(common);
    const second = setupRustDeskIntegration(common);

    assert.equal(ipcMain.handlers.size, 2);
    first.dispose();
    assert.equal(ipcMain.handlers.size, 2);
    second.dispose();
    assert.equal(ipcMain.handlers.size, 0);
});
