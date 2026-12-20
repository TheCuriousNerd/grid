// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { HELP_PAGES, getHelpPage } from './HelpContent.js';
import { isHelpPageId } from './HelpRegistry.js';
import { openOutboundLink, safeOutboundUrl } from './OutboundLinks.js';
import { GRID_PRODUCT_NAME } from '../../../core/appInfo.js';
import {
    appendIconLabel,
    isGridIconToken,
    renderIconValue,
    setGridIcon
} from './icons/GridIcon.js';
import {
    captureTabStripOffset,
    enableTabStripWheelScroll,
    restoreTabStripOffset
} from './TabStripScroll.js';

const MAX_HELP_TABS = 12;
const MAX_HELP_HISTORY = 64;

export function normalizeHelpWindowState(params = {}) {
    const validId = (id) => id === 'home' || isHelpPageId(id);
    const tabs = (Array.isArray(params?.tabs) ? params.tabs : [])
        .slice(0, MAX_HELP_TABS)
        .map((tab) => {
            const source = Array.isArray(tab?.history) ? tab.history : [tab?.pageId];
            const hasExplicitPos = tab?.pos !== null
                && tab?.pos !== ''
                && Number.isFinite(Number(tab?.pos));
            const requestedPos = hasExplicitPos ? Math.trunc(Number(tab.pos)) : source.length - 1;
            const sourcePos = Math.min(Math.max(0, requestedPos), Math.max(0, source.length - 1));

            // Placed-window params can originate from a peer. Inspect only a
            // small neighborhood around the current entry before filtering so
            // a huge or sparse history cannot force unbounded renderer work.
            const inspectStart = Math.max(0, sourcePos - (MAX_HELP_HISTORY - 1));
            const inspectEnd = Math.min(source.length, sourcePos + MAX_HELP_HISTORY);
            let entries = [];
            for (let index = inspectStart; index < inspectEnd; index += 1) {
                if (validId(source[index])) entries.push({ id: source[index], index });
            }
            if (!entries.length) return { history: ['home'], pos: 0 };

            // Translate the persisted source index through invalid entries.
            // If the current entry is invalid, use the nearest valid back
            // entry, or the first forward entry when no back entry exists.
            let pos = 0;
            for (let index = 0; index < entries.length; index += 1) {
                if (entries[index].index > sourcePos) break;
                pos = index;
            }

            if (entries.length > MAX_HELP_HISTORY) {
                const preferredStart = Math.max(0, pos - Math.floor((MAX_HELP_HISTORY - 1) / 2));
                const start = Math.min(preferredStart, entries.length - MAX_HELP_HISTORY);
                entries = entries.slice(start, start + MAX_HELP_HISTORY);
                pos -= start;
            }
            return { history: entries.map((entry) => entry.id), pos };
        });
    if (!tabs.length) tabs.push({ history: ['home'], pos: 0 });

    return {
        tabs,
        active: Math.min(Math.max(0, Math.trunc(Number(params?.active)) || 0), tabs.length - 1)
    };
}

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
    constructor(grid, windowManager, helpRegistry = null) {
        this.grid = grid;
        this.windowManager = windowManager;
        this.helpRegistry = helpRegistry;
        this.roots = new Set();
        this._pageTextCache = new WeakMap();
    }

    init() {
        this._injectStyles();

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('KeyH', 'toggleHelp');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleHelp', this._toggleHandler);
        }

        this._disposeKind = this.windowManager?.registerKind?.(
            'help',
            (params) => this._buildOptions(params)
        );

        this._pagesChangedHandler = () => {
            for (const root of this.roots) this._sync(root);
        };
        this.grid.modules.on?.('help:pages-changed', this._pagesChangedHandler);
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleHelp', this._toggleHandler);
            this._toggleHandler = null;
        }
        if (this._pagesChangedHandler) {
            this.grid.modules.off?.('help:pages-changed', this._pagesChangedHandler);
            this._pagesChangedHandler = null;
        }
        this._disposeKind?.();
        this._disposeKind = null;
        for (const root of this.roots) this._disposePageView(root);
        this.roots.clear();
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
            x: Math.max(20, Math.round(window.innerWidth / 2 - 310)),
            y: 70,
            kind: 'help',
            params
        });
    }

    openPage(pageId, { newTab = false } = {}) {
        if (pageId !== 'home' && (!isHelpPageId(pageId) || !this._getPage(pageId))) return false;

        const desktopWin = [...this.windowManager.windows].find(
            (win) => win.kind === 'help' && !win.entityId
        );
        if (desktopWin) {
            if (desktopWin.minimized) desktopWin.activate();
            const root = desktopWin.body?.querySelector?.('.help-body');
            if (root?._help) {
                return newTab
                    ? this._openTab(root, pageId)
                    : this._navigate(root, pageId);
            }
        }

        const params = {
            tabs: [{ pageId, history: [pageId], pos: 0 }],
            active: 0
        };
        this.windowManager.create({
            ...this._buildOptions(params),
            x: Math.max(20, Math.round(window.innerWidth / 2 - 310)),
            y: 70,
            kind: 'help',
            params
        });
        return true;
    }

    _getPage(pageId) {
        return this.helpRegistry?.getPage(pageId) || getHelpPage(pageId);
    }

    _listPages() {
        return this.helpRegistry?.listPages() || HELP_PAGES;
    }

    // Window-kind builder: returns create() options with the help browser.
    _buildOptions(params = {}) {
        const paramsRef = params && typeof params === 'object' && !Array.isArray(params)
            ? params
            : {};
        const root = document.createElement('div');
        root.className = 'help-body';

        // Each tab is { history: [pageId, ...], pos } — its own back/forward
        // stack. Accepts the older { pageId } param shape from persisted
        // windows as a single-entry history.
        const state = normalizeHelpWindowState(paramsRef);

        root._help = {
            ...state,
            query: ''
        };
        // Kept in sync with the tab state so a window placed into the world
        // (or reloaded from persistence) reopens on the same pages.
        root._paramsRef = paramsRef;
        this.roots.add(root);

        this._buildFrame(root);
        this._sync(root);

        return {
            title: 'Help',
            content: root,
            contentPadding: false,
            width: 620,
            height: 580,
            onDispose: () => {
                this._disposePageView(root);
                this.roots.delete(root);
            }
        };
    }

    // Static frame: toolbar (home + search), tab strip, page area.
    _buildFrame(root) {
        root.innerHTML = '';

        const toolbar = document.createElement('div');
        toolbar.className = 'help-toolbar';

        const backBtn = document.createElement('button');
        backBtn.className = 'help-nav-btn';
        backBtn.title = 'Back';
        setGridIcon(backBtn, 'chevronLeft', { size: 16 });
        backBtn.onclick = () => this._back(root);

        const fwdBtn = document.createElement('button');
        fwdBtn.className = 'help-nav-btn';
        fwdBtn.title = 'Forward';
        setGridIcon(fwdBtn, 'chevronRight', { size: 16 });
        fwdBtn.onclick = () => this._forward(root);

        const homeBtn = document.createElement('button');
        homeBtn.className = 'help-home-btn';
        homeBtn.title = 'Back to the topic index';
        appendIconLabel(homeBtn, 'home', 'Home', { size: 16 });
        homeBtn.onclick = () => this._navigate(root, 'home');

        const search = document.createElement('input');
        search.className = 'help-search';
        search.type = 'text';
        search.placeholder = 'Search help…';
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

        const tourBtn = document.createElement('button');
        tourBtn.type = 'button';
        tourBtn.className = 'help-tour-btn';
        tourBtn.title = 'Reopen the welcome tour';
        tourBtn.setAttribute('aria-label', 'Reopen the welcome tour');
        appendIconLabel(tourBtn, 'sparkles', 'Tour', { size: 16 });
        tourBtn.onclick = () => this._openTutorial();

        toolbar.append(backBtn, fwdBtn, homeBtn, search, tourBtn);

        const tabstrip = document.createElement('div');
        tabstrip.className = 'help-tabs';
        enableTabStripWheelScroll(tabstrip);

        const page = document.createElement('div');
        page.className = 'help-page';
        const handleLink = (event) => this._handlePageLink(root, event);
        page.addEventListener('click', handleLink);
        page.addEventListener('auxclick', handleLink);

        // Mouse back/forward buttons navigate the active tab, like a browser.
        root.addEventListener('mouseup', (e) => {
            if (e.button === 3) { e.preventDefault(); this._back(root); }
            if (e.button === 4) { e.preventDefault(); this._forward(root); }
        });

        root.append(toolbar, tabstrip, page);
        root._els = { search, tabstrip, page, backBtn, fwdBtn };
    }

    _openTutorial() {
        return !!this.grid.modules.get('core.ui')?.api?.openTutorial?.();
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
        if (pageId !== 'home' && !isHelpPageId(pageId)) return false;
        const tab = root._help.tabs[root._help.active];
        if (tab.history[tab.pos] !== pageId) {
            tab.history = tab.history.slice(0, tab.pos + 1);
            tab.history.push(pageId);
            if (tab.history.length > MAX_HELP_HISTORY) tab.history.shift();
            tab.pos = tab.history.length - 1;
        }
        this._clearQuery(root);
        this._sync(root);
        return true;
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
        if (pageId !== 'home' && !isHelpPageId(pageId)) return false;
        if (root._help.tabs.length >= MAX_HELP_TABS) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `Help supports up to ${MAX_HELP_TABS} open tabs`,
                2500
            );
            return false;
        }
        root._help.tabs.push({ history: [pageId], pos: 0 });
        root._help.active = root._help.tabs.length - 1;
        this._clearQuery(root);
        this._sync(root);
        return true;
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
        // Navigating inside the open tab re-renders the whole strip, and
        // emptying it clamps the offset to 0. Opening, closing, or switching
        // tabs is the only case where the selection should win over where the
        // user wheeled the strip to.
        const signature = `${state.active}/${state.tabs.length}`;
        const previousOffset = tabstrip._helpTabSignature === signature
            ? captureTabStripOffset(tabstrip)
            : null;
        tabstrip._helpTabSignature = signature;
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
        setGridIcon(add, 'plus', { size: 16 });
        add.title = 'New tab';
        add.onclick = () => this._openTab(root, 'home');
        tabstrip.appendChild(add);

        restoreTabStripOffset(tabstrip, previousOffset);
    }

    _pageTitle(pageId) {
        if (pageId === 'home') return 'Home';
        const page = this._getPage(pageId);
        if (!page) return `Unavailable: ${pageId}`;
        return isGridIconToken(page.icon) ? page.title : `${page.icon} ${page.title}`;
    }

    /**
     * Classify a clicked link inside a rendered page. Pages come from module
     * authors as well as from Grid, so every link a page carries is claimed
     * here — an href that reached the document unhandled would navigate Grid's
     * own window (or, in the desktop app, spawn an unmanaged Electron popup).
     *
     * - `{ kind: 'page' }`   another manual page: `#help/<id>` or data-help-page
     * - `{ kind: 'anchor' }` a section of the page being read
     * - `{ kind: 'outbound' }` a web or mailto address, for the managed browser
     * - `{ kind: 'refused' }` anything else (javascript:, file:, relative, …)
     */
    _helpLinkTarget(target) {
        const link = target?.closest?.('a, [data-help-page]');
        if (!link) return null;

        const explicit = link.getAttribute?.('data-help-page') || link.dataset?.helpPage;
        if (explicit) {
            return isHelpPageId(explicit) || explicit === 'home'
                ? { kind: 'page', pageId: explicit }
                : { kind: 'refused', href: explicit };
        }

        // An anchor with no href at all is not a link — a builder may be using
        // it as its own click target, so it stays unclaimed. An href that is
        // present but empty IS a link: it resolves to the current document, so
        // following it would reload Grid.
        const rawHref = link.getAttribute?.('href');
        if (rawHref === null || rawHref === undefined) return null;
        const href = String(rawHref).trim();
        if (!href) return { kind: 'refused', href: rawHref };

        if (href.startsWith('#help/')) {
            let pageId = null;
            try {
                pageId = decodeURIComponent(href.slice('#help/'.length));
            } catch {
                return { kind: 'refused', href };
            }
            return isHelpPageId(pageId) || pageId === 'home'
                ? { kind: 'page', pageId }
                : { kind: 'refused', href };
        }
        if (href.startsWith('#')) return { kind: 'anchor', id: href.slice(1) };

        const url = safeOutboundUrl(href);
        return url ? { kind: 'outbound', url } : { kind: 'refused', href };
    }

    _handlePageLink(root, event) {
        if (event.type === 'auxclick' && event.button !== 1) return false;
        if (event.type === 'click' && event.button !== 0) return false;

        const link = this._helpLinkTarget(event.target);
        if (!link) return false;

        // Consumed whatever the kind: the default action for every one of them
        // is something Help does not want a page to be able to trigger.
        event.preventDefault?.();
        event.stopPropagation?.();

        if (link.kind === 'anchor') return this._scrollToAnchor(root, link.id);
        if (link.kind === 'outbound') {
            void openOutboundLink(this.grid, link.url, {
                nonWebNotice: (target) => `This help page links to ${target}`
            });
            return true;
        }
        if (link.kind === 'refused') {
            console.warn(`[Help] Refused a page link to '${link.href}'`);
            return false;
        }

        const openInNewTab = event.button === 1
            || event.metaKey
            || event.ctrlKey
            || event.shiftKey
            || event.target?.closest?.('a')?.target === '_blank';
        return openInNewTab
            ? this._openTab(root, link.pageId)
            : this._navigate(root, link.pageId);
    }

    // A page's own section link. Resolved inside the rendered page so a long
    // module manual can cross-reference itself without an id colliding with
    // Grid's own DOM (or with a second Help window showing the same page).
    _scrollToAnchor(root, id) {
        if (!id) return false;
        const escaped = globalThis.CSS?.escape?.(id) ?? id;
        let target = null;
        try {
            target = root?._els?.page?.querySelector?.(`#${escaped}`);
        } catch {
            return false; // an id that is not a usable selector
        }
        if (!target) return false;
        target.scrollIntoView?.({ block: 'start' });
        return true;
    }

    // --- Page rendering ---

    _renderPage(root) {
        const { page } = root._els;
        const state = root._help;
        this._disposePageView(root);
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

        const pageDef = this._getPage(pageId);
        if (!pageDef) {
            this._renderUnavailable(root, pageId);
            return;
        }

        const article = document.createElement('article');
        article.className = 'help-article';

        const heading = document.createElement('h2');
        heading.className = 'help-page-title';
        if (isGridIconToken(pageDef.icon)) {
            renderIconValue(heading, pageDef.icon, { size: 24 });
            heading.appendChild(document.createTextNode(pageDef.title));
            heading.classList.add('grid-icon-label');
        } else {
            heading.textContent = `${pageDef.icon} ${pageDef.title}`;
        }
        article.appendChild(heading);

        const meta = document.createElement('div');
        meta.className = 'help-page-meta';
        const moduleLabel = (pageDef.moduleIds || []).join(', ');
        meta.textContent = moduleLabel
            ? `${pageDef.section} · ${moduleLabel}`
            : pageDef.section;
        article.appendChild(meta);

        if (pageDef.build) {
            this._renderBuiltPage(root, article, pageDef);
        } else {
            const bodyEl = document.createElement('div');
            bodyEl.innerHTML = pageDef.html;
            article.appendChild(bodyEl);
        }
        this._renderRelated(article, pageDef);
        page.appendChild(article);
    }

    _renderBuiltPage(root, article, pageDef) {
        const controller = new AbortController();
        let dispose = null;
        root._pageView = {
            controller,
            dispose: () => dispose?.()
        };

        let building = true;
        const navigate = (pageId, options = {}) => {
            const run = () => options.newTab
                ? this._openTab(root, pageId)
                : this._navigate(root, pageId);
            // A builder may prepare an initial destination, but re-entering the
            // renderer before that builder returns would append stale content.
            if (building) {
                queueMicrotask(() => {
                    if (!controller.signal.aborted) run();
                });
                return true;
            }
            return run();
        };

        const context = Object.freeze({
            pageId: pageDef.id,
            signal: controller.signal,
            navigate,
            openTab: (pageId) => navigate(pageId, { newTab: true }),
            createLink: (pageId, label = pageId) => {
                const link = document.createElement('a');
                link.href = `#help/${encodeURIComponent(pageId)}`;
                link.textContent = label;
                return link;
            }
        });

        try {
            const result = pageDef.build(context);
            building = false;
            if (typeof result?.dispose === 'function') dispose = result.dispose;
            if (result?.then) {
                // Observe an accidentally async builder so a later rejection
                // cannot escape as an unhandled renderer error. The page still
                // fails immediately because its DOM must be available now.
                void Promise.resolve(result).catch(() => {});
                throw new TypeError('Help page builders must return synchronously');
            }
            const content = result?.content || result;
            if (!content?.nodeType) {
                throw new TypeError('Help page builders must return a DOM node or { content, dispose }');
            }
            article.appendChild(content);
        } catch (error) {
            this._disposePageView(root);
            console.error(`[Help] Could not render page '${pageDef.id}':`, error);
            const failure = document.createElement('div');
            failure.className = 'help-page-error';
            failure.textContent = `This page could not be rendered: ${error?.message || error}`;
            article.appendChild(failure);
        } finally {
            building = false;
        }
    }

    _disposePageView(root) {
        if (!root?._pageView) return;
        const view = root._pageView;
        root._pageView = null;
        view.controller?.abort?.();
        try {
            view.dispose?.();
        } catch (error) {
            console.error('[Help] Error disposing page view:', error);
        }
    }

    _renderUnavailable(root, pageId) {
        const empty = document.createElement('div');
        empty.className = 'help-empty';

        const title = document.createElement('strong');
        title.textContent = 'Page unavailable';
        const detail = document.createElement('p');
        detail.textContent = pageId
            ? `“${pageId}” is not registered. Its module may be unloaded or not installed.`
            : 'This Help page is not registered.';
        const home = document.createElement('a');
        home.href = '#help/home';
        home.textContent = 'Return to Help home';
        empty.append(title, detail, home);
        root._els.page.appendChild(empty);
    }

    _renderRelated(article, pageDef) {
        const relatedPages = (pageDef.related || [])
            .map((id) => this._getPage(id))
            .filter(Boolean);
        if (!relatedPages.length) return;

        const section = document.createElement('nav');
        section.className = 'help-related';
        const heading = document.createElement('h3');
        heading.textContent = 'Related topics';
        section.appendChild(heading);
        for (const related of relatedPages) {
            const link = document.createElement('a');
            link.href = `#help/${encodeURIComponent(related.id)}`;
            if (isGridIconToken(related.icon)) {
                renderIconValue(link, related.icon, { size: 16 });
                link.appendChild(document.createTextNode(related.title));
                link.classList.add('grid-icon-label');
            } else {
                link.textContent = `${related.icon} ${related.title}`;
            }
            section.appendChild(link);
        }
        article.appendChild(section);
    }

    _renderHome(root) {
        const { page } = root._els;

        const hero = document.createElement('div');
        hero.className = 'help-hero';
        hero.innerHTML = `
            <h2>Welcome to ${GRID_PRODUCT_NAME}</h2>
            <p>Grid's built-in manual and module documentation live together here. Pick a topic,
            follow links between pages, search the whole manual, or use <strong>+</strong> to keep
            several pages handy.</p>
        `;
        page.appendChild(hero);

        const groups = new Map();
        for (const pageDef of this._listPages()) {
            if (pageDef.listed === false) continue;
            if (!groups.has(pageDef.section)) groups.set(pageDef.section, []);
            groups.get(pageDef.section).push(pageDef);
        }

        for (const [sectionName, pages] of groups) {
            const section = document.createElement('section');
            section.className = 'help-topic-section';
            const heading = document.createElement('h3');
            heading.textContent = sectionName;
            const topics = document.createElement('div');
            topics.className = 'help-topic-grid';

            for (const pageDef of pages) {
                const card = document.createElement('button');
                card.className = 'help-topic-card';
                card.title = 'Open · middle-click for a new tab';

                const icon = document.createElement('span');
                icon.className = 'help-topic-icon';
                renderIconValue(icon, pageDef.icon, { size: 24 });
                const name = document.createElement('span');
                name.className = 'help-topic-name';
                name.textContent = pageDef.title;
                const blurb = document.createElement('span');
                blurb.className = 'help-topic-blurb';
                blurb.textContent = pageDef.blurb;

                card.append(icon, name, blurb);
                if (pageDef.moduleIds?.length) {
                    const owner = document.createElement('span');
                    owner.className = 'help-topic-owner';
                    owner.textContent = pageDef.moduleIds.join(', ');
                    card.appendChild(owner);
                }
                card.onclick = () => this._navigate(root, pageDef.id);
                card.onauxclick = (event) => {
                    if (event.button === 1) this._openTab(root, pageDef.id);
                };
                topics.appendChild(card);
            }
            section.append(heading, topics);
            page.appendChild(section);
        }
    }

    // --- Search ---

    _pageText(pageDef) {
        if (!this._pageTextCache.has(pageDef)) {
            let text;
            if (pageDef.searchText) {
                text = pageDef.searchText.replace(/\s+/g, ' ').trim();
            } else if (pageDef.html) {
                const tmp = document.createElement('div');
                tmp.innerHTML = pageDef.html;
                text = tmp.textContent.replace(/\s+/g, ' ').trim();
            } else {
                text = (pageDef.blurb || '').replace(/\s+/g, ' ').trim();
            }
            this._pageTextCache.set(pageDef, text);
        }
        return this._pageTextCache.get(pageDef);
    }

    _search(query) {
        const q = query.toLowerCase();
        if (!q) return [];

        const results = [];
        for (const pageDef of this._listPages()) {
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
        return results.sort((a, b) =>
            a.score - b.score
            || a.page.order - b.page.order
            || a.page.title.localeCompare(b.page.title)
        );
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
            if (isGridIconToken(result.page.icon)) {
                renderIconValue(title, result.page.icon, { size: 18 });
                title.appendChild(document.createTextNode(result.page.title));
                title.classList.add('grid-icon-label');
            } else {
                title.textContent = `${result.page.icon} ${result.page.title}`;
            }

            const newTab = document.createElement('button');
            newTab.className = 'help-result-newtab';
            setGridIcon(newTab, 'externalLink', { size: 16 });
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
                padding: 10px 12px 0;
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
            .help-tour-btn {
                flex-shrink: 0;
                padding: 6px 11px;
                border: 1px solid rgba(86,215,239,0.35);
                border-radius: 6px;
                background: rgba(86,215,239,0.1);
                color: #9ae9f7;
                font-size: 12px;
                font-weight: 700;
                white-space: nowrap;
                cursor: pointer;
            }
            .help-tour-btn:hover {
                background: rgba(86,215,239,0.2);
                color: #d7f8ff;
            }

            /* Tab strip: scrolls horizontally when tabs overflow. */
            .help-tabs {
                display: flex;
                gap: 4px;
                align-items: center;
                flex-shrink: 0;
                border-bottom: 1px solid rgba(255,255,255,0.1);
                padding: 0 12px 6px;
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
                padding: 0 12px 10px;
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
            .help-topic-section { margin-top: 14px; }
            .help-topic-section > h3 {
                margin: 0 0 7px;
                color: rgba(255,255,255,0.45);
                font-size: 10px;
                letter-spacing: 1.1px;
                text-transform: uppercase;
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
            .help-topic-owner {
                align-self: flex-start;
                margin-top: 3px;
                padding: 2px 5px;
                border-radius: 4px;
                background: rgba(99,102,241,0.16);
                color: #c7d2fe;
                font-size: 9px;
                line-height: 1.2;
            }

            /* Article */
            .help-page-title {
                margin: 2px 0 2px 0;
                font-size: 17px;
                color: #fff;
            }
            .help-page-meta {
                margin-bottom: 12px;
                color: rgba(255,255,255,0.38);
                font-size: 10px;
            }
            .help-article {
                font-size: 13px;
                line-height: 1.55;
                color: rgba(255,255,255,0.8);
            }
            .help-notices-filter {
                width: 100%; box-sizing: border-box; margin: 10px 0 2px; padding: 10px;
                color: inherit; background: rgba(0,0,0,.22); font-size: 16px;
                border: 1px solid rgba(255,255,255,.22); border-radius: 7px;
            }
            .help-notice { border-top: 1px solid rgba(255,255,255,.12); }
            .help-notice summary { padding: 8px 0; cursor: pointer; overflow-wrap: anywhere; }
            .help-notice summary:hover, .help-notice[open] summary { color: #c7d2fe; }
            .help-notice button {
                font: inherit; color: #e0e7ff; cursor: pointer; padding: 6px 10px;
                border-radius: 6px; border: 1px solid #818cf8; background: #312e81;
            }
            .help-notice button:hover { background: #4338ca; }
            .help-article .help-notice pre {
                white-space: pre-wrap; overflow-wrap: anywhere; user-select: text;
                max-height: 50vh; overflow: auto;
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
            /* A command someone has to copy: keep it on one line and let it
               scroll on its own, rather than wrapping mid-argument or pushing
               the whole article sideways. Selectable even though the world
               suppresses selection during drags. */
            .help-article pre {
                background: rgba(0,0,0,0.35);
                border: 1px solid rgba(255,255,255,0.12);
                border-radius: 6px;
                padding: 8px 10px;
                margin: 8px 0;
                overflow-x: auto;
                max-width: 100%;
                user-select: text;
                -webkit-user-select: text;
            }
            .help-article pre code {
                background: none;
                padding: 0;
                white-space: pre;
                font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                color: #e0e7ff;
            }
            .help-article strong { color: #fff; }
            .help-article em { color: #c7d2fe; font-style: normal; }
            .help-article a, .help-empty a {
                color: #a5b4fc;
                text-decoration: underline;
                text-underline-offset: 2px;
                cursor: pointer;
            }
            .help-article a:hover, .help-empty a:hover { color: #fff; }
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
            .help-related {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
                margin-top: 18px;
                padding-top: 10px;
                border-top: 1px solid rgba(255,255,255,0.08);
            }
            .help-related h3 {
                flex: 0 0 100%;
                margin: 0;
            }
            .help-related a {
                display: inline-flex;
                padding: 4px 7px;
                border: 1px solid rgba(99,102,241,0.25);
                border-radius: 5px;
                background: rgba(99,102,241,0.1);
                font-size: 11px;
                text-decoration: none;
            }
            /* Icon reference catalog */
            .help-icon-jump {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
                margin: 6px 0 10px;
            }
            .help-icon-jump a {
                padding: 3px 8px;
                border: 1px solid rgba(99,102,241,0.25);
                border-radius: 5px;
                background: rgba(99,102,241,0.1);
                font-size: 11px;
                text-decoration: none;
            }
            .help-icon-toolbar {
                display: flex;
                align-items: center;
                gap: 8px;
                margin-bottom: 10px;
            }
            .help-icon-filter {
                flex: 1;
                min-width: 0;
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.2);
                border-radius: 6px;
                color: #fff;
                font-family: inherit;
                font-size: 12px;
                padding: 5px 9px;
            }
            .help-icon-filter:focus {
                outline: none;
                border-color: rgba(99,102,241,0.6);
            }
            .help-icon-filter::placeholder { color: rgba(255,255,255,0.35); }
            .help-icon-count {
                flex-shrink: 0;
                font-size: 11px;
                color: rgba(255,255,255,0.4);
            }
            .help-icon-group { margin-bottom: 14px; }
            .help-icon-group h4 {
                margin: 0 0 2px;
                font-size: 12px;
                font-weight: 600;
                color: rgba(255,255,255,0.75);
            }
            .help-icon-group-blurb {
                margin: 0 0 8px;
                font-size: 11px;
                color: rgba(255,255,255,0.45);
            }
            /* Wide enough for the longest name (permissionViewer) to stay on
               one line at the card's monospace size. */
            .help-icon-grid {
                display: grid;
                grid-template-columns: repeat(auto-fill, minmax(116px, 1fr));
                gap: 6px;
            }
            .help-icon-card {
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                gap: 7px;
                min-height: 74px;
                padding: 10px 4px;
                border: 1px solid rgba(255,255,255,0.08);
                border-radius: 8px;
                background: rgba(255,255,255,0.03);
                color: rgba(255,255,255,0.85);
                font-family: inherit;
                cursor: pointer;
            }
            .help-icon-card:hover {
                background: rgba(99,102,241,0.12);
                border-color: rgba(99,102,241,0.5);
                color: #fff;
            }
            .help-icon-card.copied {
                background: rgba(74,222,128,0.14);
                border-color: rgba(74,222,128,0.5);
            }
            .help-icon-card code {
                background: none;
                padding: 0;
                font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                font-size: 10px;
                line-height: 1.2;
                color: rgba(255,255,255,0.6);
                overflow-wrap: anywhere;
            }
            .help-icon-card:hover code { color: rgba(255,255,255,0.9); }
            .help-icon-specimens {
                display: flex;
                flex-wrap: wrap;
                align-items: flex-end;
                gap: 14px;
                margin: 8px 0;
                padding: 10px 12px;
                border: 1px solid rgba(255,255,255,0.08);
                border-radius: 8px;
                background: rgba(255,255,255,0.03);
            }
            .help-icon-specimen {
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: 5px;
                min-width: 46px;
                font-size: 10px;
                color: rgba(255,255,255,0.45);
            }
            .help-icon-empty {
                padding: 14px;
                text-align: center;
                color: rgba(255,255,255,0.4);
            }
            /* Beats the display rules above, so filtering can hide a card. */
            .help-article [hidden] { display: none; }

            .help-page-error {
                padding: 10px;
                border-left: 3px solid #ef4444;
                border-radius: 0 6px 6px 0;
                background: rgba(239,68,68,0.1);
                color: #fecaca;
            }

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
            .help-empty strong {
                display: block;
                color: rgba(255,255,255,0.8);
                font-size: 14px;
            }
            .help-empty p { margin: 8px 0 12px; }
        `;
        document.head.appendChild(style);
    }
}
