// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// core.browser — web browsing as a first-class Grid capability.
//
// `browse <url>` opens a managed 2D Grid window that can be placed into the 3D
// world. In the desktop app that window hosts real browsing sessions (one
// <webview> guest per tab, each governed entirely by the Electron main process);
// everywhere else it falls back to a sandboxed iframe. `browse window <url>`
// instead spawns a real desktop browser window with its own toolbar and its own
// cookie jar.
//
// This began life as an installable external module (`ext.web-browser`, served
// from public/modules/web-browser.js). It is core now because browsing is not an
// optional add-on: the panel's whole security model lives in the Electron main
// process — the attach veto, the surface registry, the URL policy, the session
// hardening — and shipping the renderer half as third-party-installable code
// implied a choice users never actually had. Two consequences are load-bearing
// and preserved below: the legacy window kind is still registered so panels
// placed by the old module keep rebuilding, and a leftover `ext.web-browser`
// install record is retired at load so the two cannot both claim the same
// window kind and console command.
//
// The panel's chrome lives in panel.js, what it remembers in store.js, and
// address handling in urls.js. Everything those export is re-exported here,
// because this module's own path is the import other code and the tests use.

import { buildBrowserGuestContent as buildGuestContent } from './panel.js';
import { setGridIcon } from '../ui/icons/GridIcon.js';
import {
    SharedBrowserManager,
    createSharedBrowserDescriptor
} from './SharedBrowserManager.js';
import {
    parseSharedBrowserParams
} from '../../../../electron/browser-sharing-policy.js';
import {
    BOOKMARKS_BAR_MODES,
    DEFAULT_BROWSER_SETTINGS,
    MAX_BOOKMARKS,
    MAX_PANEL_TABS,
    NEW_TAB_MODES,
    PANEL_BOOKMARKS_KEY,
    PANEL_HISTORY_KEY,
    PANEL_HOME_KEY,
    PANEL_MAX_ZOOM_LEVEL,
    PANEL_MIN_ZOOM_LEVEL,
    PANEL_PLACED_TABS_KEY,
    PANEL_SESSION_KEY,
    PANEL_SETTINGS_KEY,
    PANEL_ZOOM_KEY,
    PANEL_ZOOM_STEP,
    STARTUP_MODES,
    addBookmark,
    clampPanelZoom,
    clearBookmarks,
    clearBrowsingHistory,
    forgetPlacedTabs,
    formatZoomPercent,
    isBookmarked,
    moveBookmark,
    onBrowserRecordsChanged,
    readBookmarks,
    readBrowserSettings,
    readBrowsingHistory,
    readHomeUrl,
    readHostZoom,
    readPanelSession,
    readPlacedTabs,
    readSearchUrl,
    recordBrowsingHistory,
    rememberHostZoom,
    removeBookmark,
    renameBookmark,
    writeBookmarks,
    writeBrowserSettings,
    writeHomeUrl,
    writePanelSession,
    writePlacedTabs
} from './store.js';
import {
    CUSTOM_SEARCH_ENGINE_ID,
    DEFAULT_SEARCH_URL,
    DEFAULT_START_URL,
    SEARCH_ENGINES,
    buildSearchUrl,
    hostOfPanelUrl,
    isLoopbackWebUrl,
    isSignInFlowUrl,
    labelForUrl,
    normalizeWebUrl,
    resolveBrowserInput,
    searchUrlForEngine
} from './urls.js';

export {
    BOOKMARKS_BAR_MODES,
    CUSTOM_SEARCH_ENGINE_ID,
    DEFAULT_BROWSER_SETTINGS,
    DEFAULT_SEARCH_URL,
    DEFAULT_START_URL,
    MAX_BOOKMARKS,
    MAX_PANEL_TABS,
    NEW_TAB_MODES,
    PANEL_BOOKMARKS_KEY,
    PANEL_HISTORY_KEY,
    PANEL_HOME_KEY,
    PANEL_MAX_ZOOM_LEVEL,
    PANEL_MIN_ZOOM_LEVEL,
    PANEL_PLACED_TABS_KEY,
    PANEL_SESSION_KEY,
    PANEL_SETTINGS_KEY,
    PANEL_ZOOM_KEY,
    PANEL_ZOOM_STEP,
    SEARCH_ENGINES,
    STARTUP_MODES,
    addBookmark,
    buildGuestContent as buildBrowserGuestContent,
    buildSearchUrl,
    clampPanelZoom,
    clearBookmarks,
    clearBrowsingHistory,
    forgetPlacedTabs,
    formatZoomPercent,
    hostOfPanelUrl,
    isBookmarked,
    isLoopbackWebUrl,
    isSignInFlowUrl,
    labelForUrl,
    moveBookmark,
    normalizeWebUrl,
    onBrowserRecordsChanged,
    resolveBrowserInput,
    readBookmarks,
    readBrowserSettings,
    readBrowsingHistory,
    readHomeUrl,
    readHostZoom,
    readPanelSession,
    readPlacedTabs,
    readSearchUrl,
    recordBrowsingHistory,
    rememberHostZoom,
    removeBookmark,
    renameBookmark,
    searchUrlForEngine,
    writeBookmarks,
    writeBrowserSettings,
    writeHomeUrl,
    writePanelSession,
    writePlacedTabs
};

export const CORE_BROWSER_WINDOW_KIND = 'core.browser:browser';
export const SHARED_BROWSER_WINDOW_KIND = 'core.browser:shared';
// The kind the external module registered. Placed panels store their kind — for
// a private placement in owner-local storage, otherwise on the replicated
// anchor — so dropping this would turn every already-placed browser panel into
// a dead placeholder. Registered as an alias, never produced for new windows.
export const LEGACY_WEB_BROWSER_WINDOW_KIND = 'ext.web-browser:browser';
// Retained as the historical export name so existing imports keep working.
export const WEB_BROWSER_WINDOW_KIND = CORE_BROWSER_WINDOW_KIND;
export const LEGACY_MODULE_ID = 'ext.web-browser';
// Both ids, because a panel placed by the old module still carries the legacy one
// and the B key should act on it like any other.
export const BROWSER_WINDOW_KINDS = new Set([
    CORE_BROWSER_WINDOW_KIND,
    LEGACY_WEB_BROWSER_WINDOW_KIND
]);

