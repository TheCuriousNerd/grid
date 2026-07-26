// Command-line flags that decide how a Grid window starts up. They are
// forwarded to the renderer as boot parameters (see src/core/launchOptions.js)
// because the profile gate owns both decisions: entering a guest is a profile
// action, and discoverability has to be stored with the profile before the
// engine connects.
//
//   electron electron/main.js --guest
//   electron electron/main.js --guest --discoverable=off
//   electron electron/main.js --hidden

const FALSE_VALUES = new Set(['0', 'false', 'off', 'no']);

// A bare `--discoverable` means on. Only the explicit negative spellings turn
// it off, so a mistyped value can never quietly hide a session that asked to be
// visible — or announce one that asked to stay hidden, which the renderer's own
// parser refuses for the same reason.
function readFlagValue(value) {
    if (value === undefined) return true;
    return !FALSE_VALUES.has(String(value).trim().toLowerCase());
}

export function parseLaunchFlags(argv = []) {
    const flags = { guest: false, discoverable: null };
    // argv[0] is the executable, and in development argv[1] is this script.
    // Neither can collide with a `--` flag name.
    for (const arg of argv.slice(1)) {
        const raw = String(arg);
        const separator = raw.indexOf('=');
        const name = separator === -1 ? raw : raw.slice(0, separator);
        const value = separator === -1 ? undefined : raw.slice(separator + 1);
        switch (name) {
            case '--guest':
                flags.guest = readFlagValue(value);
                break;
            case '--discoverable':
                flags.discoverable = readFlagValue(value);
                break;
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
