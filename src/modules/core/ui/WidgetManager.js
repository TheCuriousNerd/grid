import { isGridIconToken, renderIconValue, setGridIcon } from './icons/GridIcon.js';

const WIDGET_LAYOUT_KEY = 'widgetLayout:v1';

export const WIDGET_PLACEMENTS = Object.freeze([
    'top-left',
    'top-center',
    'top-right',
    'bottom-left',
    'bottom-center',
    'bottom-right'
]);

const VALID_PLACEMENTS = new Set(WIDGET_PLACEMENTS);
const CORNER_NAMES = Object.freeze([
    'top-left',
    'top-right',
    'bottom-left',
    'bottom-right'
]);
const VALID_CORNERS = new Set(CORNER_NAMES);
const VALID_CORNER_AXES = new Set(['horizontal', 'vertical']);

function definedMerge(...sources) {
    const result = {};
    for (const source of sources) {
        if (!source) continue;
        for (const [key, value] of Object.entries(source)) {
            if (value !== undefined) result[key] = value;
        }
    }
    return result;
}

function normalizePlacement(value, fallback = 'top-right') {
    return VALID_PLACEMENTS.has(value) ? value : fallback;
}

function cssSize(value, fallback = null) {
    if (value === null || value === undefined) return fallback;
    return typeof value === 'number' ? `${value}px` : String(value);
}

function normalizeCornerSlot(value) {
    if (!value || typeof value !== 'object' || !VALID_CORNERS.has(value.corner)) return null;
    const axis = VALID_CORNER_AXES.has(value.axis) ? value.axis : 'vertical';
    const index = Math.max(0, Math.floor(Number(value.index) || 0));
    return { corner: value.corner, axis, index };
}

/**
 * WidgetManager - consistent, reloadable screen-space widgets.
 *
 * A widget kind separates serializable identity (`kind`, `id`, `params`) from
 * freshly-built DOM. Named placement regions prevent every feature from
 * inventing its own absolute coordinates, while the returned handle owns
 * visibility, collapse state, status, actions, and teardown.
 */
export class WidgetManager {
    constructor(grid, uiManager) {
        this.grid = grid;
        this.uiManager = uiManager;
        this.kinds = new Map(); // kind -> { builder, owner, meta }
        this.widgets = new Map(); // id -> handle
        this.regions = new Map();
        this.layout = {};
        this.pendingWidgets = [];
        this.sequence = 0;
        this.zCounter = 0;
        this.layer = null;
        this._dragState = null;
        this._destroyed = false;
    }

    init(previousState = null) {
        this._destroyed = false;
        this._injectStyles();
        this._createRegions();

        const storage = this.grid.modules.get('core.storage');
        this.layout = storage?.api?.get?.(WIDGET_LAYOUT_KEY, {}) || {};

        for (const [kind, entry] of previousState?.kinds || []) {
            if (entry?.builder) this.kinds.set(kind, entry);
        }
        this.pendingWidgets = [...(previousState?.widgets || [])];

        // A real module unload must not leave callable builders or live DOM
        // behind. This listener is context-owned by core.ui and is renewed on
        // every ui reload.
        this.grid.modules.on?.('module:unloaded', ({ id }) => {
            this.purgeByOwner(id);
        });

        this._onWindowResize = () => {
            for (const widget of this.widgets.values()) {
                if (widget.cornerSlot) {
                    this._positionAtCornerSlot(widget);
                } else if (Number.isFinite(widget.x) && Number.isFinite(widget.y)) {
                    this.setPosition(widget.id, widget.x, widget.y, { persist: true, notify: false });
                }
            }
        };
        globalThis.window?.addEventListener?.('resize', this._onWindowResize);
    }

    /**
     * Rebuild widgets captured before a core.ui hot reload. Call this after
     * core.ui's own components have registered their fresh builders, so stale
     * core.ui closures are never used.
     */
    restore() {
        const pending = this.pendingWidgets;
        this.pendingWidgets = [];
        for (const descriptor of pending) {
            const existing = this.widgets.get(descriptor.id);
            if (existing) {
                if (this._matchesDescriptor(existing, descriptor)) {
                    this._applyDescriptor(existing, descriptor);
                } else {
                    console.warn(`[Widgets] Cannot restore '${descriptor.id}': instance id is already in use`);
                    this.pendingWidgets.push(descriptor);
                }
                continue;
            }
            if (!this.kinds.has(descriptor.kind)) {
                this.pendingWidgets.push(descriptor);
                continue;
            }
            if (!this.create(descriptor)) this.pendingWidgets.push(descriptor);
        }
    }

    /**
     * Capture only foreign builders. core.ui components re-register their own
     * builders during the next load; foreign modules stay alive and need their
     * registrations carried across the swap.
     */
    captureState() {
        const ownModuleId = this.grid.moduleId || 'core.ui';
        const kinds = new Map([...this.kinds].filter(([, entry]) =>
            entry.owner && entry.owner !== ownModuleId
        ));
        const liveWidgets = [...this.widgets.values()]
            .filter((widget) => widget.kind)
            .map((widget) => ({
                id: widget.id,
                kind: widget.kind,
                params: widget.params,
                owner: widget.owner,
                placement: widget.placement,
                order: widget.order,
                visible: widget.visible,
                collapsed: widget.collapsed,
                ...(Number.isFinite(widget.x) && Number.isFinite(widget.y)
                    ? { x: widget.x, y: widget.y }
                    : {}),
                ...(widget.cornerSlot ? { cornerSlot: { ...widget.cornerSlot } } : {}),
                ...(widget.movementLocked ? { movementLocked: true } : {})
            }));
        // A kind may be temporarily unavailable while modules reload. Keep its
        // descriptor through another core.ui reload instead of silently
        // forgetting that the instance existed.
        const widgetsById = new Map();
        for (const descriptor of [...this.pendingWidgets, ...liveWidgets]) {
            if (descriptor?.id && descriptor?.kind) widgetsById.set(descriptor.id, descriptor);
        }
        const widgets = [...widgetsById.values()];
        return { kinds, widgets };
    }

