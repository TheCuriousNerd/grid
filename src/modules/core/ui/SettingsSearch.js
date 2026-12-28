// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Search for the Cyberdeck's settings, including the ones that live on another
 * deck tab (field of view is under Avatar, the cache cap under Data).
 *
 * A pane only exists while it is open, and opening Hardware lists microphones
 * and cameras, so the index cannot be read off the screen. The list below names
 * each built-in control by its visible label; settings-search.test.mjs renders
 * the panes and fails when a control is missing here or renamed. Keys, screen
 * buttons and module sections come from their live registries.
 */
import { actionLabel } from './ActionLabels.js';
import { searchHelpPages } from './HelpSearch.js';
import { isStandaloneRuntime } from '../../../core/serverEndpoint.js';

const general = { tab: 'settings', view: 'general', where: 'General' };
const ui = { tab: 'settings', view: 'ui:general', where: 'UI' };
const hardware = { tab: 'settings', view: 'hardware', where: 'Hardware' };
const graphics = { tab: 'settings', view: 'graphics', where: 'Graphics' };
const permissions = { tab: 'settings', view: 'permissions', where: 'Permissions' };
const avatar = { tab: 'avatar', view: 'general', where: 'Avatar' };
const privacy = { tab: 'privacy', view: null, where: 'Privacy' };
const storage = { tab: 'data', view: 'storage-rules', where: 'Data › Storage Rules' };

