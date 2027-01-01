// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { CANVAS_TOOLS, SPATIAL_TOOLS } from './PointerPalette.js';
import { createGraphicsResourcePane } from './FileDataView.js';
import { createAvatarLimitSettings } from './AvatarLimitSettings.js';
import { AUTO_HIDE_BUTTONS_SETTING } from './ButtonAutoHide.js';
/**
 * SettingsView - the Cyberdeck's Settings tab.
 *
 * Seven sub-tabs behind one serializable id, mirroring the Data tab's shell in
 * FileDataView:
 *   general  — core preferences
 *              (controls, placement, inventory, deletion, startup space)
 *   graphics — avatar presets, rendering/shadows, model and image budgets
 *   keybinds — the key layout, one row per action
 *   hardware — controllers/peripherals, sound devices, voice, and camera testing
 *   permissions — operating-system permission status and settings shortcuts
 *   ui       — interface preferences, buttons, and panels
 *   modules  — settings contributed by installed modules through
 *              core.ui's registerSettingsSection (sections flagged
 *              system:true render in the deck's System tab instead)
 *
 * Keybinds used to be the tail of General, which meant scrolling past every
 * preference to reach the one surface people open Settings for most. It is its
 * own tab now; the ids here are what a placed deck serializes, so an older
 * window that remembers 'general' still opens on a tab that exists.
 *
 * These surfaces used to live in the Escape menu, which now owns nothing but
 * the profile session.
 */

import { ACTION_GROUPS, actionGroup, actionLabel, formatKeyName } from './ActionLabels.js';
import { createHardwarePane } from './SoundSettings.js';
import { createPermissionsPane } from './PermissionsSettings.js';
import { appendIconLabel, isGridIconToken, renderIconValue, setGridIcon } from './icons/GridIcon.js';
import { enableTabStripWheelScroll } from './TabStripScroll.js';
import { createSettingsSearch, revealSetting } from './SettingsSearch.js';
import {
    GRID_AUTHOR,
    GRID_PRODUCT_NAME,
    GRID_DISPLAY_VERSION
} from '../../../core/appInfo.js';
import {
    DEFAULT_SELECTION_DRAG_COLOR,
    DEFAULT_SELECTION_HIGHLIGHT_COLOR,
    SELECTION_DRAG_COLOR_SETTING,
    SELECTION_HIGHLIGHT_COLOR_SETTING,
    normalizeSelectionColor
} from './SelectionAppearance.js';
import {
    CONFIRM_GROUP_OBJECT_DELETE_SETTING,
    CONFIRM_SINGLE_OBJECT_DELETE_SETTING,
    DEFAULT_CONFIRM_GROUP_OBJECT_DELETE,
    DEFAULT_CONFIRM_SINGLE_OBJECT_DELETE
} from './DeletionPreferences.js';
import {
    DEFAULT_MAXIMIZE_WINDOWS_EDGE_TO_EDGE,
    MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING
} from './WindowPreferences.js';
import {
    DEFAULT_RENDER_QUALITY,
    DEFAULT_SHADOW_QUALITY,
    RENDER_QUALITY_OPTIONS,
    RENDER_QUALITY_SETTING,
    SHADOW_QUALITY_OPTIONS,
    SHADOW_QUALITY_SETTING
} from '../scene/RenderQualityManager.js';
import {
    DEFAULT_LOOK_SENSITIVITY,
    INVERT_LOOK_Y_SETTING,
    LOOK_SENSITIVITY_SETTING,
    MAX_LOOK_SENSITIVITY,
    MIN_LOOK_SENSITIVITY,
    normalizeLookSensitivity
} from '../scene/LookPreferences.js';

// Two bindings may never be cleared away, because each one is the door to a
// surface nothing else opens directly. The Cyberdeck holds this editor, so
// clearing its last key leaves only the Escape menu's Settings shortcut between
// you and the editor; the Escape menu is the only caller of the profile
// session actions, so clearing its last key takes switch, create, lock, and
// delete with it. (A cleared action still keeps a rebindable row here, so
// neither is unrecoverable — but silently losing a surface is not something to
// let a keystroke do.)
export const DECK_TOGGLE_ACTION = 'toggleCyberdeck';
export const MENU_TOGGLE_ACTION = 'toggleMainMenu';

const PROTECTED_ACTIONS = new Map([
    [DECK_TOGGLE_ACTION, 'it is how you reopen the Cyberdeck, where keybinds live'],
    [MENU_TOGGLE_ACTION, 'it is the only way to switch, create, lock, or delete a profile']
]);

const SETTINGS_TABS = [
    ['general', 'General'],
    ['keybinds', 'Keybinds'],
    ['hardware', 'Hardware'],
    ['permissions', 'Permissions'],
    ['ui', 'UI'],
    ['modules', 'Module Settings'],
    ['graphics', 'Graphics']
];

const WIDGET_PLACEMENTS = [
    'top-left', 'top-center', 'top-right',
    'bottom-left', 'bottom-center', 'bottom-right'
];

// Only one keybind slot may be armed at a time across every open deck (the
// desktop copy, placed copies, a second window). Each capture listens on
// window in the capture phase, and sibling listeners on the SAME node all run
// regardless of stopPropagation — so without this, one keystroke would be
// consumed by every armed slot and rebind several actions at once. Arming a
// slot cancels whichever slot was armed before it.
let activeCapture = null;

/** Build the self-only Cyberdeck Settings pane and its serializable sub-tab shell. */
export function createSettingsView(grid, {
    initialTab = 'general',
    onTabChange = null,
    onCaptureChange = null,
    notify = null,
    query = '',
    onQueryChange = null,
    onOpenElsewhere = null
} = {}) {
    ensureSettingsStyles();
    const root = document.createElement('div');
    root.className = 'cyb-settings';
    const controller = new AbortController();
    // Older placed Cyberdecks serialized `sound`; treat it as the renamed tab
    // and report the canonical id so the next persistence pass migrates it.
    const normalizeTab = (id) => id === 'previews' ? 'graphics' : id === 'sound'
        ? 'hardware'
        : ['widgets', 'ui:all'].includes(id) ? 'ui:general'
            : ['ui:general', 'ui:circles', 'ui:panels'].includes(id) ? id
                : (SETTINGS_TABS.some(([tabId]) => tabId === id) ? id : 'general');
    let current = normalizeTab(initialTab);
    let pane = null;

    const strip = document.createElement('div');
    strip.className = 'cyb-subtabs';
    strip.setAttribute('role', 'tablist');
    strip.setAttribute('aria-label', 'Settings views');
    const body = document.createElement('div');
    body.className = 'cyb-subtab-body';
    const buttons = new Map();

    const render = (id) => {
        current = normalizeTab(id);
        for (const [tabId, tabButton] of buttons) {
            const active = tabId === current || (tabId === 'ui' && current.startsWith('ui:'));
            tabButton.className = 'cyb-subtab' + (active ? ' active' : '');
            tabButton.setAttribute('aria-selected', String(active));
            tabButton.tabIndex = active ? 0 : -1;
        }
        // A pending key capture belongs to the pane being replaced; leaving its
        // window listener attached would rebind on the next keystroke from a
        // sub-tab the user already left.
        pane?._dispose?.();
        body.innerHTML = '';
        pane = current === 'graphics' ? createGraphicsPane(grid, { notify })
            : current === 'keybinds' ? createKeybindsPane(grid, { notify, onCaptureChange })
            : current === 'hardware' ? createHardwarePane(grid, { notify })
                : current === 'permissions' ? createPermissionsPane()
                : (current === 'ui' || current.startsWith('ui:')) ? createUIPane(grid, {
                    notify,
                    initialTab: current.split(':')[1],
                    onTabChange: (tab) => {
                        current = `ui:${tab}`;
                        onTabChange?.(current);
                    }
                })
                    : current === 'modules' ? createModuleSettingsPane(grid, { notify })
                        : createGeneralPane(grid, { notify });
        body.appendChild(pane);
        root._settingsReady = pane._ready || Promise.resolve();
        if (!(current === 'ui' || current.startsWith('ui:'))) onTabChange?.(current);
    };

    // By mouse or keyboard, choosing a tab ends the search covering it.
    const selectTab = (id) => {
        search.field.value = '';
        search.update();
        render(id);
    };

    for (const [id, label] of SETTINGS_TABS) {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'cyb-subtab';
        tab.setAttribute('role', 'tab');
        tab.textContent = label;
        tab.addEventListener('click', () => selectTab(id));
        tab.addEventListener('keydown', (event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const index = SETTINGS_TABS.findIndex(([tabId]) => tabId === id);
            const nextIndex = event.key === 'Home' ? 0
                : event.key === 'End' ? SETTINGS_TABS.length - 1
                    : (index + (event.key === 'ArrowRight' ? 1 : -1) + SETTINGS_TABS.length)
                        % SETTINGS_TABS.length;
            const nextId = SETTINGS_TABS[nextIndex][0];
            selectTab(nextId);
            buttons.get(nextId)?.focus();
        });
        buttons.set(id, tab);
        strip.appendChild(tab);
    }

    enableTabStripWheelScroll(strip);
    const search = createSettingsSearch(grid, {
        query,
        onQueryChange,
        // A key slot waiting for its key would take the first letter typed.
        onFocus: () => activeCapture?.(),
        // The open pane is only covered, so clearing the search returns to it
        // exactly as it was.
        onToggle: (searching) => { body.hidden = searching; },
        onOpen: (entry) => {
            if (entry.tab !== 'settings') {
                onOpenElsewhere?.(entry);
                return;
            }
            render(entry.view);
            // Sections above the row are still arriving; scrolling before they
            // land would leave it off screen.
            void Promise.resolve(root._settingsReady).catch(() => {}).then(() =>
                revealSetting(() => body, entry, { signal: controller.signal }));
        }
    });
    // Search and tabs stay in reach however far the pane is scrolled.
    const top = document.createElement('div');
    top.className = 'cyb-sticky-top';
    top.append(search.field, strip);
    root.append(top, search.results, body);
    root._disposeSettingsView = () => {
        controller.abort();
        pane?._dispose?.();
    };
    render(current);
    search.update();
    return root;
}

