// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * HelpContent - built-in page catalog for the Help window (H key).
 *
 * HelpRegistry adds ownership and external-module pages at runtime. Each
 * built-in page uses static html or build(grid) for live data, plus section,
 * order, keywords, and related page ids for the manual index and search.
 */

import { sha256 } from 'hash-wasm';
import notices from './noticeData.js';
import { buildConsoleCommandsPage } from './ConsoleCommandsHelp.js';

import { createGridIcon } from './icons/GridIcon.js';
import { KNOWN_ACTIONS, actionLabel, formatKeyName, keyNameForAction } from './ActionLabels.js';

export { formatKeyName };
import {
    GRID_ICON_NAMES,
    GRID_ICON_SOURCES,
    listGridIconGroups
} from './icons/IconManifest.js';

// A separately updated core can run on a host with older PDF assets.
// Check the response before saving, including on hosts with an HTML fallback.
function fontSourceButton(source, signal) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Download font source';
    button.addEventListener('click', async () => {
        button.disabled = true;
        try {
            const path = import.meta.env?.DEV ? source.devPath : source.path;
            const response = await fetch(new URL(path, document.baseURI), { signal });
            if (!response.ok) throw new Error('Missing source');
            const bytes = await response.arrayBuffer();
            const digest = await sha256(new Uint8Array(bytes));
            if (digest !== source.sha256) throw new Error('Source mismatch');
            if (signal?.aborted) return;
            const link = document.createElement('a');
            link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/gzip' }));
            link.download = source.name;
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 1000);
            button.textContent = 'Download font source';
        } catch {
            if (!signal?.aborted) button.textContent = 'Could not verify font source. Retry';
        } finally {
            button.disabled = false;
        }
    }, { signal });
    return button;
}

function buildNoticesPage(_grid, { signal } = {}) {
    const page = document.createElement('div');
    const intro = document.createElement('p');
    intro.textContent = notices[0]?.body || 'Use the Vite or packaged build to read notices.';
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = 'Filter by package or licence text';
    search.setAttribute('aria-label', 'Filter third-party notices');
    search.className = 'help-notices-filter';
    const count = document.createElement('p');
    count.setAttribute('role', 'status');
    page.append(intro, search, count);

    const entries = notices.slice(1).map(({ title, body, source }) => {
        const row = document.createElement('details');
        row.className = 'help-notice';
        const label = document.createElement('summary');
        label.textContent = title;
        const text = document.createElement('pre');
        text.textContent = body;
        row.appendChild(label);
        if (source && /^https?:$/.test(globalThis.location?.protocol)) {
            row.appendChild(fontSourceButton(source, signal));
        }
        row.appendChild(text);
        page.appendChild(row);
        return { row, value: (title + ' ' + body).toLowerCase() };
    });
    const filter = () => {
        const query = search.value.trim().toLowerCase();
        let matches = 0;
        for (const { row, value } of entries) {
            row.hidden = !value.includes(query);
            if (!row.hidden) matches++;
        }
        count.textContent = matches + ' of ' + entries.length + ' notices';
    };
    search.addEventListener('input', filter, { signal });
    filter();
    return page;
}

// Live controls page: reads the input module so it always shows the user's
// actual layout, including any rebinds.
function buildControlsPage(grid) {
    const el = document.createElement('div');

    const input = grid?.modules?.get?.('core.input');
    const bindings = input?.api?.getBindings?.() || [];

    const byAction = new Map();
    for (const { key, action } of bindings) {
        if (!byAction.has(action)) byAction.set(action, []);
        byAction.get(action).push(key);
    }

    const keyboard = document.createElement('div');
    keyboard.innerHTML = '<h3>Keyboard</h3>';

    if (byAction.size === 0) {
        keyboard.innerHTML += '<p>Input module not available — no bindings to show.</p>';
    } else {
        const table = document.createElement('table');
        table.className = 'help-table';

        // Known actions first (in a sensible order), then anything else
        // modules or extensions registered.
        const ordered = [
            ...KNOWN_ACTIONS.filter((a) => byAction.has(a)),
            ...[...byAction.keys()].filter((a) => !KNOWN_ACTIONS.includes(a))
        ];

        for (const action of ordered) {
            const row = document.createElement('tr');
            const keysCell = document.createElement('td');
            keysCell.className = 'help-keys-cell';
            byAction.get(action).forEach((code, i) => {
                if (i > 0) keysCell.appendChild(document.createTextNode(' / '));
                const kbd = document.createElement('kbd');
                kbd.textContent = formatKeyName(code);
                keysCell.appendChild(kbd);
            });
            const labelCell = document.createElement('td');
            labelCell.textContent = actionLabel(action, { detail: true });
            row.append(keysCell, labelCell);
            table.appendChild(row);
        }
        keyboard.appendChild(table);
    }
    el.appendChild(keyboard);

    const devices = document.createElement('div');
    const deviceHeading = document.createElement('h3');
    deviceHeading.textContent = 'Controllers & Input Devices';
    devices.appendChild(deviceHeading);
    const connectedDevices = input?.api?.getDevices?.() || [];
    if (connectedDevices.length === 0) {
        const empty = document.createElement('p');
        empty.textContent = 'No controller is active. Connect a gamepad and press a button, or use a '
            + 'hardware adapter module for another peripheral.';
        devices.appendChild(empty);
    } else {
        const list = document.createElement('ul');
        for (const device of connectedDevices) {
            const item = document.createElement('li');
            item.textContent = `${device.name} — ${device.type}`;
            list.appendChild(item);
        }
        devices.appendChild(list);
    }
    const deviceNote = document.createElement('p');
    deviceNote.className = 'help-note';
    deviceNote.textContent = 'Map every controller, accessibility control, or adapter-backed peripheral '
        + 'in Cyberdeck → Settings → Hardware → Controllers & Input Devices.';
    devices.appendChild(deviceNote);
    el.appendChild(devices);

    const mouse = document.createElement('div');
    mouse.innerHTML = `
        <h3>Mouse</h3>
        <table class="help-table">
            <tr><td class="help-keys-cell"><kbd>Left click</kbd></td><td>Select / interact with objects and UI</td></tr>
            <tr><td class="help-keys-cell"><kbd>Right drag</kbd></td><td>Look around (hold and move)</td></tr>
            <tr><td class="help-keys-cell"><kbd>Right click</kbd></td><td>Context menu on objects and in windows (touch: long-press)</td></tr>
            <tr><td class="help-keys-cell"><kbd>Double click</kbd></td><td>Free-look mode on empty space (pointer lock — <kbd>ESC</kbd> exits).
                On touch, double-tap empty space swaps Move / Interact mode instead</td></tr>
        </table>
        <p class="help-note">This list is live: it shows your current layout, including any keys you have
        rebound. To change a binding, open the Cyberdeck<span class="help-deck-key"></span> and go to
        <strong>Settings → Keybinds</strong> — see the “Custom Keybindings” help page.</p>
        <p class="help-note">To turn the view faster or slower, or to invert looking up and down, use
        <strong>Look speed</strong> and <strong>Invert vertical look</strong> in the Cyberdeck under
        <strong>Settings → General</strong>.</p>
    `;
    const deckKey = keyNameForAction(grid, 'toggleCyberdeck');
    const deckKeySlot = mouse.querySelector?.('.help-deck-key');
    if (deckKeySlot && deckKey) {
        const kbd = document.createElement('kbd');
        kbd.textContent = deckKey;
        deckKeySlot.append(' (', kbd, ')');
    }
    el.appendChild(mouse);

    return el;
}

const ICON_SPECIMEN_SIZES = [16, 20, 24];
const ICON_TONES = ['default', 'accent', 'info', 'success', 'warning', 'danger', 'muted'];

// Names that currently resolve to the same drawing. Derived from the manifest
// so the page cannot keep advertising a pairing that a later remap undid.
function listSharedIconArtwork() {
    const byArtwork = new Map();
    for (const [name, source] of Object.entries(GRID_ICON_SOURCES)) {
        if (!byArtwork.has(source)) byArtwork.set(source, []);
        byArtwork.get(source).push(name);
    }
    return [...byArtwork.values()].filter((names) => names.length > 1);
}

function iconSpecimen(name, label, options = {}) {
    const item = document.createElement('div');
    item.className = 'help-icon-specimen';
    const caption = document.createElement('span');
    caption.textContent = label;
    item.append(createGridIcon(name, { size: 24, ...options }), caption);
    return item;
}

// Live icon reference: built from the catalog rather than written out, so the
// page cannot drift as icons are added or remapped. Names are click-to-copy in
// `grid:` token form because that is what Grid's icon slots accept.
function buildIconsPage(grid, { signal } = {}) {
    const el = document.createElement('div');
    const groups = listGridIconGroups();
    const notify = (text) =>
        grid?.modules?.get?.('core.ui')?.api?.showNotification?.(text, 1500);

    const intro = document.createElement('div');
    intro.innerHTML = `
        <p>Every window, menu, and widget in Grid draws from one shared set of
        <strong>${GRID_ICON_NAMES.length} icons</strong>. Each one has a product name that says what it
        means — <code>placeInSpace</code>, <code>permissionOwner</code> — rather than what it looks
        like, so the artwork can be redrawn without touching the interface that uses it. Icons are
        24 × 24 outlines with a rounded 2 px stroke, drawn in the current text color, so they take
        on the color of whatever control holds them.</p>
        <p>This page is the catalog. Click any icon to copy its token.</p>
        <h3 id="icons-using">Using a name</h3>
        <p>Anywhere Grid takes an icon string — menu entries, widgets, window kinds, module actions,
        Cyberdeck rows, and help pages — <code>grid:&lt;name&gt;</code> renders the icon in place of
        the text:</p>
        <pre><code>ui.registerModuleAction({ icon: 'grid:rocket', label: 'Launch', run });</code></pre>
        <p>In renderer code, build the token with the helper instead of writing the string, and set
        icons on elements through the shared renderer:</p>
        <pre><code>import { iconToken, setGridIcon } from './icons/GridIcon.js';

button.icon = iconToken('placeInSpace');            // 'grid:placeInSpace'
setGridIcon(buttonElement, 'placeInSpace', { size: 18 });</code></pre>
        <p>A string that is not a known token is kept as plain text, which is what lets an external
        module use its own short label — and also means a misspelled name shows up in the interface
        as <code>grid:plcae</code>. <code>iconToken()</code> is the guard: it throws on a name that
        does not exist, so the mistake surfaces while you are writing the code.</p>
        <p>Icons are decorative by default and hidden from screen readers. An icon-only control
        keeps its own accessible label; pass <code>label</code> when the icon itself carries the
        meaning.</p>
    `;
    el.appendChild(intro);

    const sizes = document.createElement('div');
    sizes.className = 'help-icon-specimens';
    for (const size of ICON_SPECIMEN_SIZES) {
        sizes.appendChild(iconSpecimen('settings', `${size} px`, { size }));
    }

    const tones = document.createElement('div');
    tones.className = 'help-icon-specimens';
    for (const tone of ICON_TONES) {
        tones.appendChild(iconSpecimen('checkCircle', tone, { size: 20, tone }));
    }

    const specimenNotes = document.createElement('div');
    specimenNotes.innerHTML = `
        <h3 id="icons-sizes">Sizes and tones</h3>
        <p>Normal interface icons are 16, 20, or 24 px. Stay on those three sizes so icons keep
        matching the text beside them.</p>
    `;
    specimenNotes.appendChild(sizes);
    const tonesNote = document.createElement('p');
    tonesNote.textContent = 'Color belongs to the control, not to the icon: an icon inherits the '
        + 'color of the button or row it sits in. A tone overrides that for state the control '
        + 'itself cannot express.';
    specimenNotes.append(tonesNote, tones);
    el.appendChild(specimenNotes);

    const catalog = document.createElement('div');
    const catalogHeading = document.createElement('h3');
    catalogHeading.id = 'icons-catalog';
    catalogHeading.textContent = 'The catalog';
    catalog.appendChild(catalogHeading);

    const jump = document.createElement('div');
    jump.className = 'help-icon-jump';
    catalog.appendChild(jump);

    const toolbar = document.createElement('div');
    toolbar.className = 'help-icon-toolbar';
    const filter = document.createElement('input');
    filter.type = 'search';
    filter.className = 'help-icon-filter';
    filter.placeholder = 'Filter by name…';
    filter.setAttribute('aria-label', 'Filter icons by name');
    const count = document.createElement('span');
    count.className = 'help-icon-count';
    count.setAttribute('aria-live', 'polite');
    toolbar.append(filter, count);
    catalog.appendChild(toolbar);

    // One shared confirmation: a second copy cancels the first card's flash so
    // the page never leaves a stale "copied" marker behind.
    let copiedCard = null;
    let copiedTimer = null;
    const clearCopied = () => {
        if (copiedTimer) clearTimeout(copiedTimer);
        copiedTimer = null;
        copiedCard?.classList.remove('copied');
        copiedCard = null;
    };
    const copyToken = (name, card) => {
        const token = `grid:${name}`;
        const write = globalThis.navigator?.clipboard?.writeText?.(token);
        if (!write?.then) {
            notify(`Clipboard unavailable — the token is ${token}`);
            return;
        }
        // The write can still be pending when the reader leaves the page, closes
        // Help, or reloads core.ui. Disposal aborts first, so a late completion
        // must not mark a detached card, arm a timer nothing owns, or notify
        // through the replacement UI.
        write.then(() => {
            if (signal?.aborted) return;
            clearCopied();
            copiedCard = card;
            card.classList.add('copied');
            copiedTimer = setTimeout(clearCopied, 1400);
            notify(`Copied ${token}`);
        }, () => {
            if (signal?.aborted) return;
            notify(`Could not copy ${token}`);
        });
    };

    const sections = [];
    for (const group of groups) {
        const section = document.createElement('section');
        section.className = 'help-icon-group';

        const title = document.createElement('h4');
        title.id = `icons-${group.id}`;
        title.textContent = group.title;

        const blurb = document.createElement('p');
        blurb.className = 'help-icon-group-blurb';
        blurb.textContent = group.description;

        const gallery = document.createElement('div');
        gallery.className = 'help-icon-grid';

        const cards = [];
        for (const name of group.names) {
            const artwork = GRID_ICON_SOURCES[name];
            const card = document.createElement('button');
            card.type = 'button';
            card.className = 'help-icon-card';
            card.title = `Copy grid:${name} — drawn from Tabler “${artwork}”`;
            const label = document.createElement('code');
            label.textContent = name;
            card.append(createGridIcon(name, { size: 24 }), label);
            card.onclick = () => copyToken(name, card);
            gallery.appendChild(card);
            // Matching the artwork name too means someone who knows the drawing
            // ("trash") can still find the Grid name for it ("delete").
            cards.push({ card, text: `${name} ${artwork}`.toLowerCase() });
        }

        const link = document.createElement('a');
        link.href = `#icons-${group.id}`;
        link.textContent = group.title;
        jump.appendChild(link);

        section.append(title, blurb, gallery);
        catalog.appendChild(section);
        sections.push({ section, link, cards });
    }

    const noMatches = document.createElement('p');
    noMatches.className = 'help-icon-empty';
    noMatches.hidden = true;
    noMatches.textContent = 'No icon name matches that filter.';
    catalog.appendChild(noMatches);

    const applyFilter = () => {
        const query = filter.value.trim().toLowerCase();
        let visible = 0;
        for (const { section, link, cards } of sections) {
            let shown = 0;
            for (const entry of cards) {
                const matches = !query || entry.text.includes(query);
                entry.card.hidden = !matches;
                if (matches) shown += 1;
            }
            section.hidden = shown === 0;
            link.hidden = shown === 0;
            visible += shown;
        }
        noMatches.hidden = visible > 0;
        count.textContent = query
            ? `${visible} of ${GRID_ICON_NAMES.length} icons`
            : `${GRID_ICON_NAMES.length} icons`;
    };
    filter.oninput = applyFilter;
    filter.onkeydown = (e) => {
        if (e.key !== 'Escape') return;
        // Consume Escape here: clearing this filter should not also close the
        // window or open the main menu.
        e.preventDefault();
        e.stopPropagation();
        filter.value = '';
        applyFilter();
        filter.blur();
    };
    applyFilter();
    el.appendChild(catalog);

    const shared = listSharedIconArtwork();
    if (shared.length) {
        const note = document.createElement('p');
        note.className = 'help-note';
        note.appendChild(document.createTextNode('Some names share one drawing today: '));
        shared.forEach((names, index) => {
            if (index > 0) note.appendChild(document.createTextNode(index === shared.length - 1 ? ', and ' : ', '));
            names.forEach((name, position) => {
                if (position > 0) note.appendChild(document.createTextNode(' / '));
                const code = document.createElement('code');
                code.textContent = name;
                note.appendChild(code);
            });
        });
        note.appendChild(document.createTextNode(
            '. Pick the name that matches what your control means rather than the one that looks '
            + 'right — the artwork behind it can be split later without changing any caller.'
        ));
        el.appendChild(note);
    }

    const adding = document.createElement('div');
    adding.innerHTML = `
        <h3 id="icons-adding">Adding an icon</h3>
        <ol>
            <li>Add the semantic name to <code>src/modules/core/ui/icons/IconManifest.js</code> and
                list it in the group it belongs to. A name left out of every group still appears
                here, under <em>Other</em>.</li>
            <li>Run <code>node scripts/generate-grid-icons.mjs</code> to regenerate the runtime
                catalog and the standalone SVG files.</li>
        </ol>
        <p>Feature modules use these names instead of importing the underlying icon library,
        hand-writing SVG paths, or falling back to emoji. The full contract is in
        <code>docs/ICONS.md</code>. The artwork comes from the MIT-licensed Tabler outline set;
        its license travels with the generated files.</p>
    `;
    el.appendChild(adding);

    return { content: el, dispose: clearCopied };
}

