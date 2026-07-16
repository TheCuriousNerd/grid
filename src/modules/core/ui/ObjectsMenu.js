/**
 * ObjectsMenu - a hierarchy-style window (O key) for the current space.
 *
 * The window combines core world objects, optional colocated users, and
 * extension-defined entities in one searchable list. View preferences are
 * local to the user and survive UI reloads; the search query belongs to each
 * window copy so a desktop and placed-in-world hierarchy can be used for
 * different investigations at the same time.
 */
const OBJECTS_MENU_VIEW_KEY = 'objectsMenuView:v1';

const CORE_OBJECT_TYPES = new Set([
    'core:cube',
    'core:sphere',
    'core:pyramid',
    'core:file',
    'core:directory',
    'core:window'
]);

const TYPE_ICONS = {
    'core:cube': '⬛',
    'core:sphere': '⚪',
    'core:pyramid': '🔺',
    'core:file': '📄',
    'core:directory': '📁',
    'core:window': '🪟',
    'core:avatar': '👤',
    'core:module': '🧩'
};

export const DEFAULT_OBJECTS_MENU_VIEW = Object.freeze({
    includeObjects: true,
    // Retain this persisted key so existing view preferences keep working.
    includePlayers: false,
    includeOtherEntities: true,
    showTags: true,
    sortBy: 'name',
    sortDirection: 'asc'
});

const VALID_SORTS = new Set(['name', 'type', 'size']);
const VALID_DIRECTIONS = new Set(['asc', 'desc']);

function normalizeViewPreferences(value = {}) {
    return {
        includeObjects: typeof value.includeObjects === 'boolean'
            ? value.includeObjects
            : DEFAULT_OBJECTS_MENU_VIEW.includeObjects,
        includePlayers: typeof value.includePlayers === 'boolean'
            ? value.includePlayers
            : DEFAULT_OBJECTS_MENU_VIEW.includePlayers,
        includeOtherEntities: typeof value.includeOtherEntities === 'boolean'
            ? value.includeOtherEntities
            : DEFAULT_OBJECTS_MENU_VIEW.includeOtherEntities,
        showTags: typeof value.showTags === 'boolean'
            ? value.showTags
            : DEFAULT_OBJECTS_MENU_VIEW.showTags,
        sortBy: VALID_SORTS.has(value.sortBy)
            ? value.sortBy
            : DEFAULT_OBJECTS_MENU_VIEW.sortBy,
        sortDirection: VALID_DIRECTIONS.has(value.sortDirection)
            ? value.sortDirection
            : DEFAULT_OBJECTS_MENU_VIEW.sortDirection
    };
}

function compareText(a, b) {
    return String(a || '').localeCompare(String(b || ''), undefined, {
        sensitivity: 'base',
        numeric: true
    });
}

export function getEntityFileSize(entity) {
    if (entity?.type !== 'core:file') return null;
    const size = entity?.data?.size;
    return typeof size === 'number' && Number.isFinite(size) && size >= 0
        ? size
        : null;
}

export function formatFileSize(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;

    const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
    let value = bytes;
    let unit = -1;
    do {
        value /= 1024;
        unit++;
    } while (value >= 1024 && unit < units.length - 1);

    const rounded = value >= 100 ? Math.round(value) : +value.toFixed(1);
    return `${rounded} ${units[unit]}`;
}

function unquote(value) {
    const text = String(value || '').trim();
    return text.startsWith('"') && text.endsWith('"')
        ? text.slice(1, -1)
        : text;
}

export function getEntityLabel(entity) {
    const typeName = String(entity?.type || 'entity').split(':').pop() || 'entity';
    return entity?.data?.name
        || entity?.data?.title
        || typeName.charAt(0).toUpperCase() + typeName.slice(1);
}

export function getEntityTags(entity) {
    const rawTags = [];
    const tags = entity?.data?.tags;
    if (Array.isArray(tags)) rawTags.push(...tags);
    else if (typeof tags === 'string') rawTags.push(...tags.split(','));

    const tag = entity?.data?.tag;
    if (Array.isArray(tag)) rawTags.push(...tag);
    else if (typeof tag === 'string') rawTags.push(...tag.split(','));

    const unique = new Map();
    for (const raw of rawTags) {
        if (typeof raw !== 'string') continue;
        const clean = raw.trim();
        if (!clean) continue;
        const key = clean.toLocaleLowerCase();
        if (!unique.has(key)) unique.set(key, clean);
    }
    return [...unique.values()];
}

export function getEntityCategory(entity) {
    if (entity?.type === 'core:avatar') return 'player';
    if (CORE_OBJECT_TYPES.has(entity?.type)) return 'object';
    return 'other';
}