    destroy() {
        this._destroyed = true;
        this._stopDrag({ persist: false, notify: false });
        for (const widget of [...this.widgets.values()]) {
            this._destroy(widget, { notify: false });
        }
        this.pendingWidgets = [];
        this.regions.clear();
        this.layer?.remove();
        this.layer = null;
        globalThis.window?.removeEventListener?.('resize', this._onWindowResize);
        this._onWindowResize = null;
        document.getElementById('grid-widget-styles')?.remove();
        this.kinds.clear();
    }

    registerKind(kind, builder, {
        owner = null,
        replace = false,
        label = null,
        description = '',
        defaultPlacement = 'top-right',
        defaultVisible = true,
        defaultCollapsed = false,
        configurable = true,
        singleton = true
    } = {}) {
        if (!kind || typeof builder !== 'function') {
            throw new TypeError('Widget kinds require a non-empty kind and builder function');
        }
        if (!owner) {
            console.warn(
                `[Widgets] Kind '${kind}' has no owner; it will not survive core.ui reloads ` +
                'or be purged automatically on module unload'
            );
        }

        const existing = this.kinds.get(kind);
        if (existing && existing.owner !== owner && !replace) {
            console.warn(
                `[Widgets] Kind '${kind}' is already registered by '${existing.owner || 'unknown'}'; ` +
                `registration by '${owner || 'unknown'}' refused (pass replace:true to override)`
            );
            return null;
        }
        if (existing && existing.owner !== owner && replace) {
            // Explicit takeover replaces both the callable definition and any
            // DOM built by the previous owner. Never leave a new registry
            // entry pointing at old-owner instances.
            this.unregisterKind(kind);
        }

        const entry = {
            builder,
            owner,
            meta: {
                label,
                description,
                defaultPlacement: normalizePlacement(defaultPlacement),
                defaultVisible: defaultVisible !== false,
                defaultCollapsed: !!defaultCollapsed,
                configurable: configurable !== false,
                singleton: singleton !== false
            }
        };
        this.kinds.set(kind, entry);
        this._restoreKind(kind);

        // Token-aware: an old disposer must not delete a newer replacement.
        return () => {
            // core.ui itself may have reloaded since registration. Resolve its
            // current manager so ctx-owned disposers still remove carried
            // foreign registrations from the live registry.
            const manager = this.grid.modules.get('core.ui')?.widgetManager || this;
            if (manager.kinds.get(kind) === entry) manager.unregisterKind(kind);
        };
    }

    unregisterKind(kind) {
        let removed = this.kinds.delete(kind);
        for (const widget of [...this.widgets.values()]) {
            if (widget.kind === kind) {
                this._destroy(widget);
                removed = true;
            }
        }
        const pendingCount = this.pendingWidgets.length;
        this.pendingWidgets = this.pendingWidgets.filter((widget) => widget.kind !== kind);
        return removed || this.pendingWidgets.length !== pendingCount;
    }

    purgeKindsByOwner(owner) {
        return this.purgeByOwner(owner);
    }

    purgeByOwner(owner) {
        if (!owner) return;
        for (const [kind, entry] of [...this.kinds]) {
            if (entry.owner === owner) this.unregisterKind(kind);
        }
        for (const widget of [...this.widgets.values()]) {
            if (widget.owner === owner) this._destroy(widget);
        }
        this.pendingWidgets = this.pendingWidgets.filter((widget) => widget.owner !== owner);
    }

