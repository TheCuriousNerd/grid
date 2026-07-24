// Web Browser external module.
//
// Install it at runtime from the in-game console (` key):
//   mod install /modules/web-browser.js
// Remove it again with:
//   mod uninstall ext.web-browser
//
// `browse <url>` opens a managed 2D Grid window embedding a sandboxed
// iframe, which can be placed into the 3D world. In the Electron desktop
// app `browse window <url>` instead spawns a real browser window: a formal
// window with back/forward/reload chrome, its own isolated cookie session,
// and full web content, managed by the Electron main process via the
// narrow window.gridDesktop bridge.

export const manifest = {
    id: 'ext.web-browser',
    name: 'Web Browser',
    version: '1.0.0',
    description: 'Browse the web in embedded Grid windows or real desktop browser windows (Electron)',
    dependencies: ['core.ui', 'core.console'],
};

export const WEB_BROWSER_WINDOW_KIND = 'ext.web-browser:browser';
export const DEFAULT_START_URL = 'https://duckduckgo.com/';

// Mirrors electron/browser-urls.js sanitizeBrowserUrl. External modules are
// standalone ES modules loaded over HTTP, so the logic is duplicated here;
// the Electron main process re-validates authoritatively either way.
export function normalizeWebUrl(input) {
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (!trimmed || trimmed.length > 2048) return null;
    let candidate = trimmed;
    if (!/^https?:\/\//i.test(candidate)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(candidate) && !/^[^:/?#\s]+:\d/.test(candidate)) {
            return null;
        }
        if (/\s/.test(candidate)) return null;
        candidate = `https://${candidate}`;
    }
    try {
        const url = new URL(candidate);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        if (!url.hostname) return null;
        return url.toString();
    } catch {
        return null;
    }
}

export function hasDesktopBrowserBridge(target = globalThis) {
    return typeof target?.gridDesktop?.openBrowserWindow === 'function';
}