// Keep rendering, avatar budgets, and content previews together. Each child
// owns its async work and teardown when the tab or core.ui is replaced.
export function createGraphicsPane(grid, { notify = null } = {}) {
    const pane = document.createElement('div');
    pane.className = 'cyb-settings-pane';
    const avatars = createAvatarLimitSettings(grid);
    const rendering = createGeneralPane(grid, { notify, graphicsOnly: true });
    const resources = createGraphicsResourcePane(grid, notify);
    pane.append(avatars, rendering, resources);
    pane._ready = Promise.all([avatars._ready, rendering._ready]);
    pane._dispose = () => {
        avatars._dispose?.();
        rendering._dispose?.();
        resources._dispose?.();
    };
    return pane;
}

// --- General: preferences ---

/**
 * Every preference that belongs to this device. Settings are read once per
 * render; each control writes through core.storage and announces itself on the
 * shared settings:changed event.
 */
export function createGeneralPane(grid, { notify = null, uiOnly = false, graphicsOnly = false } = {}) {
    const pane = document.createElement('div');
    pane.className = 'cyb-settings-pane';
    const disposers = [];
    let disposed = false;
    const use = (dispose) => {
        if (disposed) dispose();
        else disposers.push(dispose);
    };
    pane._dispose = () => {
        if (disposed) return;
        disposed = true;
        for (const dispose of disposers.splice(0).reverse()) dispose();
    };
    pane._ready = fillGeneralPane(grid, pane, { notify, use, uiOnly, graphicsOnly });
    return pane;
}