    create(options = {}) {
        const kind = options.kind || null;
        const entry = kind ? this.kinds.get(kind) : null;
        if (kind && !entry) {
            console.warn(`[Widgets] Cannot create unregistered kind '${kind}'`);
            return null;
        }

        const params = options.params || {};
        let definition = {};
        try {
            definition = entry ? entry.builder(params) : {};
        } catch (error) {
            console.error(`[Widgets] Builder failed for '${kind}':`, error);
            return null;
        }
        if (definition === null || definition === false) return null;

        const meta = entry?.meta || {};
        const merged = definedMerge({
            title: meta.label || 'Widget',
            placement: meta.defaultPlacement || 'top-right',
            visible: meta.defaultVisible ?? true,
            collapsed: meta.defaultCollapsed ?? false,
            configurable: meta.configurable ?? true,
            singleton: meta.singleton ?? false,
            chrome: 'full',
            collapsible: true,
            dismissible: true,
            draggable: true,
            interactive: true,
            order: 0,
            width: 320
        }, definition, options);
        // A bare widget is its own content and nothing else: no title bar to
        // collapse or dismiss from, and therefore no title bar to drag by
        // either — the body becomes the drag surface. Its own right-click menu
        // is where hiding it lives, which is why contextMenuItems exists.
        const bare = merged.chrome === 'bare';
        if (bare) {
            merged.collapsible = false;
            merged.dismissible = false;
        }

        let id = merged.id;
        if (!id && kind && merged.singleton) id = kind;
        if (!id) {
            do {
                id = `${kind || 'widget'}:${++this.sequence}`;
            } while (this.widgets.has(id));
        }

        const requestedOwner = entry?.owner || merged.owner || null;
        if (!kind && !requestedOwner) {
            console.warn(
                `[Widgets] Inline widget '${id}' has no owner and cannot be purged automatically on module unload`
            );
        }
        const existing = this.widgets.get(id);
        if (existing) {
            if (existing.kind === kind && existing.owner === requestedOwner) return existing;
            console.warn(
                `[Widgets] Instance id '${id}' is already owned by ` +
                `'${existing.owner || existing.kind || 'unknown'}'; creation refused`
            );
            return null;
        }

        const saved = this.layout[id] || {};
        const placement = normalizePlacement(saved.placement ?? merged.placement);
        const visible = saved.visible ?? (merged.visible !== false);
        const collapsed = merged.collapsible === false
            ? false
            : (saved.collapsed ?? !!merged.collapsed);
        const order = Number.isFinite(saved.order) ? saved.order : (Number(merged.order) || 0);
        const x = Number.isFinite(saved.x) ? saved.x : (Number.isFinite(merged.x) ? merged.x : null);
        const y = Number.isFinite(saved.y) ? saved.y : (Number.isFinite(merged.y) ? merged.y : null);
        const hasSavedLayout = Object.prototype.hasOwnProperty.call(this.layout, id);
        const cornerSlot = normalizeCornerSlot(hasSavedLayout ? saved.cornerSlot : merged.cornerSlot);
        const movementLocked = saved.movementLocked ?? !!merged.movementLocked;

        const el = document.createElement('section');
        el.className = 'grid-widget';
        if (merged.className) {
            for (const className of String(merged.className).split(/\s+/).filter(Boolean)) {
                el.classList.add(className);
            }
        }
        el.dataset.widgetId = id;
        if (kind) el.dataset.widgetKind = kind;
        el.setAttribute('role', merged.role || 'region');
        el.setAttribute('aria-label', merged.ariaLabel || merged.title || meta.label || 'Widget');
        el.style.width = cssSize(merged.width, '320px');
        el.style.maxWidth = cssSize(merged.maxWidth, '100%');
        el.style.pointerEvents = merged.interactive === false ? 'none' : 'auto';

        const header = document.createElement('header');
        header.className = 'grid-widget__header';

        if (merged.icon !== null && merged.icon !== undefined) {
            const icon = document.createElement('span');
            icon.className = 'grid-widget__icon';
            this._replaceContent(icon, merged.icon);
            header.appendChild(icon);
        }

        const heading = document.createElement('div');
        heading.className = 'grid-widget__heading';
        const titleEl = document.createElement('div');
        titleEl.className = 'grid-widget__title';
        titleEl.textContent = merged.title || meta.label || 'Widget';
        const subtitleEl = document.createElement('div');
        subtitleEl.className = 'grid-widget__subtitle';
        heading.append(titleEl, subtitleEl);
        header.appendChild(heading);

        const actionBar = document.createElement('div');
        actionBar.className = 'grid-widget__actions';
        header.appendChild(actionBar);

        const collapseBtn = document.createElement('button');
        collapseBtn.type = 'button';
        collapseBtn.className = 'grid-widget__chrome-button';
        collapseBtn.setAttribute('aria-label', 'Collapse widget');
        setGridIcon(collapseBtn, 'minus', { size: 16 });
        if (merged.collapsible !== false) header.appendChild(collapseBtn);

        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'grid-widget__chrome-button';
        dismissBtn.setAttribute('aria-label', 'Hide widget');
        setGridIcon(dismissBtn, 'close', { size: 16 });
        if (merged.dismissible !== false) header.appendChild(dismissBtn);

        const body = document.createElement('div');
        body.className = 'grid-widget__body';
        this._replaceContent(body, merged.content);

        if (bare) {
            el.classList.add('grid-widget--bare');
            el.append(body);
        } else {
            el.append(header, body);
        }
        const dragSurface = bare ? body : header;

        const handle = {
            id,
            kind,
            params,
            owner: requestedOwner,
            label: meta.label || merged.title || id,
            description: meta.description || merged.description || '',
            configurable: merged.configurable !== false,
            el,
            header,
            body,
            dragSurface,
            titleEl,
            subtitleEl,
            actionBar,
            actions: new Map(),
            _hasContent: merged.content !== null && merged.content !== undefined,
            placement,
            order,
            x,
            y,
            cornerSlot,
            movementLocked,
            visible,
            collapsed,
            show: () => this.setVisible(id, true),
            hide: () => this.setVisible(id, false),
            toggle: () => this.toggle(id),
            expand: () => this.setCollapsed(id, false),
            collapse: () => this.setCollapsed(id, true),
            setVisible: (next) => this.setVisible(id, next),
            setCollapsed: (next) => this.setCollapsed(id, next),
            setPlacement: (next, nextOrder) => this.setPlacement(id, next, nextOrder),
            setPosition: (nextX, nextY) => this.setPosition(id, nextX, nextY),
            setCornerSlot: (next) => this.setCornerSlot(id, next),
            snapToCorner: (options) => this.snapToCorner(id, options),
            setMovementLocked: (next) => this.setMovementLocked(id, next),
            setTitle: (next) => this.setTitle(id, next),
            setSubtitle: (next) => this.setSubtitle(id, next),
            setStatus: (next, tone) => this.setStatus(id, next, tone),
            setContent: (next) => this.setContent(id, next),
            setActionEnabled: (actionId, enabled) => this.setActionEnabled(id, actionId, enabled),
            update: (patch) => this.update(id, patch),
            destroy: () => this.remove(id),
            _options: merged,
            _collapseBtn: collapseBtn
        };

        this.widgets.set(id, handle);
        this._renderActions(handle, merged.actions || []);
        collapseBtn.addEventListener('click', () => handle.setCollapsed(!handle.collapsed));
        dismissBtn.addEventListener('click', () => handle.hide());
        dragSurface.addEventListener('mousedown', (event) => {
            if (event.button !== 0 || handle.movementLocked || merged.draggable === false) return;
            if (event.target.closest?.('button, input, select, a, [data-no-widget-drag]')) return;
            event.preventDefault();
            this._startDrag(handle, event);
        });
        el.addEventListener('contextmenu', (event) => {
            if (merged.draggable === false) return;
            event.preventDefault();
            event.stopPropagation();
            this._showMovementMenu(handle, event.clientX, event.clientY);
        });

        this._mount(handle);
        if (handle.cornerSlot && !this.setCornerSlot(id, handle.cornerSlot, {
            persist: false,
            notify: false,
            avoidOccupied: !hasSavedLayout
        })) {
            handle.cornerSlot = null;
        }
        if (!handle.cornerSlot && Number.isFinite(handle.x) && Number.isFinite(handle.y)) {
            this.setPosition(id, handle.x, handle.y, { persist: false, notify: false });
        }
        this.setMovementLocked(id, movementLocked, { persist: false, notify: false });
        this.setSubtitle(id, merged.subtitle || '');
        if (merged.status !== undefined && merged.status !== null) {
            const status = typeof merged.status === 'object' ? merged.status : { text: merged.status };
            this.setStatus(id, status.text ?? status.label ?? '', status.tone);
        }
        this.setCollapsed(id, collapsed, { persist: false, notify: false });
        this.setVisible(id, visible, { persist: false, notify: false });
        this._persist(handle);

        try {
            merged.onCreate?.(handle);
        } catch (error) {
            console.error(`[Widgets] onCreate failed for '${id}':`, error);
        }
        this.grid.modules.emit?.('widget:created', { id, kind, widget: handle });
        return handle;
    }