// [place, section, visible label, extra words people use, name to show instead]
const BUILT_IN = [
    [general, 'Controls', 'Look speed', 'mouse sensitivity camera turn slow fast touch'],
    [general, 'Controls', 'Invert vertical look', 'mouse y axis inverted flip up down'],
    [general, 'Controls', 'Directional movement', 'wasd strafe mmo walk'],
    [general, 'Controls', 'Third-person camera collision', 'walls clipping colliders orbit'],
    [general, 'Controls', 'Camera-directed Fly Mode', 'flying dive climb'],
    [general, 'Controls', 'Toggle crouch', 'hold sneak'],
    [general, 'Controls', 'Disable VRM turning on right-drag', 'avatar rotate mouse'],
    [general, 'Controls', 'Disable identity disk turning on right-drag', 'avatar rotate mouse disc'],
    [general, 'Controls', 'Double-click mouse look', 'free look lock pointer'],
    [general, 'Controls', 'First-person targeting reticle', 'crosshair aim dot'],
    [general, 'Controls', 'Offset third-person targeting reticle', 'crosshair aim dot'],
    [general, 'Controls', 'Touch controls', 'phone mobile tablet joystick'],
    [general, 'Placement', 'Spawn images and PDFs flat', 'pictures documents lay'],
    [general, 'Placement', 'Bob imported files and folders', 'float animation'],
    [general, 'Placement', 'Show pointer toolbar', 'drawing tools'],
    [general, 'Placement', 'Show Flatland toolbar', 'drawing tools 2d'],
    [general, 'Inventory', 'Copy items in and out', 'drag move duplicate'],
    [general, 'Object Deletion', 'Confirm deleting one object', 'ask before delete warning'],
    [general, 'Object Deletion', 'Confirm deleting multiple objects', 'ask before delete warning group'],
    [general, 'Startup Space', 'Start in the Plaza', 'home launch default world'],
    [ui, 'Desktop window', 'Hide menu bar', 'file edit view windows'],
    [ui, 'Grid Editor', 'Ask before opening folders', 'workspace permission reconnect files editor'],
    [ui, 'Buttons', 'Folder button groups on desktop', 'launcher circles'],
    [ui, 'Buttons', 'Auto-hide buttons', 'launcher circles edge'],
    [ui, 'Hints', 'Control hints', 'tips tooltip help text shift snap esc move rotate hide'],
    [ui, 'Windows', 'Edge-to-edge maximized windows', 'full screen gap'],
    [ui, 'Selection Appearance', 'Highlight interactable objects', 'outline hover'],
    [ui, 'Selection Appearance', 'Drag selection box interiors', 'move select'],
    [ui, 'Selection Appearance', 'Box selection drag', 'color colour marquee'],
    [ui, 'Selection Appearance', 'Selected object outline', 'color colour highlight'],
    [ui, 'Reset UI', 'Reset All', 'restore default layout buttons panels'],
    [hardware, 'Volume', 'Master', 'sound audio loud quiet mute', 'Master volume'],
    [hardware, 'Volume', 'Apps and media', 'sound audio music video volume', 'Apps and media volume'],
    [hardware, 'Volume', 'Voice chat', 'sound audio call volume people', 'Voice chat volume'],
    [hardware, 'Devices', 'Microphone', 'mic input audio', 'Microphone device'],
    [hardware, 'Devices', 'Speakers', 'output headphones audio sound'],
    [hardware, 'Voice Chat', 'Transmission', 'push to talk voice activated mic', 'Voice transmission'],
    [hardware, 'Voice Chat', 'Microphone', 'mic mute unmute turn on', 'Microphone on or off'],
    [hardware, 'Video device', 'Camera', 'webcam video', 'Camera device'],
    [hardware, 'Camera', 'Camera test', 'webcam video preview'],
    [hardware, null, 'Controllers & Input Devices', 'gamepad joystick mapping deadzone invert xbox playstation'],
    [graphics, 'VRM avatar quality', 'Your avatar', 'low medium high limits quality', 'Your avatar quality'],
    [graphics, 'VRM avatar quality', 'Other people’s avatars', 'low medium high limits quality performance', 'Other people’s avatar quality'],
    [graphics, 'Visual Effects', 'Rendering quality', 'resolution fps performance lag slow'],
    [graphics, 'Visual Effects', 'Shadow quality', 'shadows performance fps'],
    [graphics, 'Visual Effects', 'Space camera effects', 'post processing filter'],
    [graphics, 'Visual Effects', 'Authored cameras', 'cinematic timeline'],
    [graphics, 'Visual Effects', 'Custom shaders', 'glsl material'],
    [graphics, 'In-world 3D models and Gaussian splats', 'Preview limit (MiB)', '3d file size placeholder', 'Model preview limit'],
    [graphics, 'In-world 3D models and Gaussian splats', 'Geometry budget (vertices / splats)', 'polygons 3d'],
    [graphics, 'Images and textures', 'Preview limit (MiB)', 'picture file size placeholder', 'Image preview limit'],
    [graphics, 'Images and textures', 'Texture size (px)', 'picture resolution blurry gpu memory'],
    [graphics, 'Images and textures', 'Animated texture size (px)', 'gif resolution gpu memory'],
    [permissions, null, 'Local Network', 'macos nearby access'],
    [permissions, null, 'Microphone', 'macos access mic', 'Microphone access'],
    [permissions, null, 'Camera', 'macos access webcam', 'Camera access'],
    [permissions, null, 'Screen Recording', 'macos access share'],
    [permissions, null, 'Files & Folders', 'macos access disk'],
    [avatar, 'Camera & movement', 'Field of view', 'fov zoom camera wide angle'],
    [avatar, 'Camera & movement', 'Camera & movement', 'first person third person flatland walk fly gravity'],
    [privacy, 'Privacy & Permissions', 'Preset', 'private balanced social', 'Privacy preset'],
    [privacy, 'Privacy & Permissions', 'Local discovery', 'discoverable visible hidden nearby'],
    [privacy, 'Privacy & Permissions', 'Do Not Disturb', 'dnd notifications silence mute'],
    [privacy, 'Profile & presence', 'Display name', 'who can see visibility public hidden', 'Display name visibility'],
    [privacy, 'Profile & presence', 'Avatar', 'who can see visibility public hidden', 'Avatar visibility'],
    [privacy, 'Profile & presence', 'Biography', 'who can see visibility bio about', 'Biography visibility'],
    [privacy, 'Profile & presence', 'Website', 'link url homepage profile'],
    [privacy, 'Profile & presence', 'Website visibility', 'who can see link public hidden'],
    [privacy, 'Profile & presence', 'Share position and movement', 'presence pose'],
    [privacy, 'Profile & presence', 'Share gaze', 'eyes look presence'],
    [privacy, 'Communication', 'Direct messages', 'chat dm who can'],
    [privacy, 'Communication', 'Friend requests', 'who can'],
    [privacy, 'Communication', 'Party invitations', 'who can invite'],
    [privacy, 'Communication', 'Voice calls', 'who can call'],
    [privacy, 'Websites in spaces', 'External content', 'web pages embeds block'],
    [privacy, 'Websites in spaces', 'Trust an origin', 'allow site web embeds trusted'],
    [privacy, 'Sharing', 'Upload limit (KiB/s)', 'bandwidth speed network'],
    [privacy, 'Sharing', 'Redistribute cached files', 'seed share upload'],
    [privacy, 'External services', 'STUN', 'voice calls network connection google ip address'],
    [privacy, 'External services', 'Custom STUN address', 'server network voice calls'],
    [privacy, 'External services', 'Automatic update checks', 'version upgrade github'],
    [storage, 'Local imports', 'Reference large files', 'disk space copy original'],
    [storage, 'Local imports', 'Reference threshold (GiB)', 'large files'],
    [storage, 'Automatic downloads', 'Auto-download', 'files never always'],
    [storage, 'Automatic downloads', 'Small-file limit (MiB)', 'download size'],
    [storage, 'Automatic downloads', 'Remote cache cap (GiB)', 'disk space storage limit'],
    [storage, 'Old remote data', 'Unused for (days)', 'cleanup clear cache old']
];

