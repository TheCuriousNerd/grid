// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import crypto from 'node:crypto';

export const BROADCAST_OUTPUT_TITLE = 'Grid Zero Broadcast';
export const BROADCAST_OUTPUT_PATH = '/broadcast-output.html';
const PREPARE_TTL_MS = 30_000;

export function normalizeBroadcastWindowOptions(raw = {}, previous = {}) {
    const number = (key, fallback, min, max) => {
        const value = raw[key] ?? previous[key] ?? fallback;
        if (!Number.isSafeInteger(value) || value < min || value > max) {
            throw new TypeError(`Broadcast ${key} must be an integer from ${min} to ${max}`);
        }
        return value;
    };
    for (const key of ['borderless', 'transparent']) {
        if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
            throw new TypeError(`Broadcast ${key} must be a boolean`);
        }
    }
    const transparent = raw.transparent ?? previous.transparent ?? false;
    return {
        width: number('width', 1280, 160, 3840),
        height: number('height', 720, 90, 2160),
        borderless: transparent || (raw.borderless ?? previous.borderless ?? false),
        transparent
    };
}

// The renderer may open exactly one prepared, same-origin canvas window.
// Unlike another Grid window, this child has no profile, preload authority,
// engine, networking or VMC receiver. Its opener owns the scene and GL pass.
export function createBroadcastOutputManager({
    ipcMain, auth, preloadPath, now = Date.now,
    createToken = () => crypto.randomBytes(24).toString('hex')
}) {
    const entries = new Map();
    const alive = (child) => !!child && !child.isDestroyed();
    const state = (owner) => {
        const entry = entries.get(owner);
        return {
            open: alive(entry?.child),
            prepared: !!entry?.pending,
            ...(entry?.options || normalizeBroadcastWindowOptions())
        };
    };
    const release = (owner) => {
        const entry = entries.get(owner);
        entries.delete(owner);
        if (alive(entry?.child)) entry.child.destroy();
        return state(owner);
    };
    const prepare = (owner, raw) => {
        const options = normalizeBroadcastWindowOptions(raw);
        const origin = new URL(owner.webContents.getURL()).origin;
        if (!/^http:\/\/localhost(?::\d+)?$/.test(origin)) {
            throw new Error('Broadcast output requires a local Grid window');
        }
        release(owner);
        const token = createToken();
        const url = new URL(BROADCAST_OUTPUT_PATH, origin);
        url.searchParams.set('session', token);
        const entry = {
            options, url: url.href, frameName: `grid-broadcast-${owner.id}-${token}`,
            pending: true, preparedAt: now(), child: null
        };
        entries.set(owner, entry);
        return { ...state(owner), url: entry.url, frameName: entry.frameName };
    };
    const windowOpen = (owner, details) => {
        const entry = entries.get(owner);
        if (!entry?.pending || details.url !== entry.url || details.frameName !== entry.frameName
            || now() - entry.preparedAt > PREPARE_TTL_MS) return { action: 'deny' };
        entry.pending = false;
        const { width, height, borderless, transparent } = entry.options;
        const scale = Math.min(1, 1280 / width, 800 / height);
        return {
            action: 'allow',
            overrideBrowserWindowOptions: {
                title: BROADCAST_OUTPUT_TITLE,
                backgroundColor: transparent ? '#00000000' : '#000000',
                transparent, hasShadow: !transparent,
                width: Math.round(width * scale), height: Math.round(height * scale),
                useContentSize: true, minWidth: 160, minHeight: 90,
                frame: !borderless, roundedCorners: !borderless,
                // Electron does not support resizing transparent windows on
                // every platform. Resolution remains separately configurable.
                resizable: !transparent, fullscreenable: !transparent, autoHideMenuBar: true,
                webPreferences: {
                    sandbox: true, nodeIntegration: false, contextIsolation: true,
                    webviewTag: false, backgroundThrottling: false, preload: preloadPath
                }
            }
        };
    };
    const didCreateWindow = (owner, child, details) => {
        const entry = entries.get(owner);
        if (!entry || entry.pending || details.url !== entry.url || entry.child) {
            child.destroy();
            return;
        }
        entry.child = child;
        child.setTitle(BROADCAST_OUTPUT_TITLE);
        child.setMenu?.(null);
        child.setAspectRatio?.(entry.options.width / entry.options.height);
        child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        // did-create-window fires before Chromium commits the initial page.
        // Permit that exact prepared document; blocking every navigation here
        // strands the child on about:blank with no canvas for the opener.
        const blockNavigation = (event, url) => {
            if (url !== entry.url) event.preventDefault();
        };
        child.webContents.on('will-navigate', blockNavigation);
        child.webContents.on('will-redirect', (event) => event.preventDefault());
        child.webContents.on('page-title-updated', (event) => event.preventDefault());
        child.webContents.once('render-process-gone', () => release(owner));
        child.once('closed', () => {
            if (entries.get(owner) === entry) entries.delete(owner);
        });
    };
    ipcMain.handle('grid:broadcast-output', (event, payload = {}) => {
        const owner = auth(event);
        if (!owner) throw new Error('Broadcast output is not authorized');
        if (payload.action === 'prepare') return prepare(owner, payload);
        if (payload.action === 'close') return release(owner);
        if (payload.action === 'status') return state(owner);
        if (payload.action === 'show') {
            const child = entries.get(owner)?.child;
            if (alive(child)) {
                child.restore?.();
                child.show?.();
                child.focus?.();
            }
            return state(owner);
        }
        if (payload.action === 'configure') {
            const entry = entries.get(owner);
            if (!entry) throw new Error('Open broadcast output first');
            const options = normalizeBroadcastWindowOptions(payload, entry.options);
            if (options.transparent !== entry.options.transparent) {
                throw new Error('Close the output before changing transparency');
            }
            if (options.borderless !== entry.options.borderless) {
                throw new Error('Close the output before changing borderless presentation');
            }
            entry.options = options;
            if (alive(entry.child)) childAspect(entry.child, options);
            return state(owner);
        }
        throw new Error('Unknown broadcast output action');
    });
    return { windowOpen, didCreateWindow, release, getState: state };
}

function childAspect(child, options) {
    child.setAspectRatio?.(options.width / options.height);
}
