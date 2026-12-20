// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.

import { resolveServerApiBase, isLoopbackHostname } from '../../../core/serverEndpoint.js';

const prefix = 'grid-host-trust:';
export function rememberedHosts() {
    try { return Object.keys(localStorage).filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)); }
    catch { return []; }
}
export function forgetHost(origin) { localStorage.removeItem(prefix + origin); }

export async function trustProfileHost(location = globalThis.location, ask = message => globalThis.confirm(message)) {
    const url = new URL(resolveServerApiBase('/api/server-identity', location), location.href);
    if (isLoopbackHostname(url.hostname)) return;
    let identity;
    try {
        const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(6000) });
        if (response.ok) identity = await response.json();
    } catch { /* allow a one-session decision for older hosts */ }
    const pin = /^[a-f0-9]{64}$/.test(identity?.fingerprint) ? identity.fingerprint : '';
    const key = prefix + url.origin;
    let saved;
    try { saved = localStorage.getItem(key); } catch { /* session only */ }
    if (pin && pin === saved) return identity;
    const intro = saved ? 'Warning! This server’s reported identity has changed or is unavailable.\nPreviously ' + saved + '\n' : '';
    const warning = url.protocol === 'http:' ? 'This connection is not encrypted.\n' : '';
    const information = String(identity?.privacy || 'No privacy information provided').slice(0, 1500);
    const approved = await ask(intro + 'Open profiles on ' + url.origin + '?\n' + warning
        + 'The operator stores your profile, spaces, messages and files. Verify the fingerprint separately. '
        + 'Only use a host whose software you trust.\n\n' + (pin || 'Unknown identity — this session only')
        + '\n\nOperator statement (self-reported)\n' + information
        + (pin ? '\n\nContinue and remember this server on this browser?' : '\n\nContinue once?'));
    if (!approved) throw new Error('Server access cancelled before opening profiles.');
    if (pin) try { localStorage.setItem(key, pin); } catch { /* ask again next time */ }
    return identity;
}