    get(id) {
        return this.widgets.get(id) || null;
    }

    getByKind(kind) {
        return [...this.widgets.values()].filter((widget) => widget.kind === kind);
    }

    list() {
        return [...this.widgets.values()];
    }

    listSummaries() {
        return this.list().map((widget) => ({
            id: widget.id,
            kind: widget.kind,
            label: widget.label,
            description: widget.description,
            configurable: widget.configurable,
            placement: widget.placement,
            order: widget.order,
            visible: widget.visible,
            collapsed: widget.collapsed,
            x: widget.x,
            y: widget.y,
            cornerSlot: widget.cornerSlot ? { ...widget.cornerSlot } : null,
            movementLocked: widget.movementLocked
        }));
    }

    remove(id) {
        const widget = this.get(id);
        if (!widget) return false;
        this._destroy(widget);
        return true;
    }

    setVisible(id, visible, { persist = true, notify = true } = {}) {
        const widget = this.get(id);
        if (!widget) return false;
        const next = visible !== false;
        widget.visible = next;
        widget.el.hidden = !next;
        widget.el.setAttribute('aria-hidden', next ? 'false' : 'true');
        if (persist) this._persist(widget);
        if (notify) {
            widget._options.onVisibilityChange?.(next, widget);
            this.grid.modules.emit?.('widget:visibility-changed', { id, visible: next });
        }
        return true;
    }

    toggle(id) {
        const widget = this.get(id);
        return widget ? this.setVisible(id, !widget.visible) : false;
    }

    setCollapsed(id, collapsed, { persist = true, notify = true } = {}) {
        const widget = this.get(id);
        if (!widget) return false;
        const next = widget._options.collapsible === false ? false : !!collapsed;
        widget.collapsed = next;
        widget.el.classList.toggle('grid-widget--collapsed', next);
        widget.body.hidden = next || !widget._hasContent;
        setGridIcon(widget._collapseBtn, next ? 'plus' : 'minus', { size: 16 });
        widget._collapseBtn.setAttribute('aria-label', next ? 'Expand widget' : 'Collapse widget');
        widget._collapseBtn.setAttribute('aria-expanded', next ? 'false' : 'true');
        if (widget.cornerSlot) {
            this._positionAtCornerSlot(widget);
        } else if (Number.isFinite(widget.x) && Number.isFinite(widget.y)) {
            this.setPosition(id, widget.x, widget.y, { persist: false, notify: false });
        }
        if (persist) this._persist(widget);
        if (notify) {
            widget._options.onCollapseChange?.(next, widget);
            this.grid.modules.emit?.('widget:collapse-changed', { id, collapsed: next });
        }
        return true;
    }

    setPlacement(id, placement, order = null) {
        const widget = this.get(id);
        if (!widget) return false;
        const next = normalizePlacement(placement, widget.placement);
        widget.placement = next;
        if (Number.isFinite(order)) widget.order = order;
        widget.x = null;
        widget.y = null;
        widget.cornerSlot = null;
        delete widget.el.dataset.cornerSlot;
        this._mount(widget);
        this._persist(widget);
        this.grid.modules.emit?.('widget:placement-changed', {
            id,
            placement: next,
            order: widget.order
        });
        return true;
    }

    setPosition(id, x, y, {
        persist = true,
        notify = true,
        detachCorner = true
    } = {}) {
        const widget = this.get(id);
        if (!widget || !Number.isFinite(x) || !Number.isFinite(y)) return false;
        const clamped = this._clampPosition(widget, x, y);
        widget.x = clamped.x;
        widget.y = clamped.y;
        if (detachCorner) {
            widget.cornerSlot = null;
            delete widget.el.dataset.cornerSlot;
        }
        this._mount(widget);
        if (persist) this._persist(widget);
        if (notify) {
            this.grid.modules.emit?.('widget:position-changed', {
                id,
                x: widget.x,
                y: widget.y
            });
        }
        return true;
    }

    setCornerSlot(id, slot, { persist = true, notify = true, avoidOccupied = true } = {}) {
        const widget = this.get(id);
        let next = normalizeCornerSlot(slot);
        if (!widget || !next || !widget._options.cornerSnapping) return false;
        if (avoidOccupied) next = this._nextOpenCornerSlot(widget, next);
        const position = this._cornerSlotPosition(widget, next);
        if (!position) return false;
        widget.cornerSlot = next;
        this.setPosition(id, position.x, position.y, {
            persist: false,
            notify: false,
            detachCorner: false
        });
        widget.el.dataset.cornerSlot = `${next.corner}:${next.axis}:${next.index}`;
        if (persist) this._persist(widget);
        if (notify) {
            this.grid.modules.emit?.('widget:corner-slot-changed', {
                id,
                cornerSlot: { ...next },
                x: widget.x,
                y: widget.y
            });
        }
        return true;
    }

