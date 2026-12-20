// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    buildDisplaySourcePickerDataUrl,
    describeDisplaySources,
    parseDisplaySourceChoice
} from './display-source-picker-policy.js';

export const DISPLAY_SOURCE_PICKER_TIMEOUT_MS = 120_000;

function validOwner(owner) {
    return owner !== null
        && (typeof owner === 'object' || typeof owner === 'function');
}

/**
 * Serialize capture pickers per owning Grid window. The task includes source
 * enumeration and post-choice liveness checks so another capture surface
 * cannot race in between those boundaries.
 */
export function createDisplaySourcePickerCoordinator() {
    const active = new WeakMap();
    return {
        isBusy(owner) {
            return validOwner(owner) && active.has(owner);
        },

        async run(owner, task) {
            if (!validOwner(owner) || typeof task !== 'function') {
                throw new TypeError('Display source picker tasks need an owner and function');
            }
            if (active.has(owner)) return { acquired: false, reason: 'busy' };
            const token = {};
            active.set(owner, token);
            try {
                return { acquired: true, value: await task() };
            } finally {
                if (active.get(owner) === token) active.delete(owner);
            }
        }
    };
}

export function chooseDisplaySource(BrowserWindowClass, {
    parent = null,
    sources = [],
    target = 'Grid',
    shared = false,
    shareComputerAudio = false,
    audioUnavailable = false,
    privacyMessage = '',
    signal = null,
    timeoutMs = DISPLAY_SOURCE_PICKER_TIMEOUT_MS
} = {}) {
    if (typeof BrowserWindowClass !== 'function') return Promise.resolve(null);
    if (signal?.aborted === true) return Promise.resolve(null);
    const descriptors = describeDisplaySources(sources);
    if (descriptors.length === 0) return Promise.resolve(null);
    let pickerUrl;
    try {
        pickerUrl = buildDisplaySourcePickerDataUrl(descriptors, {
            target,
            shared,
            shareComputerAudio,
            audioUnavailable,
            privacyMessage
        });
    } catch {
        return Promise.resolve(null);
    }
    if (!pickerUrl) return Promise.resolve(null);
    const candidates = sources.slice(0, descriptors.length);
    return new Promise((resolve) => {
        let settled = false;
        let shown = false;
        let timeoutHandle = null;
        const hasParent = validOwner(parent) && parent.isDestroyed?.() !== true;
        const picker = new BrowserWindowClass({
            ...(hasParent ? { parent, modal: true } : {}),
            title: 'Share a screen or window',
            width: 880,
            height: 680,
            minWidth: 560,
            minHeight: 420,
            show: false,
            autoHideMenuBar: true,
            backgroundColor: '#12151b',
            webPreferences: {
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                webviewTag: false
            }
        });
        const webContents = picker.webContents;
        const parentClosed = () => finish(null);
        const pickerClosed = () => finish(null, { close: false });
        const rendererGone = () => finish(null);
        const aborted = () => finish(null);
        const preventWebview = (event) => event.preventDefault();
        const handleNavigation = (event, url) => {
            event.preventDefault();
            const choice = parseDisplaySourceChoice(url, descriptors.length);
            if (choice === undefined) return;
            finish(choice);
        };
        const finish = (index, { close = true } = {}) => {
            if (settled) return;
            settled = true;
            if (hasParent) parent.removeListener?.('closed', parentClosed);
            picker.removeListener?.('closed', pickerClosed);
            picker.removeListener?.('ready-to-show', reveal);
            webContents.removeListener?.('render-process-gone', rendererGone);
            webContents.removeListener?.('destroyed', rendererGone);
            webContents.removeListener?.('will-attach-webview', preventWebview);
            webContents.removeListener?.('will-navigate', handleNavigation);
            signal?.removeEventListener?.('abort', aborted);
            if (timeoutHandle !== null) clearTimeout(timeoutHandle);
            if (close && picker.isDestroyed?.() !== true) {
                try {
                    picker.close();
                } catch {
                    // Renderer teardown may race the native window close.
                }
            }
            resolve(Number.isInteger(index) ? candidates[index] || null : null);
        };
        const reveal = () => {
            if (settled || shown || picker.isDestroyed?.() === true) return;
            try {
                picker.show();
                shown = true;
            } catch {
                finish(null);
            }
        };
        if (hasParent) parent.once?.('closed', parentClosed);
        picker.once('closed', pickerClosed);
        picker.once('ready-to-show', reveal);
        webContents.once('render-process-gone', rendererGone);
        webContents.once('destroyed', rendererGone);
        signal?.addEventListener?.('abort', aborted, { once: true });
        const boundedTimeoutMs = Number.isFinite(timeoutMs)
            ? Math.max(1, Math.min(DISPLAY_SOURCE_PICKER_TIMEOUT_MS, Math.trunc(timeoutMs)))
            : DISPLAY_SOURCE_PICKER_TIMEOUT_MS;
        timeoutHandle = setTimeout(() => finish(null), boundedTimeoutMs);
        if (signal?.aborted === true) {
            finish(null);
            return;
        }
        webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        webContents.on('will-attach-webview', preventWebview);
        webContents.on('will-navigate', handleNavigation);
        void picker.loadURL(pickerUrl)
            .then(reveal)
            .catch(() => finish(null));
    });
}
