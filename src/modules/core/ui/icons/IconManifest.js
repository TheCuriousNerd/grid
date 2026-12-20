// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Grid's semantic icon vocabulary.
 *
 * Callers use these stable product names rather than importing the underlying
 * Tabler catalog directly. That keeps visual choices centralized and lets the
 * icon source change without touching every UI surface.
 */
export const GRID_ICON_SOURCES = Object.freeze({
    activity: 'activity',
    admin: 'shield-star',
    archive: 'archive',
    arrowDown: 'arrow-down',
    arrowLeft: 'arrow-left',
    arrowRight: 'arrow-right',
    arrowUp: 'arrow-up',
    avatar: 'user-circle',
    identityDisc: 'disc',
    backpack: 'backpack',
    ban: 'ban',
    book: 'book-2',
    bookmarks: 'bookmarks',
    browser: 'browser',
    bug: 'bug',
    camera: 'camera',
    viewTop: 'box-align-top',
    capsule: 'pill',
    check: 'check',
    checkCircle: 'circle-check',
    chevronDown: 'chevron-down',
    chevronLeft: 'chevron-left',
    chevronRight: 'chevron-right',
    chevronUp: 'chevron-up',
    chevronsLeft: 'chevrons-left',
    chevronsRight: 'chevrons-right',
    clean: 'vacuum-cleaner',
    clipboard: 'clipboard',
    clipboardCopy: 'clipboard-copy',
    clock: 'clock',
    close: 'x',
    code: 'code',
    cone: 'cone',
    copy: 'copy',
    cube: 'cube',
    cylinder: 'cylinder',
    danger: 'alert-triangle',
    database: 'database',
    delete: 'trash',
    desktop: 'device-desktop',
    disconnect: 'plug-off',
    document: 'file-text',
    download: 'download',
    edit: 'edit',
    eraser: 'eraser',
    drawLine: 'line',
    drawRectangle: 'rectangle',
    drawEllipse: 'circle',
    drawText: 'typography',
    drawFill: 'bucket-droplet',
    eyedropper: 'color-picker',
    exit: 'door-exit',
    expand: 'arrows-maximize',
    externalLink: 'external-link',
    file: 'file',
    fileCode: 'file-code',
    fileModel: 'file-3d',
    filePdf: 'file-type-pdf',
    fileZip: 'file-zip',
    focus: 'focus-2',
    folder: 'folder',
    folderAdd: 'folder-plus',
    folderOpen: 'folder-open',
    gamepad: 'device-gamepad-2',
    grid: 'layout-grid',
    help: 'help',
    home: 'home',
    image: 'photo',
    info: 'info-circle',
    key: 'key',
    keyboard: 'keyboard',
    layers: 'stack-2',
    link: 'link',
    list: 'list',
    lock: 'lock',
    lockOpen: 'lock-open',
    menu: 'menu-2',
    messages: 'messages',
    microphone: 'microphone',
    microphoneOff: 'microphone-off',
    minimize: 'minimize',
    minus: 'minus',
    model: 'box-model-2',
    more: 'dots-vertical',
    move: 'arrows-move',
    music: 'music',
    network: 'network',
    palette: 'palette',
    package: 'package',
    paste: 'clipboard-check',
    pause: 'player-pause',
    permission: 'shield',
    permissionOwner: 'crown',
    permissionViewer: 'eye',
    pin: 'map-pin',
    placeInSpace: 'box-multiple',
    plane: 'rectangle',
    play: 'player-play',
    plug: 'plug',
    plus: 'plus',
    pointer: 'pointer',
    profile: 'user',
    puzzle: 'puzzle',
    refresh: 'refresh',
    rename: 'edit',
    reset: 'restore',
    rocket: 'rocket',
    rotate: 'rotate-clockwise',
    ruler: 'ruler',
    satellite: 'satellite',
    save: 'device-floppy',
    scale: 'arrows-diagonal-2',
    search: 'search',
    send: 'send',
    server: 'server',
    settings: 'settings',
    share: 'share',
    shieldCheck: 'shield-check',
    sort: 'arrows-sort',
    sortAscending: 'sort-ascending',
    sortDescending: 'sort-descending',
    sparkles: 'sparkles',
    sphere: 'sphere',
    star: 'star',
    stop: 'player-stop',
    terminal: 'terminal-2',
    torus: 'rings',
    tune: 'adjustments',
    upload: 'upload',
    userAdd: 'user-plus',
    userRemove: 'user-minus',
    users: 'users',
    video: 'video',
    visibility: 'eye',
    visibilityOff: 'eye-off',
    volume: 'volume',
    volumeOff: 'volume-off',
    warning: 'alert-triangle',
    wifi: 'wifi',
    window: 'window',
    windowMaximize: 'window-maximize',
    windowRestore: 'window-minimize',
    world: 'world',
    worldWeb: 'world-www'
});