    snapToCorner(id, { distance = null, persist = true, notify = true } = {}) {
        const widget = this.get(id);
        if (!widget || !widget._options.cornerSnapping
            || !Number.isFinite(widget.x) || !Number.isFinite(widget.y)) return false;

        const config = this._cornerConfig(widget);
        const threshold = Number.isFinite(distance)
            ? Math.max(0, distance)
            : config.snapDistance;
        const { width, height } = this._layerSize();
        const maxHorizontal = Math.max(0,
            Math.floor(((width / 2) - config.edge - config.size) / config.step));
        const maxVertical = Math.max(0,
            Math.floor(((height / 2) - config.edge - config.size) / config.step));
        const candidates = [];
        for (const corner of CORNER_NAMES) {
            for (const axis of ['vertical', 'horizontal']) {
                const maxIndex = axis === 'vertical' ? maxVertical : maxHorizontal;
                for (let index = 0; index <= maxIndex; index++) {
                    if (index === 0 && axis === 'horizontal') continue;
                    const slot = { corner, axis, index };
                    if (this._isCornerSlotOccupied(widget, slot)) continue;
                    const position = this._cornerSlotPosition(widget, slot);
                    if (!position) continue;
                    candidates.push({
                        slot,
                        distance: Math.hypot(widget.x - position.x, widget.y - position.y)
                    });
                }
            }
        }
        candidates.sort((a, b) => a.distance - b.distance);
        const nearest = candidates[0];
        if (!nearest || nearest.distance > threshold) return false;
        return this.setCornerSlot(id, nearest.slot, { avoidOccupied: false, persist, notify });
    }

    setMovementLocked(id, locked, { persist = true, notify = true } = {}) {
        const widget = this.get(id);
        if (!widget) return false;
        const next = widget._options.draggable === false ? true : !!locked;
        if (next && this._dragState?.widget === widget) this._stopDrag();
        widget.movementLocked = next;
        widget.el.classList.toggle('grid-widget--movement-locked', next);
        widget.el.dataset.movementLocked = next ? 'true' : 'false';
        const surface = widget.dragSurface || widget.header;
        surface.title = next
            ? 'Widget movement locked. Right-click to unlock.'
            : 'Drag to move. Right-click for movement options.';
        if (persist) this._persist(widget);
        if (notify) {
            this.grid.modules.emit?.('widget:movement-lock-changed', { id, locked: next });
        }
        return true;
    }

    setTitle(id, title) {
        const widget = this.get(id);
        if (!widget) return false;
        widget.titleEl.textContent = title ?? '';
        if (title) widget.label = title;
        return true;
    }

    setSubtitle(id, subtitle) {
        const widget = this.get(id);
        if (!widget) return false;
        widget.subtitleEl.className = 'grid-widget__subtitle';
        widget.subtitleEl.textContent = subtitle ?? '';
        widget.subtitleEl.hidden = !subtitle;
        return true;
    }

    setStatus(id, status, tone = 'neutral') {
        const widget = this.get(id);
        if (!widget) return false;
        const validTone = ['neutral', 'success', 'warning', 'danger', 'info'].includes(tone)
            ? tone
            : 'neutral';
        widget.subtitleEl.className = `grid-widget__subtitle grid-widget__status grid-widget__status--${validTone}`;
        widget.subtitleEl.textContent = status ?? '';
        widget.subtitleEl.hidden = !status;
        return true;
    }

    setContent(id, content) {
        const widget = this.get(id);
        if (!widget) return false;
        widget._hasContent = content !== null && content !== undefined;
        this._replaceContent(widget.body, content);
        widget.body.hidden = widget.collapsed || !widget._hasContent;
        return true;
    }

    setActionEnabled(id, actionId, enabled) {
        const widget = this.get(id);
        const button = widget?.actions.get(actionId);
        if (!button) return false;
        button.disabled = !enabled;
        return true;
    }

    update(id, patch = {}) {
        const widget = this.get(id);
        if (!widget) return false;
        if ('title' in patch) this.setTitle(id, patch.title);
        if ('subtitle' in patch) this.setSubtitle(id, patch.subtitle);
        if ('status' in patch) {
            const status = patch.status && typeof patch.status === 'object'
                ? patch.status
                : { text: patch.status ?? '' };
            this.setStatus(id, status.text ?? status.label ?? '', status.tone);
        }
        if ('content' in patch) this.setContent(id, patch.content);
        if ('visible' in patch) this.setVisible(id, patch.visible);
        if ('collapsed' in patch) this.setCollapsed(id, patch.collapsed);
        if ('movementLocked' in patch) this.setMovementLocked(id, patch.movementLocked);
        if ('x' in patch || 'y' in patch) {
            this.setPosition(id, patch.x ?? widget.x, patch.y ?? widget.y);
        }
        if ('placement' in patch || 'order' in patch) {
            this.setPlacement(id, patch.placement ?? widget.placement, patch.order ?? widget.order);
        }
        if ('cornerSlot' in patch && patch.cornerSlot) this.setCornerSlot(id, patch.cornerSlot);
        return true;
    }

    hasSavedState(id) {
        return Object.prototype.hasOwnProperty.call(this.layout, id);
    }

    _applyDescriptor(widget, descriptor) {
        // Persisted layout wins across full restarts. The captured descriptor
        // supplies the same fields when storage is unavailable during reload.
        const state = definedMerge(descriptor, this.layout[widget.id]);
        this.setPlacement(widget.id, state.placement ?? widget.placement, state.order ?? widget.order);
        if (Number.isFinite(state.x) && Number.isFinite(state.y)) {
            this.setPosition(widget.id, state.x, state.y, { persist: false, notify: false });
        }
        if (state.cornerSlot) {
            this.setCornerSlot(widget.id, state.cornerSlot, {
                persist: false,
                notify: false,
                avoidOccupied: false
            });
        }
        this.setMovementLocked(widget.id, state.movementLocked ?? false, { persist: false, notify: false });
        this.setCollapsed(widget.id, state.collapsed ?? widget.collapsed, { persist: false });
        this.setVisible(widget.id, state.visible ?? widget.visible, { persist: false });
    }

