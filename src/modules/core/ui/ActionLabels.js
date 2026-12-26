// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Plain names for bindable actions, shared by Help, Settings → Keybinds and
 * anything else that names a key. `detail` is extra wording for Help, where
 * there is room for it.
 */
const ACTIONS = {
    forward: { group: 'Movement', label: 'Move forward' },
    backward: { group: 'Movement', label: 'Move backward' },
    left: { group: 'Movement', label: 'Strafe left' },
    right: { group: 'Movement', label: 'Strafe right' },
    up: { group: 'Movement', label: 'Fly up / jump in Walk Mode' },
    down: { group: 'Movement', label: 'Crouch on ground / fly down' },
    sprint: { group: 'Movement', label: 'Sprint (hold)' },
    rotateLeft: { group: 'Camera', label: 'Rotate camera left' },
    rotateRight: { group: 'Camera', label: 'Rotate camera right' },
    lookUp: { group: 'Camera', label: 'Tilt camera up' },
    lookDown: { group: 'Camera', label: 'Tilt camera down' },
    toggleHelp: { group: 'Windows', label: 'Help window', detail: '(this one)' },
    toggleMainMenu: { group: 'Windows', label: 'Profile menu', detail: '(switch, create, lock, delete)' },
    toggleSpaceMap: { group: 'Windows', label: 'Space Map' },
    toggleObjectsMenu: { group: 'Windows', label: 'Objects menu' },
    toggleInventory: { group: 'Windows', label: 'Inventory window' },
    toggleCyberdeck: { group: 'Windows', label: 'Cyberdeck', detail: '(profile, avatar, settings, modules, data, system)' },
    toggleFriends: { group: 'Windows', label: 'Friends window', detail: '(list, requests, blocked)' },
    toggleParty: { group: 'Windows', label: 'Party list' },
    toggleNetworkPanel: { group: 'Windows', label: 'Network panel' },
    toggleBrowser: { group: 'Windows', label: 'Web browser window' },
    toggleConsole: { group: 'Windows', label: 'Console' },
    pushToTalk: { group: 'Voice', label: 'Push to talk (hold)' },
    xrToggleMovementMode: { group: 'VR', label: 'Switch VR movement mode' },
    xrTogglePanel: { group: 'VR', label: 'Show or hide the VR panel' }
};

export const KNOWN_ACTIONS = Object.freeze(Object.keys(ACTIONS));

/** An action nobody has named, such as a module's, keeps its own id. */
export function actionLabel(action, { detail = false } = {}) {
    const entry = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
    if (!entry) return action;
    return detail && entry.detail ? `${entry.label} ${entry.detail}` : entry.label;
}

export const ACTION_GROUPS = Object.freeze(['Movement', 'Camera', 'Windows', 'Voice', 'VR', 'Other']);

/** The heading an action is listed under. A module's own actions are Other. */
export function actionGroup(action) {
    return Object.hasOwn(ACTIONS, action) ? ACTIONS[action].group : 'Other';
}

export function formatKeyName(keyCode) {
    const keyMap = {
        'Backquote': '`',
        'Escape': 'ESC',
        'Space': 'SPACE',
        'Enter': 'ENTER',
        'Tab': 'TAB',
        'ShiftLeft': 'L-SHIFT',
        'ShiftRight': 'R-SHIFT',
        'ControlLeft': 'L-CTRL',
        'ControlRight': 'R-CTRL',
        'AltLeft': 'L-ALT',
        'AltRight': 'R-ALT',
        'ArrowUp': '↑',
        'ArrowDown': '↓',
        'ArrowLeft': '←',
        'ArrowRight': '→',
        'PageUp': 'PG UP',
        'PageDown': 'PG DN'
    };

    if (keyMap[keyCode]) return keyMap[keyCode];
    if (keyCode.startsWith('Key')) return keyCode.slice(3);
    if (keyCode.startsWith('Digit')) return keyCode.slice(5);
    return keyCode;
}

/** The first key that runs an action in the live layout, or null when it has none. */
export function keyNameForAction(grid, action) {
    const bindings = grid?.modules?.get?.('core.input')?.api?.getBindings?.() || [];
    const binding = bindings.find((entry) => entry.action === action);
    return binding ? formatKeyName(binding.key) : null;
}