export function matchesEntityQuery(entity, query, label = getEntityLabel(entity)) {
    const normalized = String(query || '').trim().toLocaleLowerCase();
    if (!normalized) return true;

    // Supports quoted scoped values such as tag:"level design" as well as
    // lightweight game-engine filters: tag:interactive, type:file, #favorite.
    const tokens = normalized.match(/[^\s"]+:"[^"]*"|"[^"]*"|\S+/g) || [];
    const type = String(entity?.type || '').toLocaleLowerCase();
    const shortType = type.split(':').pop() || type;
    const id = String(entity?.id || '').toLocaleLowerCase();
    const owner = String(entity?.data?.owner || '').toLocaleLowerCase();
    const tags = getEntityTags(entity).map((tag) => tag.toLocaleLowerCase());
    const searchable = [label, type, shortType, id, owner, ...tags]
        .join(' ')
        .toLocaleLowerCase();

    return tokens.every((rawToken) => {
        if (rawToken.startsWith('#')) {
            const value = unquote(rawToken.slice(1));
            return value ? tags.some((tag) => tag.includes(value)) : tags.length > 0;
        }

        const separator = rawToken.indexOf(':');
        if (separator > 0) {
            const scope = rawToken.slice(0, separator);
            const value = unquote(rawToken.slice(separator + 1));
            if (scope === 'tag') {
                return value ? tags.some((tag) => tag.includes(value)) : tags.length > 0;
            }
            if (scope === 'type') {
                return value ? type.includes(value) || shortType.includes(value) : !!type;
            }
            if (scope === 'id') return value ? id.includes(value) : !!id;
            if (scope === 'owner') return value ? owner.includes(value) : !!owner;
        }

        const value = unquote(rawToken);
        return !value || searchable.includes(value);
    });
}

export function sortObjectMenuEntities(entities, preferences, labelFor = getEntityLabel) {
    const direction = preferences?.sortDirection === 'desc' ? -1 : 1;
    const sortBy = VALID_SORTS.has(preferences?.sortBy) ? preferences.sortBy : 'name';

    return [...entities].sort((a, b) => {
        const labelA = labelFor(a);
        const labelB = labelFor(b);
        const typeA = String(a?.type || '');
        const typeB = String(b?.type || '');

        if (sortBy === 'size') {
            const sizeA = getEntityFileSize(a);
            const sizeB = getEntityFileSize(b);
            const hasSizeA = sizeA !== null;
            const hasSizeB = sizeB !== null;

            // Unknown sizes and non-file entities stay after sized files in
            // either direction, so descending does not surface unrelated
            // objects above the largest files.
            if (hasSizeA !== hasSizeB) return hasSizeA ? -1 : 1;
            if (hasSizeA && sizeA !== sizeB) return (sizeA - sizeB) * direction;

            let result = compareText(labelA, labelB);
            if (result === 0) result = compareText(typeA, typeB);
            if (result === 0) result = compareText(a?.id, b?.id);
            return result * direction;
        }

        let result = sortBy === 'type'
            ? compareText(typeA, typeB)
            : compareText(labelA, labelB);
        if (result === 0) {
            result = sortBy === 'type'
                ? compareText(labelA, labelB)
                : compareText(typeA, typeB);
        }
        if (result === 0) result = compareText(a?.id, b?.id);
        return result * direction;
    });
}

export class ObjectsMenu {
    constructor(grid, windowManager) {
        this.grid = grid;
        this.windowManager = windowManager;
        this.preferences = { ...DEFAULT_OBJECTS_MENU_VIEW };
        this._refreshTimer = null;
        this._presenceApi = null;
    }

    init() {
        this._injectStyles();

        const storage = this.grid.modules.get('core.storage');
        this.preferences = normalizeViewPreferences(
            storage?.api?.get?.(OBJECTS_MENU_VIEW_KEY, DEFAULT_OBJECTS_MENU_VIEW)
        );

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('KeyO', 'toggleObjectsMenu');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleObjectsMenu', this._toggleHandler);
        }

        this._disposeKind = this.windowManager?.registerKind?.(
            'objects-menu', () => this._buildOptions());

        // Every copy is refreshed from live entity state. Each root keeps its
        // own query, so rebuilding rows never destroys search focus or text.
        this._refreshHandler = () => this._scheduleRefresh();
        this.grid.modules.on('entity:spawned', this._refreshHandler);
        this.grid.modules.on('entity:removed', this._refreshHandler);
        this.grid.modules.on('entity:changed', this._refreshHandler);
        this.grid.modules.on('space:loaded', this._refreshHandler);
        this.grid.modules.on('layer:changed', this._refreshHandler);
        this.grid.modules.on('context:changed', this._refreshHandler);
        this.grid.modules.on('module:loaded', ({ id }) => {
            if (id === 'core.presence') {
                this._bindPresence();
                this._scheduleRefresh();
            }
        });
        this.grid.modules.on('module:before-unload', ({ id }) => {
            if (id === 'core.presence') this._unbindPresence();
        });
        this._bindPresence();
    }

    _injectStyles() {
        if (document.getElementById('objects-menu-styles')) return;
        const style = document.createElement('style');
        style.id = 'objects-menu-styles';
        style.textContent = `
            .objects-menu-root {
                display: flex;
                flex-direction: column;
                gap: 8px;
                height: 100%;
                min-height: 0;
                color: #e7e7ee;
            }
            .objects-menu-toolbar {
                display: flex;
                align-items: center;
                gap: 7px;
                flex: 0 0 auto;
            }
            .objects-menu-search-wrap {
                display: flex;
                align-items: center;
                flex: 1;
                min-width: 0;
                height: 32px;
                border: 1px solid rgba(255,255,255,0.13);
                border-radius: 6px;
                background: rgba(0,0,0,0.24);
                transition: border-color 120ms ease, box-shadow 120ms ease;
            }
            .objects-menu-search-wrap:focus-within {
                border-color: rgba(68,170,255,0.75);
                box-shadow: 0 0 0 2px rgba(68,170,255,0.13);
            }
            .objects-menu-search-icon {
                flex: 0 0 auto;
                width: 14px;
                height: 14px;
                margin-left: 9px;
                color: #858594;
            }
            .objects-menu-search-icon svg { display: block; width: 14px; height: 14px; }
            .objects-menu-search {
                width: 100%;
                min-width: 0;
                height: 100%;
                box-sizing: border-box;
                border: 0;
                outline: 0;
                padding: 0 9px 0 7px;
                background: transparent;
                color: #f3f3f7;
                font: 12px system-ui, sans-serif;
            }
            .objects-menu-search::placeholder { color: #747481; }
            .objects-menu-search::-webkit-search-cancel-button { cursor: pointer; }
            .objects-menu-view-button {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 6px;
                height: 32px;
                box-sizing: border-box;
                padding: 0 9px;
                border: 1px solid rgba(255,255,255,0.13);
                border-radius: 6px;
                background: rgba(255,255,255,0.045);
                color: #b9b9c5;
                cursor: pointer;
                font: 600 11px system-ui, sans-serif;
            }
            .objects-menu-view-button:hover,
            .objects-menu-view-button.active {
                color: #fff;
                border-color: rgba(68,170,255,0.58);
                background: rgba(68,170,255,0.13);
            }
            .objects-menu-view-button svg { width: 14px; height: 14px; }
            .objects-menu-summary {
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 8px;
                min-height: 16px;
                padding: 0 2px;
                color: #858594;
                font: 10px system-ui, sans-serif;
                letter-spacing: 0.02em;
            }
            .objects-menu-summary-count { color: #a9a9b6; }
            .objects-menu-summary-scope {
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                text-align: right;
            }
            .objects-menu-list {
                flex: 1 1 auto;
                min-height: 100px;
                overflow-y: auto;
                margin: 0 -4px;
                padding: 1px 4px 4px;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
            }
            .objects-menu-list::-webkit-scrollbar { width: 8px; }
            .objects-menu-list::-webkit-scrollbar-track { background: transparent; }
            .objects-menu-list::-webkit-scrollbar-thumb {
                background: #4a4a58;
                border-radius: 4px;
                border: 2px solid transparent;
                background-clip: padding-box;
            }
            .objects-menu-list::-webkit-scrollbar-thumb:hover {
                background: #66667a;
                background-clip: padding-box;
            }
            .objects-menu-row {
                display: grid;
                grid-template-columns: 22px minmax(0, 1fr) auto 22px;
                align-items: center;
                gap: 7px;
                min-height: 43px;
                box-sizing: border-box;
                margin-bottom: 2px;
                padding: 5px 5px 5px 7px;
                border: 1px solid transparent;
                border-radius: 6px;
                outline: 0;
            }
            .objects-menu-row:hover,
            .objects-menu-row:focus-visible {
                border-color: rgba(68,170,255,0.2);
                background: rgba(68,170,255,0.1);
            }
            .objects-menu-row:focus-visible {
                box-shadow: inset 2px 0 0 #44aaff;
            }
            .objects-menu-row-icon {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 20px;
                height: 20px;
                border-radius: 5px;
                background: rgba(255,255,255,0.055);
                font-size: 12px;
            }
            .objects-menu-row-main { min-width: 0; }
            .objects-menu-row-name {
                overflow: hidden;
                color: #eeeeF3;
                font-size: 12px;
                line-height: 16px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .objects-menu-row-meta {
                display: flex;
                align-items: center;
                gap: 5px;
                min-width: 0;
                min-height: 15px;
                overflow: hidden;
                color: #747481;
                font-size: 9px;
                line-height: 13px;
                white-space: nowrap;
            }
            .objects-menu-type {
                flex: 0 1 auto;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .objects-menu-file-size {
                flex: 0 0 auto;
                color: #9494a1;
                font-variant-numeric: tabular-nums;
            }
            .objects-menu-player-badge {
                flex: 0 0 auto;
                padding: 0 4px;
                border-radius: 3px;
                background: rgba(99,102,241,0.2);
                color: #aeb0ff;
                font-size: 8px;
                font-weight: 700;
                letter-spacing: 0.05em;
            }
            .objects-menu-tag {
                flex: 0 0 auto;
                max-width: 88px;
                overflow: hidden;
                padding: 0 4px;
                border: 0;
                border-radius: 3px;
                background: rgba(68,170,255,0.12);
                color: #8bcaff;
                cursor: pointer;
                font: 9px/13px system-ui, sans-serif;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .objects-menu-tag:hover { background: rgba(68,170,255,0.24); color: #cce9ff; }
            .objects-menu-position {
                color: #6f6f7b;
                font: 9px/12px ui-monospace, SFMono-Regular, Menlo, monospace;
                text-align: right;
                white-space: nowrap;
            }
            .objects-menu-row-action {
                width: 22px;
                height: 24px;
                padding: 0;
                border: 0;
                border-radius: 4px;
                background: transparent;
                color: #777785;
                cursor: pointer;
                font-size: 16px;
                line-height: 20px;
                opacity: 0.35;
            }
            .objects-menu-row:hover .objects-menu-row-action,
            .objects-menu-row:focus-within .objects-menu-row-action { opacity: 1; }
            .objects-menu-row-action:hover { background: rgba(255,255,255,0.08); color: #fff; }
            .objects-menu-empty {
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                min-height: 130px;
                padding: 20px;
                color: #858594;
                text-align: center;
            }
            .objects-menu-empty-icon { margin-bottom: 8px; font-size: 22px; opacity: 0.65; }
            .objects-menu-empty-title { color: #babac5; font-size: 12px; }
            .objects-menu-empty-detail { margin-top: 4px; font-size: 10px; line-height: 1.45; }
        `;
        document.head.appendChild(style);
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleObjectsMenu', this._toggleHandler);
            this._toggleHandler = null;
        }
        if (this._refreshTimer !== null) {
            clearTimeout(this._refreshTimer);
            this._refreshTimer = null;
        }
        this._unbindPresence();
        this._disposeKind?.();
        this._disposeKind = null;
        this._refreshHandler = null;
        document.getElementById('objects-menu-styles')?.remove();
    }

    toggle() {
        // O toggles the desktop copy only. A placed copy has an entityId and
        // remains in the world until explicitly retracted.
        const desktopWin = [...this.windowManager.windows].find(
            (win) => win.kind === 'objects-menu' && !win.entityId
        );
        if (desktopWin) {
            if (desktopWin.minimized) desktopWin.activate();
            else desktopWin.close();
            return;
        }

        this.windowManager.create({
            ...this._buildOptions(),
            x: window.innerWidth - 430,
            y: 70,
            kind: 'objects-menu',
            params: {}
        });
    }

    _buildOptions() {
        const root = document.createElement('div');
        root.className = 'objects-menu-root';
        root._objectsMenuState = { query: '' };

        const toolbar = document.createElement('div');
        toolbar.className = 'objects-menu-toolbar';

        const searchWrap = document.createElement('div');
        searchWrap.className = 'objects-menu-search-wrap';

        const searchIcon = document.createElement('span');
        searchIcon.className = 'objects-menu-search-icon';
        searchIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>';

        const search = document.createElement('input');
        search.className = 'objects-menu-search';
        search.type = 'search';
        search.placeholder = 'Search name, type, tag…';
        search.setAttribute('aria-label', 'Search objects, users, entity types, ids, or tags');
        search.title = 'Search names, types, ids, owners, and tags. Try tag:favorite, type:file, or #interactive.';
        search.addEventListener('input', () => {
            root._objectsMenuState.query = search.value;
            this._renderRoot(root);
        });
        search.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape' || !search.value) return;
            event.preventDefault();
            event.stopPropagation();
            search.value = '';
            root._objectsMenuState.query = '';
            this._renderRoot(root);
        });
        searchWrap.append(searchIcon, search);

        const viewButton = document.createElement('button');
        viewButton.className = 'objects-menu-view-button';
        viewButton.type = 'button';
        viewButton.title = 'Choose what is listed and how it is sorted';
        viewButton.setAttribute('aria-label', 'Object list view and sort options');
        viewButton.innerHTML =
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
            '<path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h6M14 18h6"/>' +
            '<circle cx="16" cy="6" r="2"/><circle cx="8" cy="12" r="2"/><circle cx="12" cy="18" r="2"/></svg>' +
            '<span>View</span>';
        viewButton.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this._showViewMenu(viewButton);
        });

        toolbar.append(searchWrap, viewButton);

        const summary = document.createElement('div');
        summary.className = 'objects-menu-summary';
        const count = document.createElement('span');
        count.className = 'objects-menu-summary-count';
        const scope = document.createElement('span');
        scope.className = 'objects-menu-summary-scope';
        summary.append(count, scope);

        const list = document.createElement('div');
        list.className = 'objects-menu-list';
        list.setAttribute('role', 'tree');
        list.setAttribute('aria-label', 'Objects and users in the current space');

        root.append(toolbar, summary, list);
        // Form controls, rows, and tag/action buttons own their keystrokes.
        // Do not let O/WASD/Space bubble into InputController while this
        // hierarchy has keyboard focus.
        root.addEventListener('keydown', (event) => event.stopPropagation());
        root.addEventListener('keyup', (event) => event.stopPropagation());
        this._renderRoot(root);

        return {
            title: 'Objects',
            content: root,
            width: 390,
            height: 460,
            minWidth: 320,
            minHeight: 240
        };
    }

    _refreshAll() {
        for (const root of document.querySelectorAll('.objects-menu-root')) {
            this._renderRoot(root);
        }
    }

    // Position changes happen continuously during drags, move mode, gizmo
    // transforms, animation, and remote presence updates. Rebuilding the
    // hierarchy at frame rate would throw away focused controls and open-menu
    // focus, so update only the lightweight XYZ readouts in place.
    update() {
        const roots = [...document.querySelectorAll('.objects-menu-root')];
        if (!roots.length) return;

        const currentById = new Map(
            this._getCurrentEntities().map((entity) => [String(entity.id), entity])
        );
        for (const root of roots) {
            for (const row of root.querySelectorAll('.objects-menu-row')) {
                const entity = currentById.get(String(row.dataset.entityId));
                const position = row.querySelector('.objects-menu-position');
                if (entity && position) this._updatePositionReadout(position, entity);
            }
        }
    }

    _scheduleRefresh() {
        if (this._refreshTimer !== null) return;
        // Entity spawning is async and core.spaces records layer membership
        // after core.ui sees entity:spawned. Waiting one task lets tracking,
        // remote-delta bookkeeping, and avatar visibility settle first.
        this._refreshTimer = setTimeout(() => {
            this._refreshTimer = null;
            this._refreshAll();
        }, 0);
    }

    _bindPresence() {
        const api = this.grid.modules.get('core.presence')?.api;
        if (!api?.on || api === this._presenceApi) return;
        this._unbindPresence();
        this._presenceApi = api;
        this._presenceHandler ||= () => this._scheduleRefresh();
        // Position-only presence broadcasts arrive at 10 Hz per peer. They do
        // not change hierarchy membership, so avoid rebuilding the DOM for
        // them; activity/status changes cover layer colocation transitions.
        for (const event of ['user-enter', 'user-leave', 'status-change']) {
            api.on(event, this._presenceHandler);
        }
    }

    _unbindPresence() {
        if (!this._presenceApi?.off || !this._presenceHandler) {
            this._presenceApi = null;
            return;
        }
        for (const event of ['user-enter', 'user-leave', 'status-change']) {
            try {
                this._presenceApi.off(event, this._presenceHandler);
            } catch (error) {
                // The foreign module may already be partway through unload.
            }
        }
        this._presenceApi = null;
    }

    _savePreferences() {
        this.grid.modules.get('core.storage')?.api?.set?.(
            OBJECTS_MENU_VIEW_KEY,
            this.preferences
        );
    }

    _updatePreferences(patch) {
        this.preferences = normalizeViewPreferences({ ...this.preferences, ...patch });
        this._savePreferences();
        this._refreshAll();
    }

    _isDefaultView() {
        return Object.keys(DEFAULT_OBJECTS_MENU_VIEW).every(
            (key) => this.preferences[key] === DEFAULT_OBJECTS_MENU_VIEW[key]
        );
    }

    _showViewMenu(button) {
        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.showContextMenu) return;

        const counts = { object: 0, player: 0, other: 0 };
        for (const entity of this._getCurrentEntities()) {
            counts[getEntityCategory(entity)]++;
        }

        const checked = (value) => value ? '✓' : '';
        const toggle = (key) => () => this._updatePreferences({ [key]: !this.preferences[key] });
        const rect = button.getBoundingClientRect();
        const items = [
            { header: 'Show in hierarchy' },
            {
                label: `Objects (${counts.object})`,
                icon: checked(this.preferences.includeObjects),
                role: 'menuitemcheckbox',
                checked: this.preferences.includeObjects,
                action: toggle('includeObjects')
            },
            {
                label: `Users (${counts.player})`,
                icon: checked(this.preferences.includePlayers),
                role: 'menuitemcheckbox',
                checked: this.preferences.includePlayers,
                action: toggle('includePlayers')
            },
            {
                label: `Other entities (${counts.other})`,
                icon: checked(this.preferences.includeOtherEntities),
                role: 'menuitemcheckbox',
                checked: this.preferences.includeOtherEntities,
                action: toggle('includeOtherEntities')
            },
            {
                label: 'Show tag chips',
                icon: checked(this.preferences.showTags),
                role: 'menuitemcheckbox',
                checked: this.preferences.showTags,
                action: toggle('showTags')
            },
            { separator: true },
            { header: 'Sort by' },
            {
                label: 'Name',
                icon: checked(this.preferences.sortBy === 'name'),
                role: 'menuitemradio',
                checked: this.preferences.sortBy === 'name',
                action: () => this._updatePreferences({ sortBy: 'name' })
            },
            {
                label: 'Type',
                icon: checked(this.preferences.sortBy === 'type'),
                role: 'menuitemradio',
                checked: this.preferences.sortBy === 'type',
                action: () => this._updatePreferences({ sortBy: 'type' })
            },
            {
                label: 'File size',
                icon: checked(this.preferences.sortBy === 'size'),
                role: 'menuitemradio',
                checked: this.preferences.sortBy === 'size',
                action: () => this._updatePreferences({ sortBy: 'size' })
            },
            { separator: true },
            {
                label: 'Ascending',
                icon: checked(this.preferences.sortDirection === 'asc'),
                role: 'menuitemradio',
                checked: this.preferences.sortDirection === 'asc',
                action: () => this._updatePreferences({ sortDirection: 'asc' })
            },
            {
                label: 'Descending',
                icon: checked(this.preferences.sortDirection === 'desc'),
                role: 'menuitemradio',
                checked: this.preferences.sortDirection === 'desc',
                action: () => this._updatePreferences({ sortDirection: 'desc' })
            }
        ];

        if (!this._isDefaultView()) {
            items.push(
                { separator: true },
                {
                    label: 'Reset view options',
                    icon: '↺',
                    action: () => this._updatePreferences(DEFAULT_OBJECTS_MENU_VIEW)
                }
            );
        }

        ui.api.showContextMenu(rect.right, rect.bottom + 4, items, { source: 'objects-menu' });
    }

    _getCurrentEntities() {
        const entities = this.grid.modules.get('core.entities');
        const all = entities?.api?.getAll?.() || [];
        const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        const hasActiveSet = activeIds instanceof Set;

        const current = all.filter((entity) => {
            // Avatars are transient rather than layer-tracked. Presence owns
            // their visibility and only reveals colocated remote users.
            if (entity.type === 'core:avatar') return entity.mesh?.visible !== false;

            // Expanded-folder children are transient views of a tracked
            // directory. They may still be useful in the hierarchy while
            // visible, even though they are deliberately not persisted alone.
            if (entity.data?.transient) return entity.mesh?.visible !== false;

            if (hasActiveSet) return activeIds.has(entity.id);
            return entity.mesh?.visible !== false;
        });

        // Presence deliberately spawns avatars only for remote users because
        // the local user occupies the camera. Add a list-only entry so the
        // Users view represents everyone in the current space, including us.
        const localUser = this._getLocalUserEntry();
        const alreadyListed = localUser && current.some((entity) => {
            if (entity.type !== 'core:avatar') return false;
            if (localUser.data.publicKey) {
                return entity.data?.publicKey === localUser.data.publicKey;
            }
            return !!localUser.data.userId && entity.data?.userId === localUser.data.userId;
        });
        if (localUser && !alreadyListed) {
            current.push(localUser);
        }

        return current;
    }

    _getLocalUserEntry() {
        const user = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        if (!user) return null;

        const presence = this.grid.modules.get('core.presence')?.api?.getLocalPresence?.();
        const identity = user.publicKey || user.id || 'local';
        return {
            id: `objects-menu-local-user-${identity}`,
            type: 'core:avatar',
            data: {
                name: user.name || presence?.name || 'You',
                userId: user.id || presence?.userId || null,
                publicKey: user.publicKey || presence?.publicKey || null,
                owner: user.publicKey || presence?.publicKey || null,
                color: presence?.color || user.color || null,
                localUser: true,
                // Not a real entity — no actions menu can target it. The
                // third-person self avatar is localUser but NOT listOnly.
                listOnly: true
            },
            position: presence?.position || { x: 0, y: 0, z: 0 },
            mesh: { visible: true }
        };
    }

    _categoryEnabled(category) {
        if (category === 'player') return this.preferences.includePlayers;
        if (category === 'other') return this.preferences.includeOtherEntities;
        return this.preferences.includeObjects;
    }

    _renderRoot(root) {
        if (!root) return;
        const list = root.querySelector('.objects-menu-list');
        const count = root.querySelector('.objects-menu-summary-count');
        const scope = root.querySelector('.objects-menu-summary-scope');
        const viewButton = root.querySelector('.objects-menu-view-button');
        if (!list || !count || !scope) return;

        const activeFocus = this._captureListFocus(list, document.activeElement);
        const contextMenu = this.grid.modules.get('core.ui')?.contextMenu;
        const returnFocus = this._captureListFocus(list, contextMenu?.returnFocus);
        list.innerHTML = '';
        const query = root._objectsMenuState?.query || '';
        const current = this._getCurrentEntities();
        const filtered = sortObjectMenuEntities(
            current.filter((entity) =>
                this._categoryEnabled(getEntityCategory(entity))
                && matchesEntityQuery(entity, query)
            ),
            this.preferences
        );

        count.textContent = `${filtered.length} of ${current.length}`;
        const visibleKinds = [];
        if (this.preferences.includeObjects) visibleKinds.push('objects');
        if (this.preferences.includePlayers) visibleKinds.push('users');
        if (this.preferences.includeOtherEntities) visibleKinds.push('other');
        const sortLabel = this.preferences.sortBy === 'size' ? 'file size' : this.preferences.sortBy;
        scope.textContent = `${visibleKinds.join(' + ') || 'nothing'} · ${sortLabel} ${this.preferences.sortDirection === 'asc' ? '↑' : '↓'}`;
        scope.title = scope.textContent;
        viewButton?.classList.toggle('active', !this._isDefaultView());

        if (filtered.length === 0) {
            this._renderEmptyState(list, current.length === 0, !!query);
            return;
        }

        for (const entity of filtered) {
            list.appendChild(this._buildEntityRow(entity, root));
        }
        this._restoreListFocus(list, activeFocus, true);
        if (contextMenu && returnFocus) {
            contextMenu.returnFocus = this._restoreListFocus(list, returnFocus, false);
        }
    }

    _captureListFocus(list, element) {
        if (!element || !list.contains(element)) return null;
        const row = element.closest?.('.objects-menu-row');
        if (!row?.dataset?.entityId) return null;
        if (element.classList?.contains('objects-menu-row-action')) {
            return { entityId: row.dataset.entityId, control: 'action' };
        }
        if (element.classList?.contains('objects-menu-tag')) {
            return { entityId: row.dataset.entityId, control: 'tag', tag: element.textContent };
        }
        return { entityId: row.dataset.entityId, control: 'row' };
    }

    _restoreListFocus(list, descriptor, focus) {
        if (!descriptor) return null;
        const row = [...list.querySelectorAll('.objects-menu-row')]
            .find((candidate) => candidate.dataset.entityId === descriptor.entityId);
        if (!row) return null;

        let target = row;
        if (descriptor.control === 'action') {
            target = row.querySelector('.objects-menu-row-action');
        } else if (descriptor.control === 'tag') {
            target = [...row.querySelectorAll('.objects-menu-tag')]
                .find((chip) => chip.textContent === descriptor.tag);
        }
        if (focus) target?.focus?.();
        return target || null;
    }

    _renderEmptyState(list, spaceIsEmpty, hasQuery) {
        const empty = document.createElement('div');
        empty.className = 'objects-menu-empty';

        const icon = document.createElement('div');
        icon.className = 'objects-menu-empty-icon';
        icon.textContent = spaceIsEmpty ? '◇' : '⌕';

        const title = document.createElement('div');
        title.className = 'objects-menu-empty-title';
        title.textContent = spaceIsEmpty ? 'No entities in this space' : 'No matching entities';

        const detail = document.createElement('div');
        detail.className = 'objects-menu-empty-detail';
        detail.textContent = spaceIsEmpty
            ? 'Placed objects and nearby users will appear here.'
            : hasQuery
                ? 'Try another name, type, id, or tag.'
                : 'Turn on another category from View.';

        empty.append(icon, title, detail);
        list.appendChild(empty);
    }

    _buildEntityRow(entity, root) {
        const row = document.createElement('div');
        row.className = 'objects-menu-row';
        row.dataset.entityId = entity.id;
        row.tabIndex = 0;
        row.setAttribute('role', 'treeitem');
        row.setAttribute('aria-label', `${getEntityLabel(entity)}, ${entity.type}`);
        row.title = 'Right-click or use the menu button for actions';

        const icon = document.createElement('span');
        icon.className = 'objects-menu-row-icon';
        icon.textContent = TYPE_ICONS[entity.type] || '📦';

        const main = document.createElement('div');
        main.className = 'objects-menu-row-main';

        const name = document.createElement('div');
        name.className = 'objects-menu-row-name';
        name.textContent = getEntityLabel(entity);
        name.title = name.textContent;

        const meta = document.createElement('div');
        meta.className = 'objects-menu-row-meta';
        if (entity.type === 'core:avatar') {
            const playerBadge = document.createElement('span');
            playerBadge.className = 'objects-menu-player-badge';
            playerBadge.textContent = 'USER';
            meta.appendChild(playerBadge);
            if (entity.data?.localUser) {
                const localBadge = document.createElement('span');
                localBadge.className = 'objects-menu-player-badge';
                localBadge.textContent = 'YOU';
                meta.appendChild(localBadge);
            }
        }

        const type = document.createElement('span');
        type.className = 'objects-menu-type';
        type.textContent = entity.type.split(':').pop() || entity.type;
        type.title = entity.type;
        meta.appendChild(type);

        const fileSize = getEntityFileSize(entity);
        if (fileSize !== null) {
            const size = document.createElement('span');
            size.className = 'objects-menu-file-size';
            size.textContent = formatFileSize(fileSize);
            size.title = `${fileSize.toLocaleString()} bytes`;
            meta.appendChild(size);
        }

        if (this.preferences.showTags) {
            for (const tag of getEntityTags(entity).slice(0, 3)) {
                const chip = document.createElement('button');
                chip.className = 'objects-menu-tag';
                chip.type = 'button';
                chip.textContent = tag;
                chip.title = `Filter this hierarchy by tag: ${tag}`;
                chip.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const search = root.querySelector('.objects-menu-search');
                    const query = `tag:"${tag}"`;
                    root._objectsMenuState.query = query;
                    if (search) {
                        search.value = query;
                        search.focus();
                    }
                    this._renderRoot(root);
                });
                meta.appendChild(chip);
            }
        }

        main.append(name, meta);

        const pos = document.createElement('span');
        pos.className = 'objects-menu-position';
        this._updatePositionReadout(pos, entity);

        const syntheticLocalUser = !!entity.data?.listOnly && !!entity.data?.localUser;
        const actionable = !entity.data?.listOnly || syntheticLocalUser;
        const action = actionable
            ? document.createElement('button')
            : document.createElement('span');
        action.className = 'objects-menu-row-action';
        if (actionable) {
            action.type = 'button';
            action.textContent = '⋮';
            action.title = `Actions for ${getEntityLabel(entity)}`;
            action.setAttribute('aria-label', action.title);
            action.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const rect = action.getBoundingClientRect();
                this._openEntityMenu(entity, rect.right, rect.bottom + 2);
            });

            row.addEventListener('contextmenu', (event) => {
                event.preventDefault();
                event.stopPropagation();
                this._openEntityMenu(entity, event.clientX, event.clientY);
            });
            row.addEventListener('keydown', (event) => {
                if (event.target !== row) return;
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                event.stopPropagation();
                const rect = row.getBoundingClientRect();
                this._openEntityMenu(entity, rect.right, rect.top + 8);
            });
        } else {
            row.title = 'This is you';
        }

        row.append(icon, main, pos, action);
        return row;
    }

    _updatePositionReadout(element, entity) {
        const values = ['x', 'y', 'z'].map((axis) => {
            const value = Number(entity.position?.[axis]);
            return (Number.isFinite(value) ? value : 0).toFixed(1);
        });
        const text = values.join('  ');
        if (element.textContent !== text) element.textContent = text;
        const title = `Position: ${values.join(', ')}`;
        if (element.title !== title) element.title = title;
    }

    _openEntityMenu(entity, screenX, screenY) {
        if (entity.data?.listOnly && entity.data?.localUser) {
            this._openLocalUserMenu(entity, screenX, screenY);
            return;
        }
        this.grid.modules.emit('entity:rightclicked', {
            entityId: entity.id,
            screenX,
            screenY,
            source: 'objects-menu'
        });
    }

    _openLocalUserMenu(entity, screenX, screenY) {
        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.showContextMenu) return;

        const userKey = entity.data?.publicKey || entity.data?.userId || entity.data?.owner || null;
        const openProfile = (tab) => {
            const liveUi = this.grid.modules.get('core.ui')?.api;
            liveUi?.showUserProfile?.(userKey, tab);
        };
        ui.api.showContextMenu(screenX, screenY, [
            { header: `${getEntityLabel(entity)} (you)` },
            { separator: true },
            {
                label: 'View Profile',
                icon: '👤',
                action: () => openProfile()
            },
            {
                label: 'Customize Avatar',
                icon: '🎨',
                action: () => openProfile('avatar')
            }
        ], {
            publicKey: userKey,
            localUser: true,
            source: 'objects-menu'
        });
    }
}