    _restoreKind(kind) {
        if (!this.pendingWidgets.length || this._destroyed) return;
        const remaining = [];
        for (const descriptor of this.pendingWidgets) {
            if (descriptor.kind !== kind) {
                remaining.push(descriptor);
                continue;
            }
            const existing = this.widgets.get(descriptor.id);
            if (existing && this._matchesDescriptor(existing, descriptor)) {
                this._applyDescriptor(existing, descriptor);
            }
            else if (existing) remaining.push(descriptor);
            else if (!this.create(descriptor)) remaining.push(descriptor);
        }
        this.pendingWidgets = remaining;
    }

    _mount(widget) {
        const floating = Number.isFinite(widget.x) && Number.isFinite(widget.y);
        if (floating) {
            if (widget.el.parentElement !== this.layer) this.layer.appendChild(widget.el);
            widget.el.style.position = 'absolute';
            widget.el.style.left = `${widget.x}px`;
            widget.el.style.top = `${widget.y}px`;
            widget.el.style.order = '';
            widget.el.dataset.placement = 'free';
            return;
        }

        const region = this.regions.get(widget.placement);
        if (!region) return;
        widget.el.style.position = '';
        widget.el.style.left = '';
        widget.el.style.top = '';
        widget.el.style.zIndex = '';
        widget.el.style.order = String(widget.order);
        widget.el.dataset.placement = widget.placement;
        if (widget.el.parentElement !== region) region.appendChild(widget.el);
    }

    _clampPosition(widget, x, y) {
        const layerRect = this.layer?.getBoundingClientRect?.();
        const widgetRect = widget.el.getBoundingClientRect?.();
        if (!layerRect || !widgetRect) return { x: Math.max(0, x), y: Math.max(0, y) };
        return {
            x: Math.min(Math.max(0, x), Math.max(0, layerRect.width - widgetRect.width)),
            y: Math.min(Math.max(0, y), Math.max(0, layerRect.height - widgetRect.height))
        };
    }

    _layerSize() {
        const rect = this.layer?.getBoundingClientRect?.();
        return {
            width: Number.isFinite(rect?.width) ? rect.width : (globalThis.window?.innerWidth || 0),
            height: Number.isFinite(rect?.height) ? rect.height : (globalThis.window?.innerHeight || 0)
        };
    }

    _cornerConfig(widget) {
        const supplied = widget?._options?.cornerSnapping;
        const options = supplied && typeof supplied === 'object' ? supplied : {};
        const rect = widget?.el?.getBoundingClientRect?.();
        const size = Number.isFinite(options.size)
            ? Math.max(1, options.size)
            : Math.max(1, rect?.width || 48);
        const gap = Number.isFinite(options.gap) ? Math.max(0, options.gap) : 10;
        return {
            size,
            gap,
            step: size + gap,
            edge: Number.isFinite(options.edge) ? Math.max(0, options.edge) : 20,
            snapDistance: Number.isFinite(options.snapDistance)
                ? Math.max(0, options.snapDistance)
                : size + gap + 20
        };
    }

    _cornerSlotKey(slot) {
        return slot.index === 0
            ? `${slot.corner}:base`
            : `${slot.corner}:${slot.axis}:${slot.index}`;
    }

    _isCornerSlotOccupied(widget, slot) {
        const key = this._cornerSlotKey(slot);
        const candidateBounds = this._cornerSlotBounds(widget, slot);
        for (const other of this.widgets.values()) {
            if (other === widget || !other.cornerSlot) continue;
            if (this._cornerSlotKey(other.cornerSlot) === key) return true;
            const otherBounds = this._cornerSlotBounds(other, other.cornerSlot);
            if (candidateBounds && otherBounds
                && candidateBounds.left < otherBounds.right
                && candidateBounds.right > otherBounds.left
                && candidateBounds.top < otherBounds.bottom
                && candidateBounds.bottom > otherBounds.top) {
                return true;
            }
        }
        return false;
    }

    _nextOpenCornerSlot(widget, slot) {
        const next = { ...slot };
        while (this._isCornerSlotOccupied(widget, next)) next.index += 1;
        return next;
    }

    _cornerSlotPosition(widget, slot) {
        const next = normalizeCornerSlot(slot);
        if (!next) return null;
        const { width, height } = this._layerSize();
        const config = this._cornerConfig(widget);
        const right = next.corner.endsWith('right');
        const bottom = next.corner.startsWith('bottom');
        const baseX = right ? width - config.edge - config.size : config.edge;
        const baseY = bottom ? height - config.edge - config.size : config.edge;
        return {
            x: baseX + (next.axis === 'horizontal'
                ? (right ? -1 : 1) * config.step * next.index
                : 0),
            y: baseY + (next.axis === 'vertical'
                ? (bottom ? -1 : 1) * config.step * next.index
                : 0)
        };
    }

    _cornerSlotBounds(widget, slot) {
        const position = this._cornerSlotPosition(widget, slot);
        if (!position) return null;
        const { size } = this._cornerConfig(widget);
        return {
            left: position.x,
            top: position.y,
            right: position.x + size,
            bottom: position.y + size
        };
    }

    _positionAtCornerSlot(widget) {
        const position = this._cornerSlotPosition(widget, widget?.cornerSlot);
        if (!position) return false;
        return this.setPosition(widget.id, position.x, position.y, {
            persist: false,
            notify: false,
            detachCorner: false
        });
    }

