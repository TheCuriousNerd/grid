// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { ESSENTIAL_MODULES } from '../../../core/ModuleManager.js';
import { fetchModuleText } from '../../../core/ModuleLoader.js';
import { scanModuleSource, summarizeScanFindings } from '../../../core/ModuleScanner.js';
import { GRID_DISPLAY_VERSION, GRID_PRODUCT_NAME, GRID_VERSION } from '../../../core/appInfo.js';
import { setGridIcon } from '../ui/icons/GridIcon.js';
import { enableTabStripWheelScroll } from '../ui/TabStripScroll.js';

const CONSOLE_WINDOW_KIND = 'developer-console';
const CONSOLE_STYLE_ID = 'developer-console-styles';
const DEFAULT_TAB_TITLE_PATTERN = /^Console\s+([1-9]\d*)$/;
const MOD_USAGE = 'mod list | install <url> | uninstall <id> | load <url> | unload <id> | reload <id> | enable <id> | disable <id> | scan <id> | order | sort | safemode';

const LEVELS = Object.freeze({
    log: { label: 'Logs', badge: 'LOG', color: '#d7dce5' },
    info: { label: 'Info', badge: 'INFO', color: '#67d8ef' },
    debug: { label: 'Debug', badge: 'DEBUG', color: '#b6a2ff' },
    warn: { label: 'Warnings', badge: 'WARN', color: '#ffbd66' },
    error: { label: 'Errors', badge: 'ERROR', color: '#ff7272' },
    command: { label: 'Command output', badge: 'CMD', color: '#91a0b5' }
});

// Levels describe severity; the command filter describes provenance. An entry
// produced by a command is pinned by the command filter *in addition to* its
// own level, so a transcript stays readable with every level switched off and
// a failing command still surfaces for anyone watching Errors only.
const LEVEL_FILTERS = Object.freeze(['log', 'info', 'debug', 'warn', 'error']);
const COMMAND_FILTER = 'command';
const FILTER_LEVELS = Object.freeze([...LEVEL_FILTERS, COMMAND_FILTER]);

export function formatDuration(milliseconds) {
    const numeric = Number(milliseconds);
    const totalSeconds = Number.isFinite(numeric)
        ? Math.max(0, Math.floor(numeric / 1000))
        : 0;
    const units = [
        ['d', 86400],
        ['h', 3600],
        ['m', 60],
        ['s', 1]
    ];
    let remaining = totalSeconds;
    const parts = [];
    for (const [suffix, size] of units) {
        const value = Math.floor(remaining / size);
        remaining %= size;
        if (value || (suffix === 's' && !parts.length)) parts.push(`${value}${suffix}`);
    }
    return parts.join(' ');
}

export function formatBytes(bytes) {
    if (bytes == null) return 'unavailable';
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return 'unavailable';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let scaled = value;
    let unit = 0;
    while (scaled >= 1024 && unit < units.length - 1) {
        scaled /= 1024;
        unit++;
    }
    const digits = unit === 0 || scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    return `${scaled.toFixed(digits)} ${units[unit]}`;
}

function safeRead(callback, fallback = null) {
    try {
        const value = callback();
        return value == null ? fallback : value;
    } catch {
        return fallback;
    }
}

export function collectRuntimeDiagnostics(grid, target = globalThis) {
    const performanceRef = target?.performance;
    const performanceNow = safeRead(() => performanceRef?.now?.());
    const uptimeMs = Number.isFinite(performanceNow)
        ? Math.max(0, performanceNow)
        : 0;
    const startedAt = Number.isFinite(performanceRef?.timeOrigin)
        ? performanceRef.timeOrigin
        : Date.now() - uptimeMs;
    const modules = safeRead(() => grid?.modules?.list?.(), []);
    const moduleStates = new Map();
    for (const entry of Array.isArray(modules) ? modules : []) {
        const state = String(entry?.state || 'unknown');
        moduleStates.set(state, (moduleStates.get(state) || 0) + 1);
    }

    const spaces = safeRead(() => grid?.modules?.get?.('core.spaces')?.api);
    const context = safeRead(() => spaces?.getContext?.(), { type: 'unavailable' });
    const activeLayer = safeRead(() => spaces?.getActiveLayer?.());
    const activeEntityIds = safeRead(() => spaces?.getActiveEntityIds?.());
    const entities = safeRead(() => grid?.modules?.get?.('core.entities')?.api?.getAll?.());

    const network = safeRead(() => grid?.modules?.get?.('core.network')?.api);
    const connection = safeRead(() => network?.getConnectionStatus?.(), 'unavailable');
    const peers = safeRead(() => network?.getPeers?.());
    const metrics = safeRead(() => network?.getMetrics?.(), {});

    return {
        product: GRID_PRODUCT_NAME,
        version: GRID_VERSION,
        runtime: target?.gridDesktop || target?.window?.gridDesktop ? 'Electron' : 'Browser',
        mode: target?.gridStandalone === true || target?.window?.gridStandalone === true
            ? 'standalone'
            : 'server-backed',
        uptimeMs,
        startedAt,
        moduleStates,
        space: {
            type: String(context?.type || 'unavailable'),
            activeLayer,
            activeEntities: activeEntityIds instanceof Set ? activeEntityIds.size : null,
            loadedEntities: Array.isArray(entities) ? entities.length : null
        },
        network: {
            connection,
            peers: Array.isArray(peers) ? peers.length : null,
            health: metrics?.health || 'unknown'
        }
    };
}

export function collectMemoryDiagnostics(target = globalThis) {
    const memory = target?.performance?.memory;
    const deviceMemory = Number(target?.navigator?.deviceMemory);
    return {
        supported: !!memory && [memory.usedJSHeapSize, memory.totalJSHeapSize,
            memory.jsHeapSizeLimit].some(Number.isFinite),
        used: Number.isFinite(memory?.usedJSHeapSize) ? memory.usedJSHeapSize : null,
        allocated: Number.isFinite(memory?.totalJSHeapSize) ? memory.totalJSHeapSize : null,
        limit: Number.isFinite(memory?.jsHeapSizeLimit) ? memory.jsHeapSizeLimit : null,
        deviceMemoryGiB: Number.isFinite(deviceMemory) && deviceMemory > 0 ? deviceMemory : null
    };
}

export function collectPerformanceDiagnostics(grid) {
    return {
        render: safeRead(() => grid?.modules?.get?.('core.scene')?.api
            ?.getPerformanceStatus?.()),
        physics: safeRead(() => grid?.modules?.get?.('core.physics')?.api?.getStats?.()),
        components: safeRead(() => grid?.modules?.get?.('core.components')?.api
            ?.getComponentProfilerSnapshot?.()),
        navigation: safeRead(() => grid?.modules?.get?.('core.navigation')?.api
            ?.getDiagnostics?.()),
        audio: safeRead(() => grid?.modules?.get?.('core.audio')?.api
            ?.getMixerDiagnostics?.())
    };
}

function metric(value, digits = 0, fallback = '--') {
    const number = Number(value);
    return Number.isFinite(number) ? number.toFixed(digits) : fallback;
}

function countBy(items, predicate) {
    return Array.isArray(items) ? items.filter(predicate).length : 0;
}

export class ConsoleManager {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get ui() { return this.grid.modules.get('core.ui'); }
    get visible() { return !!this._findWindow(); }

    constructor(grid) {
        this.grid = grid;
        this.commands = new Map();
        this.aliases = new Map();
        this.entries = [];
        this.tabs = [];
        this.activeTabId = null;
        this.nextEntryId = 1;
        this.nextTabId = 1;
        this.maxLines = 500;
        // Depth, not a flag: a command may run another command.
        this._commandDepth = 0;

        this.views = new Set();
        this._registeredWindowManager = null;
        this._disposeWindowKind = null;
        this._reopenDesktopAfterUiLoad = false;

        this._buildWindowOptions = this._buildWindowOptions.bind(this);
        this.interceptConsole = this.interceptConsole.bind(this);
    }

    init(previousState = null) {
        this._restoreState(previousState);
        this._injectStyles();

        // Hot reload: commands other modules contributed survive the swap.
        // Restore them before defaults so a newly introduced built-in alias
        // cannot displace an older extension's canonical command name.
        this._restoreForeignCommands(previousState?.commands);
        this._registerDefaultCommands();

        // core.console boots before core.ui so startup logs can be captured.
        // Attach the managed window kind once UI arrives, and repeat this
        // after a UI hot reload because its WindowManager is replaced.
        this.grid.modules.on('module:before-unload', ({ id }) => {
            if (id !== 'core.ui') return;
            const desktopWindow = this._findWindow({ desktopOnly: true });
            this._reopenDesktopAfterUiLoad ||= !!desktopWindow;
            this._registeredWindowManager = null;
            this._disposeWindowKind = null;
            this.views.clear();
        });
        this.grid.modules.on('module:loaded', ({ id }) => {
            if (id !== 'core.ui') return;
            this._registerWindowKind();
            if (this._reopenDesktopAfterUiLoad) {
                this._reopenDesktopAfterUiLoad = false;
                this.show();
            }
        });

        this._registerWindowKind();
        this.interceptConsole();

        console.log('Debug Console initialized. Press ` (Backquote) to toggle.');

        if (previousState?.desktopOpen) {
            this.show();
        }
    }