const sameText = (node, text) => String(node?.textContent || '').trim() === text;

export function listSettings(grid) {
    const desktop = globalThis.window?.gridDesktop;
    const entries = BUILT_IN
        .filter(([place, , label]) => (label !== 'Hide menu bar' || desktop?.windows?.canHideMenuBar)
            && (label !== 'Ask before opening folders' || desktop?.folders)
            && (place !== permissions || desktop?.systemPermissions)
            && (!['Local discovery', 'Automatic update checks'].includes(label) || !isStandaloneRuntime())
            && (label !== 'Automatic update checks'
                || grid.modules.get('core.update')?.api?.isAutoCheckEnabled))
        .map(([place, section, label, words, name]) => ({
            tab: place.tab,
            view: place.view,
            title: name || label,
            where: place.tab === 'settings' ? `Settings › ${place.where}` : place.where,
            section,
            label,
            keywords: [...words.split(' '), ...(section ? [section.toLowerCase()] : [])]
        }));

    const input = grid.modules.get('core.input')?.api;
    for (const action of input?.getActions?.() || []) {
        const label = actionLabel(action);
        entries.push({
            tab: 'settings', view: 'keybinds', title: label, where: 'Settings › Keybinds',
            section: null, label, action, keywords: ['key', 'keybind', 'shortcut', 'hotkey', 'rebind']
        });
    }
    for (const widget of grid.modules.get('core.ui')?.api?.listWidgets?.() || []) {
        if (!widget.configurable) continue;
        entries.push({
            tab: 'settings', view: widget.circular ? 'ui:circles' : 'ui:panels', title: `Show ${widget.label}`,
            where: `Settings › UI › ${widget.circular ? 'Buttons' : 'Panels'}`,
            section: null, label: widget.label, keywords: ['button', 'panel', 'widget', 'hide', 'visible']
        });
    }
    for (const section of grid.modules.get('core.ui')?.settingsRegistry?.listSections?.() || []) {
        const place = section.system ? ['system', section.id, `System › ${section.label}`]
            : section.data ? ['data', section.id, `Data › ${section.label}`]
                : ['settings', 'modules', 'Settings › Module Settings'];
        entries.push({
            tab: place[0], view: place[1], title: section.label, where: place[2], section: null,
            label: section.label, sectionId: section.id, detail: section.description, keywords: []
        });
    }
    return entries.map((entry, order) => ({ ...entry, order }));
}

export function searchSettings(grid, query, limit = 12) {
    return searchHelpPages(listSettings(grid), query, (entry) =>
        `${entry.where} ${entry.detail || ''}`).slice(0, limit).map(({ page }) => page);
}

/**
 * The row a setting's label sits in. A label can appear twice in one pane
 * ("Microphone" is both a device and a switch), so the last heading above it
 * decides. Without a match on the heading the first label still wins.
 */