export function hasDesktopBrowserBridge(target = globalThis) {
    return typeof target?.gridDesktop?.openBrowserWindow === 'function';
}

// The in-Grid panel can host real browsing sessions only in the desktop app.
// In a plain browser there is no such thing, and the sandboxed iframe below
// stays exactly as it was.
export function hasPanelBrowserBridge(target = globalThis) {
    return typeof target?.gridDesktop?.browserPanel?.mount === 'function';
}

export function hasSharedBrowserBridge(target = globalThis) {
    return hasPanelBrowserBridge(target)
        && typeof target?.gridDesktop?.browserPanel?.prepareCapture === 'function'
        && typeof target?.gridDesktop?.browserPanel?.dispatchSharedInput === 'function';
}

function buildPanelShell(doc) {
    const container = doc.createElement('div');
    container.style.cssText = 'display:flex;flex-direction:column;width:100%;height:100%;min-height:0;';

    const bar = doc.createElement('div');
    bar.style.cssText = 'display:flex;flex:none;gap:6px;padding:6px;background:#181d24;';

    const address = doc.createElement('input');
    address.type = 'text';
    address.spellcheck = false;
    address.placeholder = 'Search or enter a web address';
    address.style.cssText = 'flex:1;min-width:0;padding:5px 10px;border:1px solid #2a3138;' +
        'border-radius:12px;background:#0d1116;color:#e8eef5;font-size:12px;outline:none;';

    // The same arrow the guest-backed panel uses, so the two paths do not offer
    // visibly different chrome for the same action.
    const go = doc.createElement('button');
    go.type = 'button';
    go.title = 'Go';
    go.setAttribute('aria-label', 'Go');
    // The document is passed explicitly: this shell is built for a document the
    // caller hands in, which is not always the global one.
    setGridIcon(go, 'arrowRight', { size: 16, document: doc });
    go.style.cssText = 'flex:none;width:28px;padding:5px 0;border:1px solid #2a3138;' +
        'border-radius:6px;background:#1f252d;color:#cfd8e3;cursor:pointer;line-height:1;';

    bar.appendChild(address);
    bar.appendChild(go);
    return { container, bar, address, go };
}

// Managed-window fallback content: URL bar + sandboxed iframe. Same iframe
// posture as the Media Screen web surface — credentialless, no referrer,
// scripts allowed but no ambient cookies/storage. Sites that send
// X-Frame-Options/frame-ancestors will refuse to render here; the Electron
// browser window has no such limitation.
//
// Deliberately without tabs, history or a home button: this path exists for a
// plain browser tab, where a panel cannot host a real session at all, and the
// chrome should not promise more than the surface can do.
export function buildBrowserPanelContent(params = {}, doc = globalThis.document, options = {}) {
    // In the desktop app the panel gets real browsing sessions, which render
    // the frame-refusing sites the iframe below cannot. Everywhere else the
    // iframe stays exactly as it was.
    if (hasPanelBrowserBridge()) {
        try {
            return buildGuestContent(params, doc, globalThis.gridDesktop, options);
        } catch (error) {
            // A private panel can still be useful as a sandboxed iframe when
            // Electron is temporarily unable to mint another guest. A shared
            // panel cannot: its isolated session, exact-frame capture, and
            // remote-input boundary all live behind the guest bridge. Showing
            // a green LIVE control over an unshareable iframe would be a false
            // security and functionality claim.
            if (options.shared === true) throw error;
            // Over the surface cap, or the bridge failed. An iframe that shows
            // some sites beats an empty panel.
        }
    }

    const { container, bar, address, go } = buildPanelShell(doc);

    const frameHost = doc.createElement('div');
    frameHost.style.cssText = 'flex:1;min-height:0;background:#fff;';

    const iframe = doc.createElement('iframe');
    iframe.title = 'Web Browser';
    iframe.referrerPolicy = 'no-referrer';
    iframe.setAttribute('sandbox', 'allow-scripts allow-forms');
    iframe.setAttribute('credentialless', '');
    iframe.style.cssText = 'display:block;width:100%;height:100%;border:0;';
    frameHost.appendChild(iframe);

    const navigate = (value) => {
        const directUrl = normalizeWebUrl(value);
        // The fallback has no Settings page of its own, but the profile's chosen
        // search engine is the profile's, so an address bar here uses it too.
        const url = resolveBrowserInput(value, { searchUrl: readSearchUrl() });
        if (!url) return;
        if (url !== directUrl) {
            address.value = value.trim();
            const openSearch = options.openSearch || ((target) =>
                (doc.defaultView || globalThis).open?.(
                    target,
                    '_blank',
                    'noopener,noreferrer'
                ));
            openSearch(url);
            return;
        }
        address.value = url;
        iframe.src = url;
    };
    go.addEventListener('click', () => navigate(address.value));
    address.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') navigate(address.value);
    });

    container.appendChild(bar);
    container.appendChild(frameHost);

    // No (valid) start URL leaves the panel on its empty address bar. Search
    // engines and most big sites refuse cross-origin framing, so there is no
    // remote start page that could reliably render here.
    const startUrl = normalizeWebUrl(params.url);
    if (startUrl) navigate(startUrl);
    return container;
}

