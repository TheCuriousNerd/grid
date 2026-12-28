// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { openPdfDocument } from '../files/pdfDocument.js';
import { setGridIcon } from './icons/GridIcon.js';
import {
    MAX_DRAWN_PIXELS, PIXELS_PER_POINT, buildPageText, canvasRatio, findMatches, layoutPages,
    matchSegments, nextZoom, normalizeQuery, pageIndexAt, pagesToDraw, pagesToRelease
} from './PdfViewModel.js';
import { isWebKitBrowser } from './WindowRenderer.js';

// A scrolling PDF reader built on pdf.js canvases rather than an <iframe>: the
// browser's PDF plugin blanks out inside CSS 3D transforms, so it breaks the
// moment the window is placed in the world.
//
// Only pages near the visible part exist in the DOM, so a document's length
// costs nothing. All positions come from scrollTop and our own page layout,
// never getBoundingClientRect(), which reports projected coordinates for a
// placed window.
const STYLE = `
.grid-pdf { display:flex; flex-direction:column; flex:1; min-height:0; height:100%; }
.grid-pdf-bar { display:flex; flex-wrap:wrap; align-items:center; gap:4px; padding:0 0 6px; flex:0 0 auto;
    color:#c9cad3; font:12px/1.4 system-ui,sans-serif; }
.grid-pdf-bar[hidden] { display:none; }
.grid-pdf-bar button { min-width:28px; height:28px; padding:0 6px; border:1px solid #3a3b46; border-radius:6px;
    background:#23242d; color:#dcdde4; cursor:pointer; font:inherit; display:inline-flex; align-items:center;
    justify-content:center; }
.grid-pdf-bar button:hover:not(:disabled) { background:#30313d; }
.grid-pdf-bar button:disabled { opacity:.4; cursor:default; }
.grid-pdf-bar input { height:28px; box-sizing:border-box; border:1px solid #3a3b46; border-radius:6px;
    background:#171820; color:#eee; padding:0 6px; font:inherit; }
.grid-pdf-page-input { width:5ch; min-width:44px; text-align:center; }
.grid-pdf-query { flex:1 1 110px; min-width:80px; }
.grid-pdf-space { flex:1 1 0; }
.grid-pdf-scroll { flex:1; min-height:0; overflow:auto; scrollbar-gutter:stable; position:relative; outline:none;
    border-radius:4px; }
.grid-pdf-scroll:focus-visible { box-shadow:inset 0 0 0 2px #5b8cff; }
.grid-pdf-status { color:#999; padding:20px; text-align:center; }
.grid-pdf-page { position:absolute; background:#fff; border-radius:4px; overflow:hidden;
    -webkit-user-select:none; user-select:none; }
.grid-pdf-page canvas { position:absolute; inset:0; width:100%; height:100%; display:block; }
.grid-pdf-page-note { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
    color:#777; font:12px system-ui,sans-serif; }
.grid-pdf-text { position:absolute; inset:0; overflow:clip; line-height:1; text-align:initial; letter-spacing:normal;
    word-spacing:normal; transform-origin:0 0; -webkit-text-size-adjust:none; text-size-adjust:none;
    forced-color-adjust:none; --scale-round-x:1px; --scale-round-y:1px; --min-font-size:1;
    --text-scale-factor:calc(var(--total-scale-factor) * var(--min-font-size));
    --min-font-size-inv:calc(1 / var(--min-font-size)); }
.grid-pdf-text[data-main-rotation="90"] { transform:rotate(90deg) translateY(-100%); }
.grid-pdf-text[data-main-rotation="180"] { transform:rotate(180deg) translate(-100%,-100%); }
.grid-pdf-text[data-main-rotation="270"] { transform:rotate(270deg) translateX(-100%); }
.grid-pdf-text span, .grid-pdf-text br { color:transparent; position:absolute; white-space:pre; cursor:text;
    transform-origin:0 0; -webkit-user-select:text; user-select:text; }
.grid-pdf-text > span { --font-height:0; --scale-x:1; --rotate:0deg; z-index:1;
    font-size:calc(var(--text-scale-factor) * var(--font-height));
    transform:rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv)); }
.grid-pdf-text ::selection { background:rgba(40,110,255,.35); color:transparent; }
.grid-pdf-text br::selection { background:transparent; }
.grid-pdf-text span.grid-pdf-hit { position:static; background:rgba(255,196,0,.45); border-radius:2px; }
.grid-pdf-text span.grid-pdf-hit.current { background:rgba(255,110,0,.6); }
.grid-pdf-end { position:absolute; inset:100% 0 0; z-index:0; cursor:default; -webkit-user-select:none; user-select:none; }
.grid-pdf-text.selecting .grid-pdf-end { top:0; }
@media (pointer:coarse) { .grid-pdf-bar button { min-width:36px; height:36px; } .grid-pdf-bar input { height:36px; font-size:16px; } }
`;

