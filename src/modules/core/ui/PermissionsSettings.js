// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const PERMISSIONS = [
    ['local-network', 'Local Network', 'Find nearby Grid peers and connect for shared spaces, chat, and file transfers.',
        'If peers are missing even with access enabled, switch Grid Zero off and back on in Local Network.'],
    ['microphone', 'Microphone', 'Use voice chat and allow microphone access for websites you approve.',
        'Turn on the microphone in Hardware to request access for the first time.'],
    ['camera', 'Camera', 'Test your camera and allow video access for websites you approve.',
        'Use the camera test in Hardware to request access for the first time.'],
    ['screen', 'Screen Recording', 'Share a screen or window through Screen Share.',
        'Start Screen Share to request access for the first time.'],
    ['files', 'Files & Folders', 'Open local files you choose, including files in protected folders.',
        'Folder access is granted as needed when you choose files. Grid does not require Full Disk Access.']
];
const STATUS_LABELS = {
    granted: 'Allowed', denied: 'Not allowed', restricted: 'Restricted by macOS',
    'not-determined': 'Not requested', unknown: 'Check in System Settings'
};

export function createPermissionsPane({ host = globalThis.window } = {}) {
    const pane = document.createElement('div');
    pane.className = 'cyb-settings-pane cyb-permissions';
    let disposed = false;
    let revision = 0;
    const bridge = () => host?.gridDesktop?.systemPermissions;
    const intro = document.createElement('div');
    intro.className = 'cyb-settings-description';
    intro.textContent = 'macOS permissions apply to this Grid app on this Mac. Opening Settings does not grant access. After changing access, macOS may require you to quit and reopen Grid.';
    const notice = document.createElement('div');
    notice.className = 'cyb-settings-description';
    notice.setAttribute('role', 'status');
    const refreshButton = document.createElement('button');
    refreshButton.type = 'button';
    refreshButton.className = 'cyb-btn';
    refreshButton.textContent = 'Refresh status';
    pane.append(intro, refreshButton, notice);
    const rows = new Map();
    for (const [id, label, description, help] of PERMISSIONS) {
        const section = document.createElement('section');
        section.className = 'cyb-settings-section';
        const title = document.createElement('div');
        title.className = 'cyb-settings-heading';
        title.textContent = label;
        const text = document.createElement('div');
        text.className = 'cyb-settings-description';
        text.textContent = `${description} ${help}`;
        const status = document.createElement('div');
        status.textContent = 'Checking…';
        status.setAttribute('role', 'status');
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'cyb-btn';
        open.textContent = `Open ${label} Settings`;
        open.disabled = true;
        open.addEventListener('click', async () => {
            open.disabled = true;
            try {
                await bridge().open(id);
                if (!disposed) notice.textContent = `Opened System Settings. Choose Privacy & Security → ${label} if it is not already selected.`;
            } catch {
                if (!disposed) notice.textContent = `Could not open Settings. Open System Settings → Privacy & Security → ${label}.`;
            } finally {
                if (!disposed) open.disabled = false;
            }
        });
        section.append(title, text, status, open);
        pane.appendChild(section);
        rows.set(id, { status, open });
    }
    const refresh = async () => {
        const request = ++revision;
        refreshButton.disabled = true;
        try {
            const result = await bridge()?.status();
            if (disposed || request !== revision) return;
            const supported = result?.supported === true;
            notice.textContent = supported
                ? 'Local Network and folder permissions cannot be checked reliably here. Review them in System Settings.'
                : 'macOS permission shortcuts are available in the Grid desktop app on a Mac. In a browser, manage site permissions using the browser’s address bar.';
            for (const [id, row] of rows) {
                row.open.disabled = !supported;
                row.status.textContent = supported
                    ? (STATUS_LABELS[result.permissions?.[id]] || STATUS_LABELS.unknown)
                    : 'Unavailable in this environment';
            }
        } catch {
            if (disposed || request !== revision) return;
            notice.textContent = 'Could not read permissions. Try Refresh status or open System Settings → Privacy & Security.';
            for (const row of rows.values()) row.status.textContent = 'Status unavailable';
        } finally {
            if (!disposed && request === revision) refreshButton.disabled = false;
        }
    };
    refreshButton.addEventListener('click', refresh);
    host?.addEventListener?.('focus', refresh);
    pane._dispose = () => {
        disposed = true;
        revision++;
        host?.removeEventListener?.('focus', refresh);
    };
    pane._ready = refresh();
    return pane;
}
