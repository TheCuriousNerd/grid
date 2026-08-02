import { spawn as defaultSpawnProcess } from 'node:child_process';
import { existsSync as defaultExistsSync } from 'node:fs';
import { homedir as defaultHomeDir } from 'node:os';
import { posix, win32 } from 'node:path';

export const RUSTDESK_IPC_CHANNELS = Object.freeze({
    status: 'grid:rustdesk-status',
    launch: 'grid:rustdesk-launch'
});

const ipcRegistrations = new WeakMap();
const COMMON_LAUNCH_ENV = Object.freeze([
    'HOME',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'TMP',
    'TEMP'
]);
const PLATFORM_LAUNCH_ENV = Object.freeze({
    darwin: [],
    linux: [
        'DISPLAY',
        'WAYLAND_DISPLAY',
        'XDG_RUNTIME_DIR',
        'XDG_SESSION_TYPE',
        'XDG_CURRENT_DESKTOP',
        'DBUS_SESSION_BUS_ADDRESS',
        'XAUTHORITY'
    ],
    win32: [
        'SystemRoot',
        'WINDIR',
        'USERPROFILE',
        'HOMEDRIVE',
        'HOMEPATH',
        'APPDATA',
        'LOCALAPPDATA'
    ]
});

function candidate(id, executable, { kind = 'native', scope = 'system' } = {}) {
    return Object.freeze({ id, executable, kind, scope });
}

function absoluteHome(platform, homeDir) {
    if (typeof homeDir !== 'string' || !homeDir.trim()) return null;
    const pathApi = platform === 'win32' ? win32 : posix;
    return pathApi.isAbsolute(homeDir) ? pathApi.normalize(homeDir) : null;
}

/**
 * Resolve the complete RustDesk executable allowlist for one platform.
 *
 * This is deliberately pure: it does not inspect PATH, environment install
 * roots, the registry, desktop files, or renderer-supplied values. Supporting
 * another installation location therefore requires an explicit code change.
 */
export function resolveRustDeskCandidates({
    platform = process.platform,
    homeDir = defaultHomeDir()
} = {}) {
    const home = absoluteHome(platform, homeDir);
    let candidates = [];

    if (platform === 'darwin') {
        candidates = [
            candidate(
                'macos-system-app',
                '/Applications/RustDesk.app/Contents/MacOS/RustDesk',
                { kind: 'app' }
            )
        ];
        if (home) {
            candidates.push(candidate(
                'macos-user-app',
                posix.join(home, 'Applications/RustDesk.app/Contents/MacOS/RustDesk'),
                { kind: 'app', scope: 'user' }
            ));
        }
    } else if (platform === 'win32') {
        candidates = [
            candidate(
                'windows-program-files',
                win32.join('C:\\', 'Program Files', 'RustDesk', 'rustdesk.exe')
            ),
            candidate(
                'windows-program-files-x86',
                win32.join('C:\\', 'Program Files (x86)', 'RustDesk', 'rustdesk.exe')
            )
        ];
    } else if (platform === 'linux') {
        candidates = [
            candidate('linux-system-bin', '/usr/bin/rustdesk'),
            candidate('linux-local-bin', '/usr/local/bin/rustdesk'),
            candidate(
                'linux-system-flatpak',
                '/var/lib/flatpak/exports/bin/com.rustdesk.RustDesk',
                { kind: 'flatpak' }
            )
        ];
        if (home) {
            candidates.push(candidate(
                'linux-user-flatpak',
                posix.join(
                    home,
                    '.local/share/flatpak/exports/bin/com.rustdesk.RustDesk'
                ),
                { kind: 'flatpak', scope: 'user' }
            ));
        }
    }

    const seen = new Set();
    return Object.freeze(candidates.filter(({ executable }) => {
        if (seen.has(executable)) return false;
        seen.add(executable);
        return true;
    }));
}

/**
 * Main-process-only detection. The returned object contains an executable
 * path and must never cross IPC; createRustDeskAdapter exposes a redacted
 * status instead.
 */
export function detectRustDeskInstallation({
    platform = process.platform,
    homeDir = defaultHomeDir(),
    existsSync = defaultExistsSync
} = {}) {
    for (const installation of resolveRustDeskCandidates({ platform, homeDir })) {
        try {
            if (existsSync(installation.executable)) return installation;
        } catch {
            // An unreadable candidate is indistinguishable from a missing one.
        }
    }
    return null;
}

function isEmptyRequest(payload) {
    if (payload === undefined || payload === null) return true;
    return typeof payload === 'object'
        && !Array.isArray(payload)
        && Object.keys(payload).length === 0;
}

function requireEmptyRequest(payload) {
    if (!isEmptyRequest(payload)) {
        throw new Error('RustDesk launch options are not supported');
    }
}

