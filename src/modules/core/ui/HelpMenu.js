import { HELP_PAGES, getHelpPage } from './HelpContent.js';

/**
 * HelpMenu - a window (H key, rebindable as 'toggleHelp') with in-app
 * documentation: controls, features, and how-tos.
 *
 * Works like a tiny browser: the user opens as many tabs as they want
 * (each showing one help page), every tab keeps its own back/forward
 * history, the tab strip scrolls horizontally, a search box finds pages
 * by content, and a Home button returns the current tab to the topic
 * index.
 *
 * Registered as window kind 'help' so a placed-in-world copy can be
 * rebuilt after reload or adopted by peers.
 */
export class HelpMenu {
    constructor(grid, windowManager) {
        this.grid = grid;
        this.windowManager = windowManager;
    }

    init() {
        this._injectStyles();

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('KeyH', 'toggleHelp');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleHelp', this._toggleHandler);
        }

        this.windowManager?.registerKind?.('help', (params) => this._buildOptions(params));
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleHelp', this._toggleHandler);
            this._toggleHandler = null;
        }
        document.getElementById('help-menu-styles')?.remove();
    }

    toggle() {
        // H toggles the desktop copy only; copies placed into 3D space stay.
        const desktopWin = [...this.windowManager.windows].find(
            (w) => w.kind === 'help' && !w.entityId
        );
        if (desktopWin) {
            if (desktopWin.minimized) desktopWin.activate();
            else desktopWin.close();
            return;
        }

        const params = {};
        this.windowManager.create({
            ...this._buildOptions(params),
            x: Math.max(20, Math.round(window.innerWidth / 2 - 290)),
            y: 70,
            kind: 'help',
            params
        });
    }

    // Window-kind builder: returns create() options with the help browser.
    _buildOptions(params = {}) {
        const root = document.createElement('div');
        root.className = 'help-body';

        // Each tab is { history: [pageId, ...], pos } — its own back/forward
        // stack. Accepts the older { pageId } param shape from persisted
        // windows as a single-entry history.
        const validId = (id) => id === 'home' || !!getHelpPage(id);
        const tabs = (Array.isArray(params?.tabs) ? params.tabs : []).map((t) => {
            const history = (Array.isArray(t?.history) ? t.history : [t?.pageId]).filter(validId);
            if (!history.length) history.push('home');
            const pos = Math.min(Math.max(0, t?.pos ?? history.length - 1), history.length - 1);
            return { history, pos };
        });
        if (!tabs.length) tabs.push({ history: ['home'], pos: 0 });

        root._help = {
            tabs,
            active: Math.min(Math.max(0, params?.active ?? 0), tabs.length - 1),
            query: ''
        };
        // Kept in sync with the tab state so a window placed into the world
        // (or reloaded from persistence) reopens on the same pages.
        root._paramsRef = params;

        this._buildFrame(root);
        this._sync(root);

        return { title: 'Help', content: root, width: 580, height: 540 };
    }

    // Static frame: toolbar (home + search), tab strip, page area.
    _buildFrame(root) {
        root.innerHTML = '';

        const toolbar = document.createElement('div');
        toolbar.className = 'help-toolbar';

        const backBtn = document.createElement('button');
        backBtn.className = 'help-nav-btn';
        backBtn.title = 'Back';
        backBtn.textContent = '◀';
        backBtn.onclick = () => this._back(root);

        const fwdBtn = document.createElement('button');
        fwdBtn.className = 'help-nav-btn';
        fwdBtn.title = 'Forward';
        fwdBtn.textContent = '▶';
        fwdBtn.onclick = () => this._forward(root);

        const homeBtn = document.createElement('button');
        homeBtn.className = 'help-home-btn';
        homeBtn.title = 'Back to the topic index';
        homeBtn.textContent = '🏠 Home';
        homeBtn.onclick = () => this._navigate(root, 'home');

        const search = document.createElement('input');
        search.className = 'help-search';
        search.type = 'text';
        search.placeholder = '🔍 Search help…';
        search.oninput = () => {
            root._help.query = search.value;
            this._renderPage(root);
        };
        search.onkeydown = (e) => {
            if (e.key === 'Escape') {
                // Blur changes document.activeElement before the key event
                // reaches the global input controller. Consume Escape here so
                // clearing Help search does not also open the main menu.
                e.preventDefault();
                e.stopPropagation();
                search.value = '';
                root._help.query = '';
                this._renderPage(root);
                search.blur();
            } else if (e.key === 'Enter') {
                const first = this._search(root._help.query.trim())[0];
                if (first) this._navigate(root, first.page.id);
            }
        };

        toolbar.append(backBtn, fwdBtn, homeBtn, search);

        const tabstrip = document.createElement('div');
        tabstrip.className = 'help-tabs';

        const page = document.createElement('div');
        page.className = 'help-page';

        // Mouse back/forward buttons navigate the active tab, like a browser.
        root.addEventListener('mouseup', (e) => {
            if (e.button === 3) { e.preventDefault(); this._back(root); }
            if (e.button === 4) { e.preventDefault(); this._forward(root); }
        });

        root.append(toolbar, tabstrip, page);
        root._els = { search, tabstrip, page, backBtn, fwdBtn };
    }

    _sync(root) {
        this._syncParams(root);
        this._syncNavButtons(root);
        this._renderTabs(root);
        this._renderPage(root);
    }

    _syncParams(root) {
        if (!root._paramsRef) return;
        root._paramsRef.tabs = root._help.tabs.map((t) => ({
            pageId: t.history[t.pos],
            history: [...t.history],
            pos: t.pos
        }));
        root._paramsRef.active = root._help.active;
    }

    _syncNavButtons(root) {
        const tab = root._help.tabs[root._help.active];
        root._els.backBtn.disabled = tab.pos === 0;
        root._els.fwdBtn.disabled = tab.pos >= tab.history.length - 1;
    }

    _clearQuery(root) {
        root._help.query = '';
        root._els.search.value = '';
    }

    // --- Tab operations ---

    // Navigating drops any forward entries, like a browser.
    _navigate(root, pageId) {
        const tab = root._help.tabs[root._help.active];
        if (tab.history[tab.pos] !== pageId) {
            tab.history = tab.history.slice(0, tab.pos + 1);
            tab.history.push(pageId);
            tab.pos = tab.history.length - 1;
        }
        this._clearQuery(root);
        this._sync(root);
    }

    _back(root) {
        const tab = root._help.tabs[root._help.active];
        if (tab.pos === 0) return;
        tab.pos -= 1;
        this._clearQuery(root);
        this._sync(root);
    }

    _forward(root) {
        const tab = root._help.tabs[root._help.active];
        if (tab.pos >= tab.history.length - 1) return;
        tab.pos += 1;
        this._clearQuery(root);
        this._sync(root);
    }

    _openTab(root, pageId) {
        root._help.tabs.push({ history: [pageId], pos: 0 });
        root._help.active = root._help.tabs.length - 1;
        this._clearQuery(root);
        this._sync(root);
    }

    _closeTab(root, index) {
        const state = root._help;
        state.tabs.splice(index, 1);
        if (!state.tabs.length) state.tabs.push({ history: ['home'], pos: 0 });
        if (index < state.active) state.active -= 1;
        state.active = Math.min(state.active, state.tabs.length - 1);
        this._clearQuery(root);
        this._sync(root);
    }

    _renderTabs(root) {
        const { tabstrip } = root._els;
        const state = root._help;
        tabstrip.innerHTML = '';

        state.tabs.forEach((tab, i) => {
            const el = document.createElement('div');
            el.className = 'help-tab' + (i === state.active ? ' active' : '');

            const title = document.createElement('span');
            title.className = 'help-tab-title';
            title.textContent = this._pageTitle(tab.history[tab.pos]);

            const close = document.createElement('span');
            close.className = 'help-tab-close';
            close.textContent = '×';
            close.title = 'Close tab';
            close.onclick = (e) => {
                e.stopPropagation();
                this._closeTab(root, i);
            };

            el.append(title, close);
            el.onclick = () => {
                state.active = i;
                this._clearQuery(root);
                this._sync(root);
            };
            // Middle-click closes, like a browser tab.
            el.onauxclick = (e) => {
                if (e.button === 1) this._closeTab(root, i);
            };
            tabstrip.appendChild(el);
        });

        const add = document.createElement('button');
        add.className = 'help-tab-add';
        add.textContent = '+';
        add.title = 'New tab';
        add.onclick = () => this._openTab(root, 'home');
        tabstrip.appendChild(add);

        tabstrip.querySelector('.help-tab.active')
            ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }

    _pageTitle(pageId) {
        if (pageId === 'home') return 'Home';
        const page = getHelpPage(pageId);
        return page ? `${page.icon} ${page.title}` : pageId;
    }

    // --- Page rendering ---

    _renderPage(root) {
        const { page } = root._els;
        const state = root._help;
        page.innerHTML = '';
        page.scrollTop = 0;

        const query = state.query.trim();
        if (query) {
            this._renderSearchResults(root, query);
            return;
        }

        const tab = state.tabs[state.active];
        const pageId = tab.history[tab.pos];
        if (pageId === 'home') {
            this._renderHome(root);
            return;
        }

        const pageDef = getHelpPage(pageId);
        if (!pageDef) {
            page.innerHTML = '<div class="help-empty">Page not found</div>';
            return;
        }

        const article = document.createElement('article');
        article.className = 'help-article';

        const heading = document.createElement('h2');
        heading.className = 'help-page-title';
        heading.textContent = `${pageDef.icon} ${pageDef.title}`;
        article.appendChild(heading);

        if (pageDef.build) {
            article.appendChild(pageDef.build(this.grid));
        } else {
            const bodyEl = document.createElement('div');
            bodyEl.innerHTML = pageDef.html;
            article.appendChild(bodyEl);
        }
        page.appendChild(article);
    }

    _renderHome(root) {
        const { page } = root._els;

        const hero = document.createElement('div');
        hero.className = 'help-hero';
        hero.innerHTML = `
            <h2>Welcome to Grid</h2>
            <p>A local-first 3D spatial computing environment. Pick a topic below, use the search box,
            or open extra tabs with <strong>+</strong> to keep several pages handy.</p>
        `;
        page.appendChild(hero);

        const topics = document.createElement('div');
        topics.className = 'help-topic-grid';
        for (const p of HELP_PAGES) {
            const card = document.createElement('button');
            card.className = 'help-topic-card';
            card.title = 'Open · middle-click for a new tab';

            const icon = document.createElement('span');
            icon.className = 'help-topic-icon';
            icon.textContent = p.icon;
            const name = document.createElement('span');
            name.className = 'help-topic-name';
            name.textContent = p.title;
            const blurb = document.createElement('span');
            blurb.className = 'help-topic-blurb';
            blurb.textContent = p.blurb;

            card.append(icon, name, blurb);
            card.onclick = () => this._navigate(root, p.id);
            card.onauxclick = (e) => {
                if (e.button === 1) this._openTab(root, p.id);
            };
            topics.appendChild(card);
        }
        page.appendChild(topics);
    }

    // --- Search ---

    _pageText(pageDef) {
        if (pageDef._text == null) {
            if (pageDef.html) {
                const tmp = document.createElement('div');
                tmp.innerHTML = pageDef.html;
                pageDef._text = tmp.textContent.replace(/\s+/g, ' ').trim();
            } else {
                pageDef._text = (pageDef.searchText || pageDef.blurb || '').replace(/\s+/g, ' ').trim();
            }
        }
        return pageDef._text;
    }

    _search(query) {
        const q = query.toLowerCase();
        if (!q) return [];

        const results = [];
        for (const pageDef of HELP_PAGES) {
            const text = this._pageText(pageDef);
            const inTitle = pageDef.title.toLowerCase().includes(q);
            const inKeywords = (pageDef.keywords || []).some((k) => k.includes(q));
            const idx = text.toLowerCase().indexOf(q);
            if (!inTitle && !inKeywords && idx === -1) continue;

            results.push({
                page: pageDef,
                score: inTitle ? 0 : (inKeywords ? 1 : 2),
                matchIndex: idx,
                text
            });
        }
        return results.sort((a, b) => a.score - b.score);
    }

    _renderSearchResults(root, query) {
        const { page } = root._els;
        const results = this._search(query);

        const header = document.createElement('div');
        header.className = 'help-search-header';
        header.textContent = results.length
            ? `${results.length} result${results.length === 1 ? '' : 's'} for “${query}”`
            : `No results for “${query}”`;
        page.appendChild(header);

        for (const result of results) {
            const row = document.createElement('div');
            row.className = 'help-result';
            row.onclick = () => this._navigate(root, result.page.id);

            const top = document.createElement('div');
            top.className = 'help-result-top';

            const title = document.createElement('span');
            title.className = 'help-result-title';
            title.textContent = `${result.page.icon} ${result.page.title}`;

            const newTab = document.createElement('button');
            newTab.className = 'help-result-newtab';
            newTab.textContent = '↗';
            newTab.title = 'Open in a new tab';
            newTab.onclick = (e) => {
                e.stopPropagation();
                this._openTab(root, result.page.id);
            };

            top.append(title, newTab);
            row.append(top, this._buildSnippet(result, query));
            page.appendChild(row);
        }
    }

    // Snippet around the first content match, with the match highlighted.
    _buildSnippet(result, query) {
        const snippet = document.createElement('div');
        snippet.className = 'help-result-snippet';

        if (result.matchIndex === -1) {
            snippet.textContent = result.page.blurb;
            return snippet;
        }

        const { text, matchIndex } = result;
        const start = Math.max(0, matchIndex - 40);
        const end = Math.min(text.length, matchIndex + query.length + 90);

        if (start > 0) snippet.appendChild(document.createTextNode('…'));
        snippet.appendChild(document.createTextNode(text.slice(start, matchIndex)));
        const mark = document.createElement('mark');
        mark.textContent = text.slice(matchIndex, matchIndex + query.length);
        snippet.appendChild(mark);
        snippet.appendChild(document.createTextNode(text.slice(matchIndex + query.length, end)));
        if (end < text.length) snippet.appendChild(document.createTextNode('…'));

        return snippet;
    }

    _injectStyles() {
        if (document.getElementById('help-menu-styles')) return;

        const style = document.createElement('style');
        style.id = 'help-menu-styles';
        style.textContent = `
            .help-body {
                display: flex;
                flex-direction: column;
                gap: 8px;
                height: 100%;
                font-family: 'Inter', system-ui, sans-serif;
            }

            .help-toolbar {
                display: flex;
                gap: 8px;
                align-items: center;
                flex-shrink: 0;
            }
            .help-nav-btn {
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.15);
                color: rgba(255,255,255,0.75);
                padding: 6px 9px;
                border-radius: 6px;
                cursor: pointer;
                font-size: 10px;
                line-height: 1.3;
                flex-shrink: 0;
            }
            .help-nav-btn:hover:not(:disabled) {
                background: rgba(255,255,255,0.15);
                color: #fff;
            }
            .help-nav-btn:disabled {
                opacity: 0.35;
                cursor: default;
            }
            .help-home-btn {
                background: rgba(99,102,241,0.2);
                border: 1px solid rgba(99,102,241,0.4);
                color: #c7d2fe;
                padding: 6px 12px;
                border-radius: 6px;
                cursor: pointer;
                font-size: 12px;
                font-weight: 600;
                white-space: nowrap;
                flex-shrink: 0;
            }
            .help-home-btn:hover { background: rgba(99,102,241,0.35); }
            .help-search {
                flex: 1;
                min-width: 0;
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.2);
                border-radius: 6px;
                color: #fff;
                font-size: 13px;
                font-family: inherit;
                padding: 6px 10px;
            }
            .help-search:focus {
                outline: none;
                border-color: rgba(99,102,241,0.6);
            }
            .help-search::placeholder { color: rgba(255,255,255,0.35); }

            /* Tab strip: scrolls horizontally when tabs overflow. */
            .help-tabs {
                display: flex;
                gap: 4px;
                align-items: center;
                flex-shrink: 0;
                border-bottom: 1px solid rgba(255,255,255,0.1);
                padding-bottom: 6px;
                overflow-x: auto;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
            }
            .help-tabs::-webkit-scrollbar { height: 5px; }
            .help-tabs::-webkit-scrollbar-track { background: transparent; }
            .help-tabs::-webkit-scrollbar-thumb { background: #555; border-radius: 3px; }

            .help-tab {
                display: flex;
                align-items: center;
                gap: 6px;
                background: transparent;
                color: rgba(255,255,255,0.55);
                font-size: 12px;
                font-weight: 600;
                padding: 5px 8px 5px 12px;
                border-radius: 6px;
                cursor: pointer;
                flex-shrink: 0;
                max-width: 170px;
                user-select: none;
            }
            .help-tab:hover { background: rgba(255,255,255,0.08); color: #fff; }
            .help-tab.active {
                background: rgba(99,102,241,0.25);
                color: #c7d2fe;
            }
            .help-tab-title {
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .help-tab-close {
                color: rgba(255,255,255,0.4);
                border-radius: 4px;
                padding: 0 4px;
                line-height: 1.2;
                flex-shrink: 0;
            }
            .help-tab-close:hover {
                background: rgba(255,255,255,0.15);
                color: #fff;
            }
            .help-tab-add {
                background: transparent;
                border: none;
                color: rgba(255,255,255,0.55);
                font-size: 15px;
                font-weight: 600;
                padding: 3px 10px;
                border-radius: 6px;
                cursor: pointer;
                flex-shrink: 0;
            }
            .help-tab-add:hover { background: rgba(255,255,255,0.08); color: #fff; }

            .help-page {
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
                padding-right: 4px;
            }
            .help-page::-webkit-scrollbar { width: 5px; }
            .help-page::-webkit-scrollbar-track { background: transparent; }
            .help-page::-webkit-scrollbar-thumb { background: #555; border-radius: 3px; }

            /* Home */
            .help-hero h2 {
                margin: 4px 0 6px 0;
                font-size: 18px;
                color: #fff;
            }
            .help-hero p {
                margin: 0 0 12px 0;
                font-size: 13px;
                color: rgba(255,255,255,0.6);
                line-height: 1.5;
            }
            .help-topic-grid {
                display: grid;
                grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
                gap: 8px;
            }
            .help-topic-card {
                display: flex;
                flex-direction: column;
                gap: 3px;
                text-align: left;
                background: rgba(255,255,255,0.03);
                border: 1px solid rgba(255,255,255,0.08);
                border-radius: 8px;
                padding: 10px 12px;
                cursor: pointer;
                color: inherit;
                font-family: inherit;
            }
            .help-topic-card:hover {
                background: rgba(99,102,241,0.12);
                border-color: rgba(99,102,241,0.5);
            }
            .help-topic-icon { font-size: 18px; }
            .help-topic-name {
                font-size: 13px;
                font-weight: 600;
                color: #fff;
            }
            .help-topic-blurb {
                font-size: 11px;
                color: rgba(255,255,255,0.5);
                line-height: 1.4;
            }

            /* Article */
            .help-page-title {
                margin: 2px 0 10px 0;
                font-size: 17px;
                color: #fff;
            }
            .help-article {
                font-size: 13px;
                line-height: 1.55;
                color: rgba(255,255,255,0.8);
            }
            .help-article h3 {
                font-size: 11px;
                text-transform: uppercase;
                letter-spacing: 1px;
                color: rgba(255,255,255,0.4);
                margin: 16px 0 6px 0;
            }
            .help-article p { margin: 6px 0; }
            .help-article ul, .help-article ol {
                margin: 6px 0;
                padding-left: 20px;
            }
            .help-article li { margin: 4px 0; }
            .help-article kbd {
                display: inline-block;
                background: rgba(255,255,255,0.1);
                border: 1px solid rgba(255,255,255,0.2);
                border-bottom-width: 2px;
                border-radius: 4px;
                padding: 1px 6px;
                font-size: 11px;
                font-weight: 600;
                font-family: inherit;
                color: #fff;
                line-height: 1.4;
            }
            .help-article code {
                background: rgba(255,255,255,0.08);
                border-radius: 4px;
                padding: 1px 5px;
                font-size: 12px;
            }
            .help-article strong { color: #fff; }
            .help-article em { color: #c7d2fe; font-style: normal; }
            .help-note {
                background: rgba(99,102,241,0.1);
                border-left: 3px solid rgba(99,102,241,0.6);
                border-radius: 0 6px 6px 0;
                padding: 8px 10px;
                margin-top: 12px;
                color: rgba(255,255,255,0.7);
                font-size: 12px;
            }
            .help-table {
                border-collapse: collapse;
                width: 100%;
                margin: 6px 0;
            }
            .help-table td {
                padding: 5px 8px;
                border-bottom: 1px solid rgba(255,255,255,0.06);
                vertical-align: top;
            }
            .help-keys-cell { white-space: nowrap; width: 1%; }

            /* Search results */
            .help-search-header {
                font-size: 12px;
                color: rgba(255,255,255,0.5);
                margin: 2px 0 8px 0;
            }
            .help-result {
                background: rgba(255,255,255,0.03);
                border: 1px solid rgba(255,255,255,0.08);
                border-radius: 8px;
                padding: 8px 10px;
                margin-bottom: 6px;
                cursor: pointer;
            }
            .help-result:hover {
                background: rgba(99,102,241,0.12);
                border-color: rgba(99,102,241,0.5);
            }
            .help-result-top {
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 6px;
            }
            .help-result-title {
                font-size: 13px;
                font-weight: 600;
                color: #fff;
            }
            .help-result-newtab {
                background: rgba(255,255,255,0.08);
                border: 1px solid rgba(255,255,255,0.15);
                color: rgba(255,255,255,0.7);
                border-radius: 5px;
                padding: 1px 7px;
                cursor: pointer;
                font-size: 12px;
                flex-shrink: 0;
            }
            .help-result-newtab:hover { background: rgba(99,102,241,0.35); color: #fff; }
            .help-result-snippet {
                font-size: 12px;
                color: rgba(255,255,255,0.55);
                margin-top: 4px;
                line-height: 1.5;
            }
            .help-result-snippet mark {
                background: rgba(99,102,241,0.4);
                color: #fff;
                border-radius: 3px;
                padding: 0 2px;
            }

            .help-empty {
                color: rgba(255,255,255,0.4);
                text-align: center;
                padding: 20px;
            }
        `;
        document.head.appendChild(style);
    }
}
