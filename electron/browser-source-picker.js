import {
    buildBrowsedDisplaySourcePickerHtml,
    describeBrowsedDisplaySources,
    parseBrowsedDisplaySourceChoice
} from './browser-source-picker-policy.js';

export function chooseBrowsedDisplaySource(BrowserWindowClass, {
    parent = null,
    sources = [],
    origin = '',
    shared = false,
    shareComputerAudio = false,
    audioUnavailable = false
} = {}) {
    if (typeof BrowserWindowClass !== 'function') return Promise.resolve(null);
    const descriptors = describeBrowsedDisplaySources(sources);
    if (descriptors.length === 0) return Promise.resolve(null);
    return new Promise((resolve) => {
        let settled = false;
        const picker = new BrowserWindowClass({
            ...(parent && !parent.isDestroyed() ? { parent, modal: true } : {}),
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
        const finish = (index, { close = true } = {}) => {
            if (settled) return;
            settled = true;
            if (close && !picker.isDestroyed()) picker.close();
            resolve(Number.isInteger(index) ? sources[index] || null : null);
        };
        picker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        picker.webContents.on('will-attach-webview', (event) => event.preventDefault());
        picker.webContents.on('will-navigate', (event, url) => {
            event.preventDefault();
            const choice = parseBrowsedDisplaySourceChoice(url, descriptors.length);
            if (choice === undefined) return;
            finish(choice);
        });
        picker.once('closed', () => finish(null, { close: false }));
        picker.once('ready-to-show', () => picker.show());
        const html = buildBrowsedDisplaySourcePickerHtml(descriptors, {
            origin,
            shared,
            shareComputerAudio,
            audioUnavailable
        });
        void picker.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
            .catch(() => finish(null));
    });
}