async function fillGeneralPane(grid, pane, { notify, use, uiOnly, graphicsOnly }) {
    const controller = new AbortController();
    use(() => controller.abort());
    const settings = await grid.modules.get('core.storage')?.api?.getUserSettings?.() || {};
    if (controller.signal.aborted) return;
    // Writes resolve the module at click time: these listeners outlive a
    // core.storage hot reload, and a captured module would write into the
    // dead instance.
    const write = (key, value) =>
        grid.modules.get('core.storage')?.api?.setUserSetting?.(key, value);

    const makeSection = (heading) => {
        const section = document.createElement('div');
        section.className = 'cyb-settings-section';
        const label = document.createElement('div');
        label.className = 'cyb-settings-heading';
        label.textContent = heading;
        section.appendChild(label);
        pane.appendChild(section);
        return section;
    };

    // Toggle rows: label + description + checkbox, persisted to user settings;
    // listeners react live via the settings:changed event.
    const toggleRow = (section, key, label, description, { defaultValue = true } = {}) => {
        const row = settingRow(label, description);
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.className = 'cyb-settings-toggle';
        box.dataset.settingKey = key;
        box.title = label;
        box.setAttribute('aria-label', label);
        box.checked = Object.prototype.hasOwnProperty.call(settings, key)
            ? settings[key] === true
            : defaultValue;
        box.addEventListener('change', async () => {
            await write(key, box.checked);
            grid.modules.emit('settings:changed', { key, value: box.checked });
        });
        row.append(box);
        section.appendChild(row);
        return box;
    };

    const selectRow = (section, key, label, description, options, defaultValue) => {
        const row = settingRow(label, description, 'label');
        const select = document.createElement('select');
        select.className = 'cyb-settings-select';
        select.dataset.settingKey = key;
        select.title = label;
        select.setAttribute('aria-label', label);
        for (const optionDefinition of options) {
            const option = document.createElement('option');
            option.value = optionDefinition.value;
            option.textContent = optionDefinition.label;
            select.appendChild(option);
        }
        select.value = options.some(({ value }) => value === settings[key])
            ? settings[key]
            : defaultValue;
        select.addEventListener('change', async () => {
            const value = options.some((option) => option.value === select.value)
                ? select.value
                : defaultValue;
            select.value = value;
            await write(key, value);
            grid.modules.emit('settings:changed', { key, value });
        });
        row.append(select);
        section.appendChild(row);
        return select;
    };

    const colorRow = (section, key, label, description, defaultValue) => {
        const row = settingRow(label, description, 'label');
        const picker = document.createElement('input');
        picker.type = 'color';
        picker.value = normalizeSelectionColor(settings[key], defaultValue);
        picker.dataset.settingKey = key;
        picker.title = label;
        picker.className = 'cyb-settings-color';
        picker.setAttribute('aria-label', label);
        picker.addEventListener('input', () => {
            // Live preview while dragging; only change commits the value.
            grid.modules.emit('settings:changed', {
                key,
                value: normalizeSelectionColor(picker.value, defaultValue)
            });
        });
        picker.addEventListener('change', async () => {
            const value = normalizeSelectionColor(picker.value, defaultValue);
            picker.value = value;
            await write(key, value);
            grid.modules.emit('settings:changed', { key, value });
        });
        row.append(picker);
        section.appendChild(row);
        return picker;
    };

    const lookSpeedRow = (section) => {
        const key = LOOK_SENSITIVITY_SETTING;
        const row = settingRow('Look speed',
            'How fast the view turns when you look around with the mouse or by touch.');
        row.classList.add('cyb-look-speed-row');
        const controls = document.createElement('div');
        controls.className = 'cyb-look-speed';
        const slider = document.createElement('input');
        slider.type = 'range';
        slider.min = String(MIN_LOOK_SENSITIVITY);
        slider.max = String(MAX_LOOK_SENSITIVITY);
        slider.step = '0.1';
        slider.dataset.settingKey = key;
        slider.setAttribute('aria-label', 'Look speed');
        const output = document.createElement('output');
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'cyb-btn cyb-btn-small';
        reset.textContent = 'Reset';
        reset.setAttribute('aria-label', 'Reset look speed');
        const paint = (value) => {
            slider.value = String(value);
            output.textContent = `${value.toFixed(1)}×`;
            slider.setAttribute('aria-valuetext', `${value.toFixed(1)} times`);
            reset.disabled = value === DEFAULT_LOOK_SENSITIVITY;
        };
        const apply = (value) => {
            paint(value);
            grid.modules.emit('settings:changed', { key, value });
        };
        // Dragging previews in the live view; letting go saves. A pane taken
        // away mid-drag saves too, or the camera would keep an unsaved speed.
        let previewing = false;
        slider.addEventListener('input', () => {
            previewing = true;
            apply(normalizeLookSensitivity(slider.value));
        });
        use(() => {
            if (previewing) void write(key, normalizeLookSensitivity(slider.value));
        });
        // Paint before writing: by the time a write lands, another drag may
        // have moved the slider on.
        const commit = (value) => {
            previewing = false;
            apply(value);
            return write(key, value);
        };
        slider.addEventListener('change', () => commit(normalizeLookSensitivity(slider.value)));
        reset.addEventListener('click', () => commit(DEFAULT_LOOK_SENSITIVITY));
        paint(normalizeLookSensitivity(settings[key]));
        controls.append(slider, output, reset);
        row.append(controls);
        section.appendChild(row);
    };

    // Start the server-backed read without holding the rest of General behind
    // it. _ready still waits below so tests and callers can observe the final
    // supported/unsupported state.

    if (!uiOnly && !graphicsOnly) {
        const controls = makeSection('Controls');
        lookSpeedRow(controls);
        toggleRow(
            controls,
            INVERT_LOOK_Y_SETTING,
            'Invert vertical look',
            'Mouse and touch: move down to look up, and up to look down. Controllers have their own invert options under Hardware.',
            { defaultValue: false }
        );
        toggleRow(
            controls,
            'directionalMovement',
            'Directional movement',
            'Off: MMO controls — A/D turn, Q/E strafe, S backs up. On: A/D move sideways, Q/E turn, and the avatar faces its travel direction, including when pressing S. Left/right arrows turn in both modes. Custom keybindings take priority. On by default.',
            { defaultValue: true }
        );
        toggleRow(
            controls,
            'thirdPersonCameraCollision',
            'Third-person camera collision',
            'Pull the camera closer when a wall or other solid collider gets in the way. Turn off to let the camera pass through.',
            { defaultValue: true }
        );
        toggleRow(
            controls,
            'cameraDirectedFlight',
            'Camera-directed Fly Mode',
            'In first-person Fly Mode, look up and move forward to climb, or look down to dive. Moving backward reverses direction. Strafing stays level and the up and down controls still work. With default bindings, hold Q/E to roll, release to keep the angle, or press both to level out. Arrow keys turn. Off by default.',
            { defaultValue: false }
        );
        toggleRow(
            controls,
            'crouchToggle',
            'Toggle crouch',
            'Off: hold Z (or your Move down binding) to crouch on the ground. On: press once to crouch and again to stand. Crouching slows movement; low ceilings keep you crouched until there is room to stand.',
            { defaultValue: false }
        );
        toggleRow(
            controls,
            'disableRightDragVrmTurning',
            'Disable VRM turning on right-drag',
            'Orbit the camera without turning your VRM avatar. On by default.',
            { defaultValue: true }
        );
        toggleRow(
            controls,
            'disableRightDragDiscTurning',
            'Disable identity disk turning on right-drag',
            'Orbit the camera without turning your identity disk. Off by default: right-drag turns the disk with the camera.',
            { defaultValue: false }
        );
        toggleRow(
            controls,
            'doubleClickMouseLook',
            'Double-click mouse look',
            'Double-click empty space to lock the mouse and steer the camera; Esc or double-click again to release.'
        );
        toggleRow(
            controls,
            'showTargetingReticle',
            'First-person targeting reticle',
            'Show the center targeting reticle while mouse look is locked in first person.'
        );
        toggleRow(
            controls,
            'showThirdPersonTargetingReticle',
            'Offset third-person targeting reticle',
            'Show the center targeting reticle while mouse look is locked in third person and the camera has an X/Y position offset or a rotation offset. Camera distance (position Z) alone does not count.'
        );
        const touchRow = settingRow(
            'Touch controls',
            'Auto enables the world joystick on coarse-pointer touch devices. Force it on for testing or paired-input setups, or off to leave every touch to the page.'
        );
        const touchSelect = document.createElement('select');
        touchSelect.className = 'cyb-settings-select cyb-touch-controls-select';
        touchSelect.title = 'Touch controls';
        touchSelect.setAttribute('aria-label', 'Touch controls');
        const touchState = grid.modules.get('core.input')?.api?.getTouchControls?.();
        const touchMode = ['auto', 'on', 'off'].includes(touchState?.mode)
            ? touchState.mode
            : 'auto';
        for (const [value, label] of [
            ['auto', 'Auto'],
            ['on', 'On'],
            ['off', 'Off']
        ]) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            option.selected = value === touchMode;
            touchSelect.appendChild(option);
        }
        touchSelect.value = touchMode;
        touchSelect.disabled = !grid.modules.get('core.input')?.api?.setTouchControls;
        touchSelect.addEventListener('change', () => {
            // Resolve live: a Settings window can outlive core.input during reload.
            const result = grid.modules.get('core.input')?.api?.setTouchControls?.(
                touchSelect.value
            );
            if (result?.mode) touchSelect.value = result.mode;
            notify?.(`Touch controls: ${touchSelect.value}`);
        });
        touchRow.append(touchSelect);
        controls.appendChild(touchRow);

    }

    if (graphicsOnly) {
        const visualEffects = makeSection('Visual Effects');
        selectRow(
            visualEffects,
            RENDER_QUALITY_SETTING,
            'Rendering quality',
            'Auto adjusts scene resolution after sustained frame-rate changes. Quality uses the display’s native scale; Balanced and Performance use progressively fewer pixels.',
            RENDER_QUALITY_OPTIONS,
            DEFAULT_RENDER_QUALITY
        );
        selectRow(
            visualEffects,
            SHADOW_QUALITY_SETTING,
            'Shadow quality',
            'Auto follows Rendering quality. This is a local display override and does not change which objects or lights the space author marked for shadows.',
            SHADOW_QUALITY_OPTIONS,
            DEFAULT_SHADOW_QUALITY
        );
        toggleRow(
            visualEffects,
            'allowSpaceCameraEffects',
            'Space camera effects',
            'Allow the active space to color and stylize the 3D world. Grid windows and controls remain unaffected.'
        );
        toggleRow(
            visualEffects,
            'allowAuthoredCameras',
            'Authored cameras',
            'Allow trusted spaces to switch from your navigation view to timeline and automatic cameras on this device.',
            { defaultValue: false }
        );
        toggleRow(
            visualEffects,
            'allowCustomShaders',
            'Custom shaders',
            'Allow spaces to run authored material and camera GLSL on this device. Keep this off unless you trust the space.',
            { defaultValue: false }
        );

    }

    if (uiOnly) {
        const desktopWindows = globalThis.window?.gridDesktop?.windows;
        if (desktopWindows?.canHideMenuBar) {
            const section = makeSection('Desktop window');
            const row = settingRow('Hide menu bar',
                'Hide File, Edit, and View in all Grid windows on this computer. Open a New Window from the Escape menu or with Ctrl+N.');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.className = 'cyb-settings-toggle';
            box.dataset.windowPreference = 'menuBarHidden';
            box.setAttribute('aria-label', 'Hide menu bar');
            box.disabled = true;
            row.append(box);
            section.appendChild(row);
            let revision = 0;
            let appliedHidden = false;
            const paint = (state) => {
                if (controller.signal.aborted) return;
                appliedHidden = state.menuBarHidden === true;
                box.checked = appliedHidden;
                box.disabled = !state.canHideMenuBar;
            };
            use(desktopWindows.onPreferencesChanged((state) => {
                revision++;
                paint(state);
            }));
            box.addEventListener('change', async () => {
                const requestedRevision = revision;
                box.disabled = true;
                try {
                    const state = await desktopWindows.setMenuBarHidden(box.checked);
                    if (revision === requestedRevision) paint(state);
                } catch {
                    if (controller.signal.aborted) return;
                    box.checked = appliedHidden;
                    box.disabled = false;
                    notify?.('Could not save the menu bar preference');
                }
            });
            try {
                const state = await desktopWindows.status();
                if (revision === 0) paint(state);
            } catch {
                if (!controller.signal.aborted) notify?.('Could not read the menu bar preference');
            }
            if (controller.signal.aborted) return;
        }
        const folders = globalThis.window?.gridDesktop?.folders;
        if (folders) {
            const section = makeSection('Grid Editor');
            const row = settingRow('Ask before opening folders',
                'Ask once for each folder after Grid restarts. If you turn this off, installed modules could change files in folders you have opened without you being asked.');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.className = 'cyb-settings-toggle';
            box.setAttribute('aria-label', 'Ask before opening folders');
            box.checked = box.disabled = true;
            row.append(box);
            section.appendChild(row);
            // Turning it off is confirmed by the desktop app itself, so the
            // answer that comes back is what counts, not the click.
            const apply = async (request) => {
                box.disabled = true;
                try {
                    const state = await request;
                    if (!controller.signal.aborted) box.checked = state.ask;
                } catch {
                    if (controller.signal.aborted) return;
                    box.checked = true;
                    notify?.('Could not read or save the folder setting');
                }
                box.disabled = false;
            };
            box.addEventListener('change', () => void apply(folders.setAsk(box.checked)));
            await apply(folders.status());
            if (controller.signal.aborted) return;
        }
        const buttons = makeSection('Buttons');
        toggleRow(buttons, 'desktopFolderButtonGroups', 'Folder button groups on desktop',
            'Expand groups into a folder and a list containing every action. Mobile always uses this layout.',
            { defaultValue: false });
        toggleRow(buttons, AUTO_HIDE_BUTTONS_SETTING, 'Auto-hide buttons',
            'Tuck idle buttons into their nearest screen edge. Move over their usual position or toward that edge to reveal them. Buttons stay visible while hovered or focused with Tab, and on touch devices.',
            { defaultValue: false });
        toggleRow(makeSection('Hints'), 'showControlHints', 'Control hints',
            'Show tips on screen while you move, rotate, resize or pick objects, such as “hold Shift to snap”.',
            { defaultValue: true });
        const windows = makeSection('Windows');
        toggleRow(
            windows,
            MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING,
            'Edge-to-edge maximized windows',
            'Let maximized desktop windows cover the full screen instead of leaving a gap around the edges.',
            { defaultValue: DEFAULT_MAXIMIZE_WINDOWS_EDGE_TO_EDGE }
        );

        const selectionAppearance = makeSection('Selection Appearance');
        toggleRow(selectionAppearance, 'highlightInteractableObjects', 'Highlight interactable objects',
            'Outline objects with interactions when you hover over them or aim at them in mouse look. Spaces can disable this for everyone.',
            { defaultValue: false });
        toggleRow(selectionAppearance, 'selectionBoxDragInterior', 'Drag selection box interiors',
            'Grab anywhere inside a selected object’s bounding box to move the selection. Hold Shift to add objects. Actual object surfaces keep priority.',
            { defaultValue: false });
        colorRow(
            selectionAppearance,
            SELECTION_DRAG_COLOR_SETTING,
            'Box selection drag',
            'Color of the marquee drawn while selecting objects by dragging.',
            DEFAULT_SELECTION_DRAG_COLOR
        );
        colorRow(
            selectionAppearance,
            SELECTION_HIGHLIGHT_COLOR_SETTING,
            'Selected object outline',
            'Color used to highlight selected and hovered objects.',
            DEFAULT_SELECTION_HIGHLIGHT_COLOR
        );

        const resetSection = makeSection('Reset UI');
        const row = settingRow('Reset All',
            'Restore UI preferences and every button and panel to their default placement, grouping, and visibility.');
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'cyb-btn cyb-btn-small cyb-ui-reset';
        reset.textContent = 'Reset All';
        reset.addEventListener('click', async () => {
            if (reset.disabled || controller.signal.aborted) return;
            const ui = grid.modules.get('core.ui')?.api;
            const storage = grid.modules.get('core.storage')?.api;
            if (!ui?.confirm || !ui.resetWidgetLayout || !storage?.setUserSetting) return;
            reset.disabled = true;
            const say = (message) => grid.modules.get('core.ui')?.api?.showNotification?.(message, 2500);
            try {
                const accepted = await ui.confirm({
                    title: 'Reset all UI settings?',
                    message: 'Restore UI preferences, widgets, buttons, and panel visibility to Grid’s defaults? Your UI arrangement will be discarded.\n\nWorlds, profile and account data, keybindings, and other settings are kept.',
                    confirmLabel: 'Reset All',
                    signal: controller.signal
                });
                if (!accepted || controller.signal.aborted) return;
                // Approval belongs to the instances that showed the dialog.
                if (grid.modules.get('core.ui')?.api !== ui
                    || grid.modules.get('core.storage')?.api !== storage) return;
                const defaults = [
                    ['desktopFolderButtonGroups', false],
                    [AUTO_HIDE_BUTTONS_SETTING, false],
                    ['showControlHints', true],
                    [MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING, DEFAULT_MAXIMIZE_WINDOWS_EDGE_TO_EDGE],
                    ['highlightInteractableObjects', false],
                    ['selectionBoxDragInterior', false],
                    [SELECTION_DRAG_COLOR_SETTING, DEFAULT_SELECTION_DRAG_COLOR],
                    [SELECTION_HIGHLIGHT_COLOR_SETTING, DEFAULT_SELECTION_HIGHLIGHT_COLOR]
                ];
                for (const [key, value] of defaults) {
                    if (controller.signal.aborted || grid.modules.get('core.storage')?.api !== storage
                        || grid.modules.get('core.ui')?.api !== ui) return;
                    if (await storage.setUserSetting(key, value) === false) throw new Error('Setting write refused');
                    grid.modules.emit('settings:changed', { key, value });
                    const control = pane.querySelector(`[data-setting-key="${key}"]`);
                    if (control) {
                        if (control.type === 'checkbox') control.checked = value;
                        else control.value = value;
                    }
                }
                if (controller.signal.aborted || grid.modules.get('core.ui')?.api !== ui
                    || grid.modules.get('core.storage')?.api !== storage) return;
                const result = ui.resetWidgetLayout();
                if (!result) throw new Error('Widget reset unavailable');
                const { restored, skipped, failed } = result;
                const notes = [
                    skipped?.length ? `${skipped.length} left in place` : null,
                    failed?.length ? `${failed.length} unavailable` : null
                ].filter(Boolean);
                say(notes.length
                    ? `UI preferences reset; widgets: ${restored.length} restored, ${notes.join(', ')}`
                    : 'UI reset to defaults');
            } catch {
                say('UI reset could not finish; some settings may have changed. Please try again.');
            } finally {
                reset.disabled = false;
            }
        });
        row.appendChild(reset);
        resetSection.appendChild(row);
    }

    if (!uiOnly && !graphicsOnly) {
        const placement = makeSection('Placement');
        toggleRow(
            placement,
            'spawnImagesAndPdfsFlat',
            'Spawn images and PDFs flat',
            'Lay newly placed images and PDFs face-up instead of standing them upright toward you.'
        );

        toggleRow(
            placement,
            'bobImportedFiles',
            'Bob imported files and folders',
            'Make newly imported files and folders float up and down. Change individual objects in Properties.'
        );
        for (const [id, label, description] of [
            [SPATIAL_TOOLS, 'pointer toolbar', 'Show tools in regular camera mode. Right-click Pointer Tools to toggle the toolbar.'],
            [CANVAS_TOOLS, 'Flatland toolbar', 'Show tools in Flatland. Right-click Pointer Tools or the Flatland button to toggle the toolbar.']
        ]) {
            const toolbar = grid.modules.get('core.ui')?.api?.getWidget?.(id);
            if (!toolbar) continue;
            const row = settingRow('Show ' + label, description);
            row.appendChild(widgetVisibilityToggle(grid, { id, label, visible:toolbar.visible }));
            placement.appendChild(row);
        }

        const inventory = makeSection('Inventory');
        toggleRow(
            inventory,
            'inventoryCopyOnDragOut',
            'Copy items in and out',
            'Dragging an item into or out of Inventory makes a copy by default; hold Alt to move it instead. When off, dragging moves the item and Alt makes a copy. Place in World follows this setting too.'
        );

        const deletion = makeSection('Object Deletion');
        toggleRow(
            deletion,
            CONFIRM_SINGLE_OBJECT_DELETE_SETTING,
            'Confirm deleting one object',
            'Ask before deleting a single selected object or using its Delete menu action.',
            { defaultValue: DEFAULT_CONFIRM_SINGLE_OBJECT_DELETE }
        );
        toggleRow(
            deletion,
            CONFIRM_GROUP_OBJECT_DELETE_SETTING,
            'Confirm deleting multiple objects',
            'Ask before deleting a group of selected objects.',
            { defaultValue: DEFAULT_CONFIRM_GROUP_OBJECT_DELETE }
        );

        appendStartupSpaceSection(grid, makeSection('Startup Space'));
    }
}