export function rustDeskLaunchEnvironment({
    platform = process.platform,
    env = process.env
} = {}) {
    const allowed = [
        ...COMMON_LAUNCH_ENV,
        ...(PLATFORM_LAUNCH_ENV[platform] || [])
    ];
    const result = {};
    for (const key of allowed) {
        const value = env?.[key];
        if (typeof value === 'string' && value.length <= 4096 && !value.includes('\0')) {
            result[key] = value;
        }
    }
    result.PATH = platform === 'win32'
        ? 'C:\\Windows\\System32;C:\\Windows'
        : platform === 'darwin'
            ? '/usr/bin:/bin:/usr/sbin:/sbin'
            : '/usr/local/bin:/usr/bin:/bin';
    return result;
}

function launchDetectedInstallation(installation, spawnProcess, {
    platform,
    env
}) {
    const pathApi = platform === 'win32' ? win32 : posix;
    let child;
    try {
        child = spawnProcess(installation.executable, [], {
            detached: true,
            shell: false,
            stdio: 'ignore',
            cwd: pathApi.dirname(installation.executable),
            env: rustDeskLaunchEnvironment({ platform, env })
        });
    } catch (error) {
        return Promise.reject(error);
    }

    if (!child || typeof child.once !== 'function') {
        child?.unref?.();
        return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        child.once('error', (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        });
        child.once('spawn', () => {
            if (settled) return;
            settled = true;
            child.unref?.();
            resolve();
        });
    });
}

/**
 * Create the main-process RustDesk adapter.
 *
 * Neither method returns a candidate, executable, launch argument, process
 * handle, remote ID, or password. Detection runs again at launch time so a
 * stale availability result cannot authorize a removed or replaced location.
 */
export function createRustDeskAdapter({
    platform = process.platform,
    homeDir = defaultHomeDir(),
    existsSync = defaultExistsSync,
    spawnProcess = defaultSpawnProcess,
    env = process.env,
    logger = console
} = {}) {
    const candidates = resolveRustDeskCandidates({ platform, homeDir });
    const detect = () => detectRustDeskInstallation({
        platform,
        homeDir,
        existsSync
    });

    return Object.freeze({
        status(payload) {
            requireEmptyRequest(payload);
            return {
                supported: candidates.length > 0,
                available: !!detect()
            };
        },

        async launch(payload) {
            requireEmptyRequest(payload);
            const installation = detect();
            if (!installation) {
                return {
                    launched: false,
                    reason: 'not-installed'
                };
            }

            try {
                await launchDetectedInstallation(installation, spawnProcess, {
                    platform,
                    env
                });
            } catch (error) {
                // Keep the executable path and OS error in the main process.
                // Even the logger receives only the allowlist id and error code.
                logger?.warn?.(
                    '[RustDesk] Launch failed',
                    installation.id,
                    typeof error?.code === 'string' ? error.code : 'unknown'
                );
                throw new Error('RustDesk could not be launched');
            }

            return { launched: true };
        }
    });
}

/**
 * Register the narrow renderer bridge. `authorizedGridWindow` must apply the
 * same sender/generation checks as Grid's other Electron IPC surfaces.
 */
export function registerRustDeskIpc({
    ipcMain,
    authorizedGridWindow,
    adapter
} = {}) {
    if (!ipcMain?.handle || !ipcMain?.removeHandler) {
        throw new TypeError('RustDesk IPC requires ipcMain handle/removeHandler');
    }
    if (typeof authorizedGridWindow !== 'function') {
        throw new TypeError('RustDesk IPC requires an authorized window resolver');
    }
    if (!adapter?.status || !adapter?.launch) {
        throw new TypeError('RustDesk IPC requires an adapter');
    }

    ipcRegistrations.get(ipcMain)?.dispose();

    const authorize = (event) => {
        if (!authorizedGridWindow(event)) {
            throw new Error('RustDesk request is not authorized');
        }
    };
    const handlers = {
        [RUSTDESK_IPC_CHANNELS.status]: (event, payload) => {
            authorize(event);
            return adapter.status(payload);
        },
        [RUSTDESK_IPC_CHANNELS.launch]: async (event, payload) => {
            authorize(event);
            return await adapter.launch(payload);
        }
    };

    const registered = [];
    try {
        for (const [channel, handler] of Object.entries(handlers)) {
            ipcMain.handle(channel, handler);
            registered.push(channel);
        }
    } catch (error) {
        for (const channel of registered) ipcMain.removeHandler(channel);
        throw error;
    }

    let active = true;
    const registration = {
        dispose() {
            if (!active) return;
            active = false;
            if (ipcRegistrations.get(ipcMain) !== registration) return;
            for (const channel of registered) ipcMain.removeHandler(channel);
            ipcRegistrations.delete(ipcMain);
        }
    };
    ipcRegistrations.set(ipcMain, registration);
    return registration.dispose;
}

/**
 * Convenience setup for electron/main.js. Electron primitives stay injected,
 * keeping candidate and policy tests independent from the Electron runtime.
 */
export function setupRustDeskIntegration({
    ipcMain,
    authorizedGridWindow,
    ...adapterOptions
} = {}) {
    const adapter = createRustDeskAdapter(adapterOptions);
    const dispose = registerRustDeskIpc({
        ipcMain,
        authorizedGridWindow,
        adapter
    });
    return Object.freeze({ adapter, dispose });
}