export const GRID_ICON_NAMES = Object.freeze(Object.keys(GRID_ICON_SOURCES));

/**
 * Reading order for the icon catalog.
 *
 * Grouping is presentation only: it gives the Help reference stable sections
 * instead of one long alphabetical wall, and it is the natural place to look
 * when picking a name for a new control. Membership is never authoritative —
 * `listGridIconGroups()` drops unknown names and collects anything left over,
 * so a new manifest entry always appears somewhere in the catalog.
 */
export const GRID_ICON_GROUPS = Object.freeze([
    {
        id: 'navigation',
        title: 'Navigation & direction',
        description: 'Moving through a view, a list, or the manual.',
        names: [
            'arrowUp', 'arrowDown', 'arrowLeft', 'arrowRight',
            'chevronUp', 'chevronDown', 'chevronLeft', 'chevronRight',
            'chevronsLeft', 'chevronsRight', 'home', 'exit', 'externalLink', 'link',
            'star', 'bookmarks',
            'menu', 'more', 'list', 'grid', 'search', 'sort', 'sortAscending', 'sortDescending',
            'focus', 'pointer', 'pin', 'expand', 'minimize'
        ]
    },
    {
        id: 'space',
        title: 'Space & objects',
        description: 'Primitives, transforms, and everything that lives in the world.',
        names: [
            'cube', 'sphere', 'cone', 'cylinder', 'capsule', 'plane', 'torus', 'model',
            'layers', 'move', 'rotate', 'scale', 'ruler', 'placeInSpace',
            'world', 'worldWeb', 'rocket', 'satellite', 'sparkles', 'palette'
        ]
    },
    {
        id: 'content',
        title: 'Files & content',
        description: 'Inventory, file kinds, media, and clipboard transfers.',
        names: [
            'file', 'fileCode', 'fileModel', 'filePdf', 'fileZip', 'document',
            'folder', 'folderAdd', 'folderOpen', 'archive', 'database', 'package', 'backpack',
            'image', 'video', 'music', 'camera', 'viewTop', 'book',
            'clipboard', 'clipboardCopy', 'copy', 'paste', 'download', 'upload', 'save'
        ]
    },
    {
        id: 'actions',
        title: 'Actions & editing',
        description: 'Verbs: things a control does when it is clicked.',
        names: [
            'plus', 'minus', 'check', 'checkCircle', 'close',
            'edit', 'rename', 'delete', 'eraser', 'clean',
            'drawLine', 'drawRectangle', 'drawEllipse', 'drawText', 'drawFill', 'eyedropper',
            'refresh', 'reset', 'share', 'send', 'play', 'pause', 'stop',
            'tune', 'settings', 'code', 'terminal', 'keyboard', 'gamepad'
        ]
    },
    {
        id: 'people',
        title: 'People & access',
        description: 'Identity, presence, and who is allowed to do what.',
        names: [
            'profile', 'avatar', 'identityDisc', 'users', 'userAdd', 'userRemove', 'messages',
            'admin', 'permission', 'permissionOwner', 'permissionViewer', 'shieldCheck',
            'key', 'lock', 'lockOpen', 'ban', 'visibility', 'visibilityOff'
        ]
    },
    {
        id: 'system',
        title: 'System & status',
        description: 'Windows, devices, connectivity, and how something is going.',
        names: [
            'window', 'windowMaximize', 'windowRestore', 'browser', 'desktop', 'puzzle',
            'network', 'wifi', 'server', 'plug', 'disconnect',
            'microphone', 'microphoneOff', 'volume', 'volumeOff',
            'activity', 'clock', 'info', 'help', 'warning', 'danger', 'bug'
        ]
    }
].map((group) => Object.freeze({ ...group, names: Object.freeze(group.names) })));

/**
 * The catalog as displayable sections: known names only, each listed once, with
 * anything the groups above miss appended so the reference stays complete.
 */
export function listGridIconGroups(sections = GRID_ICON_GROUPS) {
    const seen = new Set();
    const groups = [];

    for (const group of sections) {
        const names = group.names.filter((name) => {
            if (!Object.hasOwn(GRID_ICON_SOURCES, name) || seen.has(name)) return false;
            seen.add(name);
            return true;
        });
        if (names.length) groups.push({ ...group, names });
    }

    const ungrouped = GRID_ICON_NAMES.filter((name) => !seen.has(name));
    if (ungrouped.length) {
        groups.push({
            id: 'other',
            title: 'Other',
            description: 'Names that have not been sorted into a section yet.',
            names: ungrouped
        });
    }
    return groups;
}