/** Label + description + control, the shape every settings row shares. */
function settingRow(label, description, tag = 'div') {
    const row = document.createElement(tag);
    row.className = 'cyb-settings-row';

    const text = document.createElement('div');
    text.className = 'cyb-settings-row-text';
    const name = document.createElement('div');
    name.textContent = label;
    text.appendChild(name);
    if (description) {
        const desc = document.createElement('div');
        desc.className = 'cyb-settings-description';
        desc.textContent = description;
        text.appendChild(desc);
    }

    row.appendChild(text);
    return row;
}

// Where Grid loads at launch. Layer switching itself stays in the Space Map,
// which is the only surface that can show what the layers actually are.
function appendStartupSpaceSection(grid, section) {
    const spaces = grid.modules.get('core.spaces');
    const row = settingRow(
        'Start in the Plaza',
        'Load the public Plaza at launch instead of your home layer. Switch spaces at any time from the Space Map (M).'
    );
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'cyb-startup-plaza-toggle';
    box.disabled = true; // enabled once the stored preference is known
    row.append(box);
    section.appendChild(row);

    if (!spaces?.api?.getStartupPreference) {
        box.title = 'The spaces module is unavailable';
        return;
    }

    Promise.resolve(spaces.api.getStartupPreference()).then((preference) => {
        box.checked = preference === 'plaza';
        box.disabled = false;
        box.addEventListener('change', () => {
            // Read the module live: this listener outlives a spaces hot reload.
            grid.modules.get('core.spaces')?.api?.setStartupPreference?.(
                box.checked ? 'plaza' : 'layer0');
        });
    }).catch(() => {
        box.title = 'Could not read your startup preference';
    });
}

// --- Keybinds ---

/** The keybind editor as its own sub-tab. */
export function createKeybindsPane(grid, { notify = null, onCaptureChange = null } = {}) {
    const pane = document.createElement('div');
    pane.className = 'cyb-settings-pane';
    const keybinds = createKeybindSection(grid, { notify, onCaptureChange });
    // A pending capture holds a window listener; the pane is what the sub-tab
    // shell disposes when it swaps panes or the deck closes.
    pane._dispose = () => keybinds._dispose?.();
    pane.appendChild(keybinds);
    return pane;
}

/**
 * The keybind editor. Rebuilt in place on every change so the two key slots
 * per action always match the live bindings, and so an action whose last key
 * was cleared keeps its row.
 */