const NAVIGATION_KEYS = new Set([
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' '
]);
// While a window edge is dragged, drawn pages stretch; they are redrawn sharp
// once the size has settled.
const RESIZE_SETTLE_MS = 140;

// Above the first page, margin included.
const TOP = Object.freeze({ page: 0, fraction: -1 });

const isCancelled = (error) => ['RenderingCancelledException', 'AbortException'].includes(error?.name);

function button(icon, label, action) {
    const el = document.createElement('button');
    el.type = 'button';
    el.title = label;
    el.setAttribute('aria-label', label);
    if (icon) setGridIcon(el, icon);
    el.addEventListener('click', action);
    return el;
}

function freeCanvas(canvas) {
    if (!canvas) return;
    canvas.remove();
    // Safari holds the backing store until the element is resized.
    canvas.width = canvas.height = 0;
}

class PdfView {
    constructor(container, { onOpenExternal = null, state = null } = {}) {
        this.lifetime = new AbortController();
        this.zoom = state?.zoom ?? 'fit';
        this.startAt = state?.anchor ?? null;
        this.sizes = [];
        this.layout = { pages: [], width: 0, height: 0 };
        this.views = new Map(); // page index -> mounted page
        this.texts = new Map(); // page index -> promise of searchable text
        this.search = { query: '', counts: new Map(), total: 0, current: null, scanned: 0 };
        this.width = 0;
        this.scrollTop = 0;
        this.scrollLeft = 0;
        this.restoring = false; // moved in the document, scroll not yet put back
        this._build(container, onOpenExternal);
    }

    get destroyed() { return this.lifetime.signal.aborted; }