// Release the guests behind a panel body, if it has any. Safe to call for the
// iframe path and safe to call twice.
export async function releaseBrowserGuest(content, bridge = globalThis.gridDesktop) {
    const panel = content?._gridBrowserPanel;
    if (panel) {
        content._gridBrowserPanel = null;
        content._gridBrowserSurface = null;
        await panel.release();
        return true;
    }
    // A panel built before this module reloaded, or a body with nothing to
    // release at all.
    const pending = content?._gridBrowserSurface;
    if (!pending || !bridge?.browserPanel?.destroy) return null;
    content._gridBrowserSurface = null;
    try {
        const surface = await pending;
        if (!surface?.surfaceId) return null;
        await bridge.browserPanel.destroy(surface.surfaceId);
        return surface.surfaceId;
    } catch {
        // The surface may already be gone with its renderer generation.
        return null;
    }
}

// Send a command to every guest behind a panel body, once its surfaces exist.
// A no-op for the iframe path.
export async function commandBrowserGuest(content, action, payload = {}, bridge = globalThis.gridDesktop) {
    const panel = content?._gridBrowserPanel;
    if (panel && action === 'set-visible') {
        panel.setVisible(payload.visible !== false);
        return { attached: true };
    }
    const pending = content?._gridBrowserSurface;
    if (!pending || !bridge?.browserPanel?.command) return null;
    try {
        const surface = await pending;
        if (!surface?.surfaceId) return null;
        return await bridge.browserPanel.command(surface.surfaceId, action, payload);
    } catch {
        // The surface may have gone with its window or renderer generation.
        return null;
    }
}