export function createKeybindSection(grid, { notify = null, onCaptureChange = null } = {}) {
    const section = document.createElement('div');
    section.className = 'cyb-settings-section cyb-keybinds';
    const controller = new AbortController();
    let captureHandler = null;
    let restoreSlot = null;

    const say = (message, duration) => {
        if (notify) notify(message, duration);
        else grid.modules.get('core.ui')?.api?.showNotification?.(message, duration);
    };

    // A capture owns the next keystroke and the DOM it will write back into,
    // so the deck holds its periodic re-render until the capture resolves.
    const cancelCapture = () => {
        if (activeCapture === cancelCapture) activeCapture = null;
        if (!captureHandler) return;
        globalThis.window?.removeEventListener?.('keydown', captureHandler, true);
        captureHandler = null;
        const restore = restoreSlot;
        restoreSlot = null;
        restore?.();
        onCaptureChange?.(false);
    };

    // Wait for the next keypress and apply it to the clicked slot:
    // filled slot -> rebind (Backspace clears it), empty slot -> add binding.
    const beginKeyCapture = (row, slotEl, oldCode, action) => {
        cancelCapture();
        // Disarm a slot armed in any other deck, and let it repaint its label.
        activeCapture?.();

        if (!grid.modules.get('core.input')?.api?.rebindKey) return;

        const labelEl = slotEl.querySelector('.cyb-keybind-label') || slotEl;
        const restoreLabel = labelEl.textContent;
        labelEl.textContent = 'Press a key…';
        row.classList.add('cyb-keybind-listening');
        // Whoever cancels this capture — Escape here, or another slot being
        // armed anywhere — puts the slot back the way it looked.
        restoreSlot = () => {
            labelEl.textContent = restoreLabel;
            row.classList.remove('cyb-keybind-listening');
        };

        captureHandler = (e) => {
            e.preventDefault();
            e.stopPropagation();

            if (e.code === 'Escape') {
                cancelCapture();
                return;
            }

            // An armed slot is a long-lived closure — the deck even defers its
            // refresh to keep one alive — so core.input may have hot-swapped
            // since the slot was clicked. The keystroke goes to the live
            // module; the one captured at arm time is disposed, and writing to
            // it would drop the rebind on the floor.
            const input = grid.modules.get('core.input');
            if (!input?.api?.rebindKey) {
                cancelCapture();
                render();
                return;
            }

            if (e.code === 'Backspace') {
                cancelCapture();
                if (oldCode) {
                    const remaining = input.api.getBindings()
                        .filter(({ action: bound }) => bound === action).length;
                    clearKeybind(oldCode, action, remaining);
                }
                return;
            }

            // Past this point the slot is replaced by a re-render, so the
            // restore would only fight it.
            restoreSlot = null;
            cancelCapture();

            // Stealing a protected action's last key strands it the same way
            // clearing would, so it is refused for the same reason.
            const stranded = wouldStrandProtectedAction(input, e.code, action);
            if (stranded) {
                say(`${formatKeyName(e.code)} is the last key for "${actionLabel(stranded)}" — give that action another key first`,
                    3500);
                render();
                return;
            }

            const displaced = oldCode
                ? input.api.rebindKey(oldCode, e.code)
                : input.api.addBinding(e.code, action);
            if (displaced) {
                say(`${formatKeyName(e.code)} was unbound from "${actionLabel(displaced)}"`, 3000);
            }
            render(); // re-render with the new layout
        };

        // Capture phase so the pressed key doesn't also trigger its action.
        globalThis.window?.addEventListener?.('keydown', captureHandler, true);
        activeCapture = cancelCapture;
        onCaptureChange?.(true);
    };

    const clearKeybind = (code, action, boundKeyCount) => {
        cancelCapture();

        const input = grid.modules.get('core.input');
        if (!input?.api?.removeBinding) return;

        const isLastKey = boundKeyCount <= 1;
        if (isLastKey && PROTECTED_ACTIONS.has(action)) {
            say(`"${actionLabel(action)}" needs at least one key — ${PROTECTED_ACTIONS.get(action)}`, 3500);
            render();
            return;
        }

        input.api.removeBinding(code);
        if (isLastKey) say(`"${actionLabel(action)}" is now unbound`, 2500);
        render(); // re-render with the new layout
    };

    // One key slot: click it to (re)bind, or press its ✕ to clear that key on
    // the spot. The ✕ is the only clear that does not require guessing that
    // Backspace does something while a capture is listening.
    const buildSlot = (row, code, action, boundKeyCount) => {
        const slot = document.createElement('span');
        slot.className = 'cyb-keybind-key' + (code ? '' : ' cyb-keybind-empty');
        slot.onclick = () => beginKeyCapture(row, slot, code, action);

        const label = document.createElement('span');
        label.className = 'cyb-keybind-label';
        label.textContent = code ? formatKeyName(code) : '+';
        slot.appendChild(label);

        if (!code) return slot;

        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'cyb-keybind-clear';
        setGridIcon(clear, 'close', { size: 14 });
        clear.title = `Clear ${formatKeyName(code)} from "${actionLabel(action)}"`;
        clear.setAttribute('aria-label', clear.title);
        clear.onclick = (event) => {
            event.stopPropagation();
            clearKeybind(code, action, boundKeyCount);
        };
        slot.appendChild(clear);
        return slot;
    };

    function render() {
        cancelCapture();
        section.innerHTML = '';

        const heading = document.createElement('div');
        heading.className = 'cyb-settings-heading';
        heading.textContent = 'Keybinds';
        section.appendChild(heading);

        const input = grid.modules.get('core.input');
        if (!input?.api?.getBindings) {
            const error = document.createElement('div');
            error.className = 'cyb-settings-description';
            error.textContent = 'Input module not available';
            section.appendChild(error);
            return;
        }

        const desc = document.createElement('div');
        desc.className = 'cyb-settings-description';
        desc.textContent = 'Click a slot, then press the new key. Esc cancels, Backspace clears. '
            + 'Use the clear button to leave an action unbound.';
        section.appendChild(desc);

        if (input.api.resetBindings) {
            const resetBtn = document.createElement('button');
            resetBtn.type = 'button';
            resetBtn.className = 'cyb-btn cyb-btn-small cyb-keybind-reset';
            resetBtn.textContent = 'Reset to Defaults';
            resetBtn.onclick = async () => {
                const ui = grid.modules.get('core.ui')?.api;
                if (resetBtn.disabled || !ui?.confirm) return;
                resetBtn.disabled = true;
                const asked = grid.modules.get('core.input')?.api;
                const layoutOf = (api) => JSON.stringify(api?.getBindings?.());
                const layout = layoutOf(asked);
                const accepted = await ui.confirm({
                    title: 'Reset all keybinds?',
                    message: 'Every action goes back to its original key. Keys you changed, added or cleared will be lost.',
                    confirmLabel: 'Reset keybinds',
                    signal: controller.signal
                });
                resetBtn.disabled = false;
                if (!accepted || controller.signal.aborted) return;
                // The answer was about the layout on screen, not one that
                // changed or was reloaded while the question was open.
                const live = grid.modules.get('core.input')?.api;
                if (live !== asked || layoutOf(live) !== layout) {
                    say('The keybinds changed while you were deciding, so they were not reset.', 3500);
                    render();
                    return;
                }
                live?.resetBindings?.();
                say('Keybindings reset to defaults', 2500);
                render();
            };
            section.appendChild(resetBtn);
        }

        const list = document.createElement('div');
        list.className = 'cyb-keybind-list';

        // One row per action, with two key slots (primary + alternate) so
        // multiple keys for the same action don't render as duplicate lines.
        const byAction = new Map();
        // Actions the user emptied have no bindings left to derive a row from,
        // so start from the registry — otherwise clearing an action's last key
        // deletes its row and nothing but Reset to Defaults can bring it back.
        (input.api.getActions?.() || []).forEach((action) => byAction.set(action, []));
        for (const { key, action } of input.api.getBindings()) {
            if (!byAction.has(action)) byAction.set(action, []);
            byAction.get(action).push(key);
        }

        if (byAction.size === 0) {
            const empty = document.createElement('div');
            empty.className = 'cyb-mod-empty';
            empty.textContent = 'No keybindings registered';
            list.appendChild(empty);
        }

        const grouped = [...byAction].sort(([a], [b]) =>
            ACTION_GROUPS.indexOf(actionGroup(a)) - ACTION_GROUPS.indexOf(actionGroup(b)));
        let group = null;
        for (const [action, keys] of grouped) {
            if (actionGroup(action) !== group) {
                group = actionGroup(action);
                const title = document.createElement('div');
                title.className = 'cyb-settings-heading cyb-keybind-group';
                title.textContent = group;
                list.appendChild(title);
            }
            const row = document.createElement('div');
            row.className = 'cyb-keybind-item';

            const slotCount = Math.max(2, keys.length);
            for (let i = 0; i < slotCount; i++) {
                row.appendChild(buildSlot(row, keys[i] || null, action, keys.length));
            }

            const actionEl = document.createElement('span');
            actionEl.className = 'cyb-keybind-action';
            actionEl.textContent = actionLabel(action);
            actionEl.title = action;
            actionEl.dataset.action = action;
            if (keys.length === 0) {
                const note = document.createElement('span');
                note.className = 'cyb-keybind-note';
                note.textContent = 'unbound';
                actionEl.appendChild(note);
            }
            row.appendChild(actionEl);

            list.appendChild(row);
        }

        section.appendChild(list);
    }

    section._dispose = () => {
        cancelCapture();
        controller.abort();
    };
    render();
    return section;
}

// The protected action that binding `code` to `action` would leave with no
// keys at all, or null when nothing gets stranded. Taking a protected action's
// only key would make the surface that could undo it unreachable.
export function wouldStrandProtectedAction(input, code, action) {
    const bindings = input.api.getBindings();
    const owner = bindings.find(({ key }) => key === code)?.action;
    if (!owner || owner === action || !PROTECTED_ACTIONS.has(owner)) return null;
    const remaining = bindings.filter(({ action: bound }) => bound === owner).length;
    return remaining <= 1 ? owner : null;
}

// --- Widgets ---

/**
 * Order the circular launchers by label, with each group's members folded in
 * directly under their lead. Only the grouping is taken from the screen; the
 * order is alphabetical on purpose, because a settings list is read by name,
 * and ordering by corner slot would reshuffle the whole pane every time a
 * button was dragged somewhere else.
 *
 * A member whose lead is not in this list — an unconfigurable one, or one
 * whose module is unloaded — is listed on its own rather than dropped.
 */
function orderCircularWidgets(circles) {
    const byId = new Map(circles.map((widget) => [widget.id, widget]));
    const byLabel = (a, b) => a.label.localeCompare(b.label);
    const membersByLead = new Map();
    const leads = [];

    for (const widget of circles) {
        const lead = widget.groupLeadId ? byId.get(widget.groupLeadId) : null;
        if (!lead || lead === widget) {
            leads.push(widget);
            continue;
        }
        if (!membersByLead.has(lead.id)) membersByLead.set(lead.id, []);
        membersByLead.get(lead.id).push(widget);
    }

    return leads.sort(byLabel).flatMap((lead) => [
        { widget: lead, lead: null },
        ...(membersByLead.get(lead.id) || []).sort(byLabel)
            .map((member) => ({ widget: member, lead }))
    ]);
}

/** Visibility and screen placement for every configurable managed widget. */
export function createUIPane(grid, { notify = null, initialTab = 'general', onTabChange = null } = {}) {
    const root = document.createElement('div');
    const strip = document.createElement('div');
    strip.className = 'cyb-subtabs';
    strip.setAttribute('role', 'tablist');
    strip.setAttribute('aria-label', 'UI settings');
    const body = document.createElement('div');
    body.style.paddingTop = '12px';
    const tabs = [
        ['general', 'General'],
        ['circles', 'Buttons'],
        ['panels', 'Panels']
    ];
    const buttons = new Map();
    let pane;
    const render = (id) => {
        pane?._dispose?.();
        body.innerHTML = '';
        for (const [key, button] of buttons) {
            button.className = 'cyb-subtab' + (key === id ? ' active' : '');
            button.setAttribute('aria-selected', String(key === id));
            button.tabIndex = key === id ? 0 : -1;
        }
        pane = id === 'general' ? createGeneralPane(grid, { notify, uiOnly: true })
            : createWidgetsPane(grid, { category: id });
        body.appendChild(pane);
        root._ready = pane._ready || Promise.resolve();
        onTabChange?.(id);
    };
    for (const [id, label] of tabs) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.setAttribute('role', 'tab');
        button.addEventListener('click', () => render(id));
        button.addEventListener('keydown', (event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const index = tabs.findIndex(([key]) => key === id);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
                : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
            render(tabs[next][0]);
            buttons.get(tabs[next][0]).focus();
        });
        buttons.set(id, button);
        strip.appendChild(button);
    }
    enableTabStripWheelScroll(strip);
    root.append(strip, body);
    root._dispose = () => pane?._dispose?.();
    render(tabs.some(([id]) => id === initialTab) ? initialTab : 'general');
    return root;
}

