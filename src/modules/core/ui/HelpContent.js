/**
 * HelpContent - page registry for the Help window (H key).
 *
 * Each page: { id, icon, title, blurb, keywords, html } where html is a
 * static markup string, or { build(grid), searchText } for pages that render
 * live data (e.g. the current keybindings). Search indexes the title,
 * keywords, and page text.
 */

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
        'ArrowRight': '→'
    };

    if (keyMap[keyCode]) return keyMap[keyCode];
    if (keyCode.startsWith('Key')) return keyCode.slice(3);
    if (keyCode.startsWith('Digit')) return keyCode.slice(5);
    return keyCode;
}

// Live controls page: reads the input module so it always shows the user's
// actual layout, including any rebinds.
function buildControlsPage(grid) {
    const el = document.createElement('div');

    const ACTION_LABELS = {
        forward: 'Move forward',
        backward: 'Move backward',
        left: 'Strafe left',
        right: 'Strafe right',
        up: 'Fly up / jump in Walk Mode',
        down: 'Fly down (Fly Mode)',
        sprint: 'Sprint (hold)',
        rotateLeft: 'Rotate camera left',
        rotateRight: 'Rotate camera right',
        toggleHelp: 'Help window (this one)',
        toggleMainMenu: 'Main menu',
        toggleSpaceMap: 'Space map',
        toggleObjectsMenu: 'Objects menu',
        toggleInventory: 'Inventory window',
        toggleCyberdeck: 'Cyberdeck (profile, avatar, modules, data)',
        toggleFriends: 'Friends list',
        toggleNetworkPanel: 'Network panel',
        toggleConsole: 'Console'
    };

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
            ...Object.keys(ACTION_LABELS).filter((a) => byAction.has(a)),
            ...[...byAction.keys()].filter((a) => !(a in ACTION_LABELS))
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
            labelCell.textContent = ACTION_LABELS[action] || action;
            row.append(keysCell, labelCell);
            table.appendChild(row);
        }
        keyboard.appendChild(table);
    }
    el.appendChild(keyboard);

    const mouse = document.createElement('div');
    mouse.innerHTML = `
        <h3>Mouse</h3>
        <table class="help-table">
            <tr><td class="help-keys-cell"><kbd>Left click</kbd></td><td>Select / interact with objects and UI</td></tr>
            <tr><td class="help-keys-cell"><kbd>Right drag</kbd></td><td>Look around (hold and move)</td></tr>
            <tr><td class="help-keys-cell"><kbd>Right click</kbd></td><td>Context menu on objects</td></tr>
            <tr><td class="help-keys-cell"><kbd>Double click</kbd></td><td>Free-look mode on empty space (pointer lock — <kbd>ESC</kbd> exits)</td></tr>
        </table>
        <p class="help-note">This list is live: it shows your current layout, including any keys you have
        rebound. To change a binding, open the main menu (<kbd>ESC</kbd>) and go to the
        <strong>Keybinds</strong> tab — see the “Custom Keybindings” help page.</p>
    `;
    el.appendChild(mouse);

    return el;
}

