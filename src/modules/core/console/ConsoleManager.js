const CONSOLE_WINDOW_KIND = 'developer-console';
const CONSOLE_STYLE_ID = 'developer-console-styles';
const DEFAULT_TAB_TITLE_PATTERN = /^Console\s+([1-9]\d*)$/;

const LEVELS = Object.freeze({
    log: { label: 'Logs', badge: 'LOG', color: '#d7dce5' },
    info: { label: 'Info', badge: 'INFO', color: '#67d8ef' },
    debug: { label: 'Debug', badge: 'DEBUG', color: '#b6a2ff' },
    warn: { label: 'Warnings', badge: 'WARN', color: '#ffbd66' },
    error: { label: 'Errors', badge: 'ERROR', color: '#ff7272' },
    command: { label: 'Commands', badge: 'CMD', color: '#91a0b5' }
});

const FILTER_LEVELS = Object.freeze(Object.keys(LEVELS));

export class ConsoleManager {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get ui() { return this.grid.modules.get('core.ui'); }
    get visible() { return !!this._findWindow(); }

    constructor(grid) {
        this.grid = grid;
        this.commands = new Map();
        this.entries = [];
        this.tabs = [];
        this.activeTabId = null;
        this.nextEntryId = 1;
        this.nextTabId = 1;
        this.maxLines = 500;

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
        this._registerDefaultCommands();

        // Hot reload: commands other modules contributed survive the swap.
        // Our own defaults were re-registered fresh above (the carried
        // copies would reference the previous manager instance).
        for (const [name, cmd] of previousState?.commands || []) {
            if (cmd.owner !== 'core.console' && !this.commands.has(name)) {
                this.commands.set(name, cmd);
            }
        }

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
            commands: new Map(this.commands),
            entries: this.entries.map((entry) => ({ ...entry })),
            tabs: this.tabs.map((tab) => ({
                ...tab,
                filters: [...tab.filters],
                history: [...tab.history]
            })),
            activeTabId: this.activeTabId,
            nextEntryId: this.nextEntryId,
            nextTabId: this.nextTabId,
            desktopOpen: !!this._findWindow({ desktopOnly: true })
        };
    }

    dispose() {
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
    }

    _restoreState(previousState) {
        const restoredEntries = Array.isArray(previousState?.entries)
            ? previousState.entries.slice(-this.maxLines)
            : [];
        this.entries = restoredEntries
            .filter((entry) => entry && typeof entry.message === 'string')
            .map((entry) => ({
                id: Number.isFinite(entry.id) ? entry.id : this.nextEntryId++,
                level: LEVELS[entry.level] ? entry.level : 'log',
                message: entry.message,
                color: entry.color || null,
                timestamp: Number.isFinite(entry.timestamp) ? entry.timestamp : Date.now()
            }));

        const highestEntryId = this.entries.reduce((max, entry) => Math.max(max, entry.id), 0);
        this.nextEntryId = Math.max(previousState?.nextEntryId || 1, highestEntryId + 1);
        this.nextTabId = Math.max(1, previousState?.nextTabId || 1);

        const restoredTabs = Array.isArray(previousState?.tabs) ? previousState.tabs : [];
        this.tabs = restoredTabs.map((tab) => this._sanitizeTab(tab));
        if (!this.tabs.length) this.tabs.push(this._createTab());

        this.activeTabId = this.tabs.some((tab) => tab.id === previousState?.activeTabId)
            ? previousState.activeTabId
            : this.tabs[0].id;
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
                height:calc(100% + 20px); min-height:180px; margin:-10px -12px;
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

        if (event.key === 'Enter') {
            const command = input.value.trim();
            if (!command) return;
            this.log(`> ${command}`, LEVELS.command.color, 'command');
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
        add.textContent = '+';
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

        const count = tab.filters.size;
        filterButton.textContent = count === FILTER_LEVELS.length
            ? 'Filters'
            : `Filters ${count}/${FILTER_LEVELS.length}`;
        filterButton.title = count === FILTER_LEVELS.length
            ? 'Filter console output'
            : `${count} of ${FILTER_LEVELS.length} output types visible`;

        const wasHidden = filterMenu.hidden;
        filterMenu.innerHTML = '';

        const heading = document.createElement('div');
        heading.className = 'dev-console-filter-heading';
        const label = document.createElement('span');
        label.textContent = 'Output types';
        const actions = document.createElement('div');
        actions.className = 'dev-console-filter-actions';

        for (const [text, levels] of [['All', FILTER_LEVELS], ['None', []]]) {
            const action = document.createElement('button');
            action.className = 'dev-console-filter-action';
            action.type = 'button';
            action.textContent = text;
            action.addEventListener('click', () => {
                tab.filters = new Set(levels);
                this._syncViews({ scrollToBottom: true, preserveFilterMenu: true });
            });
            actions.appendChild(action);
        }
        heading.append(label, actions);
        filterMenu.appendChild(heading);

        for (const level of FILTER_LEVELS) {
            const meta = LEVELS[level];
            const option = document.createElement('button');
            option.className = 'dev-console-filter-option';
            option.type = 'button';
            option.setAttribute('aria-pressed', String(tab.filters.has(level)));

            const check = document.createElement('span');
            check.className = 'dev-console-filter-check';
            check.textContent = tab.filters.has(level) ? '✓' : '';
            const text = document.createElement('span');
            text.textContent = meta.label;
            const dot = document.createElement('span');
            dot.className = 'dev-console-level-dot';
            dot.style.background = meta.color;

            option.append(check, text, dot);
            option.addEventListener('click', () => {
                if (tab.filters.has(level)) tab.filters.delete(level);
                else tab.filters.add(level);
                this._syncViews({ scrollToBottom: true, preserveFilterMenu: true });
            });
            filterMenu.appendChild(option);
        }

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
                : 'All output types are hidden. Open Filters to select one.';
            fragment.appendChild(empty);
        }
        output.appendChild(fragment);
        if (scrollToBottom) this._scrollToBottom(root);
    }

    _entryVisible(entry, tab = this._activeTab()) {
        if (!tab || entry.id <= tab.clearedThrough || !tab.filters.has(entry.level)) return false;
        const query = tab.searchQuery.trim().toLocaleLowerCase();
        if (!query) return true;
        const meta = LEVELS[entry.level] || LEVELS.log;
        return `${entry.message} ${entry.level} ${meta.label} ${meta.badge}`
            .toLocaleLowerCase()
            .includes(query);
    }

    _createLine(entry) {
        const meta = LEVELS[entry.level] || LEVELS.log;
        const line = document.createElement('div');
        line.className = `dev-console-line dev-console-line-${entry.level}`;
        line.dataset.entryId = String(entry.id);

        const time = document.createElement('span');
        time.className = 'dev-console-time';
        time.textContent = new Date(entry.timestamp).toLocaleTimeString([], {
            hour12: false,
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });

        const badge = document.createElement('span');
        badge.className = 'dev-console-badge';
        badge.textContent = meta.badge;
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

    log(message, color = null, level = 'log') {
        level = LEVELS[level] ? level : 'log';
        const entry = {
            id: this.nextEntryId++,
            level,
            message: String(message),
            color,
            timestamp: Date.now()
        };
        this.entries.push(entry);

        let removed = null;
        if (this.entries.length > this.maxLines) removed = this.entries.shift();

        this._pruneViews();
        const tab = this._activeTab();
        for (const root of this.views) {
            const output = root._els.output;
            const nearBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 36;
            output.querySelector('.dev-console-empty')?.remove();
            if (removed) {
                output.querySelector(`[data-entry-id="${removed.id}"]`)?.remove();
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

    clearActiveTab() {
        const tab = this._activeTab();
        if (!tab) return;
        this._clearTab(tab.id);
    }

    _clearTab(tabId) {
        const tab = this.tabs.find((candidate) => candidate.id === tabId);
        if (!tab) return false;
        tab.clearedThrough = this.entries.at(-1)?.id || tab.clearedThrough;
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
        this.registerCommand('help', () => {
            this.log('Available commands:', '#67d8ef', 'info');
            this.commands.forEach((cmd, name) => {
                this.log(`  ${name}: ${cmd.help}`, '#cbd5e1', 'log');
            });
        }, 'List all available commands', { owner: 'core.console' });

        this.registerCommand('clear', () => {
            this.clearActiveTab();
        }, 'Clear output in the active console tab', { owner: 'core.console' });

        this.registerCommand('echo', (args) => {
            this.log(args.join(' '));
        }, 'Print text to the console', { owner: 'core.console' });

        this.registerCommand('reload', () => {
            location.reload();
        }, 'Reload the page', { owner: 'core.console' });

        this.registerCommand('mod', async (args) => {
            const [sub, ...rest] = args;
            const modules = this.grid.modules;
            const target = rest[0];

            // 'mod reload core.console' replaces this manager mid-command;
            // report outcomes through whichever manager is live afterwards.
            const say = (msg, color, level = 'log') =>
                (this.grid.modules.get('core.console')?.manager ?? this).log(msg, color, level);

            try {
                switch (sub) {
                    case 'list': {
                        for (const { id, state, manifest } of modules.list()) {
                            const source = manifest?.source ? ` <- ${manifest.source}` : '';
                            say(`  ${id} [${state}]${source}`, state === 'active' ? '#5ee6a8' : '#ffbd66');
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
                        await modules.setEnabled(target, true);
                        say(`Enabled ${target}`, '#5ee6a8');
                        break;
                    case 'disable':
                        await modules.setEnabled(target, false);
                        say(`Disabled ${target}`, '#5ee6a8');
                        break;
                    default:
                        say('Usage: mod list | install <url> | uninstall <id> | load <url> | unload <id> | reload <id> | enable <id> | disable <id>', '#67d8ef', 'info');
                }
            } catch (e) {
                say(`mod ${sub || ''}: ${e.message}`, '#ff7272', 'error');
            }
        }, 'Manage modules at runtime: mod list | install <url> | unload <id> | reload <id> | ...', { owner: 'core.console' });
    }

    // Register a console command. Pass { owner: '<module id>' } so the
    // command is purged automatically when that module unloads. A command
    // owned by a different module is not silently overwritten.
    // Returns an unregister function (null if refused).
    registerCommand(name, callback, help = 'No description', { owner = null } = {}) {
        const existing = this.commands.get(name);
        if (existing && (existing.owner ?? null) !== (owner ?? null)) {
            this.log(
                `Command '${name}' already registered by '${existing.owner || 'core.console'}'; ` +
                `registration by '${owner || 'unknown'}' refused`,
                '#ffbd66',
                'warn'
            );
            return null;
        }
        this.commands.set(name, { callback, help, owner });
        return () => this.unregisterCommand(name);
    }

    unregisterCommand(name) {
        this.commands.delete(name);
    }

    // Drop every command a module contributed (invoked on module unload).
    purgeCommandsByOwner(owner) {
        if (!owner) return;
        for (const [name, cmd] of [...this.commands]) {
            if (cmd.owner === owner) this.commands.delete(name);
        }
    }

    async executeCommand(input) {
        const parts = input.trim().split(/\s+/);
        const name = parts[0];
        const args = parts.slice(1);
        const command = this.commands.get(name);

        if (!command) {
            this.log(`Unknown command: '${name}'`, '#ff7272', 'error');
            return;
        }

        try {
            await command.callback(args);
        } catch (e) {
            this.log(`Error executing '${name}': ${e.message}`, '#ff7272', 'error');
        }
    }
}