function widgetVisibilityToggle(grid, widget) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = widget.visible;
    box.title = `Show ${widget.label}`;
    box.setAttribute('aria-label', `Show ${widget.label}`);
    // Kept in sync in place by the deck, so toggling a widget from the
    // Space Map or a hotkey updates every open copy of this pane.
    box.className = 'cyb-widget-visibility-toggle';
    box.dataset.widgetId = widget.id;
    box.addEventListener('change', () => {
        grid.modules.get('core.ui')?.api?.setWidgetVisible?.(widget.id, box.checked);
    });
    return box;
}

export function createWidgetsPane(grid, { category = null } = {}) {
    const pane = document.createElement('div');
    pane.className = 'cyb-settings-pane';

    const ui = grid.modules.get('core.ui')?.api;
    const widgets = (ui?.listWidgets?.() || []).filter((widget) => widget.configurable
        && (!category || category === 'all'
            || (category === 'circles' ? widget.circular : !widget.circular)));

    const addRow = (section, widget, lead = null) => {
        const description = lead
            ? `Stacked behind ${lead.label}. ${widget.description || ''}`.trim()
            : (widget.description || 'Managed screen widget');
        const row = settingRow(widget.label, description);
        if (lead) row.classList.add('cyb-settings-row--grouped');

        // Buttons keep their saved docking/free position; only visibility is
        // configurable here. Panels retain their region selector.
        if (!widget.circular) {
            const placement = document.createElement('select');
            placement.className = 'cyb-settings-select';
            placement.title = `Placement for ${widget.label}`;
            placement.setAttribute('aria-label', `Placement for ${widget.label}`);
            for (const value of WIDGET_PLACEMENTS) {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = value.replace('-', ' ');
                option.selected = value === widget.placement;
                placement.appendChild(option);
            }
            placement.addEventListener('change', () => {
                grid.modules.get('core.ui')?.api?.setWidgetPlacement?.(widget.id, placement.value);
            });
            row.appendChild(placement);
        }

        row.appendChild(widgetVisibilityToggle(grid, widget));
        section.appendChild(row);
    };

    const addSection = (title, description) => {
        const section = document.createElement('div');
        section.className = 'cyb-settings-section';
        const heading = document.createElement('div');
        heading.className = 'cyb-settings-heading';
        heading.textContent = title;
        section.appendChild(heading);
        const desc = document.createElement('div');
        desc.className = 'cyb-settings-description';
        desc.textContent = description;
        section.appendChild(desc);
        pane.appendChild(section);
        return section;
    };

    if (!widgets.length) {
        const section = addSection('Screen Widgets', 'Visibility and placement for managed widgets.');
        const empty = document.createElement('div');
        empty.className = 'cyb-mod-empty';
        empty.textContent = 'No configurable widgets are available.';
        section.appendChild(empty);
    }

    // Two lists rather than one alphabet: the circular launchers behave as a
    // family — same size, same corner model, stackable into each other — and
    // reading them next to a minimap row taught nothing about either.
    const circles = orderCircularWidgets(widgets.filter((widget) => widget.circular));
    if (circles.length) {
        const section = addSection(
            'Buttons',
            'Round launchers docked around the screen corners. '
            + 'Indented buttons are stacked behind the one above them.'
        );
        for (const { widget, lead } of circles) addRow(section, widget, lead);
    }

    const panels = widgets.filter((widget) => !widget.circular)
        .sort((a, b) => a.label.localeCompare(b.label));
    if (panels.length) {
        const section = addSection(
            'Panels',
            'Widgets with their own title bar, docked into one of the six screen regions.'
        );
        for (const widget of panels) addRow(section, widget);
    }

    const hint = document.createElement('div');
    hint.className = 'cyb-hint';
    hint.textContent = 'Drag a visible button to move it; drop it onto another button to group them. Drag a panel by its grip, or choose its screen region.';
    pane.appendChild(hint);
    return pane;
}

// --- Module settings ---

/**
 * Shared shell for panes built from registered settings sections. Renders the
 * given sections as attributed blocks; when there are none, shows the empty
 * text and hint instead. The returned pane is rebuilt on every deck refresh,
 * so anything a section set up has to come back down with pane._dispose.
 */
function createSectionsPane(grid, sections, { notify = null, emptyText, emptyHint } = {}) {
    ensureSettingsStyles();
    const pane = document.createElement('div');
    pane.className = 'cyb-settings-pane';
    const disposers = [];
    pane._dispose = () => {
        while (disposers.length) disposers.pop()();
    };

    const registry = grid.modules.get('core.ui')?.settingsRegistry || null;

    if (!sections.length) {
        const empty = document.createElement('div');
        empty.className = 'cyb-mod-empty';
        empty.textContent = emptyText;
        pane.appendChild(empty);

        if (emptyHint) {
            const hint = document.createElement('div');
            hint.className = 'cyb-hint';
            hint.textContent = emptyHint;
            pane.appendChild(hint);
        }
        return pane;
    }

    for (const section of sections) {
        const block = document.createElement('div');
        block.className = 'cyb-settings-section';

        const heading = document.createElement('div');
        heading.className = 'cyb-settings-heading';
        if (isGridIconToken(section.icon)) {
            appendIconLabel(heading, section.icon, section.label, { size: 18 });
        } else {
            heading.textContent = `${section.icon} ${section.label}`;
        }
        block.appendChild(heading);

        // Attribution is visible text, not a tooltip: a section chooses its own
        // icon and label, so this line is the only thing that keeps a module
        // from dressing its controls up as Grid's own.
        const owner = document.createElement('div');
        owner.className = 'cyb-settings-owner';
        owner.textContent = `Provided by ${section.owner}`;
        block.appendChild(owner);

        if (section.description) {
            const desc = document.createElement('div');
            desc.className = 'cyb-settings-description';
            desc.textContent = section.description;
            block.appendChild(desc);
        }

        const body = document.createElement('div');
        body.className = 'cyb-settings-module-body';
        body.dataset.settingsSection = section.id;
        const dispose = registry.renderSection(section.id, body, { notify });
        if (dispose) disposers.push(dispose);
        block.appendChild(body);

        pane.appendChild(block);
    }

    return pane;
}

/** Settings contributed by installed modules, one section per registration. */
export function createModuleSettingsPane(grid, { notify = null } = {}) {
    const registry = grid.modules.get('core.ui')?.settingsRegistry || null;
    const sections = (registry?.listSections?.() || [])
        .filter((section) => !section.system && !section.data);
    return createSectionsPane(grid, sections, {
        notify,
        emptyText: 'No installed module has added settings.',
        emptyHint: 'Modules register their own settings here; install one from the Modules tab.'
    });
}

/**
 * The Cyberdeck's System tab: host-maintenance sections (updates, legacy
 * migrations) registered with system:true, kept apart from per-module
 * preferences so the deck has one place for keeping the install itself
 * healthy.
 */
export function createSystemPane(grid, {
    initialTab = null,
    onTabChange = null,
    notify = null
} = {}) {
    ensureSettingsStyles();
    const registry = grid.modules.get('core.ui')?.settingsRegistry || null;
    const sections = (registry?.listSections?.() || []).filter((section) => section.system);
    const tabs = [
        ...sections.map((section) => ({
            id: section.id,
            label: section.label,
            section
        })),
        { id: 'core.ui:about', label: 'About', section: null }
    ];
    const root = document.createElement('div');
    root.className = 'cyb-settings cyb-system-view';

    const strip = document.createElement('div');
    strip.className = 'cyb-subtabs cyb-system-subtabs cyb-sticky-top';
    strip.setAttribute('role', 'tablist');
    strip.setAttribute('aria-label', 'System maintenance views');
    const body = document.createElement('div');
    body.className = 'cyb-subtab-body cyb-system-subtab-body';
    const buttons = new Map();
    let current = tabs.some((tab) => tab.id === initialTab)
        ? initialTab
        : tabs[0].id;
    let pane = null;

    const render = (id) => {
        current = tabs.some((tab) => tab.id === id) ? id : tabs[0].id;
        for (const [tabId, button] of buttons) {
            const active = tabId === current || (tabId === 'ui' && current.startsWith('ui:'));
            button.className = 'cyb-subtab' + (active ? ' active' : '');
            button.setAttribute('aria-selected', String(active));
            button.tabIndex = active ? 0 : -1;
        }

        pane?._dispose?.();
        body.innerHTML = '';
        const tab = tabs.find((candidate) => candidate.id === current);
        pane = tab.section
            ? createSystemSectionPane(grid, tab.section, { notify })
            : createSystemAboutPane(grid, notify);
        body.appendChild(pane);
        onTabChange?.(current);
    };

    for (const item of tabs) {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'cyb-subtab';
        tab.setAttribute('role', 'tab');
        tab.textContent = item.label;
        tab.addEventListener('click', () => render(item.id));
        tab.addEventListener('keydown', (event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const index = tabs.findIndex((candidate) => candidate.id === item.id);
            const nextIndex = event.key === 'Home' ? 0
                : event.key === 'End' ? tabs.length - 1
                    : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length)
                        % tabs.length;
            const nextId = tabs[nextIndex].id;
            render(nextId);
            buttons.get(nextId)?.focus();
        });
        buttons.set(item.id, tab);
        strip.appendChild(tab);
    }

    enableTabStripWheelScroll(strip);
    root.append(strip, body);
    root._dispose = () => pane?._dispose?.();
    render(current);
    return root;
}