export default {
    // Shared window options for both producers: the `browse` command and the
    // kind builder that rebuilds a placed panel after a reload.
    _windowOptions(content) {
        this.panelContents.add(content);
        return {
            captureReloadState: () => content._gridBrowserPanel?.captureSession?.(),
            title: 'Web Browser',
            contentPadding: false,
            guestResizeClearance: hasPanelBrowserBridge(),
            content,
            width: 720,
            height: 540,
            resizable: true,
            // Placing a window publicly serializes its `params` onto a
            // replicated, persisted anchor — for this kind that is the address
            // being browsed. A private placement keeps kind and params in
            // owner-local storage and gives peers a generic anchor.
            //
            // The tabs a panel has open are deliberately NOT params: they live
            // in profile-scoped storage keyed by the anchor, so making a
            // placement public never publishes a list of pages the user has
            // open. See store.js.
            privatePlacement: true,
            // Closing the window must release the guests; they are main-process
            // resources that the window's DOM teardown alone does not account
            // for in the surface registry.
            onDispose: () => {
                this.panelContents.delete(content);
                void releaseBrowserGuest(content);
            },
            // Hiding a window only stops it being drawn. A browsed page keeps
            // running, and anything it is playing keeps playing — so a
            // minimized panel, or one on a layer the user has switched away
            // from, would keep making noise from nowhere.
            onVisibilityChange: (visible) => {
                void commandBrowserGuest(content, 'set-visible', { visible });
            },
            // Placing a panel gives it an anchor to remember its open pages
            // against; retracting it hands them back to the desktop record.
            onPlacementChange: (mode, win) => {
                content._gridBrowserPanel?.setScope(
                    mode === 'world' ? win?.entityId || null : null
                );
            }
        };
    },

    _sharedWindowOptions(content, descriptor, {
        owner = true,
        manager = this.sharedBrowser,
        registration = null
    } = {}) {
        this.panelContents.add(content);
        const disposeShare = () => {
            if (owner) {
                // A live anchor survives core.ui and window-kind rebuilds.
                // Closing its old DOM should close peer connections so viewers
                // reconnect, but must not tell them the owner ended sharing.
                const notify = !manager?.isHostAnchorLive(
                    descriptor.shareId,
                    registration
                );
                manager?.unregisterHost(
                    descriptor.shareId,
                    registration,
                    { notify }
                );
            } else {
                manager?.unregisterViewer(descriptor.shareId, registration);
            }
        };
        return {
            title: 'Shared Browser',
            contentPadding: false,
            guestResizeClearance: owner && hasPanelBrowserBridge(),
            content,
            width: 720,
            height: 540,
            resizable: true,
            privatePlacement: false,
            onDispose: () => {
                this.panelContents.delete(content);
                disposeShare();
                void releaseBrowserGuest(content);
            },
            onVisibilityChange: (visible) => {
                if (owner) void commandBrowserGuest(content, 'set-visible', { visible });
            },
            onPlacementChange: (mode, win) => {
                if (!owner) return;
                const entityId = mode === 'world' ? win?.entityId || null : null;
                manager?.setHostEntity(descriptor.shareId, entityId, registration);
                content._gridBrowserPanel?.setScope(entityId);
            }
        };
    },

    _buildSharedHost(descriptor, { url = null, entityId = null } = {}) {
        const manager = this.sharedBrowser;
        // Reject a colliding persisted/malformed anchor before constructing a
        // panel: mounting one can asynchronously mint Electron guest surfaces,
        // and a rejected copy must never acquire those resources.
        if (!manager?.canRegisterHost(descriptor, { entityId })) return null;
        let registration = null;
        const content = buildBrowserPanelContent(
            url ? { url } : {},
            globalThis.document,
            {
                shared: true,
                shareId: descriptor.shareId,
                shareGeneration: descriptor.generation,
                entityId,
                onActiveSurface: (surfaceId) => {
                    if (registration) {
                        void manager.setHostSurface(
                            descriptor.shareId,
                            surfaceId,
                            registration
                        );
                    }
                },
                onShareEnabledChanged: (enabled) => registration
                    ? manager.setHostShareEnabled(descriptor.shareId, enabled, registration)
                    : false,
                onControlChanged: (enabled) => registration
                    ? manager.setHostControl(descriptor.shareId, enabled, registration)
                    : false,
                onOpenWindow: ({ url: windowUrl } = {}) => {
                    return this.api?.open?.(windowUrl || null, { mode: 'panel' });
                }
            }
        );
        registration = manager.registerHost(descriptor, content, { entityId });
        if (!registration) {
            void releaseBrowserGuest(content);
            return null;
        }
        content._gridBrowserPanel?.setSharingState?.({
            shareEnabled: registration.shareEnabled,
            allowControl: registration.allowControl
        });
        return this._sharedWindowOptions(content, descriptor, {
            owner: true,
            manager,
            registration
        });
    },

    // B, matching every other Grid window toggle. Toggles the DESKTOP panel only;
    // copies placed into the world stay, exactly as I does for the Inventory.
    //
    // A second press HIDES the panel rather than closing it, and that difference
    // is the whole point: a guest belongs to its DOM element, so closing the
    // window destroys every tab's page and the way back is a reload from its
    // address — losing the scroll position, anything half-typed and all of the
    // page's own state. Hiding the element keeps them mounted and running.
    // Measured: a hidden host keeps its guest, its document and its timers, and
    // only stops drawing.
    //
    // Closing the panel for real — which does discard the sessions — is still one
    // click away on the window's own ✕ or on the hidden panel's entry.
    toggle() {
        const windowManager = this.grid?.modules?.get?.('core.ui')?.windowManager;
        if (!windowManager) return false;
        const desktopPanels = [...windowManager.windows].filter(
            (win) => BROWSER_WINDOW_KINDS.has(win.kind) && !win.entityId);
        const topmost = desktopPanels.reduce((best, win) => {
            const depth = Number.parseInt(win.el?.style?.zIndex || '0', 10) || 0;
            const bestDepth = Number.parseInt(best?.el?.style?.zIndex || '0', 10) || 0;
            return !best || depth >= bestDepth ? win : best;
        }, null);
        if (topmost) {
            if (topmost.minimized) topmost.restore();
            else topmost.minimize();
            return true;
        }
        this.api?.open?.(null, { mode: 'panel' }).catch(() => {
            // Over the panel cap, or core.ui is mid-reload.
        });
        return true;
    },

    // One-time migration off the installable `ext.web-browser`. Uses the public
    // uninstall path so the disable flag is pruned too, and stays quiet when
    // there is nothing to migrate (the overwhelmingly common case).
    async _retireLegacyModule(grid) {
        try {
            const installed = grid.modules.getInstalled?.() || [];
            if (!installed.some((entry) => entry?.id === LEGACY_MODULE_ID)) return false;
            await grid.modules.uninstall(LEGACY_MODULE_ID);
            console.log(
                `[Browser] Removed the installed '${LEGACY_MODULE_ID}' module; ` +
                'web browsing is built in now. Panels it placed keep working.'
            );
            grid.modules.get('core.ui')?.api?.showNotification?.(
                'Web browsing is built in now — the installed Web Browser module was removed', 6000
            );
            return true;
        } catch (error) {
            // A stale record left behind only costs one skipped load and a
            // console error at the next boot; browsing still works.
            console.warn(`[Browser] Could not retire '${LEGACY_MODULE_ID}':`, error);
            return false;
        }
    },

    async onLoad(grid, ctx) {
        this.grid = grid;
        // Electron browser window ids we spawned. Carried across a module
        // hot reload (the windows themselves live in the main process and
        // survive it); closed on a real unload.
        this.desktopWindowIds = new Set(ctx.previousState?.desktopWindowIds || []);
        // Panel bodies that own browser guests. Unlike the desktop windows
        // above these do NOT survive our reload: a guest belongs to its DOM
        // node, and core.ui destroys the window element while disposing our
        // registrations. So there is nothing to carry — only to release.
        this.panelContents = new Set();
        this.sharedBrowser = new SharedBrowserManager(grid, {
            reloadHosts: ctx.previousState?.sharedBrowserHosts
        });
        this.sharedBrowser.start();
        grid.modules.on('module:loaded', ({ id } = {}) => {
            if (id === 'core.network') this.sharedBrowser?.rebindNetwork();
        });

        const ui = grid.modules.get('core.ui')?.api;

        // Window kind for the panel so placed/persisted browser windows rebuild
        // after reloads. Builders must return fresh DOM.
        //
        // The owner gate is a boundary, not a nicety. Adoption reads `kind`
        // and `params` straight off a public anchor entity, and anchors
        // replicate between peers and persist into saved spaces — so without
        // this check, any peer (or any downloaded world) could make every
        // client that has this module installed build a browser panel at an
        // address of the sender's choosing. Resolve core.users live; it may
        // hot-swap underneath us.
        const buildPanel = (params = {}, context) => {
            const me = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
            // Fail closed: no identity means no adoption of a foreign anchor.
            if (context?.entity && (!me || context.entity.data?.owner !== me)) return null;
            const entityId = context?.entity?.id || null;
            // A placed panel comes back with the pages it had open, not just the
            // one address its anchor recorded.
            const stored = entityId ? readPlacedTabs(entityId) : context?.reloadState;
            return this._windowOptions(buildBrowserPanelContent(context?.restoring && context.reloadState ? {} : params, globalThis.document, {
                entityId,
                restoreTabs: stored?.tabs,
                restoreActiveIndex: stored?.activeIndex,
                onShareRequested: ({ url } = {}) => {
                    this.api?.openShared?.(url).catch((error) => {
                        grid.modules.get('core.ui')?.api?.showNotification?.(
                            error?.message || 'Could not start browser sharing', 5000
                        );
                    });
                },
                onOpenWindow: ({ url } = {}) => {
                    return this.api?.open?.(url || null, { mode: 'panel' });
                }
            }));
        };
        // Both kinds resolve to the same builder. The legacy id is what panels
        // placed by the external module recorded, and a kind that no longer
        // resolves leaves a dead placeholder rather than failing loudly.
        for (const kind of [CORE_BROWSER_WINDOW_KIND, LEGACY_WEB_BROWSER_WINDOW_KIND]) {
            ctx.use(ui?.registerWindowKind?.(kind, buildPanel));
        }

        const buildSharedPanel = (params = {}, context = {}) => {
            const descriptor = parseSharedBrowserParams(params);
            if (!descriptor || !context.entity) return null;
            const me = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
            const ownerKey = context.entity.data?.owner;
            if (!me || !ownerKey) return null;
            const entityId = context.entity.id || null;
            if (me === ownerKey) {
                return this._buildSharedHost(descriptor, { entityId });
            }
            const manager = this.sharedBrowser;
            // As with owners, reject before buildSharedBrowserViewer attaches
            // listeners or starts its request/retry lifecycle.
            if (!manager?.canCreateViewer(descriptor, ownerKey, { entityId })) return null;
            const content = manager.createViewer(descriptor, ownerKey, { entityId });
            const registration = content?._gridSharedBrowserRegistration;
            if (!content || !registration) return null;
            return this._sharedWindowOptions(
                content,
                descriptor,
                { owner: false, manager, registration }
            );
        };
        ctx.use(ui?.registerWindowKind?.(
            SHARED_BROWSER_WINDOW_KIND,
            buildSharedPanel,
            {
                // Duplicating the anchor creates a new empty, temporary shared
                // browser. Browsing state remains owner-local and the new
                // anchor never aliases the source session on any peer.
                duplicateParams(params) {
                    return parseSharedBrowserParams(params)
                        ? createSharedBrowserDescriptor()
                        : null;
                }
            }
        ));

        // B opens the browser, alongside M/O/I/C/F/P/N/H. `bind` records a default
        // that defers to a saved custom layout, so a user who rebound B keeps
        // their choice. core.input's emitter is not context tracked (hot-reload
        // rule 2), so the handler reference is kept and removed with off().
        const input = grid.modules.get('core.input')?.api;
        if (input?.bind && input?.on) {
            input.bind('KeyB', 'toggleBrowser');
            this._toggleHandler = () => this.toggle();
            input.on('toggleBrowser', this._toggleHandler);
            ctx.use(() => {
                // Resolved live: core.input may have hot-swapped since load.
                const live = this.grid?.modules?.get?.('core.input')?.api;
                if (this._toggleHandler) live?.off?.('toggleBrowser', this._toggleHandler);
                this._toggleHandler = null;
            });
        }

        // Retire the external module this one replaces. Both would register the
        // same window kind and the same `browse` command, and the registries
        // refuse a second owner rather than silently letting one win — so this
        // is required for correctness, not tidiness. Core modules load before
        // loadInstalled() reads the install list, so pruning the record here
        // keeps it from ever being evaluated. Deliberately not awaited into the
        // load path: a storage failure must not stop browsing from working.
        void this._retireLegacyModule(grid);

        ctx.use(ui?.registerHelpPage?.({
            id: `${grid.moduleId}:manual`,
            icon: 'grid:browser',
            title: 'Web Browser',
            blurb: 'Browse the web in a placeable Grid panel or a desktop browser window.',
            section: 'Create & Organize',
            order: 170,
            keywords: ['browser', 'web', 'internet', 'url', 'browse', 'full screen', 'tabs',
                'history', 'home page', 'find', 'incognito', 'sign in', 'passkey',
                'bookmark', 'bookmarks', 'bookmarks bar', 'settings', 'search engine',
                'start page', 'new tab', 'zoom'],
            related: ['console', 'windows'],
            html: `
                <p>Press <strong>B</strong> to open a browser panel, or run
                <code>browse &lt;url&gt;</code> in the Console to go straight to a
                page. Only <code>http(s)</code> addresses are accepted; a bare host
                like <code>example.com</code> is opened over https. B toggles the
                panel on your desktop — panels you have placed into the world stay
                where they are.</p>
                <p>The page opens inside Grid: a managed window that can be placed
                into the 3D world like any other Grid window. Running
                <code>browse</code> with no address reopens the pages you had open
                last time.</p>
                <p><strong>Live sharing.</strong> Click <strong>◉</strong>, or run
                <code>browse shared &lt;url&gt;</code>, to open a separate shared
                browser. Place that window in the world and colocated visitors see
                the authoritative page as a live video-and-audio stream rather than
                running a divergent copy. Its green <strong>LIVE</strong> control
                pauses/resumes viewing; <strong>View</strong> separately opts into
                remote mouse and keyboard control.</p>
                <p>A shared browser always uses a fresh, temporary sign-in session.
                It never reuses this private panel's cookies, and its public anchor
                contains opaque sharing ids only — no URL, query string, history,
                cookies or surface id. Downloads and local-machine addresses remain
                unavailable. A shared page can request a microphone, camera,
                screen or application window, but only the local owner can approve
                the site prompt or source picker. Closing the shared window stops
                its streams and clears that temporary session.</p>
                <p>In the desktop app the panel hosts real browsing sessions, so
                sites that refuse to be embedded in a frame still render, and you
                can sign in. In a plain browser the panel falls back to a
                sandboxed frame with a single address bar, and frame-refusing
                sites stay blank there.</p>
                <p><strong>Tabs.</strong> Use <strong>+</strong> for a new tab, and
                the × on a tab or a middle-click to close one; closing the last tab
                closes the panel. A panel holds up to ${MAX_PANEL_TABS} tabs, each
                with its own page and history. Ordinary tabs share one signed-in
                browsing session, so signing in to a site in one tab signs every
                panel in the current Grid profile in. Other profiles use separate
                browser storage. On startup only the selected tab loads; the
                others wait until you click them. Tabs already opened in this run
                keep running when backgrounded but stop drawing. Drag a tab to
                reorder it, or right-click one to mute, move or close tabs.</p>
                <p>Links that ask to open a new window stay inside the panel as
                a new tab. Right-click a link or image when you explicitly want
                a separate browser window instead. The page cannot create one
                without that local choice, and cannot create another piece of
                placeable world geometry.</p>
                <p><strong>Incognito tabs.</strong> <strong>New incognito tab</strong>
                in the ⋯ menu — or right-clicking <strong>+</strong> — opens an
                incognito tab in violet. It browses in a separate throwaway session: no sign-in,
                page data or history entry outlives it, and it never touches the
                signed-in session your other tabs share. Incognito tabs that are
                open at the same time share that throwaway session with each
                other; closing the last one clears it.</p>
                <p><strong>Sound.</strong> A tab that is making noise shows a
                speaker; click it to mute just that tab, and click again to bring it
                back. Audio and video keep playing while a panel is hidden or on a
                layer you have switched away from — the speaker is how you find
                what is making the noise, and how you stop it.</p>
                <p><strong>Hardware and display sharing.</strong> A site can request
                a microphone, camera, both together, or a screen or application
                window in a panel, shared browser or desktop browser window. Grid
                names the site and asks locally before granting hardware; display
                capture additionally requires choosing a source. On Windows, a
                site that requests audio can include computer audio. A remote
                participant can cause the request to appear in a shared browser,
                but cannot approve it. Site-requested screen and window capture
                is not yet available through Linux/Wayland's PipeWire portal.</p>
                <p><strong>Home.</strong> <strong>⌂</strong> goes to your home page.
                Right-click it to set the current page as home, open home in a new
                tab, or go back to the default. Settings has the same controls, plus
                a box to type an address into.</p>
                <p><strong>Bookmarks.</strong> The <strong>☆</strong> beside the
                address keeps the page you are on; it turns gold once the page is
                bookmarked, and clicking it again removes it. Bookmarks appear on
                the <strong>bookmarks bar</strong> directly under the address bar:
                click one to open it in this tab, middle-click for a new tab, or
                right-click for open/rename/remove and a quick way to hide the bar.
                Right-click <strong>☆</strong> — or the bar's empty space — for the
                same options plus <strong>Manage bookmarks…</strong>, which lists
                every bookmark with buttons to rename one, remove it, or move it
                left and right along the bar. A panel keeps up to
                ${MAX_BOOKMARKS} bookmarks, and one address is one bookmark however
                many times you star it. Settings decides whether the bar is always
                shown, shown only on a blank tab and your home page, or never
                shown. Bookmarks are kept for your profile on this machine only —
                like history, they are never placed in the world, saved into a
                space or sent to a peer, and a shared browser has no bookmarks at
                all.</p>
                <p><strong>The ⋯ menu</strong> on the toolbar's right holds
                everything that is not navigation: a new browser window, a new
                incognito tab, find on page, history, bookmarks, zoom, settings,
                moving the current tab to a desktop browser window, and clearing
                browsing data.</p>
                <p><strong>Settings</strong> (⋯ menu) opens inside the panel and
                covers the whole browser rather than any one tab. It sets what a
                panel opened with no address does — reopen the pages you had, or
                start on the home page — your home page, whether a new tab opens
                the home page or a blank one, which search engine the address bar
                sends words to (DuckDuckGo, Google, Bing, Startpage, or an address
                of your own with <code>%s</code> where the words belong), when the
                bookmarks bar is shown, the zoom a site gets before you set one for
                it, and whether pages you visit are added to History at all.
                Underneath are the ways to clear history, remove every bookmark,
                and clear browsing data. Every one of these belongs to your profile
                on this machine, and changing one applies to the browser panels you
                already have open.</p>
                <p><strong>Back and forward</strong> step through the pages a tab
                has visited; <strong>right-click</strong> either arrow for a list
                of them, so going back several pages is one choice rather than
                several clicks.</p>
                <p><strong>Find on page</strong> (⋯ menu) opens a find bar
                with the match count; Enter steps forward, Shift+Enter back, and
                Escape closes it. A find belongs to its tab.</p>
                <p><strong>History</strong> (⋯ menu) lists the pages you
                have visited in a panel, newest first; click one to open it, or
                Clear to forget them. History, bookmarks, your home page, your
                settings and per-site zoom are kept for your profile on this
                machine only — they are never placed in the world, saved into a
                space or sent to a peer. Incognito tabs never write to it, and
                Settings can turn the whole record off.</p>
                <p><strong>B hides the panel rather than closing it</strong>, so its
                pages stay loaded exactly as you left them — scroll position,
                half-typed text and all. Press B again to bring it back. Closing it
                for real, which does end its browsing sessions, is the ✕ on the
                window or on its entry at the bottom of the screen. Either way the
                addresses are remembered, and a panel placed in the world keeps its
                tabs across a restart.</p>
                <p>Placing a panel into the world, or bringing it back, does reload
                its pages: the window's element moves in the process and a browsing
                session cannot survive that — Chromium destroys it and hands back a
                fresh one. Each tab keeps its own back/forward history and returns
                to where you had scrolled to.</p>
                <p><strong>Staying signed in is the default.</strong> Sites you
                sign in to in ordinary tabs stay signed in across panels, restarts
                and placements — sign in to Google once and YouTube, Gmail and the
                rest are signed in throughout the current Grid profile. Other
                profiles use separate browser storage. Use an incognito tab for
                anything you want forgotten, and sign out on the site itself to
                end a kept session. Sign-in state is scoped to this profile on this
                machine; it is never placed in the world, saved into a space,
                shared live, or sent to a peer.</p>
                <p><strong>Clear browsing data…</strong> in the ⋯ menu is the way
                back out: after a confirmation it signs this profile's panels out
                of every site and empties their saved cookies, caches and site data —
                incognito tabs included — then reloads the open pages. Grid's own
                list of visited pages is separate; clear that from History in the
                ⋯ menu.</p>
                <p><strong>Passkeys.</strong> Signing in with a USB security key
                works in panels and desktop browser windows; when a key holds
                several accounts for one site, Grid shows a menu to pick one. On
                Windows the system's own passkey dialog appears and offers
                Windows Hello and phone passkeys too. On macOS and Linux the
                "use a passkey from your phone" QR flow and security-key PIN
                prompts are not available in the desktop app yet, and macOS
                Touch ID passkeys need a signed build — sites fall back to your
                password automatically when a passkey cannot be offered.</p>
                <p>Full screen fills the 2D window the panel is in — including when
                the panel is placed in the world — rather than taking over Grid or
                the whole display. Press <strong>Escape</strong> to come back, or
                move the pointer to the top-right corner for the
                <strong>Leave full screen</strong> button, which fades out of the way
                once it has been seen. It stays put in one case: when Grid cannot
                tie the full screen to something you did, so a page that hid the
                toolbar on its own always shows the way back. While a window has a
                browser panel in it, that window cannot itself be put into full
                screen — maximizing still works.</p>
                <p>Zoom with Ctrl/Cmd and the scroll wheel, or drag the ⋯ menu's
                centered zoom control left or right. It springs back to the middle
                so you can scrub again; Reset zoom underneath returns to 100%.
                A site's zoom is remembered per site, for this profile, and applies
                the next time you open it.</p>
                <p>While a panel has focus its page receives your typing, so Grid's
                single-key shortcuts belong to the page. Grid's window shortcuts
                are still reachable as Ctrl/Cmd+Shift with the same key — so
                Ctrl/Cmd+Shift and the backquote key opens the Console. Escape
                hands the keyboard back to Grid.</p>
                <p>Right-click a page for back/forward/reload, the usual
                copy/paste items, and actions for whatever is under the
                pointer.</p>
                <p>Addresses on this machine — <code>localhost</code>,
                <code>127.0.0.1</code> and the like — open in a desktop browser
                window instead of a panel. A panel browses in a session that is
                deliberately cut off from the local machine, so your dev server
                would not load in one.</p>
                <p>In the desktop app, the ⋯ menu's <strong>New window</strong>
                opens the current address in another managed Grid window without
                closing its tab. <strong>New external window</strong> opens that
                address in a separate desktop browser shell.
                <strong>Move current tab to a browser window</strong> — or
                <code>browse window &lt;url&gt;</code> — hands the tab to a real
                browser window with an isolated cookie session, separate both from
                Grid and from the panel's. The desktop window has the same tab
                strip, lazy tab restore, incognito tabs, per-tab mute, home page,
                history, bookmarks and bookmarks bar, settings, find, centered zoom
                scrubber, clearing controls, hardware permissions and
                link/new-window choices as the in-Grid browser. Its bookmarks,
                history and settings are its own: the desktop window keeps a
                separate record, because its cookie jar is separate too.
                Links that request another browsing context stay in that window as
                a new tab; use the page context menu or ⋯ menu when you explicitly
                want another desktop window. A tab can be moved back into a Grid
                panel, but only its address crosses the boundary — the cookie jars
                are deliberately never shared, so it arrives signed out.</p>
            `
        }, { owner: grid.moduleId }));

        // A pop-out window handing its page back to a placeable panel.
        // Registered through ctx.use so a module reload does not leave two
        // listeners opening two panels for one click.
        if (typeof globalThis.gridDesktop?.browserPanel?.onPopIn === 'function') {
            ctx.use(globalThis.gridDesktop.browserPanel.onPopIn((url) => {
                if (!normalizeWebUrl(url)) return;
                this.api.open(url, { mode: 'panel' }).catch(() => {
                    // Over the panel cap, or core.ui is mid-reload.
                });
            }));
        }

        const consoleApi = grid.modules.get('core.console')?.api;
        consoleApi?.registerCommand?.('browse', async (args = []) => {
            const rest = [...args];
            let mode = 'auto';
            const first = (rest[0] || '').toLowerCase();
            if (first === 'panel' || first === 'window' || first === 'shared') {
                mode = first;
                rest.shift();
            }
            const requested = rest.join(' ').trim();
            if (requested && !normalizeWebUrl(requested)) {
                consoleApi.log(`Not a web address: ${requested}`, '#f66');
                return;
            }
            try {
                const opened = mode === 'shared'
                    ? await this.api.openShared(requested || null)
                    : await this.api.open(requested || null, { mode });
                consoleApi.log(
                    opened.shared
                        ? 'Opened a shared browser — place it in the world for colocated users'
                        : opened.redirectedFromPanel
                        ? `Opened a browser window for ${opened.url} — local addresses cannot open in a panel`
                        : opened.desktop
                            ? `Opened browser window for ${opened.url}`
                            : opened.url
                                ? `Opened browser panel for ${opened.url}`
                                : 'Opened an empty browser panel',
                    '#0f8'
                );
            } catch (error) {
                consoleApi.log(
                    `Could not open ${requested || 'a browser window'}: ${error?.message || error}`,
                    '#f66'
                );
            }
        }, 'browse [panel|window|shared] <url> — open a browser panel, desktop window, or shared browser', { owner: grid.moduleId });

        // Public surface for other modules: open(url, { mode }) resolves to
        // { desktop, url, id? }. mode 'auto' (default) opens a managed 2D
        // Grid window, falling back to a desktop browser window only when
        // core.ui cannot build one; 'panel' requires the Grid window and
        // 'window' requires the Electron desktop bridge. Resolve core.ui
        // live per call — it may hot-swap underneath us.
        const self = this;
        this.api = {
            async open(rawUrl, { mode = 'auto' } = {}) {
                // No URL is allowed: a panel reopens the pages it had last time,
                // a desktop window opens on the default start page.
                const requested = typeof rawUrl === 'string' && rawUrl.trim() !== '';
                const url = requested ? normalizeWebUrl(rawUrl) : null;
                if (requested && !url) throw new Error('Only http(s) web addresses can be opened');
                const openDesktopWindow = async () => {
                    const target = url || readHomeUrl() || DEFAULT_START_URL;
                    const opened = await globalThis.gridDesktop.openBrowserWindow(target, {
                        // An explicit address means "open this". With no address,
                        // the desktop browser gets the same carry-on behavior as
                        // the in-Grid panel and lazily restores its tab strip.
                        restore: !requested
                    });
                    if (opened?.id != null) self.desktopWindowIds.add(opened.id);
                    return { desktop: true, url: opened?.url || target, id: opened?.id };
                };
                if (mode === 'window') {
                    if (!hasDesktopBrowserBridge()) {
                        throw new Error('Desktop browser windows need the Grid desktop app');
                    }
                    return openDesktopWindow();
                }
                // A panel backed by a real browsing session cannot open the
                // local machine: its partition cancels every loopback request,
                // so a local address would produce a blank panel. A desktop
                // browser window can, and is where a dev server belongs. This
                // only applies with the panel bridge — the plain-browser iframe
                // has no such restriction and keeps loading localhost fine.
                if (url && hasPanelBrowserBridge() && isLoopbackWebUrl(url)) {
                    if (mode === 'panel') {
                        throw new Error(
                            'Local addresses open in a desktop browser window: try browse window ' + url
                        );
                    }
                    return { ...await openDesktopWindow(), redirectedFromPanel: true };
                }
                const uiApi = self.grid.modules.get('core.ui')?.api;
                if (typeof uiApi?.createWindow !== 'function') {
                    if (mode === 'auto' && hasDesktopBrowserBridge()) return openDesktopWindow();
                    throw new Error('Grid windows are unavailable (core.ui is not ready)');
                }
                const params = url ? { url } : {};
                // Asked for nothing in particular: carry on from the pages the
                // last panel had open, unless Settings says a panel should
                // always start on the home page instead.
                //
                // The home page is handed over as a RESTORED TAB, never as
                // `params`. Params are what a public placement serializes onto
                // a replicated, persisted anchor, so putting it there would
                // publish the profile's home page to every peer in the space —
                // and into the saved space file — for a panel the user never
                // typed an address into. Open tabs are deliberately not params
                // for exactly this reason (see store.js).
                let session = null;
                if (!url) {
                    const settings = readBrowserSettings();
                    session = settings.startup === 'restore'
                        ? readPanelSession()
                        : { tabs: [readHomeUrl() || DEFAULT_START_URL], activeIndex: 0 };
                }
                const content = buildBrowserPanelContent(params, globalThis.document, {
                    restoreTabs: session?.tabs,
                    restoreActiveIndex: session?.activeIndex,
                    onShareRequested: ({ url: sharedUrl } = {}) => {
                        self.api.openShared(sharedUrl).catch((error) => {
                            self.grid.modules.get('core.ui')?.api?.showNotification?.(
                                error?.message || 'Could not start browser sharing', 5000
                            );
                        });
                    },
                    onOpenWindow: ({ url: windowUrl } = {}) => {
                        return self.api.open(windowUrl || null, { mode: 'panel' });
                    }
                });
                // core.ui attaches the handle to the content node itself, for every
                // window including the adopted ones a kind builder rebuilds — so
                // the panel can close its own window whichever way it was made.
                uiApi.createWindow({
                    kind: WEB_BROWSER_WINDOW_KIND,
                    params,
                    ...self._windowOptions(content)
                });
                return { desktop: false, url };
            },

            async openShared(rawUrl = null) {
                if (!hasSharedBrowserBridge()) {
                    throw new Error('Live browser sharing needs the Grid desktop app');
                }
                if (typeof globalThis.RTCPeerConnection !== 'function') {
                    throw new Error('Live browser sharing needs WebRTC');
                }
                const requested = typeof rawUrl === 'string' && rawUrl.trim() !== '';
                const url = requested ? normalizeWebUrl(rawUrl) : null;
                if (requested && !url) throw new Error('Only http(s) web addresses can be shared');
                if (url && isLoopbackWebUrl(url)) {
                    throw new Error('Local addresses cannot be shared from a browser panel');
                }
                const uiApi = self.grid.modules.get('core.ui')?.api;
                if (typeof uiApi?.createWindow !== 'function') {
                    throw new Error('Grid windows are unavailable (core.ui is not ready)');
                }
                const descriptor = createSharedBrowserDescriptor();
                const options = self._buildSharedHost(descriptor, { url });
                if (!options) {
                    throw new Error('Could not reserve a unique shared browser session');
                }
                uiApi.createWindow({
                    kind: SHARED_BROWSER_WINDOW_KIND,
                    // This is the entire public anchor payload. The URL and
                    // every piece of browsing state remain owner-local.
                    params: descriptor,
                    ...options
                });
                return { desktop: false, shared: true, ...descriptor };
            }
        };
    },

    onUnload(grid, { reloading } = {}) {
        const sharedBrowser = this.sharedBrowser;
        // A module hot reload reconstructs the same placed anchors. Closing
        // transports is enough to make viewers retry; a terminal state would
        // leave them paused even after the replacement manager is ready.
        sharedBrowser?.destroy({ notify: !reloading });
        // destroy() advances each host's lifecycle revision before it emits
        // reconnect, so capture afterward; the replacement must never restart
        // below the revision viewers just accepted.
        const sharedBrowserHosts = reloading
            ? sharedBrowser?.captureReloadState?.() || []
            : null;
        this.sharedBrowser = null;
        // Panel guests go either way. core.ui disposes our window kind while
        // tearing down this module's registrations, which removes the window
        // element — and a guest belongs to its element. Releasing here keeps
        // the main process's surface registry from holding records whose
        // guests are already gone.
        for (const content of this.panelContents) void releaseBrowserGuest(content);
        this.panelContents.clear();

        if (reloading) {
            // The desktop windows live in the main process; keep tracking
            // them across our own hot reload.
            return {
                desktopWindowIds: [...this.desktopWindowIds],
                sharedBrowserHosts
            };
        }
        if (hasDesktopBrowserBridge()) {
            for (const id of this.desktopWindowIds) {
                globalThis.gridDesktop.closeBrowserWindow(id).catch(() => {
                    // The user may have closed it already; nothing to clean.
                });
            }
        }
        this.desktopWindowIds.clear();
        // Our window kind disposer (via ctx.use) closes fallback panels.
    },
};
