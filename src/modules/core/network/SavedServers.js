// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Profile-local bookmarks only. Saving never dials or grants server trust.
export const MAX_SAVED_SERVERS = 64;

export function normalizeSavedServer(address, name = '') {
    if (typeof address !== 'string') throw new Error('Enter a server IP address or hostname.');
    const raw = address.trim();
    if (!raw || raw.length > 260 || /[\s/@?#%\\]/.test(raw)) {
        throw new Error('Save just the IP address or hostname and optional port, without an invite or URL.');
    }
    const parts = raw.match(/^(\[[0-9a-f:.]+\]|[^:\[\]]+)(?::(\d{1,5}))?$/i);
    if (!parts || (parts[2] && (+parts[2] < 1 || +parts[2] > 65535))) {
        throw new Error('Enter a valid host and port (1–65535); put IPv6 addresses in brackets.');
    }
    let host;
    try { host = new URL(`http://${parts[1]}/`).hostname.toLowerCase().replace(/\.$/, ''); }
    catch { throw new Error('Enter a valid IP address or hostname.'); }
    if (!host.startsWith('[')) {
        if (!host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
            throw new Error('Enter a valid IP address or hostname.');
        }
        // Do not turn a mistyped or obfuscated numeric host into a LAN target.
        if (/^[\d.]+$/.test(host) && host !== parts[1]) {
            throw new Error('Enter the complete IP address in dotted form.');
        }
    }
    const target = `${host}${parts[2] ? `:${+parts[2]}` : ''}`;
    return { address: target, name: typeof name === 'string' ? name.trim().slice(0, 80) : '' };
}

export function readSavedServers(value) {
    const entries = new Map();
    for (const item of (Array.isArray(value) ? value.slice(0, MAX_SAVED_SERVERS) : [])) {
        try {
            const server = normalizeSavedServer(item?.address, item?.name);
            entries.set(server.address, server);
        } catch { /* Ignore malformed old profile data. */ }
    }
    return [...entries.values()];
}