function createSystemAboutPane(grid, notify) {
    const pane = document.createElement('div');
    pane.className = 'cyb-settings-pane cyb-system-section cyb-about';

    const intro = document.createElement('div');
    intro.className = 'cyb-system-intro';
    const icon = document.createElement('div');
    icon.className = 'cyb-system-icon';
    setGridIcon(icon, 'info', { size: 20 });
    icon.setAttribute('aria-hidden', 'true');
    const copy = document.createElement('div');
    copy.className = 'cyb-system-intro-copy';
    const title = document.createElement('div');
    title.className = 'cyb-system-title';
    title.textContent = 'About';
    const description = document.createElement('div');
    description.className = 'cyb-settings-description cyb-system-description';
    description.textContent = 'Information about this Grid installation.';
    copy.append(title, description);
    intro.append(icon, copy);

    const card = document.createElement('div');
    card.className = 'cyb-system-card cyb-about-card';
    const brand = document.createElement('div');
    brand.className = 'cyb-about-brand';
    brand.textContent = GRID_PRODUCT_NAME;
    const version = document.createElement('div');
    version.className = 'cyb-about-version';
    version.textContent = `Version ${GRID_DISPLAY_VERSION}`;
    const maker = document.createElement('div');
    maker.className = 'cyb-about-maker';
    maker.textContent = `Made by ${GRID_AUTHOR}`;
    const help = document.createElement('button');
    help.type = 'button';
    help.className = 'cyb-btn cyb-about-help';
    help.textContent = 'Open About in Help';
    help.onclick = () => {
        if (!grid.modules.get('core.ui')?.api?.openHelpPage?.('about')) {
            notify?.('The About page is unavailable.');
        }
    };
    card.append(brand, version, maker, help);

    pane.append(intro, card);
    pane._dispose = () => { help.onclick = null; };
    return pane;
}

/**
 * Render one host-maintenance task at a time. System sections are first-party
 * surfaces rather than the mixed-owner list in Module Settings, so the active
 * section gets a compact task header and its controls get the full pane width.
 */
export function createSystemSectionPane(grid, section, { notify = null } = {}) {
    const pane = document.createElement('div');
    pane.className = 'cyb-settings-pane cyb-system-section';
    const registry = grid.modules.get('core.ui')?.settingsRegistry || null;

    const intro = document.createElement('div');
    intro.className = 'cyb-system-intro';
    const icon = document.createElement('div');
    icon.className = 'cyb-system-icon';
    renderIconValue(icon, section.icon, { size: 24 });
    icon.setAttribute('aria-hidden', 'true');
    const copy = document.createElement('div');
    copy.className = 'cyb-system-intro-copy';
    const title = document.createElement('div');
    title.className = 'cyb-system-title';
    title.textContent = section.label;
    copy.appendChild(title);
    if (section.description) {
        const description = document.createElement('div');
        description.className = 'cyb-settings-description cyb-system-description';
        description.textContent = section.description;
        copy.appendChild(description);
    }
    // A third-party module may register a system surface. Keep that provenance
    // visible without repeating "Provided by core.*" on Grid's own sections.
    if (!section.owner.startsWith('core.')) {
        const owner = document.createElement('div');
        owner.className = 'cyb-settings-owner';
        owner.textContent = `Provided by ${section.owner}`;
        copy.appendChild(owner);
    }
    intro.append(icon, copy);

    const content = document.createElement('div');
    content.className = 'cyb-settings-module-body cyb-system-content';
    content.dataset.settingsSection = section.id;
    const dispose = registry.renderSection(section.id, content, { notify });
    pane._dispose = () => dispose?.();
    pane.append(intro, content);
    return pane;
}

// --- Styles ---