    setupInput() {
        if (this._toggleHandler) return;
        if (!this.grid || !this.grid.modules) {
            console.error('ConsoleManager: Critical - Grid or Modules not found!');
            return;
        }

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('Backquote', 'toggleConsole');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleConsole', this._toggleHandler);
            console.log('Console keybound to `');
        } else {
            console.warn('ConsoleManager: core.input not found during setupInput');
            console.log('Available modules:', Array.from(this.grid.modules.modules.keys()));
        }
    }

    captureState() {
        this._saveActiveDraft();
        return {
            commands: new Map([...this.commands].map(([name, command]) => [name, {
                ...command,
                aliases: [...(command.aliases || [])],
                examples: [...(command.examples || [])]
            }])),
            entries: this.entries.map((entry) => ({ ...entry })),
            tabs: this.tabs.map((tab) => ({
                ...tab,
                filters: [...tab.filters],
                history: [...tab.history]
            })),
            activeTabId: this.activeTabId,
            nextEntryId: this.nextEntryId,
            nextTabId: this.nextTabId,
            // 'mod reload core.console' captures state mid-command. The
            // replacement inherits the depth so the rest of that command's
            // output is still attributed to it; the frames holding the depth
            // live on this instance and release it forward from executeCommand.
            commandDepth: this._commandDepth,
            desktopOpen: !!this._findWindow({ desktopOnly: true })
        };
    }

    dispose() {
        this._disposed = true;
        this.restoreConsole();

        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleConsole', this._toggleHandler);
            this._toggleHandler = null;
        }

        this._disposeWindowKind?.();
        this._disposeWindowKind = null;
        this._registeredWindowManager = null;
        this.views.clear();
        document.getElementById(CONSOLE_STYLE_ID)?.remove();
        this.commands.clear();
        this.aliases.clear();
    }

    _restoreState(previousState) {
        const restoredEntries = Array.isArray(previousState?.entries)
            ? previousState.entries
            : [];
        this.entries = restoredEntries
            .filter((entry) => entry && typeof entry.message === 'string')
            .map((entry) => ({
                id: Number.isFinite(entry.id) ? entry.id : this.nextEntryId++,
                level: LEVELS[entry.level] ? entry.level : 'log',
                message: entry.message,
                color: entry.color || null,
                source: entry.source === 'command' ? 'command' : null,
                timestamp: Number.isFinite(entry.timestamp) ? entry.timestamp : Date.now()
            }));

        // Clamped: a corrupted carry-over must not pin every later log as
        // command output, and the depth is released by the disposed instance.
        const carriedDepth = Number.isFinite(previousState?.commandDepth)
            ? previousState.commandDepth
            : 0;
        this._commandDepth = Math.min(Math.max(0, Math.trunc(carriedDepth)), 8);

        const highestEntryId = this.entries.reduce((max, entry) => Math.max(max, entry.id), 0);
        this.nextEntryId = Math.max(previousState?.nextEntryId || 1, highestEntryId + 1);
        this.nextTabId = Math.max(1, previousState?.nextTabId || 1);

        const restoredTabs = Array.isArray(previousState?.tabs) ? previousState.tabs : [];
        this.tabs = restoredTabs.map((tab) => this._sanitizeTab(tab));
        if (!this.tabs.length) this.tabs.push(this._createTab());

        this.activeTabId = this.tabs.some((tab) => tab.id === previousState?.activeTabId)
            ? previousState.activeTabId
            : this.tabs[0].id;
        this._trimEntries();
    }

    _sanitizeTab(tab) {
        const id = typeof tab?.id === 'string' && tab.id ? tab.id : `console-${this.nextTabId++}`;
        const numericId = Number(id.match(/(\d+)$/)?.[1]);
        if (Number.isFinite(numericId)) this.nextTabId = Math.max(this.nextTabId, numericId + 1);

        const filters = new Set(
            Array.isArray(tab?.filters)
                ? tab.filters.filter((level) => LEVELS[level])
                : FILTER_LEVELS
        );
        const history = Array.isArray(tab?.history)
            ? tab.history.filter((item) => typeof item === 'string')
            : [];

        return {
            id,
            title: typeof tab?.title === 'string' && tab.title ? tab.title : `Console ${numericId || 1}`,
            filters,
            history,
            historyIndex: Math.min(
                Math.max(0, Number.isFinite(tab?.historyIndex) ? tab.historyIndex : history.length),
                history.length
            ),
            draft: typeof tab?.draft === 'string' ? tab.draft : '',
            searchQuery: typeof tab?.searchQuery === 'string' ? tab.searchQuery : '',
            clearedThrough: Number.isFinite(tab?.clearedThrough) ? tab.clearedThrough : 0
        };
    }

    _createTab() {
        const idNumber = this.nextTabId++;
        const titleNumber = this._nextAvailableTabNumber();
        return {
            id: `console-${idNumber}`,
            title: `Console ${titleNumber}`,
            filters: new Set(FILTER_LEVELS),
            history: [],
            historyIndex: 0,
            draft: '',
            searchQuery: '',
            clearedThrough: 0
        };
    }

    _nextAvailableTabNumber() {
        let highest = 0;
        for (const tab of this.tabs) {
            const number = Number(tab.title?.match(DEFAULT_TAB_TITLE_PATTERN)?.[1]);
            if (Number.isFinite(number)) highest = Math.max(highest, number);
        }
        return highest + 1;
    }

    _registerWindowKind() {
        const ui = this.ui;
        const windowManager = ui?.windowManager;
        if (!windowManager || !ui?.api?.registerWindowKind) return false;
        if (this._registeredWindowManager === windowManager && this._disposeWindowKind) return true;

        this._disposeWindowKind?.();
        this._registeredWindowManager = windowManager;
        this._disposeWindowKind = ui.api.registerWindowKind(
            CONSOLE_WINDOW_KIND,
            this._buildWindowOptions
        );
        return true;
    }

    _buildWindowOptions(params = {}, context = null) {
        // A placed developer console is personal. Other clients keep the
        // ordinary placeholder entity instead of adopting an executable UI.
        // The anchor's owner is authoritative; params are peer-controlled
        // persistence data and are not sufficient for this check.
        const myKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        if (context?.adopting) {
            if (!myKey || context.entity?.data?.owner !== myKey) return null;
            // A user can only have one live developer-console view. This also
            // prevents stale or malicious duplicate anchors from multiplying
            // the per-log rendering work.
            const existing = this._findWindow();
            if (existing && existing.entityId !== context.entity?.id) return null;
        }
        if (params.owner && params.owner !== myKey) return null;

        const root = this._buildContent();
        return {
            title: 'Developer Console',
            contentPadding: false,
            content: root,
            width: 720,
            height: 420,
            minWidth: 420,
            minHeight: 240
        };
    }

    _buildContent() {
        const root = document.createElement('div');
        root.className = 'dev-console-root';

        const top = document.createElement('div');
        top.className = 'dev-console-top';

        const tabstrip = document.createElement('div');
        tabstrip.className = 'dev-console-tabs';
        tabstrip.setAttribute('role', 'tablist');
        tabstrip.setAttribute('aria-label', 'Console tabs');
        enableTabStripWheelScroll(tabstrip);

        const search = document.createElement('input');
        search.className = 'dev-console-search';
        search.type = 'search';
        search.placeholder = 'Search output…';
        search.autocomplete = 'off';
        search.spellcheck = false;
        search.setAttribute('aria-label', 'Search console output');
        search.addEventListener('input', () => {
            const tab = this._activeTab();
            if (!tab) return;
            tab.searchQuery = search.value;
            this._pruneViews();
            for (const view of this.views) {
                if (view !== root) view._els.search.value = tab.searchQuery;
                this._renderOutput(view);
            }
        });

        const filterWrap = document.createElement('div');
        filterWrap.className = 'dev-console-filter-wrap';

        const filterButton = document.createElement('button');
        filterButton.className = 'dev-console-filter-button';
        filterButton.type = 'button';
        filterButton.setAttribute('aria-haspopup', 'true');
        filterButton.setAttribute('aria-expanded', 'false');

        const filterMenu = document.createElement('div');
        filterMenu.className = 'dev-console-filter-menu';
        filterMenu.hidden = true;

        filterButton.addEventListener('click', (event) => {
            event.stopPropagation();
            const open = filterMenu.hidden;
            filterMenu.hidden = !open;
            filterButton.setAttribute('aria-expanded', String(open));
        });

        root.addEventListener('pointerdown', (event) => {
            if (!filterWrap.contains(event.target)) this._closeFilterMenu(root);
            if (!root._tabMenu?.contains(event.target)) this._closeTabMenu(root);
        });
        root.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                this._closeFilterMenu(root);
                this._closeTabMenu(root);
            }
        });

        filterWrap.append(filterButton, filterMenu);
        top.append(tabstrip, search, filterWrap);

        const output = document.createElement('div');
        output.className = 'dev-console-output';
        output.setAttribute('role', 'log');
        output.setAttribute('aria-live', 'polite');

        const inputRow = document.createElement('div');
        inputRow.className = 'dev-console-input-row';

        const prompt = document.createElement('span');
        prompt.className = 'dev-console-prompt';
        prompt.textContent = '›';

        const input = document.createElement('input');
        input.className = 'dev-console-input';
        input.type = 'text';
        input.autocomplete = 'off';
        input.autocapitalize = 'off';
        input.spellcheck = false;
        input.setAttribute('aria-label', 'Console command');
        input.placeholder = 'Enter a command…';
        input.addEventListener('input', () => {
            const tab = this._activeTab();
            if (tab) tab.draft = input.value;
        });
        input.addEventListener('keydown', (event) => this._handleInput(event, root));

        inputRow.append(prompt, input);
        root.append(top, output, inputRow);
        root._els = { tabstrip, search, filterButton, filterMenu, output, input };

        this.views.add(root);
        this._renderRoot(root, { scrollToBottom: true });
        return root;
    }

    _injectStyles() {
        if (document.getElementById(CONSOLE_STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = CONSOLE_STYLE_ID;
        style.textContent = `
            .dev-console-root {
                display:flex; flex-direction:column; position:relative;
                height:100%; min-height:0; margin:0;
                background:rgba(8,10,15,0.82); color:#d7dce5;
                font:12px ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;
            }
            .dev-console-top {
                display:flex; align-items:stretch; flex:0 0 auto; min-height:37px;
                border-bottom:1px solid rgba(255,255,255,0.11);
                background:rgba(255,255,255,0.025);
            }
            .dev-console-tabs {
                display:flex; align-items:flex-end; gap:3px; min-width:0; flex:1;
                padding:5px 6px 0; overflow-x:auto; scrollbar-width:thin;
                scrollbar-color:#4b5563 transparent;
            }
            .dev-console-tabs::-webkit-scrollbar { height:4px; }
            .dev-console-tabs::-webkit-scrollbar-thumb { background:#4b5563; border-radius:4px; }
            .dev-console-tab {
                display:flex; align-items:center; gap:7px; flex:0 0 auto; max-width:180px;
                min-height:27px; padding:0 5px 0 0; border:1px solid transparent;
                border-bottom:0; border-radius:6px 6px 0 0; background:transparent;
                color:#8e99aa; cursor:pointer; user-select:none;
            }
            .dev-console-tab:hover { background:rgba(255,255,255,0.06); color:#d9e0eb; }
            .dev-console-tab.active {
                background:rgba(42,47,60,0.95); border-color:rgba(255,255,255,0.12);
                color:#fff;
            }
            .dev-console-tab-button {
                display:flex; align-items:center; min-width:0; min-height:25px; padding:0 0 0 11px;
                border:0; outline:0; background:transparent; color:inherit; font:inherit; cursor:pointer;
            }
            .dev-console-tab-button[hidden] { display:none; }
            .dev-console-tab-button:focus-visible { text-decoration:underline; text-underline-offset:3px; }
            .dev-console-tab-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
            .dev-console-tab-rename {
                width:116px; min-width:60px; height:21px; margin-left:5px; padding:0 5px;
                border:1px solid #818cf8; border-radius:3px; outline:0;
                background:rgba(4,6,11,0.9); color:#fff; font:inherit; cursor:text;
            }
            .dev-console-tab-close {
                display:grid; place-items:center; width:17px; height:17px; padding:0;
                border:0; border-radius:4px; background:transparent; color:#727d8f;
                font:15px/1 system-ui,sans-serif; cursor:pointer;
            }
            .dev-console-tab-close:hover { background:rgba(255,255,255,0.12); color:#fff; }
            .dev-console-tab-add {
                flex:0 0 auto; width:27px; height:27px; margin-bottom:1px; border:0;
                border-radius:5px; background:transparent; color:#8e99aa;
                font:18px/1 system-ui,sans-serif; cursor:pointer;
            }
            .dev-console-tab-add:hover { background:rgba(255,255,255,0.08); color:#fff; }
            .dev-console-search {
                flex:0 1 180px; min-width:90px; height:27px; margin:5px 0; padding:0 8px;
                border:1px solid rgba(255,255,255,0.14); border-radius:5px; outline:0;
                background:rgba(255,255,255,0.04); color:#e7ebf2; font:11px system-ui,sans-serif;
            }
            .dev-console-search:focus {
                border-color:rgba(129,140,248,0.65); background:rgba(99,102,241,0.11);
            }
            .dev-console-search::placeholder { color:#727d8f; }
            .dev-console-search::-webkit-search-cancel-button { cursor:pointer; }
            .dev-console-filter-wrap { position:relative; display:flex; align-items:center; padding:5px 7px; }
            .dev-console-filter-button {
                min-width:78px; height:27px; padding:0 9px; border:1px solid rgba(255,255,255,0.14);
                border-radius:5px; background:rgba(255,255,255,0.04); color:#aeb8c7;
                font:11px system-ui,sans-serif; cursor:pointer;
            }
            .dev-console-filter-button:hover,
            .dev-console-filter-button[aria-expanded="true"] {
                background:rgba(99,102,241,0.2); border-color:rgba(129,140,248,0.45); color:#fff;
            }
            .dev-console-filter-menu {
                position:absolute; top:35px; right:7px; z-index:5; width:190px; padding:7px;
                border:1px solid rgba(255,255,255,0.16); border-radius:7px;
                background:rgba(24,27,36,0.99); box-shadow:0 10px 30px rgba(0,0,0,0.45);
                font:12px system-ui,sans-serif;
            }
            .dev-console-filter-menu[hidden] { display:none; }
            .dev-console-filter-heading {
                display:flex; align-items:center; justify-content:space-between; gap:8px;
                padding:2px 4px 7px; color:#8e99aa; font-size:10px; font-weight:700;
                letter-spacing:.08em; text-transform:uppercase;
            }
            .dev-console-filter-heading-split {
                margin-top:6px; padding-top:8px;
                border-top:1px solid rgba(255,255,255,0.11);
            }
            .dev-console-filter-hint {
                padding:2px 7px 3px; color:#727d8f; font-size:10px; line-height:1.45;
            }
            .dev-console-filter-actions { display:flex; gap:4px; }
            .dev-console-filter-action {
                border:0; border-radius:4px; padding:2px 5px; background:rgba(255,255,255,0.06);
                color:#aeb8c7; font:10px system-ui,sans-serif; cursor:pointer; text-transform:none;
                letter-spacing:0;
            }
            .dev-console-filter-action:hover { background:rgba(99,102,241,0.3); color:#fff; }
            .dev-console-filter-option {
                display:flex; align-items:center; gap:8px; width:100%; padding:6px 7px;
                border:0; border-radius:5px; background:transparent; color:#c7cfda;
                font:12px system-ui,sans-serif; text-align:left; cursor:pointer;
            }
            .dev-console-filter-option:hover { background:rgba(255,255,255,0.07); }
            .dev-console-filter-check {
                display:grid; place-items:center; width:15px; height:15px; border:1px solid #586174;
                border-radius:3px; color:#fff; font-size:11px;
            }
            .dev-console-filter-option[aria-pressed="true"] .dev-console-filter-check {
                background:#6366f1; border-color:#818cf8;
            }
            .dev-console-level-dot { width:7px; height:7px; border-radius:50%; margin-left:auto; }
            .dev-console-tab-menu {
                position:absolute; z-index:8; min-width:135px; padding:5px;
                border:1px solid rgba(255,255,255,0.16); border-radius:7px;
                background:rgba(24,27,36,0.99); box-shadow:0 10px 30px rgba(0,0,0,0.45);
                font:12px system-ui,sans-serif;
            }
            .dev-console-tab-menu-item {
                display:block; width:100%; padding:7px 9px; border:0; border-radius:5px;
                background:transparent; color:#c7cfda; font:inherit; text-align:left; cursor:pointer;
            }
            .dev-console-tab-menu-item:hover,
            .dev-console-tab-menu-item:focus-visible {
                outline:0; background:rgba(255,255,255,0.08); color:#fff;
            }
            .dev-console-output {
                flex:1 1 auto; min-height:0; overflow:auto; overscroll-behavior:contain;
                padding:5px 0; background:rgba(3,5,9,0.35); scrollbar-width:thin;
                scrollbar-color:#4b5563 transparent;
            }
            .dev-console-output::-webkit-scrollbar { width:7px; }
            .dev-console-output::-webkit-scrollbar-thumb { background:#4b5563; border-radius:5px; }
            .dev-console-line {
                display:grid; grid-template-columns:66px 45px minmax(0,1fr); gap:8px;
                align-items:start; padding:3px 10px; border-bottom:1px solid rgba(255,255,255,0.035);
                white-space:pre-wrap; overflow-wrap:anywhere;
            }
            .dev-console-line:hover { background:rgba(255,255,255,0.035); }
            .dev-console-line-from-command {
                background:rgba(129,140,248,0.05);
                box-shadow:inset 2px 0 0 rgba(129,140,248,0.55);
            }
            .dev-console-line-from-command:hover { background:rgba(129,140,248,0.1); }
            .dev-console-line-echo { border-top:1px solid rgba(255,255,255,0.06); }
            .dev-console-line-echo .dev-console-message { color:#e7ebf2; font-weight:600; }
            .dev-console-time { color:#586174; font-variant-numeric:tabular-nums; user-select:none; }
            .dev-console-badge { font-size:10px; font-weight:700; letter-spacing:.03em; user-select:none; }
            .dev-console-message { min-width:0; }
            .dev-console-empty { padding:24px; color:#667085; text-align:center; font-style:italic; }
            .dev-console-input-row {
                display:flex; align-items:center; gap:8px; flex:0 0 auto; padding:7px 10px;
                border-top:1px solid rgba(255,255,255,0.11); background:rgba(13,16,23,0.98);
            }
            .dev-console-prompt { color:#59e391; font-size:18px; line-height:1; user-select:none; }
            .dev-console-input {
                flex:1; min-width:0; border:0; outline:0; padding:2px 0; background:transparent;
                color:#f4f7fb; font:12px ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;
            }
            .dev-console-input::placeholder { color:#556070; }
        `;
        document.head.appendChild(style);
    }

    _findWindow({ desktopOnly = false } = {}) {
        const windowManager = this.ui?.windowManager;
        if (!windowManager) return null;
        for (const win of windowManager.windows || []) {
            if (win.kind !== CONSOLE_WINDOW_KIND) continue;
            if (desktopOnly && win.entityId) continue;
            return win;
        }
        return null;
    }

    toggle() {
        const win = this._findWindow();
        if (win) {
            if (win.minimized) {
                win.activate();
                this._focusInput();
                return;
            }
            // Keep the console open while typing so Backquote can be entered
            // into the command field just like any other character.
            if ([...this.views].some((root) => document.activeElement === root._els?.input)) return;
            win.close();
            this._pruneViews();
            return;
        }
        this.show();
    }

    show() {
        if (!this._registerWindowKind()) return null;
        const existing = this._findWindow();
        if (existing) {
            existing.activate();
            this._focusInput();
            return existing;
        }

        const myKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        const params = { owner: myKey };
        const options = this._buildWindowOptions(params);
        if (!options) return null;

        const win = this.ui.api.createWindow({
            ...options,
            x: Math.max(20, Math.round((window.innerWidth - options.width) / 2)),
            y: 55,
            kind: CONSOLE_WINDOW_KIND,
            params
        });
        this._focusInput();
        return win;
    }

    hide() {
        const win = this._findWindow();
        win?.close();
        this._pruneViews();
    }

    _focusInput() {
        setTimeout(() => {
            this._pruneViews();
            const root = [...this.views].find((view) => view.isConnected);
            const input = root?._els?.input;
            if (!input) return;
            const tab = this._activeTab();
            if (tab) tab.draft = input.value;
            input.focus();
            this._scrollToBottom(root);
        }, 10);
    }

    _handleInput(event, root) {
        const input = root._els.input;
        const tab = this._activeTab();
        if (!tab) return;

        if (event.key === 'Tab') {
            if (this._completeCommand(input)) event.preventDefault();
        } else if (event.key === 'Enter') {
            const command = input.value.trim();
            if (!command) return;
            this.log(`> ${command}`, LEVELS.command.color, 'command', 'command');
            tab.history.push(command);
            tab.historyIndex = tab.history.length;
            tab.draft = '';
            input.value = '';
            void this.executeCommand(command);
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            if (tab.historyIndex > 0) {
                tab.historyIndex--;
                input.value = tab.history[tab.historyIndex];
                tab.draft = input.value;
            }
        } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            if (tab.historyIndex < tab.history.length - 1) {
                tab.historyIndex++;
                input.value = tab.history[tab.historyIndex];
            } else {
                tab.historyIndex = tab.history.length;
                input.value = '';
            }
            tab.draft = input.value;
        } else if (event.key === 'Escape') {
            this._closeFilterMenu(root);
        }
    }

    _completeCommand(input) {
        const value = String(input?.value || '');
        const cursor = Number.isFinite(input?.selectionStart) ? input.selectionStart : value.length;
        const tokenStart = value.search(/\S/);
        const start = tokenStart === -1 ? value.length : tokenStart;
        const whitespaceOffset = value.slice(start).search(/\s/);
        const tokenEnd = whitespaceOffset === -1 ? value.length : start + whitespaceOffset;

        // Completion is intentionally limited to the first, unquoted token.
        if (cursor < start || cursor > tokenEnd) return false;
        const prefix = value.slice(start, cursor);
        if (/["'\\]/.test(prefix)) return false;

        const normalizedPrefix = prefix.toLowerCase();
        const identifiers = this._commandIdentifiers();
        const matches = identifiers.filter((identifier) => identifier.startsWith(normalizedPrefix));
        if (!matches.length) {
            this.log(`No command completions for '${prefix}'.`, '#ffbd66', 'warn');
            return true;
        }

        const exact = matches.find((identifier) => identifier === normalizedPrefix);
        if (exact) {
            this._replaceCompletedToken(input, value, start, tokenEnd, exact, tokenEnd === value.length);
            return true;
        }

        if (matches.length === 1) {
            this._replaceCompletedToken(input, value, start, tokenEnd, matches[0], tokenEnd === value.length);
            return true;
        }

        const commonPrefix = matches.reduce((common, candidate) => {
            let index = 0;
            while (index < common.length && common[index] === candidate[index]) index++;
            return common.slice(0, index);
        });
        if (commonPrefix.length > normalizedPrefix.length) {
            this._replaceCompletedToken(input, value, start, tokenEnd, commonPrefix, false);
        } else {
            this.log(`Command suggestions: ${matches.join(', ')}`, '#67d8ef', 'info');
        }
        return true;
    }

    _replaceCompletedToken(input, value, start, end, completion, appendSpace) {
        const replacement = appendSpace ? `${completion} ` : completion;
        input.value = `${value.slice(0, start)}${replacement}${value.slice(end)}`;
        const cursor = start + replacement.length;
        input.setSelectionRange?.(cursor, cursor);
        const tab = this._activeTab();
        if (tab) tab.draft = input.value;
    }

    _activeTab() {
        return this.tabs.find((tab) => tab.id === this.activeTabId) || this.tabs[0] || null;
    }

    _saveActiveDraft() {
        const tab = this._activeTab();
        if (!tab) return;
        const connectedView = [...this.views].find((root) => root.isConnected && root._els?.input);
        if (connectedView) tab.draft = connectedView._els.input.value;
    }

    _openTab() {
        this._saveActiveDraft();
        const tab = this._createTab();
        this.tabs.push(tab);
        this.activeTabId = tab.id;
        this._syncViews({ focusInput: true, scrollToBottom: true });
    }

    _closeTab(tabId) {
        this._saveActiveDraft();
        const index = this.tabs.findIndex((tab) => tab.id === tabId);
        if (index === -1) return;

        this.tabs.splice(index, 1);
        if (!this.tabs.length) this.tabs.push(this._createTab());
        if (this.activeTabId === tabId) {
            this.activeTabId = this.tabs[Math.min(index, this.tabs.length - 1)].id;
        }
        this._trimEntries();
        this._syncViews({ focusInput: true, scrollToBottom: true });
    }

    _renameTab(tabId, nextTitle) {
        const tab = this.tabs.find((candidate) => candidate.id === tabId);
        const title = typeof nextTitle === 'string' ? nextTitle.trim().slice(0, 80) : '';
        if (!tab || !title) return false;

        tab.title = title;
        this._syncViews();
        return true;
    }

    _switchTab(tabId) {
        if (tabId === this.activeTabId || !this.tabs.some((tab) => tab.id === tabId)) return;
        this._saveActiveDraft();
        this.activeTabId = tabId;
        this._syncViews({ focusInput: true, scrollToBottom: true });
    }

    _renderRoot(root, { focusInput = false, scrollToBottom = false } = {}) {
        if (!root?._els) return;
        this._renderTabs(root);
        this._renderFilters(root);
        this._renderOutput(root, { scrollToBottom });

        const tab = this._activeTab();
        root._els.search.value = tab?.searchQuery || '';
        root._els.input.value = tab?.draft || '';
        if (focusInput) root._els.input.focus();
    }

    _renderTabs(root) {
        this._closeTabMenu(root);
        const tabstrip = root._els.tabstrip;
        tabstrip.innerHTML = '';

        for (const [index, tab] of this.tabs.entries()) {
            const tabEl = document.createElement('div');
            tabEl.className = `dev-console-tab${tab.id === this.activeTabId ? ' active' : ''}`;
            tabEl.dataset.tabId = tab.id;

            const tabButton = document.createElement('button');
            tabButton.className = 'dev-console-tab-button';
            tabButton.type = 'button';
            tabButton.setAttribute('role', 'tab');
            tabButton.setAttribute('aria-selected', String(tab.id === this.activeTabId));
            tabButton.tabIndex = tab.id === this.activeTabId ? 0 : -1;
            tabButton.title = `${tab.title} (right-click for actions)`;

            const title = document.createElement('span');
            title.className = 'dev-console-tab-title';
            title.textContent = tab.title;

            const close = document.createElement('button');
            close.className = 'dev-console-tab-close';
            close.type = 'button';
            close.textContent = '×';
            close.title = `Close ${tab.title}`;
            close.setAttribute('aria-label', `Close ${tab.title}`);
            close.addEventListener('click', (event) => {
                event.stopPropagation();
                this._closeTab(tab.id);
            });

            tabButton.appendChild(title);
            tabButton.addEventListener('click', () => this._switchTab(tab.id));
            tabButton.addEventListener('contextmenu', (event) => {
                event.preventDefault();
                event.stopPropagation();
                this._showTabMenu(root, tab.id, tabEl, tabButton, event);
            });
            tabButton.addEventListener('keydown', (event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                let targetIndex = index;
                if (event.key === 'ArrowLeft') targetIndex = (index - 1 + this.tabs.length) % this.tabs.length;
                if (event.key === 'ArrowRight') targetIndex = (index + 1) % this.tabs.length;
                if (event.key === 'Home') targetIndex = 0;
                if (event.key === 'End') targetIndex = this.tabs.length - 1;
                const target = this.tabs[targetIndex];
                this._switchTab(target.id);
                root._els.tabstrip.querySelectorAll('[role="tab"]')[targetIndex]?.focus();
            });
            tabEl.addEventListener('auxclick', (event) => {
                if (event.button === 1) this._closeTab(tab.id);
            });
            tabEl.append(tabButton, close);
            tabstrip.appendChild(tabEl);
        }

        const add = document.createElement('button');
        add.className = 'dev-console-tab-add';
        add.type = 'button';
        setGridIcon(add, 'plus', { size: 16 });
        add.title = 'New console tab';
        add.setAttribute('aria-label', 'New console tab');
        add.addEventListener('click', () => this._openTab());
        tabstrip.appendChild(add);

        tabstrip.querySelector('.dev-console-tab.active')
            ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }

    _showTabMenu(root, tabId, tabEl, tabButton, event) {
        const tab = this.tabs.find((candidate) => candidate.id === tabId);
        if (!tab) return;
        this._closeFilterMenu(root);
        this._closeTabMenu(root);

        const menu = document.createElement('div');
        menu.className = 'dev-console-tab-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', `${tab.title} actions`);

        const actions = [
            ['Rename', () => this._startTabRename(root, tabId, tabEl, tabButton)],
            ['Clear', () => this._clearTab(tabId)]
        ];
        for (const [label, action] of actions) {
            const item = document.createElement('button');
            item.className = 'dev-console-tab-menu-item';
            item.type = 'button';
            item.setAttribute('role', 'menuitem');
            item.textContent = label;
            item.addEventListener('click', () => {
                this._closeTabMenu(root);
                action();
            });
            menu.appendChild(item);
        }

        root.appendChild(menu);
        root._tabMenu = menu;
        const rootRect = root.getBoundingClientRect();
        const tabRect = tabButton.getBoundingClientRect();
        const requestedX = event.clientX || tabRect.left;
        const requestedY = event.clientY || tabRect.bottom;
        const left = Math.max(4, Math.min(requestedX - rootRect.left, rootRect.width - 145));
        const top = Math.max(4, Math.min(requestedY - rootRect.top, rootRect.height - 82));
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        menu.querySelector('[role="menuitem"]')?.focus();
    }

    _closeTabMenu(root) {
        if (!root?._tabMenu) return;
        root._tabMenu.remove();
        root._tabMenu = null;
    }

    _startTabRename(root, tabId, tabEl, tabButton) {
        const tab = this.tabs.find((candidate) => candidate.id === tabId);
        if (!tab || tabEl.querySelector('.dev-console-tab-rename')) return;

        const input = document.createElement('input');
        input.className = 'dev-console-tab-rename';
        input.type = 'text';
        input.value = tab.title;
        input.maxLength = 80;
        input.setAttribute('aria-label', `Rename ${tab.title}`);

        let finished = false;
        const finish = (save) => {
            if (finished) return;
            finished = true;
            if (save && this._renameTab(tabId, input.value)) return;
            this._renderTabs(root);
        };

        input.addEventListener('click', (event) => event.stopPropagation());
        input.addEventListener('contextmenu', (event) => event.stopPropagation());
        input.addEventListener('keydown', (event) => {
            event.stopPropagation();
            if (event.key === 'Enter') {
                event.preventDefault();
                finish(true);
            } else if (event.key === 'Escape') {
                event.preventDefault();
                finish(false);
            }
        });
        input.addEventListener('blur', () => finish(true));

        tabButton.hidden = true;
        tabEl.insertBefore(input, tabButton);
        input.focus();
        input.select();
    }

    _renderFilters(root) {
        const { filterButton, filterMenu } = root._els;
        const tab = this._activeTab();
        if (!tab) return;

        const levelCount = LEVEL_FILTERS.filter((level) => tab.filters.has(level)).length;
        const commandsOn = tab.filters.has(COMMAND_FILTER);
        if (levelCount === LEVEL_FILTERS.length && commandsOn) {
            filterButton.textContent = 'Filters';
            filterButton.title = 'Filter console output';
        } else if (!levelCount && commandsOn) {
            filterButton.textContent = 'Commands only';
            filterButton.title = 'Only command output is shown';
        } else {
            const count = levelCount + (commandsOn ? 1 : 0);
            filterButton.textContent = `Filters ${count}/${FILTER_LEVELS.length}`;
            filterButton.title = `${count} of ${FILTER_LEVELS.length} output types visible`;
        }

        const wasHidden = filterMenu.hidden;
        filterMenu.innerHTML = '';

        const toggle = (key) => {
            if (tab.filters.has(key)) tab.filters.delete(key);
            else tab.filters.add(key);
            this._trimEntries();
            this._syncViews({ scrollToBottom: true, preserveFilterMenu: true });
        };

        const buildOption = (key, { label, hint } = {}) => {
            const meta = LEVELS[key];
            const option = document.createElement('button');
            option.className = 'dev-console-filter-option';
            option.type = 'button';
            option.setAttribute('aria-pressed', String(tab.filters.has(key)));

            const check = document.createElement('span');
            check.className = 'dev-console-filter-check';
            check.textContent = tab.filters.has(key) ? '✓' : '';
            const text = document.createElement('span');
            text.textContent = label || meta.label;
            if (hint) text.title = hint;
            const dot = document.createElement('span');
            dot.className = 'dev-console-level-dot';
            dot.style.background = meta.color;

            option.append(check, text, dot);
            option.addEventListener('click', () => toggle(key));
            return option;
        };

        const heading = document.createElement('div');
        heading.className = 'dev-console-filter-heading';
        const label = document.createElement('span');
        label.textContent = 'Log types';
        const actions = document.createElement('div');
        actions.className = 'dev-console-filter-actions';

        // These presets move the level rows only. Command output has its own
        // switch below, so 'None' leaves a clean command transcript behind.
        for (const [text, levels] of [['All', LEVEL_FILTERS], ['None', []]]) {
            const action = document.createElement('button');
            action.className = 'dev-console-filter-action';
            action.type = 'button';
            action.textContent = text;
            action.title = text === 'None'
                ? 'Hide every log type (command output keeps its own switch)'
                : 'Show every log type';
            action.addEventListener('click', () => {
                const filters = new Set(levels);
                if (tab.filters.has(COMMAND_FILTER)) filters.add(COMMAND_FILTER);
                tab.filters = filters;
                this._trimEntries();
                this._syncViews({ scrollToBottom: true, preserveFilterMenu: true });
            });
            actions.appendChild(action);
        }
        heading.append(label, actions);
        filterMenu.appendChild(heading);

        for (const level of LEVEL_FILTERS) filterMenu.appendChild(buildOption(level));

        const commandHeading = document.createElement('div');
        commandHeading.className = 'dev-console-filter-heading dev-console-filter-heading-split';
        commandHeading.textContent = 'Commands';
        filterMenu.appendChild(commandHeading);
        filterMenu.appendChild(buildOption(COMMAND_FILTER, {
            label: 'Command output',
            hint: 'Commands you type and everything they print'
        }));

        const hint = document.createElement('div');
        hint.className = 'dev-console-filter-hint';
        hint.textContent = commandsOn
            ? 'Stays visible even when every log type above is hidden.'
            : 'Off: command output is filtered by its log type instead.';
        filterMenu.appendChild(hint);
        const captureHint = document.createElement('div');
        captureHint.className = 'dev-console-filter-hint';
        captureHint.textContent = 'Only checked types are captured. Other tabs keep their own selections. Enable a type before reproducing an issue.';
        filterMenu.appendChild(captureHint);

        filterMenu.hidden = wasHidden;
        filterButton.setAttribute('aria-expanded', String(!wasHidden));
    }

    _closeFilterMenu(root) {
        if (!root?._els?.filterMenu) return;
        root._els.filterMenu.hidden = true;
        root._els.filterButton.setAttribute('aria-expanded', 'false');
    }

    _renderOutput(root, { scrollToBottom = false } = {}) {
        const output = root._els.output;
        const tab = this._activeTab();
        output.innerHTML = '';
        if (!tab) return;

        const fragment = document.createDocumentFragment();
        let visibleCount = 0;
        for (const entry of this.entries) {
            if (!this._entryVisible(entry, tab)) continue;
            fragment.appendChild(this._createLine(entry));
            visibleCount++;
        }

        if (!visibleCount) {
            const empty = document.createElement('div');
            empty.className = 'dev-console-empty';
            empty.textContent = tab.searchQuery.trim()
                ? `No output matches “${tab.searchQuery.trim()}”.`
                : tab.filters.size
                ? 'No matching output in this tab.'
                : 'All log types and command output are hidden. Open Filters to select one.';
            fragment.appendChild(empty);
        }
        output.appendChild(fragment);
        if (scrollToBottom) this._scrollToBottom(root);
    }

    _entryVisible(entry, tab = this._activeTab()) {
        if (!tab || entry.id <= tab.clearedThrough) return false;
        if (!this._entryPassesFilters(entry, tab)) return false;
        const query = tab.searchQuery.trim().toLocaleLowerCase();
        if (!query) return true;
        const meta = LEVELS[entry.level] || LEVELS.log;
        return `${entry.message} ${entry.level} ${meta.label} ${meta.badge}`
            .toLocaleLowerCase()
            .includes(query);
    }

    _entryPassesFilters(entry, tab) {
        if (this._isCommandEntry(entry) && tab.filters.has(COMMAND_FILTER)) return true;
        return entry.level !== COMMAND_FILTER && tab.filters.has(entry.level);
    }

    _isCommandEntry(entry) {
        return entry?.source === 'command' || entry?.level === COMMAND_FILTER;
    }

    _createLine(entry) {
        const meta = LEVELS[entry.level] || LEVELS.log;
        const isCommand = this._isCommandEntry(entry);
        const line = document.createElement('div');
        line.className = `dev-console-line dev-console-line-${entry.level}`;
        if (isCommand) line.classList.add('dev-console-line-from-command');
        if (entry.level === COMMAND_FILTER) line.classList.add('dev-console-line-echo');
        line.dataset.entryId = String(entry.id);

        const time = document.createElement('span');
        time.className = 'dev-console-time';
        time.textContent = new Date(entry.timestamp).toLocaleTimeString([], {
            hour12: false,
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });

        // A command reply is already marked by its accent gutter, so repeating
        // an informational badge down every row of a listing is noise — that
        // covers INFO and DEBUG too, since a help listing renders its category
        // headings at info level. Warnings and errors keep their badge because
        // severity still matters inside command output.
        const mutedBadge = isCommand
            && entry.level !== COMMAND_FILTER
            && !['warn', 'error'].includes(entry.level);
        const badge = document.createElement('span');
        badge.className = 'dev-console-badge';
        badge.textContent = mutedBadge ? '' : meta.badge;
        badge.style.color = meta.color;

        const message = document.createElement('span');
        message.className = 'dev-console-message';
        message.textContent = entry.message;
        message.style.color = entry.color || meta.color;

        line.append(time, badge, message);
        return line;
    }

    _syncViews({ focusInput = false, scrollToBottom = false, preserveFilterMenu = false } = {}) {
        this._pruneViews();
        for (const root of this.views) {
            const menuWasOpen = preserveFilterMenu && !root._els.filterMenu.hidden;
            this._renderRoot(root, { focusInput, scrollToBottom });
            if (menuWasOpen) {
                root._els.filterMenu.hidden = false;
                root._els.filterButton.setAttribute('aria-expanded', 'true');
            }
        }
    }

    _pruneViews() {
        for (const root of [...this.views]) {
            if (!root.isConnected) this.views.delete(root);
        }
    }

    _scrollToBottom(root) {
        const output = root?._els?.output;
        if (output) output.scrollTop = output.scrollHeight;
    }

    // `source` is normally inferred: anything logged while a command runs —
    // including console.* a command triggers indirectly — is its output. The
    // window spans the command's awaits, because a command's own result
    // usually lands after one; a browser has no async context to narrow it
    // with, so unrelated traffic arriving mid-await is attributed too. That
    // stays safe only because the command filter is additive: an entry it
    // over-claims is still shown by its own level.
    log(message, color = null, level = 'log', source = undefined) {
        level = LEVELS[level] ? level : 'log';
        const resolvedSource = source === undefined
            ? (this._commandDepth > 0 ? 'command' : null)
            : (source === 'command' ? 'command' : null);
        if (!this._shouldCapture(level, resolvedSource)) return null;
        const entry = {
            id: this.nextEntryId++,
            level,
            message: String(message),
            color,
            source: resolvedSource,
            timestamp: Date.now()
        };
        this.entries.push(entry);

        const removed = this._trimEntries();

        this._pruneViews();
        const tab = this._activeTab();
        for (const root of this.views) {
            const output = root._els.output;
            const nearBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 36;
            output.querySelector('.dev-console-empty')?.remove();
            for (const oldEntry of removed) {
                output.querySelector(`[data-entry-id="${oldEntry.id}"]`)?.remove();
            }
            if (this._entryVisible(entry, tab)) output.appendChild(this._createLine(entry));

            if (!output.children.length) {
                this._renderOutput(root);
            } else if (nearBottom) {
                this._scrollToBottom(root);
            }
        }
        return entry;
    }

    _shouldCapture(level, source = this._commandDepth > 0 ? 'command' : null) {
        return this.tabs.some((tab) => this._entryPassesFilters({ level, source }, tab));
    }

    _trimEntries() {
        // Keep the newest bounded history requested by each tab. Search is
        // deliberately excluded: clearing a search must reveal captured output.
        // Shared entries are stored once, so the bound is maxLines * tab count.
        const pending = this.tabs
            .filter((tab) => tab.filters.size && this.maxLines > 0)
            .map((tab) => ({ tab, count: 0 }));
        const kept = [];
        const removed = [];
        for (let i = this.entries.length - 1; i >= 0; i--) {
            // Entries are ordered oldest to newest. Once every tab is full
            // or cleared, older entries need no further filter checks.
            if (!pending.length) {
                for (; i >= 0; i--) removed.push(this.entries[i]);
                break;
            }
            const entry = this.entries[i];
            let retain = false;
            for (let index = pending.length - 1; index >= 0; index--) {
                const state = pending[index];
                if (entry.id <= state.tab.clearedThrough) {
                    pending.splice(index, 1);
                } else if (this._entryPassesFilters(entry, state.tab)) {
                    retain = true;
                    if (++state.count >= this.maxLines) pending.splice(index, 1);
                }
            }
            (retain ? kept : removed).push(entry);
        }
        this.entries = kept.reverse();
        return removed;
    }

    clearActiveTab() {
        const tab = this._activeTab();
        if (!tab) return;
        this._clearTab(tab.id);
    }

    _clearTab(tabId) {
        const tab = this.tabs.find((candidate) => candidate.id === tabId);
        if (!tab) return false;
        tab.clearedThrough = this.nextEntryId - 1;
        this._trimEntries();
        this._syncViews({ scrollToBottom: true });
        return true;
    }

    interceptConsole() {
        if (this._originalConsole) return;

        this._originalConsole = {};
        this._consoleWrappers = {};
        for (const level of ['log', 'info', 'debug', 'warn', 'error']) {
            const original = console[level];
            if (typeof original !== 'function') continue;
            this._originalConsole[level] = original;
            const wrapper = (...args) => {
                original.apply(console, args);
                if (!this._shouldCapture(level)) return;
                this.log(
                    args.map((arg) => this._formatArg(arg)).join(' '),
                    LEVELS[level].color,
                    level
                );
            };
            this._consoleWrappers[level] = wrapper;
            console[level] = wrapper;
        }
    }

    restoreConsole() {
        if (!this._originalConsole) return;
        for (const [level, original] of Object.entries(this._originalConsole)) {
            if (console[level] === this._consoleWrappers?.[level]) console[level] = original;
        }
        this._originalConsole = null;
        this._consoleWrappers = null;
    }

    _formatArg(arg) {
        if (arg instanceof Error) return arg.stack || arg.message;
        if (typeof arg === 'string') return arg;
        if (typeof arg === 'bigint') return `${arg}n`;
        if (typeof arg === 'symbol') return arg.toString();
        if (arg === undefined) return 'undefined';
        if (typeof arg === 'object' && arg !== null) {
            try {
                return JSON.stringify(arg);
            } catch (e) {
                return Object.prototype.toString.call(arg);
            }
        }
        return String(arg);
    }

    _registerDefaultCommands() {
        const registerDefault = (name, callback, help, metadata = {}) => {
            const requestedAliases = Array.isArray(metadata.aliases)
                ? metadata.aliases
                : metadata.aliases == null ? [] : [metadata.aliases];
            const aliases = requestedAliases.filter((alias) => {
                const normalized = this._normalizeCommandIdentifier(alias);
                return !normalized || !this._identifierCollision(normalized);
            });
            return this.registerCommand(name, callback, help, { ...metadata, aliases });
        };

        registerDefault('help', (args) => {
            this._showCommandHelp(args);
        }, 'List commands or show detailed help for one command', {
            owner: 'core.console',
            aliases: ['?'],
            usage: 'help [command]',
            examples: ['help', 'help mod', '? echo'],
            category: 'General'
        });

        registerDefault('clear', () => {
            this.clearActiveTab();
        }, 'Clear output in the active console tab', {
            owner: 'core.console',
            aliases: ['cls'],
            usage: 'clear',
            category: 'General'
        });

        registerDefault('echo', (args) => {
            this.log(args.join(' '));
        }, 'Print text to the console', {
            owner: 'core.console',
            usage: 'echo [text...]',
            examples: ['echo hello', 'echo "hello world"'],
            category: 'General'
        });

        registerDefault('reload', () => {
            location.reload();
        }, 'Reload the page', {
            owner: 'core.console',
            aliases: ['refresh'],
            usage: 'reload',
            category: 'General'
        });

        registerDefault('uptime', () => {
            const diagnostics = collectRuntimeDiagnostics(this.grid);
            this.log(`Session uptime: ${formatDuration(diagnostics.uptimeMs)}`, '#67d8ef', 'info');
            this.log(`  started ${new Date(diagnostics.startedAt).toLocaleString()}`, '#91a0b5', 'info');
        }, 'Show how long this Grid page has been running', {
            owner: 'core.console',
            usage: 'uptime',
            category: 'Diagnostics'
        });

        registerDefault('status', () => {
            const diagnostics = collectRuntimeDiagnostics(this.grid);
            this.log(
                `${diagnostics.product} ${GRID_DISPLAY_VERSION} · ${diagnostics.runtime}`
                + ` · ${diagnostics.mode}`,
                '#67d8ef',
                'info'
            );
            this.log(`  uptime ${formatDuration(diagnostics.uptimeMs)}`, '#cbd5e1');

            const moduleSummary = [...diagnostics.moduleStates]
                .sort(([left], [right]) => left === 'active' ? -1 : right === 'active' ? 1
                    : left.localeCompare(right))
                .map(([state, count]) => `${count} ${state}`)
                .join(' · ');
            this.log(`  modules ${moduleSummary || 'unavailable'}`, '#cbd5e1');

            const layer = diagnostics.space.activeLayer == null
                ? ''
                : ` · layer ${diagnostics.space.activeLayer}`;
            const entityCounts = diagnostics.space.activeEntities == null
                ? diagnostics.space.loadedEntities == null ? ''
                    : ` · ${diagnostics.space.loadedEntities} loaded entities`
                : ` · ${diagnostics.space.activeEntities} active / `
                    + `${diagnostics.space.loadedEntities ?? '?'} loaded entities`;
            this.log(`  space ${diagnostics.space.type}${layer}${entityCounts}`, '#cbd5e1');

            const peerCount = diagnostics.network.peers == null
                ? 'peers unavailable'
                : `${diagnostics.network.peers} peer${diagnostics.network.peers === 1 ? '' : 's'}`;
            this.log(
                `  network ${diagnostics.network.connection} · ${peerCount}`
                + ` · health ${diagnostics.network.health}`,
                '#cbd5e1'
            );
            this.log(
                '  details: net diagnostics · entity counts · space status · mod list',
                '#91a0b5',
                'info'
            );
        }, 'Summarize the current Grid runtime, world, and network', {
            owner: 'core.console',
            aliases: ['sysinfo'],
            usage: 'status',
            examples: ['status', 'sysinfo'],
            category: 'Diagnostics'
        });

        registerDefault('memory', () => {
            const diagnostics = collectMemoryDiagnostics();
            if (diagnostics.supported) {
                this.log(
                    `JavaScript heap: ${formatBytes(diagnostics.used)} used`
                    + ` · ${formatBytes(diagnostics.allocated)} allocated`
                    + ` · ${formatBytes(diagnostics.limit)} limit`,
                    '#67d8ef',
                    'info'
                );
            } else {
                this.log('JavaScript heap metrics are unavailable in this runtime.', '#ffbd66', 'warn');
            }
            if (diagnostics.deviceMemoryGiB != null) {
                this.log(
                    `  approximate device memory: ${diagnostics.deviceMemoryGiB} GiB`,
                    '#91a0b5',
                    'info'
                );
            }
        }, 'Show JavaScript heap and device-memory information', {
            owner: 'core.console',
            aliases: ['mem'],
            usage: 'memory',
            category: 'Diagnostics'
        });

        registerDefault('errors', (args = []) => {
            const requested = String(args[0] || '10').toLowerCase();
            const errorEntries = this.entries.filter((entry) => entry.level === 'error');
            if (requested === 'summary') {
                const counts = new Map();
                for (const entry of this.entries) {
                    counts.set(entry.level, (counts.get(entry.level) || 0) + 1);
                }
                this.log(`Retained console entries: ${this.entries.length}`, '#67d8ef', 'info');
                this.log(
                    `  ${['error', 'warn', 'info', 'debug', 'log', 'command']
                        .map((level) => `${level} ${counts.get(level) || 0}`)
                        .join(' · ')}`,
                    '#cbd5e1'
                );
                return;
            }

            const limit = Number(requested);
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || args.length > 1) {
                this.log('Usage: errors [1-100|summary]', '#ff7272', 'error');
                return;
            }
            if (!errorEntries.length) {
                this.log('No errors in the retained console log.', '#5ee6a8', 'info');
                return;
            }
            const recent = errorEntries.slice(-limit);
            this.log(
                `Recent errors (${recent.length} of ${errorEntries.length} retained):`,
                '#67d8ef',
                'info'
            );
            for (const entry of recent) {
                const time = new Date(entry.timestamp).toLocaleTimeString();
                const message = entry.message.length > 300
                    ? `${entry.message.slice(0, 297)}...`
                    : entry.message;
                // Reprinting history must not manufacture a fresh retained
                // error every time this read-only command runs.
                this.log(`  ${time} · ${message}`, '#ff7272');
            }
        }, 'Show recent errors or summarize the retained console log', {
            owner: 'core.console',
            aliases: ['error'],
            usage: 'errors [1-100|summary]',
            examples: ['errors', 'errors 20', 'errors summary'],
            category: 'Diagnostics'
        });

        registerDefault('perf', (args = []) => {
            const sub = String(args[0] || 'status').toLowerCase();
            if (args.length > 1 || !['status', 'render', 'physics', 'components', 'nav', 'audio']
                .includes(sub)) {
                this.log(
                    'Usage: perf [status|render|physics|components|nav|audio]',
                    '#ff7272',
                    'error'
                );
                return;
            }
            const diagnostics = collectPerformanceDiagnostics(this.grid);
            const printRender = (detail = false) => {
                const value = diagnostics.render;
                if (!value) {
                    this.log('Render: unavailable', '#ffbd66', 'warn');
                    return;
                }
                this.log(
                    `Render: ${metric(value.estimatedFps, 1)} fps · `
                    + `${metric(value.averageFrameMs, 1)} ms · `
                    + `${value.renderQualityLabel || value.renderQuality || 'unknown'} · `
                    + `pixel ratio ${metric(value.appliedPixelRatio ?? value.pixelRatio, 2)}`
                    + `${value.pending ? ' · pending' : ''}`,
                    '#67d8ef',
                    'info'
                );
                if (detail) {
                    const render = value.render || {};
                    this.log(
                        `  ${render.calls ?? '--'} calls · ${render.triangles ?? '--'} triangles`
                        + ` · ${render.geometries ?? '--'} geometries · ${render.textures ?? '--'} textures`
                        + ` · shadows ${value.effectiveShadowQualityLabel || value.effectiveShadowQuality || 'unknown'}`,
                        '#cbd5e1'
                    );
                }
            };
            const printPhysics = () => {
                const value = diagnostics.physics;
                if (!value) {
                    this.log('Physics: unavailable', '#ffbd66', 'warn');
                    return;
                }
                this.log(
                    `Physics: ${value.world?.bodyCount ?? '--'} bodies · `
                    + `${value.world?.jointCount ?? '--'} joints · `
                    + `${value.queries?.proxyCount ?? '--'} query proxies · `
                    + `${value.controllers?.count ?? '--'} controllers · `
                    + `${value.world?.steps ?? '--'} steps last frame`,
                    '#67d8ef',
                    'info'
                );
            };
            const printComponents = () => {
                const value = diagnostics.components;
                if (!value) {
                    this.log('Components: unavailable', '#ffbd66', 'warn');
                    return;
                }
                const instances = value.instances || [];
                this.log(
                    `Components: ${instances.length} instances · `
                    + `${countBy(instances, (entry) => entry.status === 'error')} errors · `
                    + `${countBy(instances, (entry) => entry.status === 'throttled')} throttled · `
                    + `${countBy(instances, (entry) => entry.sleeping)} sleeping · `
                    + `${value.eventQueues?.queued ?? 0} queued events`,
                    '#67d8ef',
                    'info'
                );
            };
            const printNavigation = () => {
                const value = diagnostics.navigation;
                if (!value) {
                    this.log('Navigation: unavailable', '#ffbd66', 'warn');
                    return;
                }
                this.log(
                    `Navigation: ${value.navigation?.meshCount ?? '--'} meshes · `
                    + `${value.navigation?.obstacleCount ?? '--'} obstacles · `
                    + `${value.agents?.agentCount ?? '--'} agents · `
                    + `${value.perception?.sensorCount ?? '--'} sensors · `
                    + `${value.recent?.length ?? 0} recent diagnostics`,
                    '#67d8ef',
                    'info'
                );
            };
            const printAudio = () => {
                const value = diagnostics.audio;
                if (!value) {
                    this.log('Audio: unavailable', '#ffbd66', 'warn');
                    return;
                }
                this.log(
                    `Audio: ${value.context || 'unknown'} · ${value.voiceCount ?? '--'} voices · `
                    + `${value.sources?.length ?? '--'} sources · ${value.buses?.length ?? '--'} buses · `
                    + `${value.steals ?? 0} steals`,
                    '#67d8ef',
                    'info'
                );
            };

            if (sub === 'status') {
                printRender();
                printPhysics();
                printComponents();
                printNavigation();
                printAudio();
            } else if (sub === 'render') printRender(true);
            else if (sub === 'physics') printPhysics();
            else if (sub === 'components') printComponents();
            else if (sub === 'nav') printNavigation();
            else printAudio();
        }, 'Inspect rendering and subsystem performance counters', {
            owner: 'core.console',
            aliases: ['performance'],
            usage: 'perf [status|render|physics|components|nav|audio]',
            examples: ['perf', 'perf render', 'perf components'],
            category: 'Diagnostics'
        });

        registerDefault('doctor', async (args = []) => {
            const verbose = args.length === 1 && args[0] === '--verbose';
            if (args.length && !verbose) {
                this.log('Usage: doctor [--verbose]', '#ff7272', 'error');
                return;
            }
            const checks = [];
            const add = (status, name, detail, hint = '') =>
                checks.push({ status, name, detail, hint });
            const modules = safeRead(() => this.grid?.modules?.list?.(), []);
            const nonActive = (modules || []).filter((entry) => entry?.state !== 'active');
            const failed = nonActive.filter((entry) => ['error', 'failed'].includes(entry?.state));
            add(
                failed.length ? 'fail' : nonActive.length ? 'warn' : 'pass',
                'Modules',
                `${modules?.length || 0} loaded · ${nonActive.length} non-active`,
                nonActive.map((entry) => `${entry.id} (${entry.state || 'unknown'})`).join(', ')
            );

            const runtime = collectRuntimeDiagnostics(this.grid);
            add(
                runtime.mode === 'standalone' || runtime.network.connection === 'connected'
                    ? 'pass' : 'warn',
                'Network',
                runtime.mode === 'standalone'
                    ? 'standalone runtime'
                    : `${runtime.network.connection} · ${runtime.network.peers ?? 'unknown'} peers`,
                'Run `net diagnostics` for connection history and latency.'
            );

            const storage = safeRead(() => this.grid?.modules?.get?.('core.storage')?.api);
            let storageStats = null;
            try {
                storageStats = await storage?.getBlobStats?.();
            } catch {
                storageStats = null;
            }
            add(
                !storageStats ? 'fail' : storageStats.brokenReferenceCount > 0 ? 'warn' : 'pass',
                'Storage',
                storageStats
                    ? `${storageStats.count ?? 0} available blobs · `
                        + `${storageStats.brokenReferenceCount ?? 0} missing references`
                    : 'statistics unavailable',
                'Run `storage missing` to list known missing references.'
            );

            const performanceDiagnostics = collectPerformanceDiagnostics(this.grid);
            add(
                !performanceDiagnostics.render ? 'warn'
                    : performanceDiagnostics.render.pending ? 'warn' : 'pass',
                'Rendering',
                performanceDiagnostics.render
                    ? `${metric(performanceDiagnostics.render.estimatedFps, 1)} fps · `
                        + `${metric(performanceDiagnostics.render.averageFrameMs, 1)} ms`
                    : 'metrics unavailable',
                'Run `perf render` for renderer counters and quality state.'
            );
            add(
                !performanceDiagnostics.audio ? 'warn'
                    : performanceDiagnostics.audio.context === 'fallback' ? 'warn' : 'pass',
                'Audio',
                performanceDiagnostics.audio
                    ? `${performanceDiagnostics.audio.context || 'unknown'} · `
                        + `${performanceDiagnostics.audio.voiceCount ?? 0} voices`
                    : 'mixer diagnostics unavailable',
                'Run `perf audio` or `voice status` for more detail.'
            );

            const recentErrors = this.entries.filter((entry) => entry.level === 'error');
            add(
                recentErrors.length ? 'warn' : 'pass',
                'Console',
                `${recentErrors.length} errors in ${this.entries.length} retained entries`,
                'Run `errors` to inspect the newest failures.'
            );

            const totals = { pass: 0, warn: 0, fail: 0 };
            for (const check of checks) totals[check.status]++;
            this.log(
                `Doctor: ${totals.pass} passed · ${totals.warn} warnings · ${totals.fail} failed`,
                totals.fail ? '#ff7272' : totals.warn ? '#ffbd66' : '#5ee6a8',
                totals.fail ? 'error' : totals.warn ? 'warn' : 'info'
            );
            const icons = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' };
            const colors = { pass: '#5ee6a8', warn: '#ffbd66', fail: '#ff7272' };
            for (const check of checks) {
                this.log(
                    `  [${icons[check.status]}] ${check.name}: ${check.detail}`,
                    colors[check.status],
                    check.status === 'fail' ? 'error' : check.status === 'warn' ? 'warn' : 'info'
                );
                if (verbose && check.hint) this.log(`    ${check.hint}`, '#91a0b5', 'info');
            }
        }, 'Run a read-only health check across core Grid systems', {
            owner: 'core.console',
            aliases: ['health'],
            usage: 'doctor [--verbose]',
            examples: ['doctor', 'doctor --verbose'],
            category: 'Diagnostics'
        });

        registerDefault('mod', async (args) => {
            const [rawSub, ...rest] = args;
            const subAliases = { ls: 'list', remove: 'uninstall' };
            const requestedSub = String(rawSub || '').toLowerCase();
            const sub = subAliases[requestedSub] || requestedSub;
            const modules = this.grid.modules;
            const target = rest[0];

            // 'mod reload core.console' replaces this manager mid-command;
            // report outcomes through whichever manager is live afterwards.
            const say = (msg, color, level = 'log') =>
                (this.grid.modules.get('core.console')?.manager ?? this).log(msg, color, level);

            const targetCommands = new Set([
                'install', 'uninstall', 'load', 'unload', 'reload', 'enable', 'disable',
                'scan'
            ]);
            const zeroArgCommands = new Set(['list', 'order', 'sort', 'safemode']);
            if (!sub) {
                say(`Usage: ${MOD_USAGE}`, '#67d8ef', 'info');
                return;
            }
            if (!zeroArgCommands.has(sub) && !targetCommands.has(sub)) {
                say(`Unknown mod subcommand: '${rawSub}'.`, '#ff7272', 'error');
                say(`Usage: ${MOD_USAGE}`, '#67d8ef', 'info');
                return;
            }
            if (zeroArgCommands.has(sub) && rest.length) {
                say(`Usage: mod ${sub}`, '#ff7272', 'error');
                return;
            }
            if (targetCommands.has(sub) && (rest.length !== 1 || !String(target || '').trim())) {
                const targetLabel = ['install', 'load'].includes(sub) ? '<url>' : '<id>';
                say(`Usage: mod ${sub} ${targetLabel}`, '#ff7272', 'error');
                return;
            }

            try {
                switch (sub) {
                    case 'list': {
                        for (const { id, state, manifest, executionMode, executionStatus } of modules.list()) {
                            const source = manifest?.source ? ` <- ${manifest.source}` : '';
                            say(`  ${id} [${state}] [${executionMode || 'unrestricted'}${executionStatus ? ` · ${executionStatus}` : ''}]${source}`, state === 'active' ? '#5ee6a8' : '#ffbd66');
                        }
                        break;
                    }
                    case 'install':
                        await modules.install(target);
                        say(`Installed module from ${target}`, '#5ee6a8');
                        break;
                    case 'uninstall':
                        await modules.uninstall(target);
                        say(`Uninstalled ${target}`, '#5ee6a8');
                        break;
                    case 'load':
                        await modules.loadFromURL(target);
                        say(`Loaded module from ${target}`, '#5ee6a8');
                        break;
                    case 'unload':
                        await modules.unloadModule(target);
                        say(`Unloaded ${target}`, '#5ee6a8');
                        break;
                    case 'reload':
                        await modules.reloadModule(target);
                        say(`Reloaded ${target}`, '#5ee6a8');
                        break;
                    case 'enable':
                        // Clears the persisted disable flag; also loads an
                        // installed module whose boot load was skipped.
                        await modules.enableInstalled(target);
                        say(`Enabled ${target}`, '#5ee6a8');
                        break;
                    case 'disable':
                        if (ESSENTIAL_MODULES.includes(target)) {
                            // A persisted disable of an essential module could
                            // strand the user; pause it for this session only.
                            await modules.setEnabled(target, false);
                            say(`Paused ${target} until restart (essential core module; not persisted)`, '#ffbd66', 'warn');
                        } else {
                            await modules.setEnabled(target, false, { persist: true });
                            // Core modules must load in engine order; the
                            // disable pauses them after boot instead.
                            say(target.startsWith('core.')
                                ? `Disabled ${target} — it will load paused at the next launch`
                                : `Disabled ${target} — it will be skipped at the next launch`, '#5ee6a8');
                        }
                        break;
                    case 'scan': {
                        // Advisory risk scan WITHOUT evaluating anything:
                        // pinned installs scan their stored bytes; URL
                        // installs and URL-loaded modules fetch the current
                        // text, which is what the next boot would run.
                        const entry = modules.getInstalled()
                            .find((item) => item.id === target);
                        let code;
                        let subject;
                        if (typeof entry?.code === 'string') {
                            code = entry.code;
                            subject = 'pinned source';
                        } else {
                            const manifestSource = modules.manifests?.get?.(target)?.source;
                            const url = entry?.url ||
                                (manifestSource && manifestSource !== 'inline'
                                    ? manifestSource
                                    : null);
                            if (!url) {
                                say(`'${target}' has no scannable source (not installed, and not loaded from a URL)`, '#ff7272', 'error');
                                break;
                            }
                            code = await fetchModuleText(url);
                            subject = url;
                        }
                        const findings = scanModuleSource(code);
                        const hasHigh = findings.some(
                            (finding) => finding.severity === 'high');
                        say(`Scan of ${target} (${subject}): ${summarizeScanFindings(findings)}`,
                            hasHigh ? '#ff7272' : findings.length ? '#ffbd66' : '#5ee6a8',
                            findings.length ? 'warn' : 'log');
                        const colors = {
                            high: '#ff7272', caution: '#ffbd66', info: '#67d8ef'
                        };
                        for (const finding of findings) {
                            const lines = finding.lines?.length
                                ? ` (line${finding.lines.length === 1 ? '' : 's'} ${finding.lines.join(', ')})`
                                : '';
                            say(`  [${finding.severity}] ${finding.message}${lines}`,
                                colors[finding.severity] || '#ffbd66',
                                finding.severity === 'info' ? 'info' : 'warn');
                        }
                        say(findings.length
                            ? '  Advisory only — findings describe capabilities, not intent.'
                            : '  Heuristic scan — no warnings is not a safety guarantee.',
                        '#91a0b5', 'info');
                        break;
                    }
                    case 'order': {
                        const installed = modules.getInstalled();
                        if (!installed.length) {
                            say('No installed modules', '#ffbd66');
                            break;
                        }
                        const violations = modules.checkInstalledOrder();
                        const disabledIds = new Set(modules.getDisabledIds());
                        installed.forEach((entry, index) => {
                            const marks = violations.filter((violation) => violation.id === entry.id);
                            const flag = disabledIds.has(entry.id) ? ' [disabled]' : '';
                            say(`  ${index + 1}. ${entry.id}${flag}`, marks.length ? '#ffbd66' : '#5ee6a8');
                            for (const violation of marks) {
                                say(`     ⚠ ${violation.message}`, '#ffbd66', 'warn');
                            }
                        });
                        say('External load order applies at the next launch.', '#67d8ef', 'info');
                        break;
                    }
                    case 'sort': {
                        const result = modules.autoSortInstalled();
                        if (!result.order.length) {
                            say('No installed modules to sort', '#ffbd66');
                            break;
                        }
                        say(result.changed
                            ? `Load order updated (applies at the next launch): ${result.order.join(' -> ')}`
                            : 'Load order already satisfies every constraint', '#5ee6a8');
                        for (const warning of result.warnings) {
                            say(`  ⚠ ${warning.message}`, '#ffbd66', 'warn');
                        }
                        break;
                    }
                    case 'safemode': {
                        const result = await modules.enterSafeMode();
                        if (result.alreadyRunning) {
                            say('Safe mode is already in progress', '#ffbd66', 'warn');
                            break;
                        }
                        say(`Safe mode: ${result.disabledPersisted.length} installed module(s) disabled for the next launch`, '#5ee6a8');
                        if (result.unloaded.length) {
                            say(`  unloaded now: ${result.unloaded.join(', ')}`, '#5ee6a8');
                        }
                        if (result.reenabled.length) {
                            say(`  re-enabled core: ${result.reenabled.join(', ')}`, '#5ee6a8');
                        }
                        for (const failure of result.failures) {
                            say(`  ${failure.id}: ${failure.error?.message || failure.error}`, '#ff7272', 'error');
                        }
                        break;
                    }
                }
            } catch (e) {
                say(`mod ${sub}: ${e.message}`, '#ff7272', 'error');
            }
        }, 'Manage modules at runtime', {
            owner: 'core.console',
            aliases: ['module', 'modules'],
            usage: MOD_USAGE,
            examples: [
                'mod list (alias: mod ls)',
                'mod remove ext.hello-grid',
                'mod reload core.ui',
                'module disable core.presence',
                'mod scan ext.hello-grid (risk scan, runs no code)',
                'mod order (load order + warnings)',
                'mod sort (auto-sort load order)',
                'mod safemode (core modules only)'
            ],
            category: 'Modules'
        });
    }

    _showCommandHelp(args = []) {
        if (args.length > 1) {
            this.log('Usage: help [command]', '#ff7272', 'error');
            return;
        }

        const requested = args[0];
        if (requested) {
            const resolved = this._resolveCommand(requested);
            if (!resolved) {
                this.log(`No help found for '${requested}'.`, '#ff7272', 'error');
                return;
            }
            this._showCommandDetail(resolved);
            return;
        }

        this._showCommandIndex();
    }

    // The console is monospace, so padded columns line up: names, then
    // aliases, then descriptions, read as a table instead of a ragged list.
    _showCommandIndex() {
        const commands = [...this.commands.values()];
        const byCategory = new Map();
        for (const command of commands) {
            if (!byCategory.has(command.category)) byCategory.set(command.category, []);
            byCategory.get(command.category).push(command);
        }

        const categories = [...byCategory.keys()].sort((a, b) => {
            if (a === b) return 0;
            if (a === 'General') return -1;
            if (b === 'General') return 1;
            if (a === 'Other') return 1;
            if (b === 'Other') return -1;
            return a.localeCompare(b);
        });

        const aliasText = (command) => command.aliases.join(' ');
        const columnWidth = (pick, cap) =>
            Math.min(cap, commands.reduce((width, command) => Math.max(width, pick(command).length), 0));
        let nameWidth = columnWidth((command) => command.name, 20);
        let aliasWidth = columnWidth(aliasText, 16);
        // The column header only appears when something has an alias; widen
        // the columns to fit it so the header and the rows stay aligned.
        if (aliasWidth) {
            nameWidth = Math.max(nameWidth, 'command'.length);
            aliasWidth = Math.max(aliasWidth, 'aliases'.length);
        }

        this.log(
            `${commands.length} ${commands.length === 1 ? 'command' : 'commands'} in `
            + `${categories.length} ${categories.length === 1 ? 'category' : 'categories'}`
            + " · 'help <name>' for details · Tab completes names",
            '#67d8ef',
            'info'
        );

        if (aliasWidth) {
            this.log(
                `  ${'command'.padEnd(nameWidth)}  ${'aliases'.padEnd(aliasWidth)}  description`,
                '#727d8f',
                'log'
            );
        }

        for (const category of categories) {
            this.log(category, '#b6a2ff', 'info');
            const sorted = byCategory.get(category).sort((a, b) => a.name.localeCompare(b.name));
            for (const command of sorted) {
                const columns = [command.name.padEnd(nameWidth)];
                if (aliasWidth) columns.push(aliasText(command).padEnd(aliasWidth));
                this.log(`  ${columns.join('  ')}  ${command.help}`, '#cbd5e1', 'log');
            }
        }
    }

    _showCommandDetail({ name, command }) {
        const labelWidth = 8;
        const detail = (label, value) =>
            this.log(`  ${label.padEnd(labelWidth)}  ${value}`, '#cbd5e1', 'log');

        this.log(`${name} — ${command.help}`, '#67d8ef', 'info');
        detail('Usage', command.usage);
        detail('Category', command.category);
        if (command.aliases.length) detail('Aliases', command.aliases.join(', '));
        if (command.owner) detail('Module', command.owner);
        for (const [index, example] of command.examples.entries()) {
            detail(index === 0 ? 'Examples' : '', example);
        }
    }

    // Read-only metadata for Help and other command browsers; never expose callbacks.
    listCommands() {
        return [...this.commands.values()]
            .map(({ name, help, usage, category, owner, aliases, examples }) => ({
                name, help, usage, category, owner,
                aliases: [...aliases], examples: [...examples]
            }))
            .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
    }

    // Register a console command. Pass { owner: '<module id>' } so the
    // command is purged automatically when that module unloads. A command
    // owned by a different module is not silently overwritten.
    // Returns an unregister function (null if refused).
    registerCommand(name, callback, help = 'No description', options = {}) {
        const normalized = this._normalizeCommandRegistration(name, callback, help, options);
        if (!normalized) return null;

        const existing = this.commands.get(normalized.name);
        if (existing && (existing.owner ?? null) !== (normalized.owner ?? null)) {
            this._logRegistrationRefusal(normalized.name, existing, normalized.owner);
            return null;
        }

        const excludedCanonical = existing ? normalized.name : null;
        for (const identifier of [normalized.name, ...normalized.aliases]) {
            const collision = this._identifierCollision(identifier, excludedCanonical);
            if (collision) {
                this._logRegistrationRefusal(identifier, collision, normalized.owner);
                return null;
            }
        }

        // Replacement is one registry change; notify only after the new aliases are installed.
        if (existing) this._removeCommand(normalized.name, { notify: false });
        this.commands.set(normalized.name, normalized);
        for (const alias of normalized.aliases) this.aliases.set(alias, normalized.name);

        this.grid.modules.emit?.('console:commands-changed');

        // A disposer from an older same-owner registration must not remove a
        // newer replacement that now occupies the canonical name.
        return () => {
            if (this.commands.get(normalized.name) !== normalized) return false;
            return this._removeCommand(normalized.name);
        };
    }

    unregisterCommand(name) {
        const resolved = this._resolveCommand(name);
        return resolved ? this._removeCommand(resolved.name) : false;
    }

    // Drop every command a module contributed (invoked on module unload).
    purgeCommandsByOwner(owner) {
        if (!owner) return;
        for (const [name, cmd] of [...this.commands]) {
            if (cmd.owner === owner) this._removeCommand(name);
        }
    }

    _normalizeCommandRegistration(name, callback, help, options) {
        const canonical = this._normalizeCommandIdentifier(name);
        if (!canonical) {
            this.log(`Invalid command name: '${String(name)}'.`, '#ffbd66', 'warn');
            return null;
        }
        if (typeof callback !== 'function') {
            this.log(`Command '${canonical}' requires a callback.`, '#ffbd66', 'warn');
            return null;
        }

        const objectHelp = help && typeof help === 'object' && !Array.isArray(help);
        const metadata = {
            ...(objectHelp ? help : {}),
            ...(options && typeof options === 'object' ? options : {})
        };
        const description = objectHelp
            ? metadata.help ?? metadata.description ?? 'No description'
            : metadata.help ?? help ?? 'No description';

        const rawAliases = metadata.aliases == null
            ? []
            : Array.isArray(metadata.aliases) ? metadata.aliases : [metadata.aliases];
        const aliases = [];
        for (const rawAlias of rawAliases) {
            const alias = this._normalizeCommandIdentifier(rawAlias);
            if (!alias) {
                this.log(`Invalid alias '${String(rawAlias)}' for command '${canonical}'.`, '#ffbd66', 'warn');
                return null;
            }
            if (alias !== canonical && !aliases.includes(alias)) aliases.push(alias);
        }

        const rawExamples = metadata.examples == null
            ? []
            : Array.isArray(metadata.examples) ? metadata.examples : [metadata.examples];
        const examples = rawExamples
            .map((example) => String(example).trim())
            .filter(Boolean);
        const usage = String(metadata.usage || canonical).trim() || canonical;
        const category = String(metadata.category || 'Other').trim() || 'Other';

        return {
            name: canonical,
            callback,
            help: String(description),
            owner: metadata.owner ?? null,
            aliases,
            usage,
            examples,
            category
        };
    }

    _normalizeCommandIdentifier(identifier) {
        if (typeof identifier !== 'string') return null;
        const normalized = identifier.trim().toLowerCase();
        if (!normalized || /\s|["'\\]/.test(normalized)) return null;
        return normalized;
    }

    _identifierCollision(identifier, excludedCanonical = null) {
        const direct = this.commands.get(identifier);
        if (direct && identifier !== excludedCanonical) return direct;
        const aliasTarget = this.aliases.get(identifier);
        if (aliasTarget && aliasTarget !== excludedCanonical) return this.commands.get(aliasTarget) || null;
        return null;
    }

    _logRegistrationRefusal(identifier, existing, requestedOwner) {
        this.log(
            `Command name or alias '${identifier}' already registered by ` +
            `'${existing.owner || 'core.console'}'; registration by ` +
            `'${requestedOwner || 'unknown'}' refused`,
            '#ffbd66',
            'warn'
        );
    }

    _removeCommand(canonical, { notify = true } = {}) {
        const command = this.commands.get(canonical);
        if (!command) return false;
        this.commands.delete(canonical);
        for (const [alias, target] of [...this.aliases]) {
            if (target === canonical) this.aliases.delete(alias);
        }
        if (notify) this.grid.modules.emit?.('console:commands-changed');
        return true;
    }

    _resolveCommand(identifier) {
        const normalized = this._normalizeCommandIdentifier(identifier);
        if (!normalized) return null;
        const name = this.commands.has(normalized) ? normalized : this.aliases.get(normalized);
        const command = name ? this.commands.get(name) : null;
        return command ? { name, command } : null;
    }

    _commandIdentifiers() {
        return [...new Set([...this.commands.keys(), ...this.aliases.keys()])]
            .sort((a, b) => a.localeCompare(b));
    }

    _restoreForeignCommands(commands) {
        for (const [name, command] of commands || []) {
            if (!command || command.owner === 'core.console' || typeof command.callback !== 'function') {
                continue;
            }
            this.registerCommand(name, command.callback, command.help, {
                owner: command.owner,
                aliases: command.aliases,
                usage: command.usage,
                examples: command.examples,
                category: command.category
            });
        }
    }

    _tokenizeCommand(input) {
        const tokens = [];
        let token = '';
        let tokenStarted = false;
        let quote = null;
        let escaping = false;

        for (const character of String(input)) {
            if (escaping) {
                token += character;
                tokenStarted = true;
                escaping = false;
                continue;
            }
            if (quote) {
                if (character === quote) {
                    quote = null;
                    tokenStarted = true;
                } else if (character === '\\' && quote === '"') {
                    escaping = true;
                } else {
                    token += character;
                    tokenStarted = true;
                }
                continue;
            }
            if (/\s/.test(character)) {
                if (tokenStarted) {
                    tokens.push(token);
                    token = '';
                    tokenStarted = false;
                }
            } else if (character === '"' || character === "'") {
                quote = character;
                tokenStarted = true;
            } else if (character === '\\') {
                escaping = true;
                tokenStarted = true;
            } else {
                token += character;
                tokenStarted = true;
            }
        }

        if (escaping) throw new Error('Trailing escape character.');
        if (quote) {
            const label = quote === '"' ? 'double' : 'single';
            throw new Error(`Unterminated ${label}-quoted string.`);
        }
        if (tokenStarted) tokens.push(token);
        return tokens;
    }

    async executeCommand(input) {
        // Everything logged inside this window — parse errors, the callback's
        // own output, and whatever it logs while awaiting — is command output.
        this._commandDepth++;
        try {
            let parts;
            try {
                parts = this._tokenizeCommand(input);
            } catch (e) {
                this.log(`Command parse error: ${e.message}`, '#ff7272', 'error');
                return;
            }
            if (!parts.length) return;

            const requestedName = parts[0];
            const args = parts.slice(1);
            const resolved = this._resolveCommand(requestedName);

            if (!resolved) {
                this.log(`Unknown command: '${requestedName}'`, '#ff7272', 'error');
                return;
            }

            try {
                await resolved.command.callback(args);
            } catch (e) {
                this.log(`Error executing '${resolved.name}': ${e.message}`, '#ff7272', 'error');
            }
        } finally {
            this._commandDepth = Math.max(0, this._commandDepth - 1);
            // A command can reload core.console out from under itself. This
            // frame's depth was carried into the replacement by captureState,
            // so release it there — the same live-manager lookup 'mod' uses to
            // report through whichever manager survived.
            if (this._disposed) {
                const live = this.grid?.modules?.get('core.console')?.manager;
                if (live && live !== this && live._commandDepth > 0) live._commandDepth--;
            }
        }
    }
}