    _startDrag(widget, event) {
        this._stopDrag({ persist: true, notify: false });
        this.grid.modules.get('core.ui')?.api?.hideContextMenu?.();

        const widgetRect = widget.el.getBoundingClientRect();
        const layerRect = this.layer.getBoundingClientRect();
        const offsetX = event.clientX - widgetRect.left;
        const offsetY = event.clientY - widgetRect.top;
        this.setPosition(
            widget.id,
            widgetRect.left - layerRect.left,
            widgetRect.top - layerRect.top,
            { persist: false, notify: false }
        );

        widget.el.style.zIndex = String(++this.zCounter);
        widget.el.classList.add('grid-widget--dragging');
        const move = (moveEvent) => {
            this.setPosition(
                widget.id,
                moveEvent.clientX - layerRect.left - offsetX,
                moveEvent.clientY - layerRect.top - offsetY,
                { persist: false, notify: false }
            );
        };
        const up = () => this._stopDrag();
        globalThis.window.addEventListener('mousemove', move);
        globalThis.window.addEventListener('mouseup', up);
        this._dragState = { widget, move, up };
    }

    _stopDrag({ persist = true, notify = true } = {}) {
        const state = this._dragState;
        if (!state) return;
        globalThis.window?.removeEventListener?.('mousemove', state.move);
        globalThis.window?.removeEventListener?.('mouseup', state.up);
        state.widget.el.classList.remove('grid-widget--dragging');
        this._dragState = null;
        if (state.widget._options.cornerSnapping) {
            this.snapToCorner(state.widget.id, { persist: false, notify });
        }
        if (persist) this._persist(state.widget);
        if (notify) {
            this.grid.modules.emit?.('widget:position-changed', {
                id: state.widget.id,
                x: state.widget.x,
                y: state.widget.y
            });
        }
    }

    _showMovementMenu(widget, x, y) {
        const ui = this.grid.modules.get('core.ui');
        // A widget's own entries come first and are separated from the
        // manager's: a bare widget has no chrome to hide itself from, so this
        // menu is the only place its own commands can live.
        let own = [];
        try {
            own = widget._options.contextMenuItems?.(widget) || [];
        } catch (error) {
            console.error(`[Widgets] Context menu failed for '${widget.id}':`, error);
        }
        const items = [
            ...own,
            ...(own.length ? [{ separator: true }] : []),
            {
                label: widget.movementLocked
                    ? 'Unlock widget movement'
                    : 'Lock widget movement',
                icon: widget.movementLocked ? 'grid:lockOpen' : 'grid:lock',
                action: () => widget.setMovementLocked(!widget.movementLocked)
            }
        ];
        ui?.api?.showContextMenu?.(x, y, items, { widgetId: widget.id });
    }

    _matchesDescriptor(widget, descriptor) {
        return widget.kind === descriptor.kind &&
            (!descriptor.owner || widget.owner === descriptor.owner);
    }

    _renderActions(widget, actions) {
        widget.actionBar.replaceChildren();
        widget.actions.clear();
        for (const [index, action] of actions.entries()) {
            if (!action || typeof action.onClick !== 'function') continue;
            const button = document.createElement('button');
            const actionId = action.id || `action-${index + 1}`;
            button.type = 'button';
            button.className = 'grid-widget__button';
            if (action.variant) button.classList.add(`grid-widget__button--${action.variant}`);
            button.textContent = action.label || actionId;
            button.title = action.title || '';
            button.disabled = action.enabled === false;
            button.dataset.action = actionId;
            button.addEventListener('click', (event) => action.onClick(event, widget));
            widget.actionBar.appendChild(button);
            widget.actions.set(actionId, button);
        }
        widget.actionBar.hidden = widget.actions.size === 0;
    }

    _replaceContent(container, content) {
        container.replaceChildren();
        if (content === null || content === undefined) return;
        const values = Array.isArray(content) ? content : [content];
        for (const value of values) {
            if (value?.nodeType) container.appendChild(value);
            else if (isGridIconToken(value)) renderIconValue(container, value, { size: 20 });
            else container.appendChild(document.createTextNode(String(value)));
        }
    }

    _persist(widget) {
        this.layout[widget.id] = {
            visible: widget.visible,
            collapsed: widget.collapsed,
            placement: widget.placement,
            order: widget.order,
            ...(Number.isFinite(widget.x) && Number.isFinite(widget.y)
                ? { x: widget.x, y: widget.y }
                : {}),
            ...(widget.cornerSlot ? { cornerSlot: { ...widget.cornerSlot } } : {}),
            ...(widget.movementLocked ? { movementLocked: true } : {})
        };
        this.grid.modules.get('core.storage')?.api?.set?.(WIDGET_LAYOUT_KEY, this.layout);
    }

    _destroy(widget, { notify = true } = {}) {
        if (!this.widgets.has(widget.id)) return;
        if (this._dragState?.widget === widget) this._stopDrag({ persist: false, notify: false });
        this.widgets.delete(widget.id);
        try {
            widget._options.onDestroy?.(widget);
        } catch (error) {
            console.error(`[Widgets] onDestroy failed for '${widget.id}':`, error);
        }
        widget.el.remove();
        if (notify) this.grid.modules.emit?.('widget:removed', { id: widget.id, kind: widget.kind });
    }

    _createRegions() {
        this.layer = document.createElement('div');
        this.layer.id = 'grid-widget-layer';
        this.layer.setAttribute('aria-label', 'Widgets');

        for (const placement of WIDGET_PLACEMENTS) {
            const region = document.createElement('div');
            region.className = `grid-widget-region grid-widget-region--${placement}`;
            region.dataset.placement = placement;
            this.layer.appendChild(region);
            this.regions.set(placement, region);
        }
        this.uiManager.root.appendChild(this.layer);
    }