export function ensureSettingsStyles() {
    if (document.getElementById('cyberdeck-settings-styles')) return;
    const style = document.createElement('style');
    style.id = 'cyberdeck-settings-styles';
    style.textContent = `
        .cyb-settings { display:flex;flex-direction:column;gap:10px;min-width:0; }
        .cyb-subtabs { display:flex;gap:4px;overflow-x:auto;scrollbar-width:thin;flex-shrink:0; }
        .cyb-subtab {
            flex:1 0 auto;background:#202331;color:#94a3b8;border:1px solid #343849;
            border-radius:5px;padding:6px 8px;font:inherit;font-size:12px;cursor:pointer;
        }
        .cyb-subtab.active { color:#fff;background:rgba(99,102,241,.28);border-color:#6366f1; }
        .cyb-subtab-body { min-width:0; }
        .cyb-subtab-body[hidden], .cyb-settings-results[hidden] { display:none; }
        .cyb-sticky-top { position:sticky;top:0;z-index:2;background:rgb(20,20,30); }
        .cyb-settings > .cyb-sticky-top:not(.cyb-subtabs) {
            display:flex;flex-direction:column;gap:8px;
            margin:0 -12px;padding:2px 12px 8px;border-bottom:1px solid rgba(255,255,255,.08);
        }
        .cyb-settings-search {
            width:100%;box-sizing:border-box;padding:7px 10px;font:inherit;font-size:12px;
            color:#eee;color-scheme:dark;background:#171923;border:1px solid #3f3f46;border-radius:6px;
        }
        .cyb-settings-search:focus-visible { outline:2px solid #6366f1;outline-offset:1px; }
        .cyb-settings-results { display:flex;flex-direction:column;gap:6px; }
        .cyb-settings-result {
            display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
            padding:10px 12px;border:1px solid transparent;border-radius:8px;cursor:pointer;
            background:rgba(0,0,0,.3);color:#eee;font:inherit;text-align:left;
        }
        .cyb-settings-result:hover, .cyb-settings-result:focus-visible { border-color:#6366f1;outline:none; }
        .cyb-settings-result-where { font-size:11px;color:rgba(255,255,255,.55); }
        .cyb-settings-section, [data-settings-section] { scroll-margin-top:92px; }
        .cyb-setting-found { box-shadow:0 0 0 2px #818cf8;border-radius:8px;transition:box-shadow .3s; }

        .cyb-settings-pane { display:flex;flex-direction:column;gap:18px; }
        .cyb-settings-section { display:flex;flex-direction:column;gap:8px; }
        .cyb-settings-heading {
            font-size:11px;text-transform:uppercase;letter-spacing:1.2px;
            color:rgba(255,255,255,0.4);
        }
        .cyb-settings-row {
            display:flex;align-items:center;justify-content:space-between;gap:10px;
            padding:10px 12px;background:rgba(0,0,0,0.3);border-radius:8px;
            border:1px solid transparent;
        }
        .cyb-settings-row-text { min-width:0;flex:1; }
        /* A button stacked behind another reads as one: indented under its
           lead, and dimmer, because that is how it sits on screen. */
        .cyb-settings-row--grouped {
            margin-left:18px;background:rgba(0,0,0,0.18);
            border-left:2px solid rgba(255,255,255,0.12);
            border-top-left-radius:0;border-bottom-left-radius:0;
        }
        .cyb-settings-description {
            font-size:11px;line-height:1.45;color:rgba(255,255,255,0.55);margin-top:2px;
        }
        .cyb-mobile-access-port {
            align-self:flex-start;padding:4px 8px;border:1px solid rgba(129,140,248,.38);
            border-radius:999px;background:rgba(99,102,241,.1);color:#c7d2fe;
            font:700 11px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.04em;
        }
        .cyb-settings-owner {
            font-size:10px;color:rgba(255,255,255,0.35);letter-spacing:0.03em;
        }
        .cyb-settings-row input[type="checkbox"] { cursor:pointer;flex:0 0 auto; }
        .cyb-settings-row input[type="checkbox"]:disabled { cursor:default;opacity:0.4; }
        /* In a narrow deck the slider drops below its text. */
        .cyb-look-speed-row { flex-wrap:wrap; }
        .cyb-look-speed-row .cyb-settings-row-text { flex:1 1 200px; }
        .cyb-keybind-group:not(:first-child) { margin-top:10px; }
        .cyb-look-speed { display:flex;align-items:center;gap:8px;flex:0 0 auto; }
        .cyb-look-speed input { width:130px;cursor:pointer;accent-color:#6366f1; }
        .cyb-look-speed output { min-width:34px;text-align:right;font-size:12px;font-variant-numeric:tabular-nums; }
        .cyb-settings-color {
            width:40px;height:28px;flex:0 0 auto;padding:2px;cursor:pointer;
            border:1px solid rgba(255,255,255,0.2);border-radius:6px;
            background:rgba(255,255,255,0.08);
        }
        .cyb-settings-select {
            background:#171923;color:#eee;border:1px solid #3f3f46;border-radius:6px;
            padding:5px;font:inherit;font-size:11px;flex:0 0 auto;cursor:pointer;
        }
        .cyb-settings-module-body { display:flex;flex-direction:column;gap:8px;min-width:0; }

        .cyb-system-view { gap:14px; }
        .cyb-system-subtabs {
            padding:3px;background:rgba(0,0,0,0.22);
            border:1px solid rgba(255,255,255,0.08);border-radius:9px;
        }
        .cyb-system-subtabs .cyb-subtab {
            border-color:transparent;background:transparent;padding:7px 12px;
        }
        .cyb-system-subtabs .cyb-subtab.active {
            background:rgba(99,102,241,0.26);border-color:rgba(99,102,241,0.45);
            box-shadow:0 1px 8px rgba(0,0,0,0.16);
        }
        .cyb-system-section { gap:14px; }
        .cyb-system-intro {
            display:flex;align-items:flex-start;gap:11px;padding:2px 2px 13px;
            border-bottom:1px solid rgba(255,255,255,0.08);
        }
        .cyb-system-icon {
            display:flex;align-items:center;justify-content:center;flex:0 0 auto;
            width:32px;height:32px;border-radius:9px;font-size:16px;
            background:rgba(99,102,241,0.14);border:1px solid rgba(99,102,241,0.25);
        }
        .cyb-system-intro-copy { min-width:0;display:flex;flex-direction:column;gap:2px; }
        .cyb-system-title { color:#f8fafc;font-size:15px;font-weight:650;line-height:1.3; }
        .cyb-system-description { margin:0;max-width:66ch; }
        .cyb-system-content { gap:12px; }
        .cyb-system-card {
            display:flex;flex-direction:column;gap:10px;padding:12px;
            border:1px solid rgba(255,255,255,0.1);border-radius:10px;
            background:rgba(255,255,255,0.035);
        }
        .cyb-system-card-heading {
            color:rgba(255,255,255,0.88);font-size:12px;font-weight:650;
        }
        .cyb-system-status {
            margin:0;padding:9px 10px;border-radius:7px;background:rgba(0,0,0,0.26);
            color:rgba(255,255,255,0.72);font-size:11px;line-height:1.5;
            white-space:pre-wrap;overflow-wrap:anywhere;
        }
        .cyb-system-field, .cyb-system-switch {
            display:flex;align-items:center;gap:8px;min-width:0;
        }
        .cyb-system-field { justify-content:space-between;flex-wrap:wrap; }
        .cyb-system-field-label { color:rgba(255,255,255,0.62);font-size:11px; }
        .cyb-system-select { flex:1 1 240px;max-width:100%; }
        .cyb-system-switch { color:rgba(255,255,255,0.7);font-size:11px;cursor:pointer; }
        .cyb-system-switch input { cursor:pointer;accent-color:#6366f1; }
        .cyb-system-actions { display:flex;gap:8px;flex-wrap:wrap; }
        .cyb-system-actions .cyb-btn { flex:0 0 auto; }
        .cyb-update-token-card > summary { cursor:pointer; }
        .cyb-update-token-card[open] > summary { margin-bottom:12px; }
        .cyb-core-image-list { display:flex;flex-direction:column;gap:8px; }
        .cyb-core-image-row {
            display:flex;flex-direction:column;gap:6px;padding:10px;min-width:0;
            border:1px solid rgba(255,255,255,.12);border-radius:7px;
        }
        .cyb-core-image-row-header { display:flex;align-items:flex-start;gap:10px; }
        .cyb-core-image-name { flex:1;min-width:0;font-size:11px;line-height:1.5;overflow-wrap:anywhere; }
        .cyb-core-image-delete { flex:none;color:#ffb4b4; }
        .cyb-core-image-row details { overflow-wrap:anywhere;white-space:pre-wrap; }
        .cyb-core-image-row summary { cursor:pointer; }
        .cyb-core-image-protection { color:var(--text-secondary,#aaa); }
        .cyb-core-image-file { flex:1;min-width:180px;max-width:100%;padding:6px;color:var(--text-secondary,#aaa); }
        .cyb-core-image-file::file-selector-button {
            font:inherit;color:var(--text-primary,#eee);background:rgba(255,255,255,.08);
            border:1px solid rgba(255,255,255,.16);border-radius:6px;
            padding:7px 12px;margin-right:10px;cursor:pointer;
        }
        .cyb-core-image-file::file-selector-button:hover { background:rgba(255,255,255,.15); }
        .cyb-core-image-file:focus-visible { outline:2px solid #70c8ff;outline-offset:2px; }
        .cyb-system-token-controls { display:flex;gap:8px;flex-wrap:wrap; }
        .cyb-system-token-input { min-width:0;flex:1 1 220px; }
        .cyb-system-log {
            margin:0;max-height:180px;overflow:auto;font:11px/1.5 ui-monospace,monospace;
            white-space:pre-wrap;color:rgba(255,255,255,0.7);
        }
        .cyb-system-activity[hidden] { display:none; }
        .cyb-system-summary {
            padding:10px 12px;border-radius:8px;background:rgba(99,102,241,0.09);
            border:1px solid rgba(99,102,241,0.2);color:#c7d2fe;
            font-size:12px;line-height:1.45;
        }
        .cyb-about-card { align-items:flex-start;padding:18px; }
        .cyb-about-brand {
            color:#fff;font-size:20px;font-weight:800;letter-spacing:2.5px;
        }
        .cyb-about-version {
            color:#c7d2fe;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;
        }
        .cyb-about-maker { color:rgba(255,255,255,0.58);font-size:12px; }
        .cyb-legacy-actions { display:flex;flex-wrap:wrap;gap:8px;margin:8px 0; }
        .cyb-legacy-actions [aria-pressed="true"] { border-color:var(--cyb-accent, #66b3ff); }
        .cyb-legacy-models { display:flex;flex-direction:column;gap:8px;margin-left:32px; }
        .cyb-legacy-model { display:flex;align-items:center;flex-wrap:wrap;gap:8px; }
        .cyb-legacy-model > span { flex:1;min-width:120px;overflow-wrap:anywhere; }
        .cyb-legacy-list { display:flex;flex-direction:column;gap:8px; }
        .cyb-legacy-row { gap:7px; }
        .cyb-legacy-row-heading { display:flex;align-items:center;gap:8px;min-width:0; }
        .cyb-legacy-status {
            display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;
            width:24px;height:24px;border-radius:7px;background:rgba(255,255,255,0.06);
        }
        .cyb-legacy-title { min-width:0;color:rgba(255,255,255,0.86);font-size:12px;font-weight:600; }
        .cyb-legacy-detail { margin:0 0 0 32px; }
        .cyb-legacy-migrate { align-self:flex-start;margin-left:32px; }

        .cyb-hardware-group {
            display:flex;flex-direction:column;gap:12px;padding:12px;
            border:1px solid rgba(255,255,255,0.1);border-radius:10px;
            background:rgba(255,255,255,0.025);
        }
        .cyb-hardware-group-heading {
            font-size:14px;font-weight:650;color:#fff;letter-spacing:0.01em;
        }
        .cyb-input-device-list { display:flex;flex-direction:column;gap:10px; }
        .cyb-input-device-card {
            display:flex;flex-direction:column;gap:9px;padding:10px;
            border:1px solid rgba(99,102,241,0.22);border-radius:9px;
            background:rgba(9,11,18,0.45);
        }
        .cyb-input-device-header {
            display:flex;align-items:flex-start;justify-content:space-between;gap:12px;
        }
        .cyb-input-device-identity { min-width:0; }
        .cyb-input-device-name {
            overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
            color:rgba(255,255,255,0.9);font-size:12px;font-weight:650;
        }
        .cyb-input-device-meta { margin-top:2px; }
        .cyb-input-device-reset { flex:0 0 auto; }
        .cyb-input-device-controls {
            border-top:1px solid rgba(255,255,255,0.08);padding-top:7px;
        }
        .cyb-input-device-controls summary {
            color:rgba(255,255,255,0.72);font-size:11px;font-weight:650;cursor:pointer;
        }
        .cyb-input-device-control { padding:6px 0 0; }
        .cyb-input-device-control .cyb-settings-row-text { min-width:110px; }
        .cyb-input-device-control .cyb-settings-select { max-width:58%; }
        .cyb-input-device-scope { padding-top:2px; }
        .cyb-sound-slider { flex:0 0 auto;width:130px;max-width:45%;cursor:pointer;accent-color:#6366f1; }
        .cyb-sound-level {
            flex:0 0 auto;min-width:38px;text-align:right;font-size:11px;
            font-variant-numeric:tabular-nums;color:rgba(255,255,255,0.7);
        }
        .cyb-sound-device { max-width:52%; }
        .cyb-sound-ptt-key[hidden] { display:none; }
        .cyb-hardware-camera-test {
            flex:0 0 auto;padding:6px 10px;border:1px solid #3f3f46;border-radius:6px;
            background:#202331;color:#fff;font:inherit;font-size:11px;cursor:pointer;
        }
        .cyb-hardware-camera-test:disabled { opacity:0.45;cursor:default; }
        .cyb-hardware-camera-preview {
            display:block;width:100%;max-height:260px;object-fit:contain;background:#050608;
            border:1px solid rgba(255,255,255,0.12);border-radius:8px;
        }
        .cyb-hardware-camera-preview[hidden] { display:none; }

        .cyb-keybind-list { display:flex;flex-direction:column;gap:6px; }
        .cyb-keybind-reset { align-self:flex-start; }
        .cyb-ui-reset { flex:0 0 auto; }
        .cyb-keybind-item {
            display:flex;align-items:center;gap:10px;padding:7px 10px;
            background:rgba(0,0,0,0.3);border-radius:8px;
        }
        .cyb-keybind-key {
            display:inline-flex;align-items:center;justify-content:center;gap:5px;
            background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);
            padding:4px 9px;border-radius:6px;font-family:monospace;font-weight:600;
            font-size:12px;min-width:52px;cursor:pointer;
        }
        .cyb-keybind-key:hover { border-color:rgba(99,102,241,0.6); }
        .cyb-keybind-empty { opacity:0.4;border-style:dashed; }
        .cyb-keybind-clear {
            border:none;background:none;padding:0;margin:0;color:inherit;font:inherit;
            font-size:10px;line-height:1;opacity:0.35;cursor:pointer;
        }
        .cyb-keybind-clear:hover, .cyb-keybind-clear:focus-visible { opacity:1;color:#ff6b6b; }
        .cyb-keybind-action {
            color:rgba(255,255,255,0.7);font-size:12px;overflow:hidden;
            text-overflow:ellipsis;white-space:nowrap;
        }
        .cyb-keybind-note {
            margin-left:7px;font-size:10px;text-transform:uppercase;letter-spacing:1px;opacity:0.4;
        }
        .cyb-keybind-listening .cyb-keybind-key {
            border-color:#6366f1;color:#a5b4fc;background:rgba(99,102,241,0.15);
        }
        .cyb-keybind-listening .cyb-keybind-clear { display:none; }
    `;
    document.head.appendChild(style);
}

export function removeSettingsStyles() {
    document.getElementById('cyberdeck-settings-styles')?.remove();
}
