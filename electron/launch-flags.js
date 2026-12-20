// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Command-line flags that decide how a Grid window starts up. They are
// forwarded to the renderer as boot parameters (see src/core/launchOptions.js)
// because the profile gate owns both decisions: entering a guest is a profile
// action, and discoverability has to be stored with the profile before the
// engine connects.
//
//   electron electron/main.js --guest
//   electron electron/main.js --guest --discoverable=off
//   electron electron/main.js --hidden

const TRUE_VALUES = new Set(['', '1', 'true', 'on', 'yes']);
const FALSE_VALUES = new Set(['0', 'false', 'off', 'no']);

// A bare `--guest` or `--discoverable` means on. Anything the renderer's parser
// would not accept returns null and the flag is ignored, so `--guest=maybe`
// cannot bypass the picker and `--discoverable=maybe` cannot announce a session
// that meant to stay hidden.
function readFlagValue(value) {
    if (value === undefined) return true;
    const normalized = String(value).trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) return true;
    if (FALSE_VALUES.has(normalized)) return false;
    return null;
}

export function parseLaunchFlags(argv = []) {
    const flags = { guest: false, discoverable: null, ignored: [] };
    // argv[0] is the executable, and in development argv[1] is this script.
    // Neither can collide with a `--` flag name.
    for (const arg of argv.slice(1)) {
        const raw = String(arg);
        const separator = raw.indexOf('=');
        const name = separator === -1 ? raw : raw.slice(0, separator);
        const value = separator === -1 ? undefined : raw.slice(separator + 1);
        switch (name) {
            case '--guest': {
                const parsed = readFlagValue(value);
                if (parsed === null) flags.ignored.push(raw);
                else flags.guest = parsed;
                break;
            }
            case '--discoverable': {
                const parsed = readFlagValue(value);
                if (parsed === null) flags.ignored.push(raw);
                else flags.discoverable = parsed;
                break;
            }
            case '--no-discoverable':
            case '--hidden':
                flags.discoverable = false;
                break;
            default:
                break;
        }
    }
    return flags;
}

export function launchQueryParams(flags = {}) {
    const params = {};
    if (flags.guest) params.guest = '1';
    if (flags.discoverable !== null && flags.discoverable !== undefined) {
        params.discoverable = flags.discoverable ? '1' : '0';
    }
    return params;
}

// The flags describe this launch, not every window. The first window carries
// them in its URL, where an ordinary reload still finds them, and the renderer
// drops them itself when the user switches or locks a profile. Windows opened
// after that — macOS keeps the app alive once its last window closes — must
// reach the picker instead of dropping back into the guest.
export function spendLaunchFlags(flags = {}) {
    return { guest: false, discoverable: null, ignored: flags.ignored || [] };
}