export function findSettingRow(root, { label, section, action, sectionId }) {
    if (sectionId) {
        // The heading carries the module's icon, so match the id instead.
        const node = [...root.querySelectorAll('[data-settings-section]')]
            .find((item) => item.dataset.settingsSection === sectionId);
        return node ? node.closest?.('.cyb-settings-section') || node : null;
    }
    if (action) {
        const node = [...root.querySelectorAll('.cyb-keybind-action')].find((item) => item.dataset.action === action);
        return node ? rowOf(node) : null;
    }
    let heading = null;
    let fallback = null;
    const leaves = [...root.querySelectorAll('div, span, h3, h4, strong, label')]
        .filter((node) => !node.children.length);
    for (const node of leaves) {
        if (section && sameText(node, section) && section !== label) {
            heading = section;
            continue;
        }
        if (!sameText(node, label)) continue;
        fallback ||= node;
        if (!section || section === label || heading === section) return rowOf(node);
        // A label under some other heading: keep looking for the right one.
    }
    return fallback ? rowOf(fallback) : null;
}

function rowOf(node) {
    if (/^H[34]$/.test(node.tagName)) return node;
    return node.closest?.('.cyb-settings-row, .cyb-keybind-item, .file-data-policy-field, .cyb-fov-controls, label')
        || node.parentElement || node;
}

/**
 * Scroll to a setting once its pane has loaded and mark it for a moment.
 * Resolves false when the control is not there, such as a missing device.
 */
export async function revealSetting(getRoot, entry, { signal, attempts = 40, wait = 50 } = {}) {
    for (let attempt = 0; attempt < attempts; attempt++) {
        if (signal?.aborted) return false;
        const root = getRoot();
        const row = root && findSettingRow(root, entry);
        if (row) {
            // A section can be taller than the window, so show where it starts.
            row.scrollIntoView?.({ block: entry.sectionId ? 'start' : 'center' });
            row.classList.add('cyb-setting-found');
            const control = row.querySelector?.('input, select, button');
            if (control && !control.disabled) control.focus?.({ preventScroll: true });
            setTimeout(() => row.classList.remove('cyb-setting-found'), 2400);
            return true;
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
    }
    return false;
}

/** The search field and its result list, which stands in for the open pane. */
export function createSettingsSearch(grid, { query = '', onQueryChange = null, onToggle = null, onOpen = null, onFocus = null } = {}) {
    const field = document.createElement('input');
    field.type = 'search';
    field.className = 'cyb-settings-search';
    field.placeholder = 'Search settings';
    field.setAttribute('aria-label', 'Search settings');
    field.value = query;
    const results = document.createElement('div');
    results.className = 'cyb-settings-results';
    let buttons = [];

    const open = (entry) => {
        field.value = '';
        update();
        onOpen?.(entry);
    };
    const update = () => {
        const text = field.value.trim();
        onQueryChange?.(field.value);
        results.innerHTML = '';
        buttons = [];
        results.hidden = !text;
        onToggle?.(!!text);
        if (!text) return;
        const found = searchSettings(grid, text);
        const status = document.createElement('div');
        status.className = 'cyb-settings-description';
        status.setAttribute('role', 'status');
        status.textContent = found.length
            ? `${found.length} setting${found.length === 1 ? '' : 's'}`
            : `No settings match “${text}”. Try a different word, or look in Help.`;
        results.appendChild(status);
        for (const entry of found) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'cyb-settings-result';
            const title = document.createElement('span');
            title.textContent = entry.title;
            const where = document.createElement('span');
            where.className = 'cyb-settings-result-where';
            where.textContent = entry.where;
            button.append(title, where);
            button.addEventListener('click', () => open(entry));
            button.addEventListener('keydown', (event) => move(event, buttons.indexOf(button)));
            button._entry = entry;
            buttons.push(button);
            results.appendChild(button);
        }
    };
    const clear = (event) => {
        event.preventDefault();
        event.stopPropagation();
        field.value = '';
        update();
        field.focus?.();
    };
    const move = (event, index) => {
        if (event.key === 'Escape') return clear(event);
        const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        event.stopPropagation();
        (index + step < 0 ? field : buttons[index + step])?.focus?.();
    };
    field.addEventListener('focus', () => onFocus?.());
    field.addEventListener('input', update);
    field.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && field.value) return clear(event);
        if (event.key === 'Enter' && buttons.length) {
            event.preventDefault();
            open(buttons[0]._entry);
        } else if (event.key === 'ArrowDown') move(event, -1);
    });
    return { field, results, update };
}