const BUILT_IN_HELP_PAGES = [
    {
        id: 'getting-started',
        icon: 'grid:rocket',
        title: 'Getting Started',
        blurb: 'What Grid is and your first five minutes in it.',
        keywords: ['intro', 'introduction', 'start', 'begin', 'new', 'basics', 'tutorial', 'welcome'],
        html: `
            <p><strong>Grid</strong> is a local-first 3D spatial computing environment. Instead of
            windows on a flat desktop, your apps, files, and objects live in a navigable 3D space
            that you can walk through, arrange, and share with other people in real time.</p>
            <h3>Your first five minutes</h3>
            <ul>
                <li><strong>Move around</strong> — <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> to move,
                    <kbd>SPACE</kbd> to fly up, <kbd>Z</kbd> to fly down,
                    and hold <kbd>L-SHIFT</kbd> to sprint. Double-tap <kbd>SPACE</kbd> to switch to
                    Walk Mode, where a single press jumps. Hold the right mouse button and drag to look around.</li>
                <li><strong>Open the profile menu</strong> — press <kbd>ESC</kbd> to switch, create, lock, or delete
                    a profile. Press <kbd>C</kbd> for your Cyberdeck: profile, avatar, camera, settings,
                    keybinds, widgets, modules, and local data.</li>
                <li><strong>Explore spaces</strong> — press <kbd>M</kbd> to open the Space Map and hop between
                    your layers or visit the public Plaza.</li>
                <li><strong>Go somewhere or spawn something</strong> — right-click empty ground to teleport there,
                    or create cubes, spheres, pyramids, folders, and clipboard content. Press <kbd>O</kbd> to inspect
                    everything already in the space.</li>
                <li><strong>Bring in files</strong> — drag files or folders from your computer straight into
                    the 3D space, or right-click empty ground (long-press on a phone) and choose
                    <strong>Add Files…</strong>. To keep files without placing them, press <kbd>I</kbd> and
                    drop them on your Inventory instead.</li>
            </ul>
            <p class="help-note">Grid stores your profile and worlds locally first. Content you place in a
            shared space can synchronize to its owner and visitors; see Sharing, Access &amp; Privacy for the boundary.</p>
        `
    },
    {
        id: 'controls',
        icon: 'grid:gamepad',
        title: 'Controls & Shortcuts',
        blurb: 'Keyboard, mouse, touch, controllers, and peripherals from your live layout.',
        keywords: ['keys', 'keyboard', 'mouse', 'touch', 'controller', 'gamepad', 'joystick', 'peripheral',
            'shortcuts', 'hotkeys', 'bindings', 'wasd', 'arrow keys', 'sensitivity', 'look speed', 'invert'],
        searchText: 'Keyboard and mouse controls. Move forward backward strafe left right walk jump gravity fly up down '
            + 'sprint rotate tilt camera arrow keys page up page down. '
            + 'Controller gamepad joystick axes buttons multiple devices hardware peripheral HID MIDI serial accessibility. '
            + 'Profile menu space map objects menu inventory cyberdeck settings keybinds rebind widgets '
            + 'module settings friends list network panel console '
            + 'help window. Left click select interact, right drag look around, right click context menu, '
            + 'double Jump Fly Up toggles walk fly, double click free look pointer lock. '
            + 'Touch long press right click context menu in windows, lists and round buttons, double tap move interact mode, drag objects.',
        build: buildControlsPage
    },
    {
        id: 'movement',
        icon: 'grid:gamepad',
        title: 'Movement & Camera',
        blurb: 'Walking, jumping, flying, and controlling your view.',
        keywords: ['move', 'walk', 'jump', 'gravity', 'fly', 'camera', 'look', 'sprint', 'rotate',
            'tilt', 'arrow keys', 'page up', 'page down',
            'pointer lock', 'navigation', 'touch', 'joystick', 'phone', 'tablet',
            'interact mode', 'long press', 'drag', 'mobile', 'pinch', 'zoom', 'mouse wheel', 'object distance'],
        html: `
            <h3>Moving</h3>
            <p><strong>Fly Mode</strong> lets you move freely in every direction. Double-tap your
            Jump/Fly Up key (<kbd>SPACE</kbd> by default) to switch to <strong>Walk Mode</strong>,
            which keeps you on the floor, adds gravity, and lets you jump. You can also switch modes
            from the <a href="#help/avatars">camera and movement controls</a> in the Cyberdeck's Avatar tab.</p>
            <ul>
                <li><kbd>W</kbd> / <kbd>S</kbd> — forward / backward</li>
                <li><kbd>A</kbd> / <kbd>D</kbd> — strafe left / right</li>
                <li><kbd>SPACE</kbd> or <kbd>PG UP</kbd> — fly up in Fly Mode; jump in Walk Mode</li>
                <li><kbd>Z</kbd> or <kbd>PG DN</kbd> — fly down in Fly Mode</li>
                <li>Double-tap the same Jump/Fly Up key — switch between Walk and Fly modes</li>
                <li><kbd>L-SHIFT</kbd> (hold) — sprint</li>
            </ul>
            <p>Forward and backward stay level in Fly Mode by default. Turn on
            <strong>Camera-directed Fly Mode</strong> in Cyberdeck → Settings → General → Controls
            to fly toward where you look in first person: looking up and moving forward climbs,
            looking down descends, and backward reverses it. Strafing stays level and the fly
            up/down keys still work. With default bindings, hold Q/E to roll left/right and release to keep the angle.
            Press both together or switch to walking to ease back to level. A/D strafe and
            left/right arrows turn.</p>
            <h3>Looking around</h3>
            <ul>
                <li><kbd>Q</kbd> / <kbd>E</kbd> or <kbd>←</kbd> / <kbd>→</kbd> — rotate the camera
                    left / right</li>
                <li><kbd>↑</kbd> / <kbd>↓</kbd> — tilt the camera up / down. With the arrow keys and
                    <kbd>PG UP</kbd> / <kbd>PG DN</kbd> you can steer the whole camera without a mouse.</li>
                <li><strong>Right-drag</strong> — hold the right mouse button and move the mouse to look</li>
                <li><strong>Double-click empty space</strong> — enter free-look (pointer lock): the mouse
                    steers the camera directly. Press <kbd>ESC</kbd> to release the pointer.</li>
                <li><strong>Targeting reticle</strong> — under
                    <strong>Cyberdeck → Settings → General → Controls</strong>, choose whether locked
                    mouse look shows it in first person and, independently, when the third-person
                    camera has an X/Y position offset or a rotation offset (camera distance alone
                    does not count).</li>
                <li>Looking up or down stops just short of straight vertical in both first and third
                    person, so the view never rolls over and reverses your mouse.</li>
            </ul>
            <h3>Touch controls</h3>
            <p>On a coarse-pointer phone or tablet, touch controls turn on automatically. Change
                <strong>Cyberdeck → Settings → General → Controls → Touch controls</strong> to
                On or Off when you want to override detection.</p>
            <p>Touch has two modes, shown on the button at the bottom of the screen.
                <strong>Move</strong> drives your avatar; <strong>Interact</strong> turns your finger
                into the mouse cursor so you can grab, drag, and box-select like on a desktop.
                <strong>Double-tap empty world space</strong> — or tap the button — to swap between
                them, the touch counterpart of double-click free-look.</p>
            <p>In <strong>Move</strong> mode:</p>
            <ul>
                <li><strong>Tap the world</strong> — select an object.</li>
                <li><strong>Double-tap an object</strong> — open or activate it when it has a
                    double-click action.</li>
                <li><strong>Long-press</strong> — hold still for a moment to open the right-click
                    context menu on an object or on empty ground.</li>
                <li><strong>Left half</strong> — drag a joystick from where your thumb lands; push it
                    near full deflection to sprint.</li>
                <li><strong>Right half</strong> — drag to look around.</li>
                <li><strong>Either screen edge</strong> — slide up or down for altitude in Fly Mode.</li>
            </ul>
            <p>In <strong>Interact</strong> mode:</p>
            <ul>
                <li><strong>Drag an object</strong> — pick it up and carry it, exactly like a left-button
                    mouse drag.</li>
                <li><strong>Drag empty space</strong> — box-select.</li>
                <li><strong>Two-finger pinch in 3D</strong> — use the mouse-wheel control. Spread your
                    fingers to move the camera closer to your avatar; bring them together to pull it back.</li>
                <li><strong>Pinch while carrying an object</strong> — keep the first finger holding it
                    and add a second finger. Spread to push the object away, or bring your fingers together
                    to pull it closer. Lifting the second finger keeps the carry; lifting the original
                    dragging finger drops the object.</li>
                <li><strong>Tap / double-tap / long-press</strong> — click, double-click, and
                    right-click menus, same as Move mode.</li>
            </ul>
            <p>In <strong>Flatland</strong>, a fresh two-finger gesture keeps its anchored canvas pan
                and zoom. Pinching while you carry an object zooms the canvas too. Drawing stays
                with its original finger, and <strong>Move</strong> keeps its joystick and look controls.</p>
            <p>Only touches that begin on the 3D world are claimed, so windows keep their normal
                controls and scrolling. A paired keyboard can be used at the same time as the joystick.</p>
            <p><strong>Long-press in windows too</strong> — hold a file, prefab, list row, tab, or
                round button still to open its right-click menu. Moving, scrolling, or adding a
                second finger cancels it. Text fields keep the system's own menu, and the
                microphone button keeps its hold for talking.</p>
            <p><strong>Drag a window by its title bar</strong> to move it without selecting its
                title. Text selection and scrolling inside the window still work. You can keep
                one finger on the joystick while dragging with another.</p>
            <p><strong>Drag a round button</strong> to reposition it, dock it at a corner, or
                arrange a group. A tap keeps its normal action; finishing a drag does not open
                the button's window. Buttons with movement locked stay in place. The
                <strong>MOVE / INTERACT</strong> control stays clear of the circular buttons.</p>
            <p>While touch controls are active, the round <strong>keyboard button</strong> opens the
                phone or tablet's software keyboard for normal Grid shortcuts. Tap anywhere else on
                the page to dismiss the keyboard and restore the button. Hide, show, or reposition it
                under <strong>Cyberdeck → Settings → UI</strong>.</p>
            <h3>Camera view</h3>
            <p>Press <kbd>C</kbd> and open <strong>Avatar</strong> to switch between first- and third-person
            view, edit the third-person camera's XYZ position and rotation offsets, adjust the camera's
            field of view from 30° to 120°, or reset it to 75°.</p>
            <p>The third-person camera moves closer when a solid collider blocks the view and
            returns to your chosen distance when clear. To let it pass through walls, turn off
            <strong>Third-person camera collision</strong> in Cyberdeck → Settings → General → Controls.</p>
            <ul>
                <li><strong>Scroll over the world</strong> — move the third-person camera closer to or farther
                    from your avatar. Scrolling all the way in smoothly enters first person; scrolling out
                    again returns to third person.</li>
                <li><kbd>CTRL</kbd> + <strong>scroll</strong> — raise or lower the third-person camera.</li>
            </ul>
            <p class="help-note">All of these keys can be changed — see the “Custom Keybindings” page.</p>
        `
    },
    {
        id: 'windows',
        icon: 'grid:window',
        title: 'Windows & Menus',
        blurb: 'Move, resize, minimize, and place managed windows into the world.',
        keywords: ['window', 'panel', 'drag', 'resize', 'scroll', 'close', 'minimize', 'dock',
            'place', 'world', 'menu', '3d window'],
        html: `
            <p>Panels like the Space Map, Objects menu, and this Help window are floating windows.
            They all share the same controls:</p>
            <ul>
                <li><strong>Move</strong> — drag the title bar.</li>
                <li><strong>Resize</strong> — drag the bottom-right corner.</li>
                <li><strong>Minimize</strong> — click <strong>−</strong> to put a desktop window in the dock
                    along the bottom of the screen. Click its title in the dock to restore it. Drag a minimized
                    box along the bottom to reorder it, or drag it off the bottom to park it anywhere on the
                    screen — it stays where you put it, and returns there the next time you minimize that
                    window. Drag it back to the bottom to rejoin the row.</li>
                <li><strong>Close</strong> — click <strong>✕</strong> in the title bar.</li>
                <li><strong>Place into the world</strong> — click the <strong>cube icon</strong> in the title
                    bar. A public placement shares its stable kind and serializable params: peers with that kind's
                    builder reconstruct the view, while others see a titled placeholder. Use the privacy control
                    before placement to keep reconstruction details local; peers then see only a generic blank
                    anchor. A private 3D window keeps a purple <strong>Private</strong> badge in its title bar.
                    Retract a placed window before changing that choice. Drag its title bar or the four-arrow move
                    grip to move it around the world, then click the cube again (or ✕) to bring it back to your
                    desktop. The window body remains interactive while it is placed.</li>
            </ul>
            <p>Placed windows keep their scrolling and resize handle. They cannot be minimized until they
            are brought back to the desktop.</p>
            <h3>Profile menu</h3>
            <p>Press <kbd>ESC</kbd> to switch, create, lock, or delete a profile — that is all it holds. Settings,
            keybinds, widgets, module settings, personal details, camera controls, modules, and data
            management all live in the Cyberdeck (<kbd>C</kbd>).</p>
            <h3>Default window shortcuts</h3>
            <table class="help-table">
                <tr><td class="help-keys-cell"><kbd>H</kbd></td><td>Help (this window)</td></tr>
                <tr><td class="help-keys-cell"><kbd>M</kbd></td><td>Space Map</td></tr>
                <tr><td class="help-keys-cell"><kbd>O</kbd></td><td>Objects menu</td></tr>
                <tr><td class="help-keys-cell"><kbd>I</kbd></td><td>Inventory</td></tr>
                <tr><td class="help-keys-cell"><kbd>C</kbd></td><td>Cyberdeck</td></tr>
                <tr><td class="help-keys-cell"><kbd>F</kbd></td><td>Friends list</td></tr>
                <tr><td class="help-keys-cell"><kbd>P</kbd></td><td>Party window</td></tr>
                <tr><td class="help-keys-cell"><kbd>N</kbd></td><td>Network panel</td></tr>
                <tr><td class="help-keys-cell"><kbd>B</kbd></td><td>Web browser</td></tr>
                <tr><td class="help-keys-cell"><kbd>\`</kbd></td><td>Console</td></tr>
            </table>
        `
    },
    {
        id: 'widgets',
        icon: 'grid:puzzle',
        title: 'Widgets & Screen Layout',
        blurb: 'Arrange persistent screen-space tools without turning them into windows.',
        keywords: ['widget', 'screen', 'layout', 'dock', 'drag', 'lock', 'minimap', 'fps',
            'performance', 'triangles', 'draw calls', 'resolution', 'shadows',
            'network status', 'mobile keyboard', 'touch', 'settings', 'visibility', 'collapse'],
        html: `
            <p><strong>Widgets</strong> are persistent screen-space tools such as the minimap, performance
            monitor, mobile keyboard launcher, and network status. They stay out of the 3D world while keeping
            useful status and actions close at hand.</p>
            <h3>Arrange widgets</h3>
            <ul>
                <li><strong>Drag the header</strong> to undock a widget and place it freely on screen.</li>
                <li><strong>Right-click</strong> a draggable widget to lock or unlock its movement.</li>
                <li>Open <strong><kbd>C</kbd> → Settings → UI</strong> to show or hide configurable
                    widgets and dock them at the top or bottom, aligned left, center, or right.</li>
                <li>The <strong>Performance</strong> monitor reports FPS, frame time, draw calls, triangles,
                    renderer assets, resolution scale, and the effective local shadow mode. Enable it while
                    comparing a heavy object or view.</li>
                <li>Use a widget's own header controls to collapse or dismiss it when those actions are available.</li>
            </ul>
            <h3>Minimap markers</h3>
            <ul>
                <li><strong>Point at a marker</strong> to see that object's name, what it is, and how far away it is.</li>
                <li><strong>Right-click a marker</strong> for the same menu that object, file, or person gives you
                    in the world, plus <strong>Go To</strong> for travelling there.</li>
                <li>Right-clicking empty map space still opens the widget's own movement menu.</li>
            </ul>
            <h3>Saved per profile</h3>
            <p>Visibility, collapse state, dock, free position, and movement lock are saved for the active
            profile. Hiding or removing a live widget does not erase that saved layout, so recreating the same
            widget restores its position.</p>
            <p class="help-note">Widgets are not managed windows: they cannot be resized or placed into the
            3D world. Use a window when content needs those behaviors.</p>
        `
    },
    {
        id: 'cyberdeck',
        icon: 'grid:desktop',
        title: 'Cyberdeck',
        blurb: 'Your profile, avatar, camera, settings, keybinds, live modules, and local data.',
        keywords: ['cyberdeck', 'profile', 'avatar', 'camera', 'fov', 'field of view', 'first person',
            'third person', 'walk mode', 'fly mode', 'module manager', 'install', 'reload',
            'module actions', 'launch', 'data',
            'storage', 'transfer', 'settings', 'preferences', 'keybinds', 'rebind', 'widgets',
            'module settings', 'startup', 'plaza', 'hardware', 'sound', 'volume', 'audio',
            'microphone', 'camera', 'webcam',
            'speakers', 'push to talk', 'voice activation', 'mute'],
        html: `
            <p>Press <kbd>C</kbd> to open your <strong>Cyberdeck</strong>. It collects the controls and
            information tied to your identity and this device.</p>
            <ul>
                <li><a href="#help/profiles-security"><strong>Profile</strong></a> — edit your display name and bio, inspect your public identity,
                    upgrade a passwordless guest, change your password, or export an encrypted profile backup.</li>
                <li><a href="#help/avatars"><strong>Avatar</strong></a> — choose an identity disc or VRM,
                    open the Identity Disk Builder, and adjust camera and movement controls.
                    See <a href="#help/avatars">Avatars &amp; Identity Discs</a> for design and sharing details.</li>
                <li><strong>Settings</strong> — everything the <kbd>ESC</kbd> menu used to hold. Not sure where
                    something is? Type it into <strong>Search settings</strong> at the top; it also finds settings on
                    the Avatar, Privacy and Data tabs. <strong>General</strong> covers mouse and touch controls, placement,
                    inventory, object deletion, and which space Grid starts in.
                    <a href="#help/keybindings"><strong>Keybinds</strong></a> is the keyboard layout. <strong>Hardware</strong> maps
                    every connected controller or adapter-backed peripheral, has a Sound section for
                    output levels, microphone, speakers, voice activation and push to talk, and has a
                    Camera section for choosing and locally testing a camera.
                    The round microphone button above the chat bubble does the same voice job on
                    screen, and right-clicking it switches modes or hides it.
                    <strong>UI</strong> groups General, Buttons, and Panels. Its General page has selection colors and window options, and its Reset All restores UI preferences and widget placement, grouping, and visibility to defaults.
                    <strong>Graphics</strong> holds rendering and shadow quality, visual effects, avatar Low/Medium/High presets, and model/image preview budgets.
                    <strong>Module Settings</strong> collects the settings installed modules contribute.</li>
                <li><a href="#help/extensions"><strong>Modules</strong></a> — inspect live module state; enable, disable, reload, install, or
                    uninstall external modules. A module can hook its own entry points onto its row: the
                    leading row button opens its main surface (the IDE window, for example) and
                    right-clicking the row lists every command it registered, alongside its manual pages
                    and maintenance actions. Drag a file or folder onto this tab to review its client entry
                    before install, and export portable source from external-module rows. Drag a module row into
                    the world to make a module chip; double-click the chip to read its generated documentation
                    and exact source artifact when available, or drag the chip back onto this tab to reclaim it.</li>
                <li><strong>Data</strong> — review transfer/storage usage, set automatic
                    download/cache rules, and configure large-file storage.</li>
                <li><strong>System</strong> — keep this install healthy: check for and apply Grid
                    updates (git commits or GitHub releases, with optional private feed credentials), and detect or migrate legacy data formats.</li>
            </ul>
            <p class="help-note">Import backups from the profile picker. Profile switching, locking, and
            creating another profile live in the <kbd>ESC</kbd> menu. Your private Cyberdeck tabs are local-only;
            other people can see only your read-only public profile.</p>
        `
    },
    {
        id: 'avatars',
        icon: 'grid:desktop',
        title: 'Avatars & Identity Discs',
        blurb: 'Build a custom identity disc, use a VRM avatar, and tune your camera.',
        keywords: ['avatar', 'vrm', 'disc', 'disk', 'identity disk', 'builder', 'layers', 'colors',
            'motion', 'legacy', 'classic', 'signature', 'glow', 'palette', 'camera', 'resource limits',
            'avatar limits', 'pattern', 'effect', 'bloom', 'custom design', 'disc builder', 'disk builder'],
        html: `
            <p>Open <a href="#help/cyberdeck">Cyberdeck</a> (<kbd>C</kbd>) → Avatar to choose
            an identity disc or a self-contained VRM 0.x / 1.0 avatar. Your avatar is part of your
            public presence: other people in the space see the design you apply.</p>
            <h3>Compose an identity disc</h3>
            <p>Compose your own disc with layers, colors, and motion. Under Identity Disk, choose
            <strong>Open Identity Disk Builder</strong>. New profiles start with a composed disc generated
            from their public key; existing profiles keep their disc.</p>
            <p>Start from a design generated from your key, an authored template, or a blank disc.
            Add rings, segments, spokes, stars, waves, spirals, lattices, and text around the rim.
            Each layer has its own color, motion, and position: float it above the face, tilt it,
            or swing it around the disc like a gyroscope ring. Shape the shell and facing marker,
            choose a six-color palette, and stack up to three ambient effects.</p>
            <p>The builder works on a draft with a live 3D preview and its own undo. Choose
            <strong>Apply to my avatar</strong> to publish your changes. Save designs you like and
            share them as disc codes. Older Grid versions show a classic fallback for a custom design.</p>
            <h3>Legacy disc settings</h3>
            <p>Expand <strong>Legacy disc settings</strong> beneath the preview to use the original
            classic patterns, materials, effects, and animation controls. In the builder,
            <strong>Open as layers</strong> converts a classic disc into an editable composition.</p>
            <p><strong>Signature</strong> is generated from your public key. It picks a structure —
            Telemetry, Bold, Weave, Strata, Burst, Constellation, Orbital, Sector, Nested, or Split —
            then fills in the details. The variant readout names the structure; rerolling chooses
            another arrangement of the same key. Peers rebuild the layout locally.</p>
            <p><strong>Ambient effects</strong> include Bloom, Pulse, Scan, Echo, Flicker, Column,
            and Satellites. Intensity scales them together. Effects have their own clock, so a
            frozen pattern can still have a moving effect.</p>
            <p><strong>Animation</strong> controls track speed with Motion and its manner with Steady,
            Sway, Tick, Drift, or Surge. Direction flips all tracks. Hover controls vertical movement;
            set it to zero to keep the disc still.</p>
            <p><strong>Identity glow</strong> colors the primary tracks and public profile color.
            Shell colors the physical rim; Secondary glow colors supporting tracks; Forward marker
            colors the facing dot. You can also tune marker opacity and detail. Saved discs retain
            their configuration on this device, including a Signature variant, until you apply one.</p>
            <p>Reset disc signature restores Relay with a graphite shell, secondary glow and forward
            marker derived from Identity glow, 76% detail, and 34% motion.</p>
            <h3>VRM files and resource limits</h3>
            <p>Drag a VRM file from the space into <strong>Drop a VRM here</strong>, beside
            Import VRM avatar. Grid validates and copies it into your inventory; the world file stays
            in place. You can also drop a local file or import a self-contained VRM from your
            <a href="#help/inventory">inventory</a>. Your selected avatar and fallback are automatically
            shared with peers in the same space. Missing or unsupported files use the identity disc.</p>
            <p>Right-click a VRM in Inventory, Local Files, or the space and choose
            <strong>Import VRM avatar</strong> to validate it and add it to your Cyberdeck avatar list.
            Existing inventory entries are reused. This opens Avatar settings; select the avatar
            when you want to switch.</p>
            <p><strong>Remove from Cyberdeck</strong> removes the avatar from your saved picker list.
            Inventory files and files placed in worlds are kept. Removing the equipped VRM switches
            to your Identity Disk; removing the fallback clears that alternate. Use
            <strong>Import VRM avatar</strong> on the file to add it back.</p>
            <p>Under Avatar → VRM, choose a <strong>Fallback VRM avatar</strong> from your inventory.
            Pick a model with fewer polygons and smaller textures for viewers with lower resource limits.
            Grid tries it when the primary VRM exceeds a viewer's limits or fails to load, then uses
            the identity disc if neither model loads. Both VRMs obey that viewer's limits.
            Choose Identity disc in the fallback picker to clear the alternate.</p>
            <p>Set your own avatar and peer resource limits separately in
            <a href="#help/cyberdeck">Cyberdeck → Settings → Graphics</a>. These local limits control
            which avatars your device loads; they do not change another person's chosen avatar.</p>
            <h3>Camera and movement</h3>
            <p>In Avatar → General, switch first- or third-person camera, tune third-person position
            and rotation offsets, adjust field of view, and toggle Walk/Fly Mode. Third-person X/Y
            offsets are measured from the avatar disc center in both modes and reset to 0.</p>
            <p>See <a href="#help/movement">Movement &amp; Camera</a> for navigation controls and
            <a href="#help/keybindings">Keybindings</a> to change their keys.</p>
        `
    },
    {
        id: 'spaces',
        icon: 'grid:browser',
        title: 'Spaces & Layers',
        blurb: 'Navigate layers, save worlds, and configure space-wide components.',
        keywords: ['space', 'layer', 'plaza', 'visit', 'map', 'world', 'switch', 'home', 'save',
            'history', 'version', 'backup', 'back up', 'git', 'github', 'gitea', 'checkpoint', 'branch',
            'snapshot', 'load', 'restore', 'access', 'permission', 'private', 'public', 'friends',
            'viewer', 'editor', 'admin', 'lighting', 'skybox', 'ambient audio', 'space component',
            'grid', 'floor', 'background', 'timer', 'state machine'],
        html: `
            <p>Your world is organized into <strong>layers</strong> — independent spaces you own and can
            arrange however you like. Beyond your own layers there is the shared public
            <strong>Plaza</strong>, and you can <strong>visit</strong> other users' layers when they give
            you permission.</p>
            <h3>The Space Map (<kbd>M</kbd>)</h3>
            <ul>
                <li><strong>Map tab</strong> — show or hide the live minimap, see where you are, jump to the
                    Plaza or back home, switch between your layers, and load saved space definitions into a layer.</li>
                <li><strong>Layers tab</strong> — enter a loaded layer from its number, create new layers,
                    rename them, clear their contents, or delete ones you no longer need.</li>
                <li><strong>Access tab</strong> — choose Private, Friends, or Public entry for each layer,
                    and add explicit Viewer, Editor, Admin, or Blocked rules. Explicit rules override the
                    layer default; <em>Use default</em> removes the override.</li>
                <li><strong>Components tab</strong> — configure space-wide audio, lighting, skybox, grid/floor,
                    and logic behaviors. Visitors can inspect them; changing them requires space-admin access.</li>
                <li><strong>Saves tab</strong> — capture every current world object in an optionally named snapshot.
                    New saves use your current camera view as a compact preview; select a thumbnail to capture
                    it again or choose an image, and right-click it to clear. People and avatars are never included.</li>
            </ul>
            <h3>World saves</h3>
            <p>Anyone can create and delete their own saves, including while visiting another user's space.
            Only the owner of the active personal layer can load one: loading replaces every object in that
            layer for everyone currently there, while people stay connected. The Load button asks for a second
            confirmation. The objects it replaces stay in a checkpoint under
            <strong>Layers → History</strong>. Saving over a save keeps the old one there too, or in
            <strong>Trash</strong> if it did not come from a layer of yours.</p>
            <p>Your saves are kept with your local identity, so an owner can use a snapshot from another layer
            as the starting point for the active layer. Preview images are embedded in exported save files and
            automatically cropped and compressed to a small fixed budget.</p>
            <h3>Version history and backups</h3>
            <p><em>Preview:</em> version history is new and may still change. Keep another copy, such as a world save,
            of anything important.</p>
            <p>Open <strong>Space Map → Layers → History</strong> to record versions of a layer, see what
            changed, and go back. <strong>Checkpoints</strong> are recorded for you when you save or load a
            world, or replace unrecorded changes; older ones are cleared unless you choose <em>Keep</em>.</p>
            <p><strong>Branches &amp; sharing → Back up…</strong> saves the layer as a zipped Git repository. Unzip it
            and add the folder to GitHub Desktop, or any Git tool, to keep it on GitHub, Gitea or another Git
            service.</p>
            <ul>
                <li><strong>All recorded versions and branches</strong> leaves out automatic checkpoints. It includes
                objects you have since deleted, so use a private repository unless you mean to share them.</li>
                <li><strong>Current version only</strong> is a copy to share, without the past. It cannot be added to
                another backup, so give it a new, empty repository.</li>
            </ul>
            <p>Create the repository without a README or other starting files, or Git will refuse the first upload.</p>
            <p>To bring a backup back, choose <strong>Import…</strong>, then <strong>Open as new layer</strong>.
            To continue your existing layer, record local changes first and choose <strong>Merge</strong>.</p>
            <p>To work back and forth with Git, commit your edits in a clone and zip the whole folder,
            including the hidden <code>.git</code> directory. Import that ZIP. Back up all recorded versions
            to keep the original Git commits, emails, and tracked files. Unzip into a fresh folder and
            push normally. If other people pushed meanwhile, fetch and merge first. A website’s
            <em>Download ZIP</em> contains only the latest files.</p>
            <p>Only committed changes travel with a repository. Full backups include tags, notes and
            remote-tracking refs. A detached checkout stays detached. Create a branch before pushing.
            Desktop users can choose <strong>Open Git…</strong> or <strong>Open Git Checkout…</strong>
            for linked worktrees and partial clones. This requires Git. Review the shared folder and
            origin before allowing access. Grid works from a copy and leaves your checkout alone.</p>
            <p>Full backups keep the original Git object format, SHA-1 or SHA-256. Use the same
            format on the destination. The desktop picker can open linked reftable worktrees with
            a compatible Git installation.</p>
            <p>To transfer history offline, choose a <strong>Git bundle</strong>. Choose a portable
            bundle ZIP to keep the active branch, symbolic refs and available LFS files. Keep the full
            base backup with any incremental bundle. Grid asks for the base when you import it.
            A standard bundle may leave the active branch ambiguous. Check it before editing.</p>
            <p>Grid keeps verified Git LFS files in repository and portable bundle ZIPs. Check the count before sharing.
            Use <code>git lfs fetch --all</code> in your clone and import again to supply missing files.
            To start tracking assets, choose the current version in a new Git LFS repository or
            commit the tracking rules in Git. After extraction, run <code>git lfs install --local</code>
            and <code>git lfs checkout</code>. Upload LFS files before pushing the branches.</p>
            <p>A shallow clone keeps its history boundary. If a comparison or merge needs older versions,
            import a ZIP of a deeper clone. Your current branch stays where it is. Symbolic links appear
            as text in the ZIP. Submodules retain their pinned commits and start as empty directories.
            Grid never follows links or downloads submodules. Review <code>.gitmodules</code> before
            initializing them in Git.</p>
            <p>To work on someone else's layer, visit it and choose <strong>Fork</strong> in its History. Change your
            copy, record a version, and send them a backup of it. When they import it and choose
            <strong>Merge</strong>, your changes land on their objects and theirs stay.</p>
            <p>Prefabs have <strong>Back Up…</strong> in their right-click menu, and
            <strong>Import Backup…</strong> when you right-click empty space in the Prefabs tab. On a touch screen,
            tap the Prefab, then the <strong>⋮</strong> button beside the search box.</p>
            <p>Versions made with a newer Grid are listed with a warning. If only some parts are newer, you can
            still open the version as a new layer.</p>
            <p>Keep separate backups of linked Prefabs. Import bases and nested Prefabs before the
            definitions that use them. The backup dialog lists missing or oversized files. Keep their
            originals too, especially for files that Grid references on your computer.</p>
            <h3>Visiting</h3>
            <p>Friends-only access is checked by the layer owner. If the owner makes a layer more private,
            revokes your rule, removes you as a friend, or blocks you while you are visiting, you return to
            the Plaza immediately.</p>
            <p>When visiting another user, the Space Map shows their layers with your access level for
            each — from <em>Viewer</em> (look but don't touch) through <em>Editor</em> and <em>Admin</em>
            to <em>Owner</em>. Locked layers need the owner to grant you access.</p>
            <p class="help-note">You can choose whether Grid starts in the Plaza or in your home layer under
            <strong><kbd>C</kbd> → Settings → General → Startup Space</strong>. Under
            <strong><kbd>C</kbd> → Settings → UI</strong>, you can also show, hide, or reposition managed
            widgets such as the minimap and FPS counter.</p>
        `
    },
    {
        id: 'objects',
        icon: 'grid:package',
        title: 'Objects & Editing',
        blurb: 'Select, transform, duplicate, arrange, inspect, and undo world edits.',
        keywords: ['object', 'entity', 'spawn', 'cube', 'create', 'delete', 'context menu', 'select',
            'box select', 'marquee', 'multi-select', 'hierarchy', 'go to', 'transform', 'gizmo', 'snap',
            'undo', 'redo', 'duplicate', 'align', 'distribute', 'properties', 'tag', 'search', 'sort',
            'file filter', 'manual order', 'reorder', 'media', 'playing', 'playback', 'audio', 'video',
            'lock', 'movement lock', 'drag lock', 'hide', 'show', 'visibility', 'prefab', 'template', 'spinner', 'rotate',
            'rotate x', 'rotate y', 'rotate z', 'rotation speed',
            'access', 'permission', 'owner', 'collaborator', 'clipboard', 'paste', 'system paste', 'add text'],
        html: `
            <p>Everything placed in a space — cubes, files, folders, avatars, placed windows — is an
            <strong>entity</strong> with a position, rotation, and scale.</p>
            <h3>Spawning</h3>
            <p>Right-click empty ground and choose <strong>Go To</strong> to teleport to that location while keeping
            your current height and view direction. The same menu can spawn a cube, sphere, pyramid, or folder, or
            paste files and text from the system clipboard directly into the world. With focus outside a text
            field or browser panel, <kbd>Cmd</kbd>/<kbd>Ctrl</kbd>+<kbd>V</kbd> places copied images, GIFs,
            videos, audio, models, documents, and other files in front of you. A real file payload takes
            precedence over filename or source text supplied alongside it.</p>
            <p>On a phone or tablet, long-press empty ground and choose <strong>Paste From Clipboard</strong>.
            If the browser blocks the read, has no clipboard-read API, or returns no readable content,
            Grid opens <strong>Paste into Grid</strong>. Tap and hold in its editable box, then choose
            the system <strong>Paste</strong> action. You can also type in the box and choose
            <strong>Add text</strong>; typing alone does not create an object.</p>
            <p>Files supplied by the system paste take precedence over companion filenames. If the browser
            cannot provide the actual file, choose <strong>Add Files…</strong> or drag the original file into Grid instead;
            a filename alone cannot recover the file. Content is placed
            at the original ground point, with placement permission checked again before it is added.</p>
            <p><strong>Cancel</strong>, closing or minimizing the paste window, changing the world or layer,
            losing placement permission, or reloading the UI cancels the request. Ordinary paste in text
            fields, editors, and browser panels keeps its normal behavior.</p>
            <h3>Objects menu (<kbd>O</kbd>)</h3>
            <p>Opens a hierarchy of entities in the current space. Search by name, type, id, owner, tag, or
            file metadata; use <code>file:pdf</code>, <code>mime:image</code>, <code>ext:glb</code>,
            <code>tag:favorite</code>, or <code>#interactive</code> for a focused query. The
            <strong>View</strong> button includes or hides files, users, core objects, other extension entities,
            tag chips, media playback, and hover highlighting, and can sort the list by manual order, name, type,
            or file size. XYZ values update live while objects move.</p>
            <p>Audio and video rows carry a small level meter. It stays dim while the media is idle, and turns
            green and animates while that object is playing — audio and video files as well as objects with a
            Media Screen or Audio Source component. A playing row also gets a green edge and a ring around its
            type icon, so you can find whatever is making noise without walking the space. Turn the meters off
            under <strong>View → Show media playback</strong>.</p>
            <p>Click a row to select it, use <kbd>Cmd</kbd>/<kbd>Ctrl</kbd>-click to toggle rows, use
            <kbd>Shift</kbd>-click for a range, or drag from an unselected row or empty list space to box-select.
            Hold <kbd>Shift</kbd>, <kbd>Ctrl</kbd>, or <kbd>Cmd</kbd> while box-selecting to add to the selection.
            <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>A</kbd> selects everything the current filter lists and
            <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>A</kbd> deselects; both are also in the
            right-click menu on empty list space. Objects you may not modify stay out of a range or a
            Select All. Drag a selected row onto
            another object to parent the entire selection, or onto empty list space to unparent it. Drop near
            the top or bottom edge of a sibling row to set a persistent manual list order. The hierarchy updates
            its Parent / Attachment components automatically and preserves each object's world position.</p>
            <p>Right-click an object or another user's hierarchy row, press <kbd>ENTER</kbd> on it, or use its
            ⋮ button to open the same actions available in the world. <strong>Go To</strong> moves the camera
            to a useful view of the chosen object or person.</p>
            <p>Each object row starts with an eye and a padlock. The eye hides or shows that object without
            removing it from the space, and the padlock locks or unlocks its drag movement; both are undoable
            and match the same controls at the top of its Properties window. Rows you may not modify show the
            current state but stay disabled.</p>
            <h3>Selecting &amp; duplicating</h3>
            <ul>
                <li><strong>Move directly</strong> — left-drag an object. Use the mouse wheel while carrying it
                    to change its distance from you; hold <kbd>SHIFT</kbd> to snap. In Flatland the object keeps
                    its height and the wheel zooms the canvas.</li>
                <li><strong>Edit canvas text</strong> — double-click it, or click it with the <strong>Text</strong>
                    tool. <kbd>ENTER</kbd> saves and <kbd>ESC</kbd> cancels.</li>
                <li><strong>Box-select</strong> — left-drag on empty space or an object marked
                    <strong>Selection surface</strong> in Properties. The box skips that surface and objects
                    hidden behind its opaque parts. Click the surface directly to select it with click selection enabled.
                    <strong>Lock movement</strong> only prevents pickup. Overlapping ordinary objects remain selectable together. Hold <kbd>SHIFT</kbd> to add or remove
                    objects from the current selection. Drag any selected, unlocked object to move the eligible
                    members of the group.</li>
                <li><strong>Duplicate</strong> — press <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>D</kbd>, choose
                    <strong>Edit → Clone</strong>, or hold <kbd>ALT</kbd> while dragging to pull off a copy.</li>
                <li><strong>Delete</strong> — press <kbd>DELETE</kbd> to remove the selected object or group.
                    Single- and multi-object confirmation warnings are configured separately under
                    <strong>C → Settings → General → Object Deletion</strong>; group confirmation is on by default.</li>
                <li><strong>Lock drag movement</strong> — use <strong>Edit → Lock Drag Movement</strong>
                    or the <strong>Lock movement</strong> toggle beside <strong>Hide object</strong> at the top
                    of an object’s Properties window to prevent accidental dragging.
                    This also protects a placed window's title bar. Deliberate Move and Transform tools still work.</li>
            </ul>
            <h3>Precise editing</h3>
            <ul>
                <li>Right-click and open <strong>Edit</strong> for <strong>Move</strong>, <strong>Rotate</strong>,
                    or <strong>Free Transform</strong>. In Free Transform, use <kbd>1</kbd>/<kbd>2</kbd>/<kbd>3</kbd>
                    for move/rotate/scale, switch World/Local axes in the toolbar, and hold <kbd>SHIFT</kbd>
                    to keep proportions while scaling or snap while moving and rotating.
                    With touch controls on, <strong>Move</strong> and <strong>Rotate</strong> open Free Transform
                    on the matching handles: drag a handle, then tap <strong>Done</strong>, or
                    <strong>Undo</strong> to step back.</li>
                <li>To hide on-screen tips such as “hold Shift to snap”, turn off
                    <strong>Cyberdeck → Settings → UI → General → Control hints</strong>.</li>
                <li><strong>Edit → Transform</strong> copies, pastes, or resets position, rotation, and scale.</li>
                <li>In Flatland, click <strong>Model view</strong> beside Rotate to cycle through Front,
                    Top Down and Isometric. Images and the grid stay in place. Right-click that button to
                    choose a view or turn the isometric view left or right by 90°. Right-click <strong>Shape</strong> to switch between Rectangle and Ellipse.</li>
                <li>For floors, roofs and other connected pieces, select them in Flatland and right-click
                    <strong>Flatland presentation → Ground</strong>. Everyone sees the overhead footprint
                    with higher surfaces visible. Choose <strong>Type default</strong> to reset.</li>
                <li>In Flatland, right-click an object or selection and choose <strong>Flatland order</strong>.
                    <strong>Keep on Top</strong> draws it above automatic objects and <strong>Keep Below</strong>
                    draws it underneath them. Choose <strong>Automatic</strong> to reset. Use the Objects list
                    to reach covered objects. These choices preserve opacity and 3D position.</li>
                <li>Select several objects and right-click the intended parent. Choose
                    <strong>Parent selection to this object</strong> to keep the objects in place and
                    move them together with the parent. Right-click a child and choose
                    <strong>Unparent</strong> to detach it at its current position.</li>
                <li>Right-click a multi-selection to align objects on X/Y/Z, distribute three or more evenly,
                    or open <strong>Multi-Properties</strong> to change their shared toggles together. A mixed
                    checkbox means the selected objects currently use different values.</li>
                <li><strong>Properties</strong> edits appearance and file behavior. Its <strong>Access</strong>
                    tab lets an object owner choose layer inheritance, owner-only editing, layer Editors, or
                    specific collaborators; the layer owner always retains moderation. Components remain in
                    their own tab, and <strong>Get Info</strong> shows identity and ownership details.</li>
                <li>The <strong>Info</strong> tab also reports what an object is made of: triangle and vertex
                    counts, meshes, materials, textures and their approximate memory, bones and morph targets
                    where a model has them, and its world size in metres. The counts come from what is
                    currently drawn, so a model that is still loading reports its placeholder until the real
                    geometry arrives. Multi-Properties totals the same counts across the selection.</li>
                <li>Properties keeps the original fixed-speed X/Y <strong>Spinner</strong> and adds separate
                    <strong>Rotate X</strong>, <strong>Rotate Y</strong> and <strong>Rotate Z</strong> toggles
                    sharing one slider and numeric speed in degrees per second. Ambient rotation is visual: it
                    leaves the saved rotation alone and keeps spinning objects parented to another object.</li>
            </ul>
            <h3>Undo &amp; redo</h3>
            <p><kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Z</kbd> undoes recent world edits.
            <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd> or <kbd>Ctrl</kbd>+<kbd>Y</kbd> redoes
            them. The history keeps up to 100 edits, including transforms, renames, duplication, deletion,
            inventory moves in both directions, component changes, and the Properties settings — colour and
            transparency, motion toggles and speed, media volume, playback speed and loop.</p>
            <p><strong>Undo</strong> and <strong>Redo</strong> are also at the bottom of the menu you get by
            right-clicking or long-pressing empty ground. With touch controls on, deleting an object also shows
            a notice with an <strong>Undo</strong> button.</p>
            <p>The chord works wherever you are in Grid, so an edit made in a panel is undoable without
            clicking back to the world first. The exception is a text field or a browser panel: while the caret
            is in one, <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Z</kbd> undoes your typing there instead.</p>
            <p class="help-note">In shared spaces, what you can spawn, move, clone, or delete depends on your
            layer role and the object's Access policy. Object Access controls editing, not secrecy: synchronized
            metadata and file bytes already held by a peer are not hidden or recalled.</p>
        `
    },
    {
        id: 'components',
        icon: 'grid:puzzle',
        title: 'Components & Behaviors',
        blurb: 'Build appearance, media, motion, navigation, interaction, logic, and environments.',
        keywords: ['component', 'behavior', 'model component', 'model animation', 'audio source',
            'interaction', 'trigger', 'trigger volume', 'action', 'no code', 'asset', 'lighting', 'light',
            'billboard', 'face user', 'skybox', 'ambient audio', 'grid', 'floor', 'timer', 'sequence',
            'state machine', 'transform animator', 'collider', 'walkable', 'portal', 'spawn point',
            'physics', 'rigid body', 'gravity', 'fall',
            'users', 'starting mode', 'walk mode', 'fly mode',
            'parent', 'attachment', 'text', 'sign', 'material', 'particle', 'effects', 'media screen',
            'website', 'autoplay'],
        html: `
            <p><strong>Components</strong> add capabilities to an object without changing what kind of object
            it is. Their settings persist with the space, synchronize to other users, survive world saves,
            and are copied when the object is duplicated.</p>
            <h3>Object components</h3>
            <p>Right-click an object, choose <strong>Properties</strong>, and open <strong>Components</strong>.
            Click the search field for common choices, or type what you want to happen, such as
            <em>bounce</em>, <em>glow</em>, or <em>door</em>, then press Enter or click a row to add it.
            Drag a number sideways to change it, or click it to type; hold Shift for finer steps.
            Enable, reorder, configure, or remove components from their cards. Cards start collapsed each
            time the editor opens; expand a card to change its settings. The main settings come first and
            the rest are under <strong>More settings</strong>. The <strong>⋮</strong> button has Copy,
            Remove, and the component's technical details.</p>
            <p>You can keep several Properties windows open to compare objects. Drag a card's dotted handle
            into another object's window to copy that component, or onto an action to make it the target.</p>
            <ul>
                <li><strong>Appearance, models &amp; media</strong> — Model, Model Animation, Light, Billboard,
                    Material / Surface, Text / Sign, Particle / Effects, Audio Source, and Media Screen. Billboard
                    keeps an object upright and facing you. Media Screen can show an image, video, PDF page, or
                    managed website; asset screens can hide their bezel and honor image transparency, while video
                    and audio cards show elapsed/total playback time. Website interaction is optional and scripts
                    stay off unless explicitly allowed.</li>
                <li><strong>Motion, structure &amp; navigation</strong> — Transform Animator, Parent / Attachment,
                    Collider / Walkable Surface, and Portal / Spawn Point. These can animate transforms, make one
                    object follow another, add Walk Mode floors or walls, and teleport the local user. A portal can
                    target a specific user's layer; a blank owner means the portal object's owner, and the normal
                    layer permissions still decide whether entry succeeds.</li>
                <li><strong>Interaction &amp; logic</strong> — Interaction Settings, Trigger / Actions, Trigger Volume,
                    Timer / Sequence, State Machine, and Behavior. Combine them to react to clicks, messages, or
                    entering a volume and then run ordered no-code component actions.</li>
                <li><strong>Behavior</strong> runs a trusted behavior registered by an installed module. Script
                    assets can be selected and preserved, but arbitrary behavior scripts are not executed yet.</li>
            </ul>
            <h3>Space components</h3>
            <p>Open <strong>Space Map → Components</strong> for capabilities owned by the active space.
            Spaces support Audio Source, Behavior, Timer / Sequence, and State Machine as well as
            <strong>Space Lighting</strong>, <strong>Space Skybox</strong>, <strong>Grid &amp; Floor</strong>,
            and <strong>Users</strong>. Users selects whether people start in Fly Mode or Walk Mode when they enter,
            and can optionally enforce Fly or Walk Mode while they remain in the space.
            Grid &amp; Floor can independently show or hide the lines, recolor ordinary and center lines, add a
            solid underlay, resize or retile the footprint, switch it between square and circle, or tile an image
            beneath the lines (or use the image by itself). Space Skybox accepts animated images and videos.
            Space Lighting provides ambient sky/ground fill, a global directional sun with yaw and pitch,
            sun and ambient intensity, exposure, shadows, and fog; its main lighting sliders and colors preview live.
            Directional, emitting, and volume components can show non-selectable authoring gizmos, and component
            color controls include alpha, as do ordinary object and avatar color pickers. Visitors can inspect these settings; an administrator or owner is
            required to change them, and Plaza-wide components are currently read-only.</p>
            <p class="help-note">Asset pickers use compatible files from the current space or local storage.
            If a required file is remote, the component remains configured and can activate after the bytes arrive.</p>
        `
    },
    {
        id: 'files',
        icon: 'grid:folder',
        title: 'Files & Media',
        blurb: 'Import, open, view, transfer, and customize files, media, and models.',
        keywords: ['file', 'folder', 'directory', 'drag', 'drop', 'upload', 'download', 'pdf', 'page', 'search', 'zoom', 'text',
            'image', 'gif', 'video', 'audio', 'media', 'play', 'loop', 'autoplay', 'bezel', 'model',
            'glb', 'gltf', 'vrm', 'obj', 'stl', 'ply', 'fbx', 'gaussian splat', 'spz', 'splat',
            'ksplat', 'sog', 'rad', 'double click', 'viewer', 'missing',
            'recover', 'reconnect', 'moved', 'find file'],
        html: `
            <h3>Bringing files in</h3>
            <p>Drag files or folders from your computer and drop them anywhere in the 3D space. They appear
            in front of you; each file becomes an object with visuals matching its type, and folders become
            expandable containers you can open to reveal their contents.</p>
            <p>To paste from a touch device, long-press empty ground and choose
            <strong>Paste From Clipboard</strong>. The <strong>Paste into Grid</strong> recovery box
            lets you use the system Paste menu when a direct clipboard read is blocked or unavailable.
            See <a href="#help/objects">Objects &amp; Editing</a> for file and text paste behavior.</p>
            <h3>Opening &amp; viewing</h3>
            <ul>
                <li>Right-click supported text, JSON, PDF, image, or 3D model files and choose
                    <strong>Open</strong> to start in a managed 2D preview. The preview can scroll and resize;
                    use its cube control if you then want to place it in the 3D space.</li>
                <li>PDFs show every page. Type a page number to jump to it, zoom with the buttons or
                    <kbd>CTRL</kbd> + wheel, and click the percentage to fit the width again. The search button,
                    or <kbd>CTRL</kbd> / <kbd>⌘</kbd> + <kbd>F</kbd> after clicking a page, finds words. Drag
                    across text to select it for copying. Scanned pages have no text to find or select.</li>
                <li>Previewable files keep <strong>Open Externally</strong> (or
                    <strong>Download &amp; Open Externally</strong>) as a separate OS action. Formats without a
                    Grid preview offer only that explicitly labeled external path.</li>
                <li>Images default to toggling between their full preview and a low-resolution hidden state;
                    text, JSON, and PDF default to opening in a viewer. Media, models, and other files do nothing
                    on double-click until you choose a behavior under <strong>Properties → Dbl-click</strong>.</li>
            </ul>
            <h3>Media &amp; models</h3>
            <p>Video and audio play where they sit in the world, with controls on the object and spatial sound.
            Their sound buttons open the shared volume slider; changes apply to everyone, and the slider
            closes after 10 seconds without interaction or when you look away. Animated GIFs also play directly
            on their world surface. Open
            <strong>Properties</strong> to adjust media volume, GIF speed, video/GIF looping, video autoplay,
            image/video bezel visibility, or the file's double-click behavior.</p>
            <p>New images and videos start without a bezel. Enable <strong>Bezel</strong> in Properties when you
            want the surrounding frame.</p>
            <p>New images and PDFs stand upright and face you. To place them face-up instead, enable
            <strong>Spawn images and PDFs flat</strong> under
            <strong>Cyberdeck → Settings → General → Placement</strong>.</p>
            <p>In the same Placement section, turn off <strong>Bob imported files and folders</strong>
            to keep new imports still. Right-click Pointer Tools to show or hide the toolbar in the current view.
            Drag the toolbar background to move it. Drag the edge handle to resize it, or double-click the handle
            to restore its width. Regular and Flatland views remember their own mouse tools and toolbar positions.</p>
            <p>Click the top-left drawer button to cycle the lower row. Right-click it or tap its corner to
            choose a drawer or <strong>Manage drawers</strong>. In Pointer Tools, expand <strong>Tool drawers</strong>,
            name a drawer and press <strong>Add</strong>. Drag tools from either mouse row or use the tool list.
            Click an icon in the custom drawer editor to remove it. Drag icons within a row or use Alt and the
            arrow keys to reorder them. <strong>Reset</strong> restores mouse assignments, default icon order
            and toolbar width while keeping custom drawers.</p>
            <p>Video autoplay makes one playback attempt when the object appears. Browser policy may block
            unmuted autoplay; if that happens, press Play. Models support GLB/GLTF, VRM, OBJ, STL, FBX,
            ordinary and Gaussian PLY, and Gaussian-splat SPZ, SPLAT, KSPLAT, SOG, and RAD files.
            Current SPZ versions retain their authored coordinate system and spherical-harmonics lighting.
            Use the source up-axis and show-model controls in Properties. The model viewer also has an Auto-spin toggle.</p>
            <h3>Where files live</h3>
            <p>Files are stored by the local Grid storage server on your machine. Nothing leaves your
            computer unless you place it in a shared space.</p>
            <h3>Downloads &amp; storage</h3>
            <p>Remote files can remain lightweight placeholders until needed. Grid fetches their bytes when you
            double-click them, choose preview <strong>Open</strong>, or choose
            <strong>Download &amp; Open Externally</strong>. Open <strong>Properties → Data</strong> to inspect
            progress, available chunks, speed, and transfer controls.</p>
            <p>Your Cyberdeck has a private <strong>Data</strong> tab for upload/download usage, automatic
            download rules, the remote-cache cap, and clearing old remote data. Other users viewing your
            Cyberdeck never see these local metrics or settings.</p>
            <p><strong>Settings → Graphics</strong> controls what Grid renders automatically: the largest 3D asset
            file it will parse in-world (up to 5 GiB) and the vertex or splat budget that asset may use, plus the largest
            image file it will decode and the texture resolution still and animated pictures are resampled to.
            Higher limits can use several times more renderer and GPU memory.</p>
            <p>In the desktop app, <strong>Data → Storage Rules</strong> can reference a large local file dropped
            directly into Grid instead of making a second managed copy. This still reads the whole file once
            to calculate its content hash. During a folder import, each file at or above the reference threshold
            is skipped and must be dropped individually; smaller files in the folder still use managed storage.
            The original must remain at the same path and stay unchanged; if it moves, changes, or its drive is
            offline, Grid keeps the object but marks the referenced bytes unavailable.</p>
            <p>If Grid can no longer open known file bytes, choose <strong>Cyberdeck → Data → Find missing
            files…</strong>. The desktop app first retries the exact original locations retained for
            reference-backed imports. If a file moved, choose <strong>Deep Search a Folder…</strong>; Grid
            includes that folder's subfolders and reconnects only byte-for-byte SHA-256 matches, so renamed
            files can be found without trusting their names. File and folder locations remain private to this
            device.</p>
            <p class="help-note">Want to carry files between spaces? Press <kbd>I</kbd> for your personal
            Inventory — see the “Inventory” help page.</p>
        `
    },
    {
        id: 'inventory',
        icon: 'grid:backpack',
        title: 'Inventory',
        blurb: 'Your personal file stash — carry files and folders between spaces.',
        keywords: ['inventory', 'stash', 'bag', 'backpack', 'storage', 'store', 'items', 'copy',
            'alt', 'alt drag', 'duplicate', 'search', 'sort', 'organize', 'prefab',
            'save as prefab', 'template', 'save as template', 'select', 'select all', 'multi-select',
            'box select', 'marquee', 'deselect'],
        html: `
            <p>The <strong>Inventory</strong> (<kbd>I</kbd>) is your personal stash of files and folders.
            It belongs to your identity, not to any space — store something in one layer, fly to another
            (or the Plaza), and pull it back out there.</p>
            <h3>Selecting several at once</h3>
            <p>Every tab — Inventory, Local Files, and Prefabs — selects the same way:</p>
            <ul>
                <li><strong>Click</strong> an item to select it; <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>-click adds
                    or removes one, and <kbd>Shift</kbd>-click takes the whole run from the last item you
                    clicked.</li>
                <li><strong>Drag across empty space</strong> in the list to box-select. Hold
                    <kbd>Ctrl</kbd>/<kbd>Cmd</kbd> or <kbd>Shift</kbd> while dragging to add to what is
                    already selected. A click on empty space clears the selection.</li>
                <li><kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>A</kbd> selects everything the tab currently lists —
                    inside a search, that means the matches — and
                    <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>A</kbd> clears it. Both are also in
                    the right-click menu on empty list space.</li>
                <li>Right-clicking or dragging an item that is already selected acts on the whole group:
                    place, save, delete, move to a folder, or drag the group into the space at once.</li>
            </ul>
            <h3>Putting things in</h3>
            <ul>
                <li><strong>Drag a file or folder</strong> from the world onto the inventory window — the
                    window lights up, and releasing stores a copy while keeping the world object in place.</li>
                <li>Hold <kbd>ALT</kbd> while dropping to <strong>move</strong> the world object into
                    Inventory instead.</li>
                <li>Or <strong>right-click</strong> a file or folder and choose
                    <strong>Copy to Inventory</strong> — the world object stays exactly where it is
                    (works on multi-selections too). The menu always copies; dragging follows the
                    <strong>Copy items in and out</strong> preference described below (with the default,
                    hold <kbd>ALT</kbd> to move; with it off, drag normally to move).</li>
                <li>Folders keep their entire contents, and <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Z</kbd>
                    undoes a store or a copy.</li>
            </ul>
            <h3>Taking things out</h3>
            <ul>
                <li><strong>Drag a tile out</strong> of the window and drop it anywhere in the 3D space —
                    a copy appears in front of you and the item stays stored.</li>
                <li>Hold <kbd>ALT</kbd> while dropping to <strong>move</strong> the stored item out instead.</li>
                <li><strong>“Copy items in and out”</strong> is on by default in
                    <kbd>C</kbd> → Settings → General → Inventory. Turn it off to make a normal drag
                    move in both directions and <kbd>ALT</kbd>-drag copy.</li>
                <li><strong>Place in World</strong> in the right-click menu follows the same preference: it
                    places a copy and keeps the stored item. With copying off it reads
                    <strong>Move to World</strong>.</li>
                <li><strong>Open</strong> — in the right-click menu or by double-clicking a tile — shows a
                    stored text, image, PDF, or model in a managed 2D Grid window, and its cube control can
                    place that view in 3D afterwards. Formats Grid cannot preview offer only
                    <strong>Open External</strong>, which hands the file to your operating system. Neither
                    can open a file whose bytes are not on this device yet; Grid says so and you can
                    <strong>Place in World</strong> to download them first.</li>
                <li><strong>Properties</strong> in a stored file's right-click menu sets optional spawn
                    position, rotation, scale, file behavior, Access, and Components. Blank transform axes
                    keep their normal placement value.</li>
                <li>Stored <strong>folders</strong> have their own <strong>Properties</strong> with the same
                    spawn, Access, and Components settings, plus a <strong>Folder color</strong>: pick a
                    preset or any custom color and the folder is tinted both on its Inventory tile and when
                    it is placed in the world. <strong>Default</strong> returns it to the usual indigo of
                    folders created in Grid, or amber for folders dropped in from your computer.</li>
            </ul>
            <p class="help-note">While visiting another user's layer, placed items always stay in your
            inventory (the layer owner still has to accept them), and only objects you own can be
            stored.</p>
            <h3>Reusing local files</h3>
            <p>The <strong>Local Files</strong> tab lists bytes already stored or referenced on this
            device. Drag an available file from that tab into the 3D space to place a shareable
            <strong>copy</strong>. The local file always stays in the list, so you can place it again.
            Select several rows and the drag carries all of them; their copies fan out in front of you.
            The right-click menu on a multi-selection can place, open, or save the group, skipping any row
            whose original is missing.</p>
            <p>Files you drop from your computer onto this tab, or pick with the <strong>+</strong> button,
            are stored here without being placed anywhere.</p>
            <p>File objects share their metadata first. Other people still see the object when their device
            does not have its bytes yet, represented by a missing-file placeholder until the bytes become
            available locally.</p>
            <p>Double-click or press <kbd>ENTER</kbd> to open a compatible text, image, PDF, or model in a
            managed 2D Grid viewer first; other types open externally. The right-click menu calls that preview
            action <strong>Open</strong>. <strong>Place in World</strong> puts a copy in the 3D space
            instead. The menu also offers <strong>Open External</strong>,
            <strong>Save to Disk</strong>, and <strong>Properties</strong>. Use the viewer's cube control if you
            later want it in 3D. Missing or changed referenced originals remain listed but cannot be opened or
            dragged.</p>
            <p><strong>Properties</strong> inspects one stored file: its name and any other names it has been
            saved under, kind, size, whether it is a Grid-managed copy or a referenced original, how many
            objects in this space use it, when it was stored and last used, and its full SHA-256. The
            <strong>Data</strong> tab shows live transfer and storage state. Because the list describes bytes
            rather than objects, the window follows the content hash: it stays accurate while the file's state
            changes, and removing an object that used those bytes does not delete them.</p>
            <h3>Prefabs</h3>
            <p>Right-click a supported world object and choose <strong>Save as Prefab</strong>. The
            <strong>Prefabs</strong> tab keeps its appearance, scale, rotation, components, drag-lock state,
            locally available assets, and eligible Parent / Attachment descendants without tying them to the
            original space. Double-click a Prefab or press <strong>Place</strong> to create the whole hierarchy
            in front of you as one undoable operation. Every object, component, and action gets a fresh ID,
            while links inside the saved hierarchy follow the new copies. Prefab cards show the object count,
            warn about excluded descendants, and flag links that still target an outside object's stable ID.
            Outside links are preserved by default and may be unresolved in another space.</p>
            <p>To save several objects together, drag a selection around them, right-click one and choose
            <strong>Save as Prefab</strong>. Only selected objects are included. The clicked object (or its
            highest selected parent) anchors the group. Separate objects attach to that anchor in the copy.
            The originals stay in place. You need copy permission for every selected object.</p>
            <p>Saving a Prefab also captures a small rendered <strong>preview</strong> of the objects it
            stored, and a card shows it in place of the type icon. A Prefab from an older library grows one
            the first time you place it. Right-click a card and choose <strong>Update Preview</strong> to
            render it again from a placed instance — or from a single selected world object of the same
            type — or <strong>Clear Preview</strong> to go back to the icon.</p>
            <p>Right-click a Prefab and choose <strong>Properties</strong> to configure its root object's
            spawn defaults, Access policy, and Components. These settings affect future placements; leaving
            a transform axis blank preserves the Prefab's ordinary placement on that axis.</p>
            <p>Select several cards and the right-click menu places the whole group — plain or linked — or
            moves it to Trash after a confirmation step. One Prefab failing to place never stops the rest.</p>
            <p><strong>Place Linked</strong> creates a <strong>Linked Prefab Instance</strong> that tracks the
            definition and its revision. Local edits become inspectable property or structural
            <strong>Overrides</strong>. Right-click any linked member to inspect them, <strong>Apply</strong>
            them as a new owner-authorized definition revision, <strong>Revert</strong> to definition values,
            or <strong>Unpack</strong> the current hierarchy into ordinary objects. Plain <strong>Place</strong>
            remains a source-independent <strong>Detached Prefab Instance</strong>.</p>
            <p>Definitions may mount linked child Prefabs, and a <strong>Prefab Variant</strong> stores a base
            definition plus validated overrides instead of a second full copy. Prefab cards show revision and
            dependency information. Dependency inspection reports missing definitions, cycles, nesting depth,
            and object count before anything is placed.</p>
            <h3>Alt means “copy” everywhere</h3>
            <ul>
                <li>Hold <kbd>ALT</kbd> and drag any <strong>world object</strong> to pull off a duplicate
                    while the original stays put — the quick way to spawn repeats of something you have
                    already set up.</li>
                <li>That combines with the inventory: <kbd>ALT</kbd>-drag a world object onto the window
                    to store a copy without disturbing the original.</li>
            </ul>
            <h3>Staying organized</h3>
            <ul>
                <li><strong>Sort</strong> by name, type, size, or date added, reverse the order, and switch
                    between grid and list views from the <strong>⋮</strong> menu beside the search box.
                    Local Files and Prefabs have their own.</li>
                <li><strong>New Folder</strong> creates folders. Drop items onto a folder tile (or a
                    breadcrumb) to move them, double-click a folder to open it, and rename or delete from
                    the right-click menu.</li>
                <li><strong>Search</strong> looks through the current folder and everything below it —
                    each result shows where it lives, and <strong>Show in Folder</strong> jumps there.</li>
            </ul>
            <p class="help-note">The inventory is private: if you place the window itself into the world,
            other people see only a placeholder panel — never your items.</p>
        `
    },
    {
        id: 'profiles-security',
        icon: 'grid:permission',
        title: 'Profiles, Passwords & Recovery',
        blurb: 'Understand local identities, password scope, locking, and encrypted backups.',
        keywords: ['profile', 'identity', 'password', 'guest', 'full profile', 'security', 'vault',
            'backup', 'import', 'recovery', 'lock', 'switch', 'argon2', 'encryption', 'discoverable',
            'launch', 'command line', 'flag', 'kiosk', 'timed unlock', 'reopen window',
            'keychain', 'dpapi'],
        html: `
            <p>Grid profiles are identities stored on this machine, not hosted accounts. A
            <strong>full profile</strong> must be unlocked before Grid starts its world and network. A
            <strong>guest</strong> reopens without a password and can later be upgraded without changing its
            identity, worlds, messages, inventory, or preferences.</p>
            <h3>Profile actions</h3>
            <ul>
                <li>Use the <kbd>ESC</kbd> menu to <strong>create</strong>, <strong>switch</strong>, or
                    <strong>lock</strong> profiles.</li>
                <li>Use <strong>Cyberdeck → Profile → Security &amp; recovery</strong> to upgrade a guest,
                    change a password, configure a password-free reopen window, or export an encrypted
                    identity backup.</li>
                <li>Import a backup from the profile picker before Grid starts.</li>
            </ul>
            <h3>Discoverability starts at the picker</h3>
            <p>New profiles start hidden. The <strong>Local discovery</strong> switch in the picker decides whether the profile
            you are about to open is announced to the local network the moment it connects. It shows what that
            profile saved last time, so a session you hid stays hidden the next time you launch, and the Network
            panel (<kbd>N</kbd>) changes the same setting once you are inside.</p>
            <h3>Launching straight into a guest</h3>
            <p>The desktop app accepts <code>--guest</code> to open the guest profile without showing the
            picker, and <code>--discoverable=off</code> (or <code>--hidden</code>) / <code>--discoverable</code>
            to decide how that session starts. Switching or locking the profile always returns to the picker,
            even in a window launched this way.</p>
            <h3>What the password protects</h3>
            <p>The password derives a key that encrypts and authenticates the profile's private signing key.
            It does <strong>not</strong> encrypt worlds, messages, inventory records, preferences, cached
            metadata, or stored file bytes. Use operating-system disk encryption when the whole data directory
            needs protection.</p>
            <h3>Password-free reopen window</h3>
            <p>The desktop app can use operating-system secure storage to remember the derived vault key for
            five minutes through a maximum of 24 hours after Grid fully quits. The timer starts at a clean quit;
            an expired window, crash, or backwards clock change requires the password. <strong>Lock
            Profile</strong> and deletion revoke it immediately. Switching profiles keeps the current desktop
            session eligible, so you can switch back without another password unless you explicitly lock it.
            During the window, anyone who can
            use your signed-in computer account can reopen the profile. Browser and standalone launches do not
            offer this option.</p>
            <h3>Backups and recovery</h3>
            <p>An encrypted backup restores the identity and public profile only; it does not contain worlds,
            messages, inventory, or file bytes. Grid cannot reset a forgotten local password, so keep the backup
            and its password separately. Guests must be upgraded before they can export an encrypted backup.</p>
        `
    },
    {
        id: 'sharing-privacy',
        icon: 'grid:shieldCheck',
        title: 'Sharing, Access & Privacy',
        blurb: 'Know who may enter or edit, and where access controls stop.',
        keywords: ['share', 'sharing', 'access', 'permission', 'privacy', 'layer', 'viewer', 'editor',
            'admin', 'blocked', 'friends', 'public', 'private', 'owner', 'confidentiality', 'file bytes'],
        html: `
            <h3>Cyberdeck → Privacy</h3>
            <p>Choose Private, Balanced or Social. Change individual settings for your profile, voice calls,
            messages, gaze, movement, external content and file uploads. Local discovery starts off.
            Direct server connections are separate. Do Not Disturb silences notifications while you work.</p>
            <h3>Layer access</h3>
            <p>Each personal layer has a default entry policy: <strong>Private</strong>,
            <strong>Friends</strong>, or <strong>Public</strong>. Explicit rules for a public identity can grant
            Viewer, Editor, or Admin access, block entry, or fall back to that default. Tightening access can
            return an active visitor to the Plaza.</p>
            <h3>Object access</h3>
            <p>An object's <strong>Properties → Access</strong> setting controls who may edit or delete it.
            The object owner or layer owner controls that rule, and the layer owner always keeps moderation
            authority. Editing an object still requires enough access to its layer.</p>
            <h3>Access is not encryption</h3>
            <p>These controls govern entry and mutation, not confidentiality. They do not hide object metadata,
            create a file-download policy, or recall file bytes that already synchronized to another device.
            An owner-only object is therefore not encrypted private storage.</p>
            <p class="help-note">Share only content that is appropriate for the people allowed into the layer.
            Use your profile password and operating-system protections for local identity and disk security.</p>
        `
    },
    {
        id: 'network',
        icon: 'grid:satellite',
        title: 'Network, Peers & Diagnostics',
        blurb: 'Inspect the backend connection, nearby peers, latency, and diagnostics.',
        keywords: ['network', 'websocket', 'connection', 'peer', 'discoverable', 'latency', 'jitter',
            'packet loss', 'ping', 'diagnostics', 'retry', 'recent connections', 'server', 'status',
            'traffic', 'bandwidth', 'clock', 'sync', 'probe', 'blocked', 'events', 'log', 'export',
            'firewall', 'windows', 'macos', 'administrator', 'admin', 'elevated', 'lan', 'local network',
            'discovery', 'broadcast', 'port', '31200', '312', 'netsh', 'defender', 'not showing up',
            'cannot see', 'no peers', 'unreachable', 'direct connection', 'ip address', 'tailscale'],
        html: `
            <p>After profile unlock, Grid connects to its configured backend for shared world state, chat,
            presence, file transfer coordination, and signaling. Press <kbd>N</kbd> to inspect connection health,
            nearby peers, and recent connections.</p>
            <h3>Network panel</h3>
            <ul>
                <li><strong>Status</strong> shows connection state, latency, jitter, packet loss, peers, and
                    reconnect status.</li>
                <li><strong>Connections</strong> can link directly to a Grid server at a LAN or Tailscale IP
                    address when broadcast discovery cannot reach it, and to an explicitly exposed server on
                    the public Internet by hostname or public IP.</li>
                <li>Ping a peer, enter one of their available layers, or retry a failed connection.</li>
                <li>Open <strong>Diagnostics</strong> for the full picture.</li>
            </ul>
            <h3>Diagnostics window</h3>
            <p>Six panes over the same live connection. Every pane keeps working while the window is placed
            into 3D space, and the selected pane is remembered across a reload.</p>
            <ul>
                <li><strong>Overview</strong> — connection state, headline metrics, a latency history graph,
                    and pass/warn/fail health checks that name the threshold each one grades against.</li>
                <li><strong>Link</strong> — probe statistics (median, p95, min/max, jitter, loss), the resolved
                    endpoint and socket state, backoff, and a manual <strong>Probe now</strong>.</li>
                <li><strong>Peers</strong> — connected peers with their identity, verification, and voice
                    quality, plus blocked identities and remembered recent connections.</li>
                <li><strong>Traffic</strong> — frames and bytes in each direction, broken down by message type,
                    with resettable counters.</li>
                <li><strong>Clock</strong> — server-clock synchronization, its offset and best round trip, and
                    the recent samples behind them.</li>
                <li><strong>Events</strong> — the network event log, filterable by group and free text.</li>
            </ul>
            <p><strong>Copy report</strong> puts a plain-text summary on the clipboard and
            <strong>Export JSON</strong> saves redacted measurements. Review before sharing.
            <strong>Full report</strong> includes private network details and requires confirmation.</p>
            <h3>Discoverability is not offline mode</h3>
            <p><strong>Discoverable</strong> controls whether the server advertises you and includes ordinary
            peers in the roster. Turning it off does not disconnect the backend. The Network status widget offers
            the same retry and diagnostics shortcuts at a glance.</p>
            <p>The setting is remembered per profile, so the state you leave is the state you come back to.
            Starting hidden has to be decided before the session connects: the profile picker's corner switch
            does that, as does launching with <code>--discoverable=off</code>. See <strong>Profiles, Passwords
            &amp; Recovery</strong>.</p>
            <h3>Finding people on the same network</h3>
            <p>Each machine runs its own Grid server. They announce themselves to the local network by UDP
            broadcast on port <strong>31200</strong>, then link to each other over TCP on the Grid server port
            (<strong>312</strong> by default). Everything else — the peer roster, chat, presence, file transfer —
            rides those server-to-server links.</p>
            <p>If broadcast discovery cannot cross a subnet, open <strong>Connections</strong> and enter the
            other machine's private IP. Add <code>:port</code> when that Grid server is not listening on 312;
            wrap an IPv6 address in brackets when specifying its port, such as <code>[fd7a::8]:312</code>.
            Grid verifies that the address is another private-network Grid server before joining it to the mesh,
            and keeps retrying that direct link for the rest of the session.</p>
            <h3>Connecting over the Internet</h3>
            <p>The same box accepts a hostname or a public IP — <code>grid.example.com</code>,
            <code>203.0.113.20:4312</code>, <code>[2001:db8::20]:4312</code>. Those never use the plain local
            path: Grid connects over TLS only, and both servers sign a challenge proving which machine is on
            the other end before anything joins the mesh.</p>
            <p>What you see next depends on who owns that server. A server whose owner is in your friends list
            appears as <strong>Verified server owned by …</strong> and asks before first connection. One this Grid installation
            trusted before is <strong>Previously trusted</strong>. Anything else shows its fingerprint and waits
            for you to confirm it. A fingerprint-bound one-time <code>grid://connect?…</code> invite is already
            explicit consent, so it connects and saves automatically after the remote identity matches. Saved
            server trust and callback permission are machine-wide across local profiles. If a saved server changes
            owner, Grid stops and asks you to revoke the saved trust first rather than quietly connecting to
            someone new at a name you trusted.</p>
            <p>Use <strong>Join</strong> in Server connections to share your profile over a direct link.
            Public TLS links require this step for each session. Use Leave to stop sharing on that link.</p>
            <p>Reaching a verified server does not give it or its owner access to your private layers, files,
            or inventory. Layer permissions and file sharing still decide those exactly as they did before.</p>
            <h3>Local server administration</h3>
            <p>Open Cyberdeck → System → <strong>This Grid server</strong> for Mobile access
            and local profiles. Claim an unowned server with a full profile first. The owner can
            appoint administrators; admins can change Mobile access and enable, disable, or delete
            regular local profiles. Only the owner can change admin roles or manage other admins.
            The owner and your active administrator profile are protected from disable/delete actions.</p>
            <p>Mobile access applies to every profile and can only be changed from this machine with
            a signed administrator request. Disabling a profile ends its sessions until re-enabled.
            Deleting it requires its exact name and removes its vault and scoped documents; shared
            blobs, shared legacy data, and other devices' downloaded copies remain. See
            <a href="#help/profiles-security">Profiles, Passwords &amp; Recovery</a> for identity backups.</p>
            <p>To let others reach <em>your</em> Grid, open Cyberdeck → System → <strong>This Grid server</strong>,
            claim it with your profile, and turn on <strong>Accept public Grid connections</strong>. You also
            need the port reachable from outside — global IPv6, a forwarded router port, or a proxy that
            forwards TLS without decrypting it. Grid does not punch through NAT for you.</p>
            <p>Turning that switch on does not open your Grid to strangers. Someone connecting in has to
            either redeem a <strong>pairing invite</strong> you generated, or be a server you already
            connected out to and trusted. Everyone else is refused, so an exposed port is not an open
            door.</p>
            <p>Both steps need to arrive, so a peer that never appears is usually a firewall dropping
            <em>incoming</em> connections on one machine. The symptom is one-sided or total: you may see them
            while they cannot see you, or neither of you appears to the other. Grid retries and, if the machine
            that would normally dial cannot get through, tries the connection from the other side instead — but
            no application can grant itself an inbound firewall rule.</p>
            <h3>Allowing Grid through a firewall</h3>
            <p><strong>Windows.</strong> The first time Grid listens, Windows offers a Defender Firewall prompt;
            accepting it needs an administrator. If it was dismissed, the allowance never got created and Grid
            only discovers peers while run as administrator — which is worth fixing rather than living with.
            Add the rule once from an <em>administrator</em> PowerShell or Command Prompt, substituting the real
            path to the executable:</p>
            <pre><code>netsh advfirewall firewall add rule name="Grid" dir=in action=allow program="C:\\Path\\To\\Grid.exe" enable=yes profile=private</code></pre>
            <p><code>profile=private</code> keeps the allowance to networks marked private — home and office
            rather than public Wi-Fi. Check that the network is actually classified private, or the rule will
            not apply. After adding it, run Grid normally; administrator is no longer needed.</p>
            <p><strong>macOS.</strong> Allow incoming connections when prompted, or add Grid under
            <strong>System Settings → Network → Firewall → Options</strong>.</p>
            <p class="help-note">A rule like this makes Grid reachable to other machines on that network. Add it
            only on networks you trust, and prefer the program-scoped rule above to opening ports outright.
            Running Grid as administrator is not a substitute — it grants far more than the mesh needs.</p>
            <p class="help-note">Voice media uses direct WebRTC connections where possible. Ordinary world,
            presence, and chat traffic uses WebSocket routing and may cross the server mesh.</p>
        `
    },
    {
        id: 'social',
        icon: 'grid:messages',
        title: 'Chat, Friends & Presence',
        blurb: 'Chatting, the friends list, parties, and seeing who is around.',
        keywords: ['chat', 'message', 'friend', 'friends', 'party', 'presence', 'avatar', 'network', 'people',
            'online', 'add friend', 'remove friend', 'friend request', 'block', 'blocked', 'unblock',
            'public key', 'nearby', 'whisper', 'dm'],
        html: `
            <h3>Presence</h3>
            <p>Other users in your space appear as avatars that move in real time. Their name follows
            them, so you always know who is around.</p>
            <h3>Chat</h3>
            <p>Chat opens as a managed, movable window. Use separate tabs for any available layer, your
            current party, or a direct message (whisper). Click <strong>+</strong> to add a conversation,
            drag tabs to reorder them, and right-click a message author for user actions. Type in the
            message box and press <kbd>ENTER</kbd>. Existing conversations open at the latest message.
            If you scroll up, use the centered down-arrow above the message box to jump back to the latest.
            Your open tabs, their order, and drafts are saved to
            the current profile.</p>
            <h3>Friends (<kbd>F</kbd>)</h3>
            <p>The friends window has three tabs. <strong>Friends</strong> lists the people you have added,
            with their status and per-friend actions — join, invite, DM, voice, share, and remove.
            <strong>Requests</strong> holds incoming requests to accept, reject, or block, and requests you
            have sent, which you can withdraw. <strong>Blocked</strong> lists everyone you have blocked, with
            their full public key, and unblocks them.</p>
            <p>Add someone two ways. <strong>Nearby</strong> offers people already discovered on your network,
            leaving out anyone who is already a friend, already asked, blocked, or you. Otherwise swap public
            keys: <strong>Copy</strong> yours from the top of the add section, send it to them, and paste theirs.
            The key field takes a pasted public key for somebody who is not currently visible — that request is held and sent the
            moment they next appear, so it survives a restart.</p>
            <p class="help-note">Nobody appearing under Nearby? Check that you are <strong>Discoverable</strong>
            (<kbd>N</kbd>), then see <strong>Network, Peers &amp; Diagnostics</strong> for local-network
            discovery and firewalls.</p>
            <h3>Parties (<kbd>P</kbd>)</h3>
            <p>Form a party to stick together as a group. The resizable party window shows invitations,
            live member activity, group travel and mute controls, and party chat is available as a chat tab.
            You can also place the window privately in the world. A friend's <strong>DM</strong> action opens
            their direct-message tab.</p>
            <h3>Network panel (<kbd>N</kbd>)</h3>
            <p>Shows your connection status. Direct and room chat messages are cryptographically signed with
            the unlocked identity key and retain their signature with local history.</p>
        `
    },
    {
        id: 'voice',
        icon: 'grid:microphone',
        title: 'Voice Chat',
        blurb: 'Talking to people nearby with spatial audio.',
        keywords: ['voice', 'talk', 'microphone', 'mic', 'audio', 'spatial', 'speak', 'vad', 'webrtc'],
        html: `
            <p>Grid has built-in voice chat with <strong>spatial audio</strong> — people sound like they
            are where they stand. Someone across the space is quiet; someone next to you is clear.</p>
            <ul>
                <li><strong>Peer-to-peer</strong> — voice travels directly between users (WebRTC), not
                    through a central server.</li>
                <li><strong>Voice activity detection</strong> — your microphone transmits only while you
                    are actually speaking.</li>
                <li><strong>Browser permission</strong> — the first time you use voice, your browser or the
                    app will ask for microphone access.</li>
            </ul>
        `
    },
    {
        id: 'broadcast',
        icon: 'grid:camera',
        title: 'Broadcast & Display Capture',
        blurb: 'Saved cameras and a separate output window for recording, streaming, or screen sharing.',
        keywords: ['broadcast', 'capture', 'record', 'stream', 'screen share', 'camera', 'alpha', 'transparent'],
        html: `
            <p>Broadcast renders your 3D scene into a separate <strong>Grid Zero Broadcast</strong>
            window. Capture it in a recording, streaming, or meeting app while you keep navigating
            and editing in Grid. Broadcast does not start a stream or recording itself.</p>
            <h3>Set up a camera feed</h3>
            <ol>
                <li>Open <strong>Broadcast</strong> from the Cyberdeck launcher or type
                    <code>broadcast</code> in the Console.</li>
                <li>Frame a shot, name it, and choose <strong>Save camera from my current view</strong>.
                    Select a saved camera for an independent shot, or follow the navigation camera.</li>
                <li>Choose an output resolution and frame rate, then select
                    <strong>Open broadcast output</strong>. Native output requires the desktop app.</li>
                <li>In your capture app, choose window capture and select <strong>Grid Zero Broadcast</strong>.
                    Use display capture if you want to include the surrounding desktop instead.</li>
            </ol>
            <p>Switching cameras keeps the same output window. Camera properties let you adjust a saved
            shot. The camera picker's delete control supports confirmation and Undo. Deleting the
            active camera blanks the output until you select another; it never exposes navigation automatically.</p>
            <h3>Background and capture options</h3>
            <p>For alpha output, close the output, enable <strong>Transparent background (alpha)</strong>,
            and reopen it. This removes the sky/background, not visible scene objects. Alpha uses a
            fixed-size borderless window. Transparency support depends on the capture app and mode;
            whole-display capture includes whatever is visible behind the window.</p>
            <p>Opaque output is resizable. Drag a borderless output window by its canvas; close it
            from Broadcast controls. Closing the controls alone leaves the output running.</p>
            <h3>In-space camera switches</h3>
            <p>Select a saved camera and place a camera switch button. Enable <strong>Allow in-space
            camera switches</strong> while the output is running to let those buttons change your shot.
            Closing output turns this permission off.</p>
            <h3>What's included</h3>
            <p>Scene meshes, lights, and VRM avatars are included. Browser panels, editor UI,
            Gaussian splats, and the main post-processing chain are excluded. Audio is configured
            separately in your capture app. Output is unavailable during immersive XR.</p>
        `
    },
    {
        id: 'console-commands',
        icon: 'grid:keyboard',
        title: 'Console Command Reference',
        blurb: 'Every registered command, with usage, aliases, examples, and a filter.',
        keywords: ['console', 'commands', 'full list', 'reference', 'terminal', 'help', 'aliases', 'usage', 'examples'],
        searchText: 'broadcast vmc goto where who entity space layer net mod update storage windows voice status perf doctor',
        build: buildConsoleCommandsPage
    },
    {
        id: 'console',
        icon: 'grid:keyboard',
        title: 'Console',
        blurb: 'The in-app console for logs and commands.',
        keywords: ['console', 'terminal', 'command', 'log', 'debug', 'backquote', 'tilde',
            'goto', 'teleport', 'who', 'entity', 'space', 'layer', 'network'],
        html: `
            <p>Press <kbd>\`</kbd> (backquote, next to <kbd>1</kbd>) to open the developer console in a
            managed window. It shows system log output and accepts commands typed into the input line at
            the bottom.</p>
            <p>Browse the <a href="#help/console-commands">Console Command Reference</a> for the full live list.</p>
            <p>Type <code>help</code> to browse commands, or <code>help &lt;command&gt;</code> for usage,
            aliases, and examples. Command names are case-insensitive, quoted names are supported, and
            <kbd>Tab</kbd> completes command names.</p>
            <ul>
                <li>The console stays open while you are typing in it — press <kbd>\`</kbd> again after
                    clicking away to close it.</li>
                <li>Use <strong>+</strong> to keep several console tabs in one window. Each tab remembers
                    its own command history, draft, filters, and cleared output.</li>
                <li>Open <strong>Filters</strong> to choose which log types are shown — logs, info, debug
                    messages, warnings, or errors. New output continues to be captured while a type is
                    hidden.</li>
                <li><strong>Command output</strong> is a separate switch below those types. While it is on,
                    everything you type and everything your commands print stays visible even with every
                    log type hidden, so <strong>None</strong> leaves a clean command transcript. Turn it off
                    and command output is filtered by its log type like anything else.</li>
                <li>The window can be dragged, resized, or placed into the world like other Grid windows.</li>
            </ul>
            <p>Useful starting points include <code>goto</code>, <code>where</code>, <code>who</code>,
            <code>entity</code>, <code>space</code>, <code>layer</code>, <code>net</code>, and
            <code>mod</code>.</p>
            <p class="help-note">The console is mainly a tool for developers and troubleshooting — you never
            need it for everyday use.</p>
        `
    },
    {
        id: 'keybindings',
        icon: 'grid:settings',
        title: 'Custom Keybindings',
        blurb: 'Rebinding any key, adding alternates, clearing keys, and resetting to defaults.',
        keywords: ['rebind', 'keybind', 'remap', 'shortcut', 'customize', 'change key', 'clear', 'unbind',
            'remove', 'reset', 'defaults', 'controller', 'gamepad', 'joystick', 'peripheral'],
        html: `
            <p>Every shortcut in Grid — including the <kbd>H</kbd> key that opens this window — can be
            changed, and any action you do not want a key for can be left unbound.</p>
            <h3>How to rebind</h3>
            <ol>
                <li>Press <kbd>C</kbd> to open the Cyberdeck and go to
                    <strong>Settings → Keybinds</strong>.</li>
                <li>Click the key slot next to the action you want to change.</li>
                <li>Press the new key. Press <kbd>ESC</kbd> instead to cancel, or <kbd>Backspace</kbd> to
                    clear the slot.</li>
            </ol>
            <h3>How to clear a key</h3>
            <p>Press the small <strong>✕</strong> on a key slot. That key is removed and nothing replaces
            it — the action keeps any other key it has, and an action you clear completely stays listed as
            <em>unbound</em> so you can give it a key again later.</p>
            <h3>Good to know</h3>
            <ul>
                <li>Each action has <strong>two slots</strong>, so you can bind a primary key and an
                    alternate.</li>
                <li>If the key you press is already used by another action, it is moved to the new action
                    and you are told what it was unbound from.</li>
                <li>Your layout is <strong>saved automatically</strong> and restored next time you start
                    Grid, including the actions you left unbound.</li>
                <li>Two actions always keep at least one key: <em>Cyberdeck</em>, because the
                    Cyberdeck holds the Keybinds tab, and <em>Profile menu</em>,
                    because the <kbd>ESC</kbd> menu is the only way to switch, create, lock, or delete a
                    profile. If you do lose your way back, the <kbd>ESC</kbd> menu's
                    <strong>Open Settings</strong> button opens the Cyberdeck on its Settings
                    tab.</li>
                <li><strong>Reset to Defaults</strong> above the Keybinds list asks first, then restores the
                    original layout and brings back every cleared key.</li>
                <li>Controller buttons can target these same actions. Axes and buttons are mapped separately
                    in <strong>Settings → Hardware → Controllers & Input Devices</strong>.</li>
            </ul>
            <p class="help-note">This help window is the action called <em>Help window</em> in the Keybinds list.</p>
        `
    },
    {
        id: 'extensions',
        icon: 'grid:puzzle',
        title: 'Modules & Extensions',
        blurb: 'Live modules, hot reload, extension APIs, and custom components.',
        keywords: ['module', 'extension', 'plugin', 'develop', 'api', 'entity', 'component', 'behavior',
            'custom', 'build', 'code', 'hot reload', 'reload', 'cyberdeck'],
        html: `
            <p>All of Grid's functionality — rendering, input, chat, voice, even this help window — is
            implemented as <strong>modules</strong> that can be replaced or extended.</p>
            <h3>For developers</h3>
            <ul>
                <li>Modules have lifecycle hooks (<code>onLoad</code>, <code>onUpdate</code>,
                    <code>onUnload</code>, …) and expose a public <code>api</code>.</li>
                <li>Modules talk to each other over an <strong>event bus</strong>
                    (<code>emit</code> / <code>on</code> / <code>off</code>).</li>
                <li>Custom <strong>entities</strong> let extensions add new kinds of objects to the world.</li>
                <li>Extensions can register custom object/space <strong>components</strong> and trusted behavior
                    types that appear in the built-in component editor.</li>
                <li>Extensions can add their own searchable pages to this manual and link them to built-in or
                    other module pages.</li>
            </ul>
            <p class="help-note">Installed external modules currently run as trusted renderer JavaScript.
            Manifest permission strings are not prompted for or enforced by a sandbox, so review module source
            before installing it.</p>
            <h3>Managing live modules</h3>
            <p>Open <strong>Cyberdeck → Modules</strong> to inspect state, enable/disable, reload, install, or
            uninstall external modules. A module that documents itself shows a <strong>📖</strong> button on its
            row that opens its pages in this manual. Drop a module file from the space, Inventory, or your computer to open
            a separate, scrollable review prompt; Grid does not execute it until you confirm Install. Developers
            can also use <code>mod list</code>, <code>mod install</code>, <code>mod reload</code>,
            <code>mod disable</code>, <code>mod enable</code>, and <code>mod unload</code> in the console.</p>
            <p>Module reload preserves supported live state and cleans up owned listeners, hooks, timers,
            registrations, and UI before the replacement activates. A failing reload rolls back to the
            previous module when possible.</p>
            <h3>Documentation</h3>
            <p>Full guides live in the <code>docs/</code> folder of the Grid repository:</p>
            <ul>
                <li><code>MODULE_SYSTEM.md</code> — the larger module specification, including aspirational sections</li>
                <li><code>HOT_RELOAD.md</code> — the implemented reload lifecycle and cleanup rules</li>
                <li><code>EXTENSION_API.md</code> — building and sharing extensions</li>
                <li><code>PERMISSIONS.md</code> — the full permission reference</li>
                <li><code>OBJECT_COMPONENTS.md</code> — components, assets, behaviors, and triggers</li>
            </ul>
        `
    },
    {
        id: 'icons',
        icon: 'grid:palette',
        title: 'Icon Reference',
        blurb: 'Every icon in the interface, its name, and how to use one.',
        keywords: ['icon', 'icons', 'iconography', 'symbol', 'glyph', 'svg', 'artwork', 'catalog',
            'gallery', 'reference', 'token', 'grid:', 'tabler', 'design', 'picture', 'image',
            'button', 'label'],
        searchText: 'Icon reference: the semantic icon catalog, grid: tokens, sizes 16 20 24, '
            + 'tones accent info success warning danger muted, and how to add an icon. '
            + GRID_ICON_NAMES.join(' '),
        build: buildIconsPage
    },
    {
        id: 'grid-editor',
        icon: 'grid:code',
        title: 'Grid Editor',
        blurb: 'Edit drafts and folders on this computer, and restore from Trash.',
        keywords: ['workspace', 'folder', 'trash', 'restore', 'undelete', 'monaco', 'typescript', 'javascript', 'editor', 'code', 'draft'],
        html: `
            <h3>Open the editor</h3>
            <p>Press Escape and choose <strong>Open Grid Editor</strong>, expand the Cyberdeck
            launcher group, or type <code>editor</code> in the console. The editor stays on your desktop.</p>
            <h3>Workspaces</h3>
            <p>Each tab along the top is a workspace. Press <strong>+</strong> for
            <strong>New Workspace</strong>, <strong>Open Folder…</strong> and closed workspaces.
            Double-click a tab to rename it and drag it to change the order. Drag it out of the window to
            give it its own window, or onto another editor window to move it there.</p>
            <p>× closes a workspace and keeps its files and unsaved text. Choose <strong>Undo</strong>, or
            press Ctrl/Cmd+Shift+T to reopen the last one.</p>
            <h3>Folders on this computer</h3>
            <p><strong>Open Folder…</strong> works on real files. It needs the desktop app, Chrome or Edge.
            You can also drop a folder on the editor. Files change only when you press
            <strong>Save</strong> (Ctrl/Cmd+S) or <strong>Save All</strong> (Ctrl/Cmd+Alt+S). A dot marks
            unsaved text. <strong>Find File</strong> is Ctrl/Cmd+P. Right-click a file for more actions.</p>
            <p>If another program changed the file, Grid saves nothing and lets you compare first.
            After a restart, press <strong>Reconnect</strong> to use the folder again. In the desktop app,
            <strong>Cyberdeck → Settings → UI → General → Grid Editor</strong> can stop that question. Installed modules
            could then use those folders without you being asked.</p>
            <h3>Workspaces kept in Grid</h3>
            <p>Drafts and new workspaces save by themselves in this profile on this device. Choose
            <strong>+ New</strong>, or drop files from your desktop, the world, Inventory or the Objects list.
            Grid opens a copy, and the original stays unchanged. Change the filename above the code to pick a
            language, such as <code>.ts</code> or <code>.js</code>.</p>
            <p>Images, videos, audio, PDFs and 3D models open as previews. <strong>Copy to Inventory</strong> and
            <strong>Download</strong> export a copy. Right-click a workspace and choose
            <strong>Save to Folder…</strong> to turn it into real files. Opening a file never runs it.</p>
            <p>A workspace holds up to 32 files and 1 MiB. Text is stored unencrypted.</p>
            <h3>Trash</h3>
            <p>Deleted files, drafts, workspaces, Inventory items, prefabs, world saves and layers go to Grid’s
            <strong>Trash</strong> for 30 days. Choose <strong>Undo</strong> right away, or open Trash from the
            editor, Inventory or the <code>trash</code> command and restore them later. This is not your
            computer’s Trash. <strong>Empty Trash</strong> deletes for good.</p>
        `
    },
    {
        id: 'third-party-notices',
        icon: 'grid:info',
        title: 'Third-party notices',
        blurb: 'Find software credits, licences and source links for Grid Zero dependencies.',
        keywords: ['licence', 'license', 'attribution', 'copyright', 'third-party', 'open source'],
        searchText: notices.map(entry => entry.title).join(' '),
        build: buildNoticesPage
    },
    {
        id: 'about',
        icon: 'grid:info',
        title: 'About Grid',
        blurb: 'Local-first philosophy, identity, and the tech under the hood.',
        keywords: ['about', 'version', 'tech', 'stack', 'privacy', 'local', 'identity', 'crypto', 'security'],
        html: `
            <p>Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.</p>
            <h3>Local-first</h3>
            <p>Grid runs on your machine and stores your data locally first. A lightweight local server handles
            file storage and Grid connects to its configured backend after profile unlock. Discoverability controls
            ordinary peer-roster visibility, while layer access controls visits. Shared-space state and requested
            files can synchronize to peers.</p>
            <h3>Identity</h3>
            <p>Each local profile owns a cryptographic keypair generated on your device. A full profile encrypts
            its private key with your password. A guest keeps the same kind of identity and local data but opens
            without a password until you upgrade it in the Cyberdeck. Grid has no remote account service that owns
            the identity. Chat messages are signed so recipients can verify which identity sent them.</p>
            <h3>Under the hood</h3>
            <ul>
                <li><strong>Three.js</strong> — 3D rendering</li>
                <li><strong>Electron</strong> — the desktop app</li>
                <li><strong>Node.js + Express + WebSocket</strong> — the local backend</li>
                <li><strong>Vite</strong> — development and builds</li>
            </ul>
        `
    }
];