    _build(container, onOpenExternal) {
        const { signal } = this.lifetime;
        this.root = document.createElement('div');
        this.root.className = 'grid-pdf';
        const style = document.createElement('style');
        style.textContent = STYLE;

        this.pageInput = document.createElement('input');
        this.pageInput.className = 'grid-pdf-page-input';
        this.pageInput.inputMode = 'numeric';
        this.pageInput.setAttribute('aria-label', 'Page number');
        this.pageInput.addEventListener('focus', () => this.pageInput.select());
        this.pageInput.addEventListener('change', () => {
            const page = Number.parseInt(this.pageInput.value, 10);
            if (Number.isFinite(page)) this.goToPage(page - 1);
            this._syncBar();
        });
        this.pageInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') this.pageInput.blur();
        });
        this.pageTotal = document.createElement('span');
        this.previousButton = button('chevronUp', 'Previous page', () => this.goToPage(this.page - 1));
        this.nextButton = button('chevronDown', 'Next page', () => this.goToPage(this.page + 1));
        this.zoomOutButton = button('minus', 'Zoom out', () => this.stepZoom(-1));
        this.zoomInButton = button('plus', 'Zoom in', () => this.stepZoom(1));
        this.zoomButton = button(null, 'Fit page to window width', () => this.setZoom('fit'));
        const space = document.createElement('span');
        space.className = 'grid-pdf-space';
        this.searchButton = button('search', 'Find in document', () => this.toggleSearch());
        this.searchButton.setAttribute('aria-expanded', 'false');
        this.bar = document.createElement('div');
        this.bar.className = 'grid-pdf-bar';
        this.bar.hidden = true;
        this.bar.append(this.previousButton, this.nextButton, this.pageInput, this.pageTotal, space,
            this.zoomOutButton, this.zoomButton, this.zoomInButton, this.searchButton);
        if (onOpenExternal) this.bar.append(button('externalLink', 'Open externally', onOpenExternal));

        this.queryInput = document.createElement('input');
        this.queryInput.className = 'grid-pdf-query';
        this.queryInput.placeholder = 'Find in document';
        this.queryInput.setAttribute('aria-label', 'Find in document');
        this.queryInput.addEventListener('input', () => {
            clearTimeout(this.queryTimer);
            this.queryTimer = setTimeout(() => this.runSearch(this.queryInput.value), 200);
        });
        this.queryInput.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' || event.isComposing) return;
            event.preventDefault();
            this.stepMatch(event.shiftKey ? -1 : 1);
        });
        this.matchStatus = document.createElement('span');
        this.matchStatus.setAttribute('role', 'status');
        this.searchBar = document.createElement('div');
        this.searchBar.className = 'grid-pdf-bar';
        this.searchBar.hidden = true;
        this.searchBar.append(this.queryInput, this.matchStatus,
            button('chevronUp', 'Previous match', () => this.stepMatch(-1)),
            button('chevronDown', 'Next match', () => this.stepMatch(1)),
            button('close', 'Close search', () => this.toggleSearch(false)));

        this.scroller = document.createElement('div');
        this.scroller.className = 'grid-pdf-scroll';
        this.scroller.tabIndex = 0;
        this.scroller.setAttribute('role', 'document');
        this.scroller.setAttribute('aria-label', 'PDF pages');
        this.scroller.setAttribute('data-grid-window-wheel-zoom', 'true');
        this.status = document.createElement('div');
        this.status.className = 'grid-pdf-status';
        this.status.textContent = 'Opening PDF…';
        this.sheet = document.createElement('div');
        this.sheet.style.position = 'relative';
        this.scroller.append(this.status);

        this.root.append(style, this.bar, this.searchBar, this.scroller);
        container.replaceChildren(this.root);

        this.scroller.addEventListener('scroll', () => this._schedule(), { signal, passive: true });
        this.scroller.addEventListener('wheel', (event) => {
            if (!event.ctrlKey) return; // a trackpad pinch also arrives this way
            event.preventDefault();
            event.stopPropagation();
            this._pinchZoom(event.deltaY);
        }, { signal, passive: false });
        this.root.addEventListener('keydown', (event) => this._onKeyDown(event), { signal });
        // Text selection: without a filler element, dragging a mouse past the
        // last line selects the whole page. Safari does the opposite, taking the
        // whole page because of the filler, and touch selection needs no help.
        this.scroller.addEventListener('pointerdown', (event) => {
            if (event.pointerType !== 'mouse' || isWebKitBrowser()) return;
            event.target.closest?.('.grid-pdf-text')?.classList.add('selecting');
        }, { signal });
        for (const type of ['pointerup', 'pointercancel', 'blur']) {
            window.addEventListener(type, () => {
                for (const view of this.views.values()) view.text?.layer.classList.remove('selecting');
            }, { signal });
        }
        this.resizeObserver = new ResizeObserver(() => this._onResize());
        this.resizeObserver.observe(this.scroller);
        // Placing a window in the world, or taking it back, moves this element
        // in the document. The browser then resets its scroll position without
        // a scroll event.
        this.moveObserver = new MutationObserver((records) => {
            const moved = records.some((record) => [...record.addedNodes].some((node) => node.contains(this.root)));
            if (!moved || !this.layout.pages.length) return;
            this.restoring = true;
            this._restoreScroll();
        });
        this.moveObserver.observe(document.body, { childList: true, subtree: true });
        signal.addEventListener('abort', () => this._teardown(), { once: true });
    }

    async open(source, { loadDocument = openPdfDocument } = {}) {
        const loaded = await loadDocument(source, { signal: this.lifetime.signal });
        if (this.destroyed) {
            await loaded.destroy();
            return;
        }
        this.pdfjs = loaded.pdfjs;
        this.doc = loaded.doc;
        this._closeDocument = loaded.destroy;
        const first = await this.doc.getPage(1);
        if (this.destroyed) return;
        // Assume every page matches the first until each is opened. Asking for
        // all of them now would read through the whole file.
        const size = this._pageSize(first);
        this.sizes = Array.from({ length: this.doc.numPages }, () => size);
        this.status.remove();
        this.scroller.append(this.sheet);
        this.bar.hidden = false;
        this.pageTotal.textContent = `/ ${this.doc.numPages}`;
        this.width = this.scroller.clientWidth;
        this._relayout(this.startAt || TOP);
    }

    destroy() { this.lifetime.abort(); }

    // Enough to rebuild the view where the reader was.
    getState() { return { zoom: this.zoom, anchor: this._anchor() }; }

    _teardown() {
        clearTimeout(this.queryTimer);
        clearTimeout(this.settleTimer);
        cancelAnimationFrame(this.frame);
        this.resizeObserver.disconnect();
        this.moveObserver.disconnect();
        this.search = { ...this.search, query: '' }; // retires a running search
        for (const index of [...this.views.keys()]) this._unmount(index);
        this.texts.clear();
        void this._closeDocument?.().catch(() => {});
    }

    _pageSize(page) {
        const { width, height } = page.getViewport({ scale: 1 });
        if (!(width > 0 && height > 0)) throw new Error('PDF page dimensions are invalid');
        return { width, height };
    }

    // --- Layout ---

    // The page under a line `at` pixels below the top edge, and how far down it.
    _anchor(at = 0) {
        const { pages } = this.layout;
        if (!pages.length) return this.startAt || TOP;
        const y = this.scroller.scrollTop + at;
        const page = pageIndexAt(pages, y);
        return { page, fraction: (y - pages[page].top) / pages[page].height };
    }

    _relayout(anchor = this._anchor(), at = 0) {
        const center = this.layout.width
            ? (this.scroller.scrollLeft + this.scroller.clientWidth / 2) / this.layout.width : 0.5;
        this.layout = layoutPages(this.sizes, { zoom: this.zoom, width: this.width });
        this.sheet.style.width = this.zoom === 'fit' ? '100%' : `${this.layout.width}px`;
        this.sheet.style.height = `${this.layout.height}px`;
        for (const [index, view] of this.views) this._place(view, this.layout.pages[index]);
        const page = this.layout.pages[Math.min(anchor.page, this.layout.pages.length - 1)];
        this.scroller.scrollTop = page.top + anchor.fraction * page.height - at;
        this.scroller.scrollLeft = center * this.layout.width - this.scroller.clientWidth / 2;
        this._update();
    }

    _place(view, box) {
        Object.assign(view.el.style, {
            left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`
        });
        view.el.style.setProperty('--total-scale-factor', String(box.scale));
    }

    // Waits for the next resize while the moved window has no size yet.
    _restoreScroll() {
        if (!this.restoring || !this.scroller.clientHeight) return;
        this.restoring = false;
        this.scroller.scrollTop = this.scrollTop;
        this.scroller.scrollLeft = this.scrollLeft;
        this._update();
    }

    _onResize() {
        const width = this.scroller.clientWidth;
        if (!width || !this.sizes.length) return;
        this._restoreScroll();
        if (width === this.width) return this._schedule(); // height only
        const anchor = this._anchor();
        this.width = width;
        clearTimeout(this.settleTimer);
        this.settleTimer = setTimeout(() => {
            this.settleTimer = null;
            this._pump();
        }, RESIZE_SETTLE_MS);
        this._relayout(anchor);
    }

    _schedule() {
        if (this.frame || this.destroyed) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            this._update();
        });
    }

    // Mount what is near the visible part, let go of what is not, and draw.
    _update() {
        if (this.destroyed || this.restoring || !this.layout.pages.length) return;
        const height = this.scroller.clientHeight;
        this.scrollTop = this.scroller.scrollTop;
        this.scrollLeft = this.scroller.scrollLeft;
        this.wanted = pagesToDraw(this.layout.pages, this.scroller.scrollTop, height,
            { devicePixelRatio: window.devicePixelRatio });
        for (const index of this.wanted) {
            if (!this.views.has(index)) this._mount(index);
        }
        const keep = new Set(this.wanted);
        for (const [index, view] of [...this.views]) {
            if (!keep.has(index) && !view.canvas) this._unmount(index);
        }
        this._release();
        this._syncBar();
        this._pump();
    }

    // Let go of pages out of view until `incoming` more pixels fit the budget.
    _release(incoming = 0) {
        const drawn = [...this.views].map(([index, view]) => ({ index, pixels: view.pixels }));
        for (const index of pagesToRelease(drawn, this.wanted, MAX_DRAWN_PIXELS - incoming)) this._unmount(index);
    }

    get page() {
        const { scrollTop, clientHeight, scrollHeight } = this.scroller;
        if (!this.layout.pages.length) return 0;
        if (scrollTop > 0 && scrollTop + clientHeight >= scrollHeight - 2) return this.layout.pages.length - 1;
        return pageIndexAt(this.layout.pages, scrollTop + clientHeight * 0.3);
    }

    _syncBar() {
        const page = this.page;
        if (document.activeElement !== this.pageInput) this.pageInput.value = String(page + 1);
        this.previousButton.disabled = page <= 0;
        this.nextButton.disabled = page >= this.layout.pages.length - 1;
        const zoom = this._zoomValue(page);
        this.zoomButton.textContent = `${Math.round(zoom * 100)}%`;
        this.zoomOutButton.disabled = nextZoom(zoom, -1) >= zoom;
        this.zoomInButton.disabled = nextZoom(zoom, 1) <= zoom;
    }

    // --- Moving around ---

    goToPage(index) {
        const page = Math.min(Math.max(0, index), this.layout.pages.length - 1);
        if (!this.layout.pages[page]) return;
        this.scroller.scrollTop = this.layout.pages[page].top - 4;
        this._update();
    }

    _zoomValue(page = this.page) {
        return (this.layout.pages[page]?.scale ?? PIXELS_PER_POINT) / PIXELS_PER_POINT;
    }

    stepZoom(direction) { this.setZoom(nextZoom(this._zoomValue(), direction)); }

    setZoom(zoom) {
        if (!this.layout.pages.length || zoom === this.zoom) return;
        const middle = this.scroller.clientHeight / 2;
        const anchor = this._anchor(middle);
        this.zoom = zoom;
        this._relayout(anchor, middle);
    }

    _pinchZoom(delta) {
        const now = this._zoomValue();
        const next = Math.min(4, Math.max(0.25, now * Math.exp(-Math.max(-50, Math.min(50, delta)) * 0.01)));
        clearTimeout(this.settleTimer);
        this.settleTimer = setTimeout(() => { this.settleTimer = null; this._pump(); }, RESIZE_SETTLE_MS);
        this.setZoom(next);
    }

    _onKeyDown(event) {
        const command = event.ctrlKey || event.metaKey;
        if (command && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
            event.preventDefault();
            event.stopPropagation();
            this.toggleSearch(true);
        } else if (event.key === 'Escape' && !this.searchBar.hidden) {
            event.preventDefault();
            event.stopPropagation();
            this.toggleSearch(false);
        } else if (event.target === this.scroller && !command && !event.altKey && NAVIGATION_KEYS.has(event.key)) {
            // The browser scrolls the pages; Grid would also move the camera.
            event.stopPropagation();
        }
    }

    // --- Drawing ---

    _mount(index) {
        const el = document.createElement('div');
        el.className = 'grid-pdf-page';
        el.dataset.page = String(index + 1);
        const view = { index, el, canvas: null, pixels: 0, scale: 0, task: null, text: null, failed: false };
        this.views.set(index, view);
        this._place(view, this.layout.pages[index]);
        // Document order, so a selection across pages copies in reading order.
        const after = [...this.sheet.children].find((child) => Number(child.dataset.page) > index + 1);
        this.sheet.insertBefore(el, after || null);
    }

    _unmount(index) {
        const view = this.views.get(index);
        if (!view) return;
        this.views.delete(index);
        view.task?.cancel();
        view.text?.task?.cancel();
        freeCanvas(view.canvas);
        view.el.remove();
        view.proxy?.cleanup?.();
    }

    _needsDrawing(view) {
        if (!view || view.failed) return false;
        if (!view.canvas) return true;
        return !this.settleTimer &&
            Math.abs(view.scale - this.layout.pages[view.index].scale) > 0.001;
    }

    // One page at a time, always the most useful one next.
    async _pump() {
        if (this.drawing || this.destroyed) return;
        this.drawing = true;
        try {
            while (!this.destroyed) {
                const index = this.wanted?.find((page) => this._needsDrawing(this.views.get(page)));
                if (index === undefined) break;
                const view = this.views.get(index);
                try {
                    await this._draw(view);
                } catch (error) {
                    if (isCancelled(error) || this.destroyed || this.views.get(index) !== view) continue;
                    // One damaged page must not cost the reader the others.
                    console.warn(`[PDF] Page ${index + 1} could not be drawn:`, error);
                    view.failed = true;
                    const note = document.createElement('div');
                    note.className = 'grid-pdf-page-note';
                    note.textContent = 'This page could not be drawn';
                    view.el.append(note);
                }
            }
        } finally {
            this.drawing = false;
        }
    }

    async _draw(view) {
        const current = () => !this.destroyed && this.views.get(view.index) === view;
        view.proxy ||= await this.doc.getPage(view.index + 1);
        if (!current()) return;
        const size = this._pageSize(view.proxy);
        const known = this.sizes[view.index];
        if (Math.abs(size.width - known.width) > 0.01 || Math.abs(size.height - known.height) > 0.01) {
            const anchor = this._anchor();
            this.sizes[view.index] = size;
            this._relayout(anchor);
            if (!current()) return;
        }
        const box = this.layout.pages[view.index];
        const { scale } = box;
        const ratio = canvasRatio(box.width, box.height, window.devicePixelRatio);
        const viewport = view.proxy.getViewport({ scale: scale * ratio });
        const width = Math.max(1, Math.floor(viewport.width));
        const height = Math.max(1, Math.floor(viewport.height));
        // A mounted page costs nothing until now, so make room here.
        this._release(width * height);
        if (!current()) return;
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        view.task = view.proxy.render({ canvasContext: canvas.getContext('2d'), viewport });
        try {
            await view.task.promise;
        } catch (error) {
            freeCanvas(canvas);
            throw error;
        } finally {
            view.task = null;
        }
        if (!current()) return freeCanvas(canvas);
        const old = view.canvas;
        view.el.prepend(canvas);
        freeCanvas(old);
        Object.assign(view, { canvas, scale, pixels: canvas.width * canvas.height });
        try {
            await this._drawText(view, view.proxy.getViewport({ scale }));
        } catch (error) {
            // The page is readable without selectable text.
            if (!isCancelled(error)) console.warn(`[PDF] No selectable text for page ${view.index + 1}:`, error);
        }
    }

    async _drawText(view, viewport) {
        if (view.text) return view.text.task.update({ viewport });
        const content = await view.proxy.getTextContent();
        if (this.destroyed || this.views.get(view.index) !== view) return;
        const layer = document.createElement('div');
        layer.className = 'grid-pdf-text';
        const task = new this.pdfjs.TextLayer({ textContentSource: content, container: layer, viewport });
        view.text = { layer, task, items: content.items, marked: [] };
        view.el.append(layer);
        await task.render();
        const end = document.createElement('div');
        end.className = 'grid-pdf-end';
        layer.append(end);
        this._highlight(view);
    }

    // --- Search ---

    toggleSearch(open = this.searchBar.hidden) {
        this.searchBar.hidden = !open;
        this.searchButton.setAttribute('aria-expanded', String(open));
        if (open) {
            this.queryInput.focus();
            this.queryInput.select();
            if (this.queryInput.value) this.runSearch(this.queryInput.value);
        } else {
            clearTimeout(this.queryTimer);
            this.runSearch('');
            this.scroller.focus({ preventScroll: true });
        }
    }

    _pageText(index) {
        if (!this.texts.has(index)) {
            const text = this.doc.getPage(index + 1)
                .then((page) => page.getTextContent())
                .then((content) => buildPageText(content.items).text);
            this.texts.set(index, text);
            text.catch(() => this.texts.delete(index));
        }
        return this.texts.get(index);
    }

    async runSearch(value) {
        const query = normalizeQuery(value);
        const search = { query, counts: new Map(), total: 0, current: null, scanned: 0 };
        this.search = search;
        this._highlightAll();
        this._syncSearch();
        if (!query) return;
        const total = this.sizes.length;
        const start = this.page;
        for (let step = 0; step < total; step++) {
            const index = (start + step) % total;
            const text = await this._pageText(index).catch(() => '');
            if (this.search !== search || this.destroyed) return;
            search.scanned++;
            const found = findMatches(text, query).length;
            if (found) {
                search.counts.set(index, found);
                search.total += found;
                if (!search.current) this._showMatch({ page: index, match: 0 });
            }
            this._syncSearch();
        }
    }

    stepMatch(direction) {
        const value = normalizeQuery(this.queryInput.value);
        if (value !== this.search.query) {
            clearTimeout(this.queryTimer);
            void this.runSearch(this.queryInput.value);
            return;
        }
        const { counts, current } = this.search;
        if (!current) return;
        const match = current.match + direction;
        if (match >= 0 && match < counts.get(current.page)) {
            return this._showMatch({ page: current.page, match });
        }
        const pages = [...counts.keys()].sort((a, b) => a - b);
        const next = pages[(pages.indexOf(current.page) + direction + pages.length) % pages.length];
        this._showMatch({ page: next, match: direction > 0 ? 0 : counts.get(next) - 1 });
    }

    _showMatch(target) {
        this.search.current = target;
        this.pendingReveal = target;
        this._syncSearch();
        const { scrollTop, clientHeight } = this.scroller;
        const box = this.layout.pages[target.page];
        // Go near it now; _highlight() lines it up once the page has text.
        if (box.top + box.height < scrollTop || box.top > scrollTop + clientHeight) this.goToPage(target.page);
        this._highlightAll();
    }

    _syncSearch() {
        const { query, total, current, counts, scanned } = this.search;
        const searching = query && scanned < this.sizes.length;
        let text = '';
        if (query && !total) text = searching ? `Searching page ${scanned} of ${this.sizes.length}…` : 'No matches';
        else if (query) {
            let position = current.match + 1;
            for (const [page, count] of counts) if (page < current.page) position += count;
            text = `${position} of ${total}${searching ? '…' : ''}`;
        }
        if (this.matchStatus.textContent !== text) this.matchStatus.textContent = text;
    }

    _highlightAll() {
        for (const view of this.views.values()) this._highlight(view);
    }

    _highlight(view) {
        if (!view.text) return;
        const { task, items, marked } = view.text;
        const divs = task.textDivs;
        for (const item of marked.splice(0)) divs[item].textContent = items[item].str;
        const { query, current } = this.search;
        if (!query) return;
        const pageText = buildPageText(items);
        const segments = matchSegments(pageText, findMatches(pageText.text, query), query.length);
        let reveal = null;
        for (const [item, parts] of segments) {
            const div = divs[item];
            if (!div) continue;
            const { str } = items[item];
            const nodes = [];
            let at = 0;
            for (const { from, to, match } of parts) {
                if (from > at) nodes.push(str.slice(at, from));
                const hit = document.createElement('span');
                hit.className = 'grid-pdf-hit';
                hit.textContent = str.slice(from, to);
                if (current?.page === view.index && current.match === match) {
                    hit.classList.add('current');
                    reveal ||= { div, hit };
                }
                nodes.push(hit);
                at = to;
            }
            if (at < str.length) nodes.push(str.slice(at));
            div.replaceChildren(...nodes);
            marked.push(item);
        }
        if (reveal && this.pendingReveal === current) {
            this.pendingReveal = null;
            this._scrollTo(view, reveal.div);
        }
    }

    _scrollTo(view, div) {
        const box = this.layout.pages[view.index];
        const { scrollTop, scrollLeft, clientHeight, clientWidth } = this.scroller;
        // offsetTop ignores the text's own scaling, which is close enough, and
        // stays correct when the window is placed in the world.
        const y = box.top + div.offsetTop;
        if (y < scrollTop + 20 || y > scrollTop + clientHeight - 40) this.scroller.scrollTop = y - clientHeight / 3;
        const x = box.left + div.offsetLeft;
        if (x < scrollLeft || x > scrollLeft + clientWidth - 40) this.scroller.scrollLeft = x - clientWidth / 3;
    }
}

// Mounts a reader in `container` and resolves to it once the first page is laid
// out. Rejects, leaving the container empty, if the document cannot be opened.
// Aborting `signal` closes it for good.
export async function mountPdfView(container, source, { signal = null, loadDocument, ...options } = {}) {
    signal?.throwIfAborted?.();
    const view = new PdfView(container, options);
    signal?.addEventListener('abort', () => view.destroy(), { once: true });
    try {
        await view.open(source, loadDocument ? { loadDocument } : {});
        return view;
    } catch (error) {
        view.destroy();
        view.root.remove();
        throw error;
    }
}
