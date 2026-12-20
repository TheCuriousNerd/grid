// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Boot parameters the renderer reads once, before the profile gate opens.
// Electron maps its own CLI flags onto this query string (electron/main.js) so
// a desktop launcher and a browser URL express the same thing: `--guest
// --discoverable=off` is `?guest=1&discoverable=0`.
//
// Both decisions belong to the gate rather than the main process: entering a
// guest is a profile action, and discoverability has to be stored with the
// profile before the engine connects, not announced afterwards.

const TRUE_VALUES = new Set(['', '1', 'true', 'on', 'yes']);
const FALSE_VALUES = new Set(['0', 'false', 'off', 'no']);

// Unrecognized values are ignored rather than guessed, so a typo in a launcher
// script cannot silently announce a session that asked to stay hidden.
function readFlag(value) {
    if (value === null || value === undefined) return null;
    const normalized = String(value).trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) return true;
    if (FALSE_VALUES.has(normalized)) return false;
    return null;
}

export const LAUNCH_PARAMS = Object.freeze(['guest', 'discoverable']);

export function parseLaunchOptions(search = '') {
    const params = new URLSearchParams(search || '');
    return {
        guest: readFlag(params.get('guest')) === true,
        discoverable: readFlag(params.get('discoverable'))
    };
}

// Switching, locking, or creating a profile must always reach the picker, so
// the launch parameters never survive an explicit session exit.
export function stripLaunchParams(url) {
    for (const param of LAUNCH_PARAMS) url.searchParams.delete(param);
    return url;
}