const HELP_PAGE_METADATA = {
    'getting-started': {
        section: 'Start Here', order: 10,
        related: ['controls', 'spaces', 'objects', 'files']
    },
    controls: {
        moduleIds: ['core.input'],
        section: 'Start Here', order: 20,
        related: ['movement', 'keybindings', 'windows']
    },
    movement: {
        moduleIds: ['core.input', 'core.scene'],
        section: 'Start Here', order: 30,
        related: ['controls', 'cyberdeck']
    },
    windows: {
        moduleIds: ['core.ui'],
        section: 'Create & Organize', order: 100,
        related: ['widgets', 'objects']
    },
    widgets: {
        moduleIds: ['core.ui'],
        section: 'Create & Organize', order: 110,
        related: ['windows', 'network', 'spaces']
    },
    spaces: {
        moduleIds: ['core.spaces'],
        section: 'Create & Organize', order: 120,
        related: ['sharing-privacy', 'objects', 'components']
    },
    objects: {
        moduleIds: ['core.entities', 'core.ui'],
        section: 'Create & Organize', order: 130,
        related: ['components', 'sharing-privacy', 'inventory']
    },
    components: {
        moduleIds: ['core.components'],
        section: 'Create & Organize', order: 140,
        related: ['objects', 'extensions', 'spaces']
    },
    files: {
        moduleIds: ['core.files'],
        section: 'Create & Organize', order: 150,
        related: ['inventory', 'sharing-privacy']
    },
    inventory: {
        moduleIds: ['core.inventory'],
        section: 'Create & Organize', order: 160,
        related: ['files', 'spaces']
    },
    'profiles-security': {
        moduleIds: ['core.users', 'core.crypto'],
        section: 'Connect & Protect', order: 200,
        related: ['cyberdeck', 'network', 'about', 'social']
    },
    'sharing-privacy': {
        moduleIds: ['core.permissions'],
        section: 'Connect & Protect', order: 210,
        related: ['spaces', 'objects', 'files']
    },
    network: {
        moduleIds: ['core.network'],
        section: 'Connect & Protect', order: 220,
        related: ['social', 'voice', 'widgets', 'profiles-security']
    },
    social: {
        moduleIds: ['core.chat', 'core.users', 'core.presence'],
        section: 'Connect & Protect', order: 230,
        related: ['network', 'voice', 'profiles-security']
    },
    voice: {
        moduleIds: ['core.voice'],
        section: 'Connect & Protect', order: 240,
        related: ['network', 'social']
    },
    cyberdeck: {
        moduleIds: ['core.ui'],
        section: 'Customize & Build', order: 300,
        related: ['avatars', 'profiles-security', 'movement', 'extensions']
    },
    avatars: {
        moduleIds: ['core.presence'],
        section: 'Customize & Build', order: 305,
        related: ['cyberdeck', 'movement', 'files', 'inventory']
    },
    keybindings: {
        moduleIds: ['core.input'],
        section: 'Customize & Build', order: 310,
        related: ['controls', 'cyberdeck']
    },
    broadcast: {
        moduleIds: ['core.scene', 'core.ui'],
        section: 'Create & Organize', order: 170,
        related: ['windows', 'console-commands', 'components']
    },
    'console-commands': {
        moduleIds: ['core.console'],
        section: 'Customize & Build', order: 325,
        related: ['console', 'broadcast', 'extensions']
    },
    console: {
        moduleIds: ['core.console'],
        section: 'Customize & Build', order: 320,
        related: ['console-commands', 'extensions', 'network']
    },
    extensions: {
        section: 'Customize & Build', order: 330,
        related: ['console', 'widgets', 'components', 'icons']
    },
    icons: {
        moduleIds: ['core.ui'],
        section: 'Customize & Build', order: 340,
        related: ['extensions', 'widgets', 'windows']
    },
    'grid-editor': {
        section: 'Customize & Build', order: 345,
        related: ['extensions', 'about']
    },
    'third-party-notices': {
        section: 'About', order: 410,
        related: ['about']
    },
    about: {
        section: 'About', order: 400,
        related: ['profiles-security', 'network', 'third-party-notices']
    }
};

export const HELP_PAGES = Object.freeze(BUILT_IN_HELP_PAGES.map((page) => Object.freeze({
    ...page,
    ...HELP_PAGE_METADATA[page.id]
})));

export function getHelpPage(id) {
    return HELP_PAGES.find((p) => p.id === id) || null;
}