    _injectStyles() {
        document.getElementById('grid-widget-styles')?.remove();
        const style = document.createElement('style');
        style.id = 'grid-widget-styles';
        style.textContent = `
            #grid-widget-layer {
                --widget-gap: 12px;
                --widget-edge: 20px;
                position: absolute;
                inset: 0;
                display: grid;
                grid-template-columns: repeat(3, minmax(0, 1fr));
                grid-template-rows: repeat(2, minmax(0, 1fr));
                gap: var(--widget-gap);
                padding: var(--widget-edge);
                box-sizing: border-box;
                pointer-events: none;
                z-index: 1100;
            }

            .grid-widget-region {
                display: flex;
                flex-direction: column;
                gap: var(--widget-gap);
                min-width: 0;
                min-height: 0;
                max-height: 100%;
                pointer-events: none;
            }
            .grid-widget-region--top-left,
            .grid-widget-region--top-center,
            .grid-widget-region--top-right { align-self: start; }
            .grid-widget-region--bottom-left,
            .grid-widget-region--bottom-center,
            .grid-widget-region--bottom-right { align-self: end; flex-direction: column-reverse; }
            .grid-widget-region--top-center,
            .grid-widget-region--bottom-center { align-items: center; }
            .grid-widget-region--top-right,
            .grid-widget-region--bottom-right { align-items: flex-end; }

            .grid-widget {
                box-sizing: border-box;
                flex: 0 1 auto;
                min-width: 0;
                max-height: 100%;
                overflow: hidden;
                color: #f4f4f5;
                font: 13px/1.4 Inter, system-ui, sans-serif;
                background: rgba(13, 15, 23, 0.88);
                border: 1px solid rgba(255, 255, 255, 0.11);
                border-radius: 12px;
                box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36);
                backdrop-filter: blur(16px);
                pointer-events: auto;
            }
            .grid-widget[hidden], .grid-widget__body[hidden],
            .grid-widget__subtitle[hidden], .grid-widget__actions[hidden] { display: none !important; }

            /* A bare widget draws itself; the shell contributes nothing but
               placement, dragging, and the right-click menu. */
            .grid-widget--bare {
                overflow: visible;
                background: none;
                border: none;
                border-radius: 0;
                box-shadow: none;
                backdrop-filter: none;
            }
            .grid-widget--bare .grid-widget__body {
                max-height: none;
                padding: 0;
                overflow: visible;
            }

            .grid-widget__header {
                display: flex;
                align-items: center;
                gap: 8px;
                min-height: 42px;
                padding: 8px 10px 8px 12px;
                box-sizing: border-box;
                cursor: grab;
                user-select: none;
            }
            .grid-widget--dragging .grid-widget__header { cursor: grabbing; }
            .grid-widget--dragging { opacity: 0.92; }
            .grid-widget--movement-locked .grid-widget__header { cursor: default; }
            .grid-widget:not(.grid-widget--collapsed) .grid-widget__header {
                border-bottom: 1px solid rgba(255, 255, 255, 0.07);
            }
            .grid-widget__icon { flex: 0 0 auto; color: #a5b4fc; }
            .grid-widget__heading { flex: 1 1 auto; min-width: 0; }
            .grid-widget__title {
                overflow: hidden;
                color: rgba(255, 255, 255, 0.94);
                font-size: 13px;
                font-weight: 700;
                letter-spacing: 0.2px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .grid-widget__subtitle {
                margin-top: 1px;
                overflow: hidden;
                color: rgba(255, 255, 255, 0.62);
                font-size: 11px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .grid-widget__status::before {
                content: '';
                display: inline-block;
                width: 7px;
                height: 7px;
                margin-right: 6px;
                border-radius: 999px;
                background: #a1a1aa;
                box-shadow: 0 0 8px currentColor;
            }
            .grid-widget__status--success { color: #86efac; }
            .grid-widget__status--success::before { background: #22c55e; }
            .grid-widget__status--warning { color: #fde68a; }
            .grid-widget__status--warning::before { background: #f59e0b; }
            .grid-widget__status--danger { color: #fca5a5; }
            .grid-widget__status--danger::before { background: #ef4444; }
            .grid-widget__status--info { color: #bfdbfe; }
            .grid-widget__status--info::before { background: #60a5fa; }

            .grid-widget__actions { display: flex; flex: 0 0 auto; gap: 6px; }
            .grid-widget__button,
            .grid-widget__chrome-button {
                border: 1px solid rgba(255, 255, 255, 0.14);
                border-radius: 7px;
                color: #f4f4f5;
                background: rgba(255, 255, 255, 0.06);
                cursor: pointer;
                font: 600 11px/1 system-ui, sans-serif;
            }
            .grid-widget__button { padding: 6px 9px; }
            .grid-widget__button--primary {
                border-color: transparent;
                background: linear-gradient(135deg, #6366f1, #8b5cf6);
            }
            .grid-widget__button:hover,
            .grid-widget__chrome-button:hover { background-color: rgba(255, 255, 255, 0.13); }
            .grid-widget__button:focus-visible,
            .grid-widget__chrome-button:focus-visible { outline: 2px solid #818cf8; outline-offset: 2px; }
            .grid-widget__button:disabled { cursor: default; opacity: 0.45; }
            .grid-widget__chrome-button {
                flex: 0 0 auto;
                width: 24px;
                height: 24px;
                padding: 0;
                color: rgba(255, 255, 255, 0.68);
                font-size: 15px;
            }
            .grid-widget__body {
                max-height: min(55vh, 520px);
                padding: 12px;
                overflow: auto;
                overscroll-behavior: contain;
            }

            @media (max-width: 800px) {
                #grid-widget-layer { --widget-gap: 8px; --widget-edge: 10px; }
                .grid-widget__header { flex-wrap: wrap; }
                .grid-widget__actions { order: 3; width: 100%; }
                .grid-widget__body { max-height: 42vh; }
            }
        `;
        document.head.appendChild(style);
    }
}