// Managed-window fallback content: URL bar + sandboxed iframe. Same iframe
// posture as the Media Screen web surface — credentialless, no referrer,
// scripts allowed but no ambient cookies/storage. Sites that send
// X-Frame-Options/frame-ancestors will refuse to render here; the Electron
// browser window has no such limitation.
export function buildBrowserPanelContent(params = {}, doc = globalThis.document) {
    const container = doc.createElement('div');
    container.style.cssText = 'display:flex;flex-direction:column;width:100%;height:100%;min-height:0;';

    const bar = doc.createElement('div');
    bar.style.cssText = 'display:flex;flex:none;gap:6px;padding:6px;background:#181d24;';

    const address = doc.createElement('input');
    address.type = 'text';
    address.spellcheck = false;
    address.placeholder = 'Enter a web address';
    address.style.cssText = 'flex:1;min-width:0;padding:5px 10px;border:1px solid #2a3138;' +
        'border-radius:12px;background:#0d1116;color:#e8eef5;font-size:12px;outline:none;';

    const go = doc.createElement('button');
    go.textContent = 'Go';
    go.style.cssText = 'flex:none;padding:5px 12px;border:1px solid #2a3138;border-radius:6px;' +
        'background:#1f252d;color:#cfd8e3;cursor:pointer;';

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
        const url = normalizeWebUrl(value);
        if (!url) return;
        address.value = url;
        iframe.src = url;
    };

    go.addEventListener('click', () => navigate(address.value));
    address.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') navigate(address.value);
    });

    bar.appendChild(address);
    bar.appendChild(go);
    container.appendChild(bar);
    container.appendChild(frameHost);

    // No (valid) start URL leaves the panel on its empty address bar. Search
    // engines and most big sites refuse cross-origin framing, so there is no
    // remote start page that could reliably render here.
    const startUrl = normalizeWebUrl(params.url);
    if (startUrl) navigate(startUrl);
    return container;
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        // Electron browser window ids we spawned. Carried across a module
        // hot reload (the windows themselves live in the main process and
        // survive it); closed on a real unload.
        this.desktopWindowIds = new Set(ctx.previousState?.desktopWindowIds || []);

        const ui = grid.modules.get('core.ui')?.api;

        // Window kind for the fallback panel so placed/persisted browser
        // windows rebuild after reloads. Builders must return fresh DOM.
        //
        // The owner gate is a boundary, not a nicety. Adoption reads `kind`
        // and `params` straight off a public anchor entity, and anchors
        // replicate between peers and persist into saved spaces — so without
        // this check, any peer (or any downloaded world) could make every
        // client that has this module installed build a browser panel at an
        // address of the sender's choosing. Resolve core.users live; it may
        // hot-swap underneath us.
        ctx.use(ui?.registerWindowKind?.(WEB_BROWSER_WINDOW_KIND, (params = {}, context) => {
            const me = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
            // Fail closed: no identity means no adoption of a foreign anchor.
            if (context?.entity && (!me || context.entity.data?.owner !== me)) return null;
            return {
                title: 'Web Browser',
                content: buildBrowserPanelContent(params),
                width: 720,
                height: 540,
                resizable: true,
                privatePlacement: true
            };
        }));

        ctx.use(ui?.registerHelpPage?.({
            id: `${grid.moduleId}:manual`,
            icon: '🌐',
            title: 'Web Browser',
            blurb: 'Open web pages in desktop browser windows or an embedded panel.',
            section: 'Extensions',
            order: 1010,
            keywords: ['browser', 'web', 'internet', 'url', 'browse'],
            related: ['extensions', 'console'],
            html: `
                <p>Run <code>browse &lt;url&gt;</code> in the Console to open a web page.
                Only <code>http(s)</code> addresses are accepted; a bare host like
                <code>example.com</code> is opened over https.</p>
                <p>The page opens inside Grid: a managed 2D window with a
                sandboxed frame that can be placed into the 3D world like any
                other Grid window. Running <code>browse</code> with no address
                opens the panel on its empty address bar. Some sites refuse to
                be embedded in frames and will stay blank there.</p>
                <p>In the desktop app, <code>browse window &lt;url&gt;</code>
                instead spawns a real browser window with back/forward/reload
                controls and an isolated cookie session, separate from Grid
                itself. It renders frame-refusing sites too, and links that open
                new tabs spawn additional browser windows.</p>
            `
        }, { owner: grid.moduleId }));

        const consoleApi = grid.modules.get('core.console')?.api;
        consoleApi?.registerCommand?.('browse', async (args = []) => {
            const rest = [...args];
            let mode = 'auto';
            const first = (rest[0] || '').toLowerCase();
            if (first === 'panel' || first === 'window') {
                mode = first;
                rest.shift();
            }
            const requested = rest.join(' ').trim();
            if (requested && !normalizeWebUrl(requested)) {
                consoleApi.log(`Not a web address: ${requested}`, '#f66');
                return;
            }
            try {
                const opened = await this.api.open(requested || null, { mode });
                consoleApi.log(
                    opened.desktop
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
        }, 'browse [window] <url> — open a page in a 2D Grid window, or a desktop browser window', { owner: grid.moduleId });

        // Public surface for other modules: open(url, { mode }) resolves to
        // { desktop, url, id? }. mode 'auto' (default) opens a managed 2D
        // Grid window, falling back to a desktop browser window only when
        // core.ui cannot build one; 'panel' requires the Grid window and
        // 'window' requires the Electron desktop bridge. Resolve core.ui
        // live per call — it may hot-swap underneath us.
        const self = this;
        this.api = {
            async open(rawUrl, { mode = 'auto' } = {}) {
                // No URL is allowed: a panel opens on its empty address bar,
                // a desktop window on the default start page.
                const requested = typeof rawUrl === 'string' && rawUrl.trim() !== '';
                const url = requested ? normalizeWebUrl(rawUrl) : null;
                if (requested && !url) throw new Error('Only http(s) web addresses can be opened');
                const openDesktopWindow = async () => {
                    const target = url || DEFAULT_START_URL;
                    const opened = await globalThis.gridDesktop.openBrowserWindow(target);
                    if (opened?.id != null) self.desktopWindowIds.add(opened.id);
                    return { desktop: true, url: opened?.url || target, id: opened?.id };
                };
                if (mode === 'window') {
                    if (!hasDesktopBrowserBridge()) {
                        throw new Error('Desktop browser windows need the Grid desktop app');
                    }
                    return openDesktopWindow();
                }
                const uiApi = self.grid.modules.get('core.ui')?.api;
                if (typeof uiApi?.createWindow !== 'function') {
                    if (mode === 'auto' && hasDesktopBrowserBridge()) return openDesktopWindow();
                    throw new Error('Grid windows are unavailable (core.ui is not ready)');
                }
                const params = url ? { url } : {};
                uiApi.createWindow({
                    kind: WEB_BROWSER_WINDOW_KIND,
                    params,
                    title: 'Web Browser',
                    content: buildBrowserPanelContent(params),
                    width: 720,
                    height: 540,
                    resizable: true,
                    // Placing a window publicly serializes its `params` onto a
                    // replicated, persisted anchor — for this kind that is the
                    // address being browsed. A private placement keeps the kind
                    // and params in owner-local storage and gives peers only a
                    // generic "Private window" anchor.
                    privatePlacement: true
                });
                return { desktop: false, url };
            }
        };
    },

    onUnload(grid, { reloading } = {}) {
        if (reloading) {
            // The desktop windows live in the main process; keep tracking
            // them across our own hot reload.
            return { desktopWindowIds: [...this.desktopWindowIds] };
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