export const HELP_PAGES = [
    {
        id: 'getting-started',
        icon: '🚀',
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
                    <kbd>SPACE</kbd> to fly up, <kbd>L-CTRL</kbd> or <kbd>Z</kbd> to fly down,
                    and hold <kbd>L-SHIFT</kbd> to sprint. Double-tap <kbd>SPACE</kbd> to switch to
                    Walk Mode, where a single press jumps. Hold the right mouse button and drag to look around.</li>
                <li><strong>Open the main menu</strong> — press <kbd>ESC</kbd> for your profile, settings, and keybinds.</li>
                <li><strong>Explore spaces</strong> — press <kbd>M</kbd> to open the Space Map and hop between
                    your layers or visit the public Plaza.</li>
                <li><strong>Spawn something</strong> — press <kbd>O</kbd> to open the Objects menu and place
                    an object in the world.</li>
                <li><strong>Bring in files</strong> — drag files or folders from your computer straight into
                    the 3D space.</li>
            </ul>
            <p class="help-note">Everything runs locally on your machine first — your data stays with you.</p>
        `
    },
    {
        id: 'controls',
        icon: '🎮',
        title: 'Controls & Shortcuts',
        blurb: 'Every key and mouse control, live from your current layout.',
        keywords: ['keys', 'keyboard', 'mouse', 'shortcuts', 'hotkeys', 'bindings', 'wasd'],
        searchText: 'Keyboard and mouse controls. Move forward backward strafe left right walk jump gravity fly up down '
            + 'sprint rotate camera. Main menu space map objects menu friends list network panel console '
            + 'help window. Left click select interact, right drag look around, right click context menu, '
            + 'double space toggles walk fly, double click free look pointer lock.',
        build: buildControlsPage
    },
    {
        id: 'movement',
        icon: '🕹️',
        title: 'Movement & Camera',
        blurb: 'Walking, jumping, flying, and controlling your view.',
        keywords: ['move', 'walk', 'jump', 'gravity', 'fly', 'camera', 'look', 'sprint', 'rotate', 'pointer lock', 'navigation'],
        html: `
            <h3>Moving</h3>
            <p><strong>Fly Mode</strong> lets you move freely in every direction. Double-tap your
            Jump/Fly Up key (<kbd>SPACE</kbd> by default) to switch to <strong>Walk Mode</strong>,
            which keeps you on the floor, adds gravity, and lets you jump. You can also switch modes
            from the Camera &amp; movement controls in the Cyberdeck's Avatar tab.</p>
            <ul>
                <li><kbd>W</kbd> / <kbd>S</kbd> — forward / backward</li>
                <li><kbd>A</kbd> / <kbd>D</kbd> — strafe left / right</li>
                <li><kbd>SPACE</kbd> (default) — fly up in Fly Mode; jump in Walk Mode</li>
                <li><kbd>L-CTRL</kbd> or <kbd>Z</kbd> — fly down in Fly Mode</li>
                <li>Double-tap the same Jump/Fly Up key — switch between Walk and Fly modes</li>
                <li><kbd>L-SHIFT</kbd> (hold) — sprint</li>
            </ul>
            <h3>Looking around</h3>
            <ul>
                <li><kbd>Q</kbd> / <kbd>E</kbd> — rotate the camera left / right</li>
                <li><strong>Right-drag</strong> — hold the right mouse button and move the mouse to look</li>
                <li><strong>Double-click empty space</strong> — enter free-look (pointer lock): the mouse
                    steers the camera directly. Press <kbd>ESC</kbd> to release the pointer.</li>
            </ul>
            <p class="help-note">All of these keys can be changed — see the “Custom Keybindings” page.</p>
        `
    },
    {
        id: 'windows',
        icon: '🪟',
        title: 'Windows & Menus',
        blurb: 'Floating windows, placing them into the 3D world, and the main menu.',
        keywords: ['window', 'panel', 'drag', 'resize', 'close', 'place', 'world', 'menu', '3d window'],
        html: `
            <p>Panels like the Space Map, Objects menu, and this Help window are floating windows.
            They all share the same controls:</p>
            <ul>
                <li><strong>Move</strong> — drag the title bar.</li>
                <li><strong>Resize</strong> — drag the bottom-right corner.</li>
                <li><strong>Close</strong> — click <strong>✕</strong> in the title bar.</li>
                <li><strong>Place into the world</strong> — click the <strong>cube icon</strong> in the title
                    bar. The window becomes an object in 3D space that other users in the space can see.
                    Drag its title bar to move it around the world; click the cube again (or ✕) to bring
                    it back to your desktop.</li>
            </ul>
            <h3>Main menu</h3>
            <p>Press <kbd>ESC</kbd> to open the main menu — profile, settings, keybinds, and more.</p>
            <h3>Default window shortcuts</h3>
            <table class="help-table">
                <tr><td class="help-keys-cell"><kbd>H</kbd></td><td>Help (this window)</td></tr>
                <tr><td class="help-keys-cell"><kbd>M</kbd></td><td>Space Map</td></tr>
                <tr><td class="help-keys-cell"><kbd>O</kbd></td><td>Objects menu</td></tr>
                <tr><td class="help-keys-cell"><kbd>I</kbd></td><td>Inventory</td></tr>
                <tr><td class="help-keys-cell"><kbd>F</kbd></td><td>Friends list</td></tr>
                <tr><td class="help-keys-cell"><kbd>N</kbd></td><td>Network panel</td></tr>
                <tr><td class="help-keys-cell"><kbd>\`</kbd></td><td>Console</td></tr>
            </table>
        `
    },
    {
        id: 'spaces',
        icon: '🌐',
        title: 'Spaces & Layers',
        blurb: 'Layers, the public Plaza, visiting other users, and the Space Map.',
        keywords: ['space', 'layer', 'plaza', 'visit', 'map', 'world', 'switch', 'home', 'load'],
        html: `
            <p>Your world is organized into <strong>layers</strong> — independent spaces you own and can
            arrange however you like. Beyond your own layers there is the shared public
            <strong>Plaza</strong>, and you can <strong>visit</strong> other users' layers when they give
            you permission.</p>
            <h3>The Space Map (<kbd>M</kbd>)</h3>
            <ul>
                <li><strong>Map tab</strong> — show or hide the live minimap, see where you are, jump to the
                    Plaza or back home, switch between your layers, and load saved space definitions into a layer.</li>
                <li><strong>Layers tab</strong> — create new layers, rename them, clear their contents, or
                    delete ones you no longer need.</li>
            </ul>
            <h3>Visiting</h3>
            <p>When visiting another user, the Space Map shows their layers with your access level for
            each — from <em>Viewer</em> (look but don't touch) through <em>Editor</em> and <em>Admin</em>
            to <em>Owner</em>. Locked layers need the owner to grant you access.</p>
            <p class="help-note">You can choose whether Grid starts in the Plaza or in your home layer from
            the main menu (<kbd>ESC</kbd>). Under <strong>Settings → Widgets</strong>, you can also show,
            hide, or reposition the minimap.</p>
        `
    },
    {
        id: 'objects',
        icon: '📦',
        title: 'Objects & Entities',
        blurb: 'Spawning, moving, and managing objects in the world.',
        keywords: ['object', 'entity', 'spawn', 'cube', 'create', 'delete', 'context menu', 'select', 'hierarchy', 'player', 'tag', 'search', 'sort', 'lock', 'movement', 'drag'],
        html: `
            <p>Everything placed in a space — cubes, files, folders, avatars, placed windows — is an
            <strong>entity</strong> with a position, rotation, and scale.</p>
            <h3>Objects menu (<kbd>O</kbd>)</h3>
            <p>Opens a hierarchy of entities in the current space. Search by name, type, id, owner, or tag;
            use <code>tag:favorite</code>, <code>type:file</code>, or <code>#interactive</code> for a focused
            query. The <strong>View</strong> button includes or hides users, core objects, other extension
            entities, and tag chips, and can sort the list by name or type.</p>
            <p>Right-click an object or another user's hierarchy row, press <kbd>ENTER</kbd> on it, or use its
            ⋮ button to open the same actions available in the world.</p>
            <h3>Working with objects</h3>
            <ul>
                <li><strong>Select / interact</strong> — left-click an object.</li>
                <li><strong>Move</strong> — drag objects to reposition them.</li>
                <li><strong>Lock drag movement</strong> — use <strong>Edit → Lock Drag Movement</strong>
                    or the <strong>Lock movement</strong> Properties toggle to prevent accidental dragging.
                    Deliberate Move and Transform tools still work.</li>
                <li><strong>Copy</strong> — hold <kbd>ALT</kbd> and drag an object to pull off a duplicate
                    while the original stays put.</li>
                <li><strong>Context menu</strong> — right-click an object for actions like delete or
                    properties.</li>
            </ul>
            <p class="help-note">In shared spaces, what you can spawn, move, or delete depends on your
            permission level for that layer — see “Spaces &amp; Layers”.</p>
        `
    },
    {
        id: 'files',
        icon: '📁',
        title: 'Files & Media',
        blurb: 'Dragging files into the world, folders, and media playback.',
        keywords: ['file', 'folder', 'directory', 'drag', 'drop', 'upload', 'video', 'audio', 'media', 'play'],
        html: `
            <h3>Bringing files in</h3>
            <p>Drag files or folders from your computer and drop them anywhere in the 3D space. Each file
            becomes an object with visuals matching its type; folders become expandable containers you can
            open to reveal their contents.</p>
            <h3>Media playback</h3>
            <p>Video and audio files can be played right where they sit in the world. Walk up to a media
            file and use its playback controls — sound is tied to the object, so proximity matters.</p>
            <h3>Opening previews</h3>
            <p>Right-click a supported image, text, JSON, PDF, or model file and choose
            <strong>Open</strong> to create a managed 2D preview window. Use the window's cube control if
            you then want to place that preview into the 3D space. Formats without a Grid preview offer
            only <strong>Open Externally</strong>; previewable files keep that clearly labeled OS fallback
            as a separate action.</p>
            <h3>Where files live</h3>
            <p>Files are stored by the local Grid storage server on your machine. Nothing leaves your
            computer unless you place it in a shared space.</p>
            <h3>Downloads &amp; storage</h3>
            <p>Remote files can remain lightweight placeholders until you download them. Double-click a
            placeholder to start its download, or open <strong>Properties → Data</strong> to inspect progress,
            available chunks, speed, and transfer controls.</p>
            <p>Your Cyberdeck has a private <strong>Data</strong> tab for upload/download usage, current-space
            files, automatic download rules, the remote-cache cap, and clearing old remote data. Other users
            viewing your Cyberdeck never see these local metrics or settings.</p>
            <p><strong>Data → Previews</strong> controls the largest 3D model file Grid will automatically parse
            in-world. Higher limits can use several times more renderer and GPU memory.</p>
            <p>In the desktop app, <strong>Data → Storage Rules</strong> can reference a large local file dropped
            directly into Grid instead of making a second managed copy. This still reads the whole file once
            to calculate its content hash. During a folder import, each file at or above the reference threshold
            is skipped and must be dropped individually; smaller files in the folder still use managed storage.
            The original must remain at the same path and stay unchanged; if it moves, changes, or its drive is
            offline, Grid keeps the object but marks the referenced bytes unavailable.</p>
            <p class="help-note">Want to carry files between spaces? Press <kbd>I</kbd> for your personal
            Inventory — see the “Inventory” help page.</p>
        `
    },
    {
        id: 'inventory',
        icon: '🎒',
        title: 'Inventory',
        blurb: 'Your personal file stash — carry files and folders between spaces.',
        keywords: ['inventory', 'stash', 'bag', 'backpack', 'storage', 'store', 'items', 'copy',
            'alt', 'alt drag', 'duplicate', 'search', 'sort', 'organize'],
        html: `
            <p>The <strong>Inventory</strong> (<kbd>I</kbd>) is your personal stash of files and folders.
            It belongs to your identity, not to any space — store something in one layer, fly to another
            (or the Plaza), and pull it back out there.</p>
            <h3>Putting things in</h3>
            <ul>
                <li><strong>Drag a file or folder</strong> from the world onto the inventory window — the
                    window lights up, and releasing stores the item and removes it from the space.</li>
                <li>Or <strong>right-click</strong> a file or folder and choose
                    <strong>Store in Inventory</strong> (works on multi-selections too).</li>
                <li>Folders keep their entire contents, and <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Z</kbd>
                    undoes a store.</li>
            </ul>
            <h3>Taking things out</h3>
            <ul>
                <li><strong>Drag a tile out</strong> of the window and drop it anywhere in the 3D space —
                    the item lands at the spot under your cursor and leaves the inventory.</li>
                <li>Hold <kbd>ALT</kbd> while dropping to place a <strong>copy</strong> and keep the item
                    stored — handy for reusable templates.</li>
                <li>Prefer copying as the default? Turn on <strong>“Copy items on drag out”</strong> in
                    Settings (<kbd>ESC</kbd>) — then a normal drag places a copy and <kbd>ALT</kbd>-drag
                    moves the item out.</li>
                <li><strong>Place in World</strong> in the right-click menu always moves the item out.</li>
            </ul>
            <p class="help-note">While visiting another user's layer, placed items always stay in your
            inventory (the layer owner still has to accept them), and only objects you own can be
            stored.</p>
            <h3>Reusing local files</h3>
            <p>The <strong>Local Files</strong> tab lists bytes already stored or referenced on this
            device. Drag an available file from that tab into the 3D space to place a
            <strong>copy</strong>. The local file always stays in the list, so you can place it again.</p>
            <h3>Object templates</h3>
            <p>Right-click a supported world object and choose <strong>Save as Template</strong>. The
            <strong>Templates</strong> tab keeps its appearance, scale, rotation, components, and locally
            available assets without tying it to the original space. Double-click a template or press
            <strong>Place</strong> to create a fresh, undoable object in front of you. Template cards warn
            when actions still target another object's stable ID.</p>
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
                <li><strong>Sort</strong> by name, type, size, or date added from the toolbar; flip the
                    direction with the arrow button; switch between grid and list views.</li>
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
        id: 'social',
        icon: '💬',
        title: 'Chat, Friends & Presence',
        blurb: 'Chatting, the friends list, parties, and seeing who is around.',
        keywords: ['chat', 'message', 'friend', 'friends', 'party', 'presence', 'avatar', 'network', 'people', 'online'],
        html: `
            <h3>Presence</h3>
            <p>Other users in your space appear as avatars that move in real time. Their name follows
            them, so you always know who is around.</p>
            <h3>Chat</h3>
            <p>Use the chat panel to message people in your current space. Click the message box, type,
            and press <kbd>ENTER</kbd>.</p>
            <h3>Friends (<kbd>F</kbd>) and parties</h3>
            <p>The friends list shows people you have connected with. Form a party to stick together as a
            group — the party HUD keeps your group visible on screen.</p>
            <h3>Network panel (<kbd>N</kbd>)</h3>
            <p>Shows your connection status. All messages between users are cryptographically signed with
            your identity key, so people are always who they say they are.</p>
        `
    },
    {
        id: 'voice',
        icon: '🎤',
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
        id: 'console',
        icon: '⌨️',
        title: 'Console',
        blurb: 'The in-app console for logs and commands.',
        keywords: ['console', 'terminal', 'command', 'log', 'debug', 'backquote', 'tilde',
            'goto', 'teleport', 'who', 'entity', 'space', 'layer', 'network'],
        html: `
            <p>Press <kbd>\`</kbd> (backquote, next to <kbd>1</kbd>) to open the developer console in a
            managed window. It shows system log output and accepts commands typed into the input line at
            the bottom.</p>
            <p>Type <code>help</code> to browse commands, or <code>help &lt;command&gt;</code> for usage,
            aliases, and examples. Command names are case-insensitive, quoted names are supported, and
            <kbd>Tab</kbd> completes command names.</p>
            <ul>
                <li>The console stays open while you are typing in it — press <kbd>\`</kbd> again after
                    clicking away to close it.</li>
                <li>Use <strong>+</strong> to keep several console tabs in one window. Each tab remembers
                    its own command history, draft, filters, and cleared output.</li>
                <li>Open <strong>Filters</strong> to show only logs, info, debug messages, warnings, errors,
                    or commands. New output continues to be captured while a type is hidden.</li>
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
        icon: '⚙️',
        title: 'Custom Keybindings',
        blurb: 'Rebinding any key, adding alternates, and resetting to defaults.',
        keywords: ['rebind', 'keybind', 'remap', 'shortcut', 'customize', 'change key', 'reset', 'defaults'],
        html: `
            <p>Every shortcut in Grid — including the <kbd>H</kbd> key that opens this window — can be
            changed.</p>
            <h3>How to rebind</h3>
            <ol>
                <li>Press <kbd>ESC</kbd> to open the main menu and go to the <strong>Keybinds</strong> tab.</li>
                <li>Click the key slot next to the action you want to change.</li>
                <li>Press the new key. Press <kbd>ESC</kbd> instead to cancel, or <kbd>Backspace</kbd> to
                    clear the slot.</li>
            </ol>
            <h3>Good to know</h3>
            <ul>
                <li>Each action has <strong>two slots</strong>, so you can bind a primary key and an
                    alternate.</li>
                <li>If the key you press is already used by another action, it is moved to the new action
                    and you are told what it was unbound from.</li>
                <li>Your layout is <strong>saved automatically</strong> and restored next time you start Grid.</li>
                <li><strong>Reset to Defaults</strong> in the Keybinds tab restores the original layout.</li>
            </ul>
            <p class="help-note">This help window is the action called <em>toggleHelp</em> in the Keybinds list.</p>
        `
    },
    {
        id: 'extensions',
        icon: '🧩',
        title: 'Modules & Extensions',
        blurb: 'How Grid is built and how to extend it with your own modules.',
        keywords: ['module', 'extension', 'plugin', 'develop', 'api', 'entity', 'custom', 'build', 'code'],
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
                <li>Extensions declare capability-based <strong>permissions</strong> in a manifest, so users
                    always know what an extension can do.</li>
            </ul>
            <h3>Documentation</h3>
            <p>Full guides live in the <code>docs/</code> folder of the Grid repository:</p>
            <ul>
                <li><code>MODULE_SYSTEM.md</code> — the complete module specification</li>
                <li><code>EXTENSION_API.md</code> — building and sharing extensions</li>
                <li><code>PERMISSIONS.md</code> — the full permission reference</li>
            </ul>
        `
    },
    {
        id: 'about',
        icon: 'ℹ️',
        title: 'About Grid',
        blurb: 'Local-first philosophy, identity, and the tech under the hood.',
        keywords: ['about', 'version', 'tech', 'stack', 'privacy', 'local', 'identity', 'crypto', 'security'],
        html: `
            <h3>Local-first</h3>
            <p>Grid runs on your machine and stores your data locally. A lightweight local server handles
            file storage; networking with other users is opt-in.</p>
            <h3>Identity</h3>
            <p>Your identity is a cryptographic keypair generated on your device — no account, no password,
            no server that owns your profile. Messages you send are signed so others can verify they came
            from you.</p>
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

export function getHelpPage(id) {
    return HELP_PAGES.find((p) => p.id === id) || null;
}
