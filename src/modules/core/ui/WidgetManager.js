// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { ButtonAutoHide } from './ButtonAutoHide.js';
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
const GROUP_POPOUT_DIRECTIONS = Object.freeze(['auto', 'left', 'right', 'up', 'down']);
const VALID_GROUP_POPOUT_DIRECTIONS = new Set(GROUP_POPOUT_DIRECTIONS);
const GROUP_CLOSE_DELAY = 140;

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

function normalizeGroupLeadId(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeGroupPopoutDirection(value) {
    return VALID_GROUP_POPOUT_DIRECTIONS.has(value) ? value : 'auto';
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
        this.circularRegions = new Map();
        this.layout = {};
        this.pendingWidgets = [];
        this.sequence = 0;
        this.zCounter = 0;
        this.layer = null;
        this.circularLayer = null;
        this._dragState = null;
        this._groupDropTarget = null;
        this._groupCloseTimer = null;
        this._openGroupLead = null;
        this._groupDisplacedWidgets = new Set();
        this._groupReorderState = null;
        this._reloadingOwners = new Set();
        this._desktopFolderButtonGroups = false;
        this._folderButtonGroups = false;
        this._groupStyleRevision = 0;
        this._destroyed = false;
    }

    init(previousState = null) {
        this._destroyed = false;
        this._injectStyles();
        this._createRegions();

        const storage = this.grid.modules.get('core.storage');
        this.layout = storage?.api?.get?.(WIDGET_LAYOUT_KEY, {}) || {};
        this._initGroupSettings(storage);

        for (const [kind, entry] of previousState?.kinds || []) {
            if (entry?.builder) this.kinds.set(kind, entry);
        }
        this.pendingWidgets = [...(previousState?.widgets || [])];

        // Context-owned registration disposers run between these lifecycle
        // events. Remember reloads before disposal starts so removing a lead
        // widget cannot persistently dissolve a group that its replacement
        // will restore a moment later.
        this.grid.modules.on?.('module:before-unload', ({ id, reloading } = {}) => {
            if (id && reloading) this._reloadingOwners.add(id);
        });
        this.grid.modules.on?.('module:unloaded', ({ id, reloading } = {}) => {
            const preserveGroups = !!reloading || this._reloadingOwners.has(id);
            this.purgeByOwner(id, { preserveGroups });
            this._reloadingOwners.delete(id);
        });

        this._onWindowResize = () => {
            const { width, height } = this._layerSize();
            if (width <= 0 || height <= 0) return;
            for (const widget of this.widgets.values()) {
                const liveLead = widget.groupLeadId ? this.get(widget.groupLeadId) : null;
                if (liveLead && this._isGroupable(widget) && this._isGroupable(liveLead)) continue;
                if (widget.cornerSlot) {
                    this._positionAtCornerSlot(widget);
                } else if (Number.isFinite(widget.x) && Number.isFinite(widget.y)) {
                    this.setPosition(widget.id, widget.x, widget.y, {
                        persist: true,
                        notify: false,
                        detachGroup: false
                    });
                }
            }
            for (const widget of this.widgets.values()) {
                if (this._groupMembers(widget).length) this._layoutGroup(widget);
            }
            this.buttonAutoHide?.refresh();
        };
        // A browser may report rotation before fixed-layer geometry and
        // safe-area insets settle. Read the final layer bounds after two
        // frames, and also observe the layers themselves for late changes.
        this._viewportView = globalThis.window;
        this._viewportFrame = null;
        this._scheduleViewportLayout = () => {
            if (this._destroyed || this._viewportFrame !== null) return;
            const view = this._viewportView;
            if (!view?.requestAnimationFrame) { this._onWindowResize(); return; }
            this._viewportFrame = view.requestAnimationFrame(() => {
                this._viewportFrame = view.requestAnimationFrame(() => {
                    this._viewportFrame = null;
                    if (!this._destroyed) this._onWindowResize();
                });
            });
        };
        this._viewportView?.addEventListener?.('resize', this._scheduleViewportLayout);
        this._viewportView?.visualViewport?.addEventListener?.('resize', this._scheduleViewportLayout);
        this._viewportView?.screen?.orientation?.addEventListener?.('change', this._scheduleViewportLayout);
        const ResizeObserverClass = this._viewportView?.ResizeObserver || globalThis.ResizeObserver;
        if (ResizeObserverClass) {
            this._viewportObserver = new ResizeObserverClass(this._scheduleViewportLayout);
            this._viewportObserver.observe(this.layer);
            this._viewportObserver.observe(this.circularLayer);
        }
        this._onCirclePointerMove = (event) => this._revealCircleAtPointer(event);
        document.addEventListener?.('mousemove', this._onCirclePointerMove, true);
        this._onGroupPointerDown = (event) => {
            if (!this._openGroupLead) return;
            const { items } = this._groupPresentation(this._openGroupLead);
            if (!items.some((item) => item.el.contains(event.target))) {
                this._closeGroup(this._openGroupLead);
            }
        };
        document.addEventListener?.('pointerdown', this._onGroupPointerDown, true);
        this.buttonAutoHide = new ButtonAutoHide(this);
        this.buttonAutoHide.init();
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
                ...(widget.groupLeadId ? { groupLeadId: widget.groupLeadId } : {}),
                ...this._groupPopoutLayout(widget),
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
        this._viewportObserver?.disconnect();
        this._viewportObserver = null;
        if (this._viewportFrame !== null) this._viewportView?.cancelAnimationFrame?.(this._viewportFrame);
        this._viewportFrame = null;
        this._viewportView?.removeEventListener?.('resize', this._scheduleViewportLayout);
        this._viewportView?.visualViewport?.removeEventListener?.('resize', this._scheduleViewportLayout);
        this._viewportView?.screen?.orientation?.removeEventListener?.('change', this._scheduleViewportLayout);
        this._viewportView = null;
        this.buttonAutoHide?.destroy();
        this.buttonAutoHide = null;
        document.removeEventListener?.('mousemove', this._onCirclePointerMove, true);
        document.removeEventListener?.('pointerdown', this._onGroupPointerDown, true);
        this._groupPointer?.removeEventListener?.('change', this._onGroupStyleChanged);
        this.grid.modules.off?.('settings:changed', this._onGroupSettingChanged);
        this._clearGroupDropTarget();
        this._clearGroupReorder({ restore: false });
        this._clearGroupDisplacements();
        clearTimeout(this._groupCloseTimer);
        this._groupCloseTimer = null;
        this._stopDrag({ persist: false, notify: false });
        for (const widget of [...this.widgets.values()]) {
            this._destroy(widget, { notify: false });
        }
        this.pendingWidgets = [];
        this.regions.clear();
        this.circularRegions.clear();
        this.layer?.remove();
        this.circularLayer?.remove();
        this.layer = null;
        this.circularLayer = null;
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

    unregisterKind(kind, { preserveGroups = null } = {}) {
        const entry = this.kinds.get(kind);
        const shouldPreserveGroups = preserveGroups ?? this._reloadingOwners.has(entry?.owner);
        let removed = this.kinds.delete(kind);
        for (const widget of [...this.widgets.values()]) {
            if (widget.kind === kind) {
                this._destroy(widget, { preserveGroups: shouldPreserveGroups });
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

    purgeByOwner(owner, { preserveGroups = false } = {}) {
        if (!owner) return;
        for (const [kind, entry] of [...this.kinds]) {
            if (entry.owner === owner) this.unregisterKind(kind, { preserveGroups });
        }
        for (const widget of [...this.widgets.values()]) {
            if (widget.owner === owner) this._destroy(widget, { preserveGroups });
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
        const groupLeadId = normalizeGroupLeadId(hasSavedLayout
            ? saved.groupLeadId
            : merged.groupLeadId);
        const groupPopoutDirection = groupLeadId
            ? 'auto'
            : normalizeGroupPopoutDirection(hasSavedLayout
                ? saved.groupPopoutDirection
                : merged.groupPopoutDirection);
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
            groupLeadId,
            groupPopoutDirection,
            movementLocked,
            visible,
            temporarilyHidden: false,
            collapsed,
            show: () => this.setVisible(id, true),
            hide: () => this.setVisible(id, false),
            toggle: () => this.toggle(id),
            setTemporarilyVisible: (next) => this.setTemporarilyVisible(id, next),
            expand: () => this.setCollapsed(id, false),
            collapse: () => this.setCollapsed(id, true),
            setVisible: (next) => this.setVisible(id, next),
            setCollapsed: (next) => this.setCollapsed(id, next),
            setPlacement: (next, nextOrder) => this.setPlacement(id, next, nextOrder),
            setPosition: (nextX, nextY) => this.setPosition(id, nextX, nextY),
            setCornerSlot: (next) => this.setCornerSlot(id, next),
            setGroup: (leadId) => this.groupWidgets(id, leadId),
            leaveGroup: () => this.ungroupWidget(id),
            setGroupPopoutDirection: (next) => this.setGroupPopoutDirection(id, next),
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
        if (this._isCircularControl(handle)) {
            el.classList.add('grid-widget--circular-control');
            // Capture before an action's own mouse-only handlers. Keep native
            // taps/focus intact; only crossing the drag threshold cancels click.
            el.addEventListener('pointerdown', (event) => this._beginCircularPointerDrag(handle, event), true);
            el.addEventListener('mousedown', (event) => {
                if (!(handle._compatibilityMouseUntil > Date.now())) return;
                const proxy = event.target.closest?.('[data-grid-mobile-keyboard-proxy]');
                // A native editable input has no custom mouse drag to race.
                // Its stationary compatibility mousedown performs browser focus;
                // allow that default, while a real drag must not refocus it.
                if (proxy?.getAttribute?.('data-grid-mobile-keyboard-proxy') === 'true'
                    && !(handle._suppressPointerClickUntil > Date.now())) return;
                event.preventDefault();
                event.stopImmediatePropagation();
            }, true);
            el.addEventListener('click', (event) => {
                if (!(handle._suppressPointerClickUntil > Date.now()) || event.detail === 0) return;
                if (Number.isFinite(event.pointerId) && event.pointerId > 0
                    && event.pointerId !== handle._suppressedPointerId) return;
                handle._suppressPointerClickUntil = 0;
                event.preventDefault();
                event.stopImmediatePropagation();
            }, true);
        }
        this._renderActions(handle, merged.actions || []);
        collapseBtn.addEventListener('click', () => handle.setCollapsed(!handle.collapsed));
        dismissBtn.addEventListener('click', () => handle.hide());
        if (bare && !this._isCircularControl(handle)) {
            dragSurface.addEventListener('pointerdown', (event) => {
                if (!['touch', 'pen'].includes(event.pointerType) || event.button !== 0
                    || handle.movementLocked || merged.draggable === false
                    || event.target.closest?.('button, input, select, a, [data-no-widget-drag]')
                    || !event.target.closest?.('[data-widget-drag-grip]')) return;
                event.preventDefault();
                this._startDrag(handle, event);
            });
        }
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
        el.addEventListener('mouseenter', (event) => {
            // Touch opens with a tap. Compatibility hover/focus must not open
            // the group just before that same tap tries to toggle it closed.
            if (event?.sourceCapabilities?.firesTouchEvents
                || globalThis.window?.matchMedia?.('(pointer: coarse)')?.matches) return;
            this._openGroupFor(handle);
        });
        el.addEventListener('mouseleave', () => {
            this._scheduleGroupClose(handle);
        });
        el.addEventListener('focusin', (event) => {
            if (event?.target !== handle._groupToggle) this._openGroupFor(handle);
        });
        el.addEventListener('focusout', () => {
            this._scheduleGroupClose(handle);
        });
        el.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            const { root, lead } = this._groupPresentation(handle);
            if (!root || this._openGroupLead !== root) return;
            event.preventDefault();
            event.stopPropagation();
            this._closeGroup(root);
            lead?._groupToggle?.focus();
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
            this.setPosition(id, handle.x, handle.y, {
                persist: false,
                notify: false,
                detachGroup: false
            });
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
        this._syncGroups();
        const restoredGroupRoot = handle.groupLeadId ? this.get(handle.groupLeadId) : null;
        if (restoredGroupRoot && this._groupMembers(restoredGroupRoot).length) {
            this._persist(restoredGroupRoot);
        }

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
        return this.list().map((widget) => {
            const lead = widget.groupLeadId ? this.get(widget.groupLeadId) : widget;
            return {
                id: widget.id,
                kind: widget.kind,
                label: widget.label,
                description: widget.description,
                configurable: widget.configurable,
                circular: this._isCircularControl(widget),
                placement: widget.placement,
                order: widget.order,
                visible: widget.visible,
                collapsed: widget.collapsed,
                x: widget.x,
                y: widget.y,
                cornerSlot: widget.cornerSlot ? { ...widget.cornerSlot } : null,
                groupLeadId: widget.groupLeadId,
                groupSize: lead ? this._groupMembers(lead).length + 1 : 1,
                groupPopoutDirection: lead?.groupPopoutDirection || 'auto',
                movementLocked: widget.movementLocked
            };
        });
    }

    /**
     * Remove a live instance. Its saved layout is deliberately kept, so
     * recreating the same id restores it.
     *
     * `preserveGroups` is for the rebuild case — a component replacing its own
     * instance against a fresh builder after a reload. Without it, removing a
     * widget that is currently leading a group ungroups its members and
     * persists that, so a rebuild would permanently dissolve a group the user
     * built. A genuine removal still detaches, which is what the default is.
     */
    remove(id, { preserveGroups = false } = {}) {
        const widget = this.get(id);
        if (!widget) return false;
        this._destroy(widget, { preserveGroups });
        return true;
    }

    setVisible(id, visible, { persist = true, notify = true } = {}) {
        const widget = this.get(id);
        if (!widget) return false;
        const next = visible !== false;
        const groupRoot = this._groupRoot(widget);
        if (!next && this._dragState && this._groupRoot(this._dragState.widget) === groupRoot) {
            this._stopDrag({ grouping: false });
        }
        const grouped = !!widget.groupLeadId || this._groupMembers(groupRoot).length > 0;
        if (grouped) this._closeGroup(groupRoot);
        widget.visible = next;
        this._applyWidgetVisibility(widget);
        if (grouped) this._refreshGroupLead(groupRoot);
        if (persist) this._persist(widget);
        if (notify) {
            widget._options.onVisibilityChange?.(next, widget);
            this.grid.modules.emit?.('widget:visibility-changed', { id, visible: next });
        }
        return true;
    }

    setTemporarilyVisible(id, visible, { notify = true } = {}) {
        const widget = this.get(id);
        if (!widget) return false;
        const next = visible !== false;
        if (widget.temporarilyHidden === !next) return true;
        const groupRoot = this._groupRoot(widget);
        if (!next && this._dragState && this._groupRoot(this._dragState.widget) === groupRoot) {
            this._stopDrag({ grouping: false });
        }
        const grouped = !!widget.groupLeadId || this._groupMembers(groupRoot).length > 0;
        if (grouped) this._closeGroup(groupRoot);
        widget.temporarilyHidden = !next;
        this._applyWidgetVisibility(widget);
        if (grouped) this._refreshGroupLead(groupRoot);
        if (notify) {
            this.grid.modules.emit?.('widget:temporary-visibility-changed', {
                id,
                visible: next
            });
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
            this.setPosition(id, widget.x, widget.y, {
                persist: false,
                notify: false,
                detachGroup: false
            });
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
        this._detachWidgetGroup(widget, { arrange: true });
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
        detachCorner = true,
        detachGroup = true,
        propagateGroup = true
    } = {}) {
        const widget = this.get(id);
        if (!widget || !Number.isFinite(x) || !Number.isFinite(y)) return false;
        if (detachGroup && widget.groupLeadId
            && widget.el.classList.contains('grid-widget--dragging')) {
            if (this._updateGroupReorder(widget, x, y)) return true;
            if (this._groupReorderState?.widget === widget) {
                this._clearGroupReorder({ restore: true });
            }
        }
        const movementRoot = this._groupMovementRoot(widget);
        if (detachGroup && movementRoot !== widget) {
            return this.setPosition(movementRoot.id, x, y, {
                persist,
                notify,
                detachCorner,
                detachGroup: false,
                propagateGroup
            });
        }
        if (detachGroup && widget.groupLeadId) {
            this.ungroupWidget(id, { persist, notify, arrange: false });
        }
        const clamped = this._clampPosition(widget, x, y);
        widget.x = clamped.x;
        widget.y = clamped.y;
        if (detachCorner) {
            widget.cornerSlot = null;
            delete widget.el.dataset.cornerSlot;
        }
        this._mount(widget);
        const groupMembers = propagateGroup ? this._groupMembers(widget) : [];
        for (const member of groupMembers) {
            if (member.x === widget.x && member.y === widget.y) continue;
            this.setPosition(member.id, widget.x, widget.y, {
                persist: false,
                notify: false,
                detachCorner: true,
                detachGroup: false,
                propagateGroup: false
            });
        }
        if (groupMembers.length) this._layoutGroup(widget);
        if (widget.el.classList.contains('grid-widget--dragging')) {
            this._updateGroupDropTarget(widget);
        }
        if (persist) {
            this._persist(widget);
            for (const member of groupMembers) this._persist(member);
        }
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
        let widget = this.get(id);
        const movementRoot = this._groupMovementRoot(widget);
        if (movementRoot && movementRoot !== widget) widget = movementRoot;
        const resolvedId = widget?.id;
        let next = normalizeCornerSlot(slot);
        if (!widget || !next || !widget._options.cornerSnapping) return false;
        if (widget.groupLeadId) {
            this.ungroupWidget(resolvedId, { persist: false, notify, arrange: false });
        }
        if (avoidOccupied) next = this._nextOpenCornerSlot(widget, next);
        const position = this._cornerSlotPosition(widget, next);
        if (!position) return false;
        widget.cornerSlot = next;
        this.setPosition(resolvedId, position.x, position.y, {
            persist: false,
            notify: false,
            detachCorner: false
        });
        widget.el.dataset.cornerSlot = `${next.corner}:${next.axis}:${next.index}`;
        if (persist) {
            this._persist(widget);
            for (const member of this._groupMembers(widget)) this._persist(member);
        }
        if (notify) {
            this.grid.modules.emit?.('widget:corner-slot-changed', {
                id: resolvedId,
                cornerSlot: { ...next },
                x: widget.x,
                y: widget.y
            });
        }
        return true;
    }

    snapToCorner(id, {
        distance = null,
        persist = true,
        notify = true,
        grouping = false
    } = {}) {
        if (this._groupReorderState?.widget?.id === id) {
            this._finishGroupReorder({ persist, notify });
            return true;
        }
        let widget = this.get(id);
        const movementRoot = this._groupMovementRoot(widget);
        if (movementRoot && movementRoot !== widget) widget = movementRoot;
        if (!widget || !widget._options.cornerSnapping
            || !Number.isFinite(widget.x) || !Number.isFinite(widget.y)) return false;

        const groupTarget = grouping ? this._findGroupDropTarget(widget) : null;
        this._clearGroupDropTarget();
        if (groupTarget && this.groupWidgets(widget.id, groupTarget.id, { persist, notify })) {
            return true;
        }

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
        return this.setCornerSlot(widget.id, nearest.slot, {
            avoidOccupied: false,
            persist,
            notify
        });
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

    setGroupPopoutDirection(id, direction, { persist = true, notify = true } = {}) {
        const widget = this.get(id);
        const root = this._groupRoot(widget);
        if (!root || !this._groupMembers(root).length) return false;
        const next = normalizeGroupPopoutDirection(direction);
        if (this._openGroupLead === root) this._closeGroup(root);
        root.groupPopoutDirection = next;
        this._layoutGroup(root);
        if (persist) this._persist(root);
        if (notify) {
            this.grid.modules.emit?.('widget:group-popout-direction-changed', {
                id: root.id,
                direction: next,
                resolvedDirection: this._groupDirection(root)
            });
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
        if ('groupLeadId' in patch) {
            if (patch.groupLeadId) this.groupWidgets(id, patch.groupLeadId);
            else this.ungroupWidget(id);
        }
        if ('groupPopoutDirection' in patch) {
            this.setGroupPopoutDirection(id, patch.groupPopoutDirection);
        }
        return true;
    }

    /**
     * Stack one circular launcher onto another. The target remains the face of
     * the group; its members stay live and expand inward on hover or focus.
     */
    groupWidgets(sourceId, targetId, { persist = true, notify = true } = {}) {
        const source = this.get(sourceId);
        let target = this.get(targetId);
        if (!source || !target || source === target
            || !this._isGroupable(source) || !this._isGroupable(target)) return false;

        if (target.groupLeadId) target = this.get(target.groupLeadId);
        if (!target || target === source) return false;
        const moving = [source, ...this._groupMembers(source)];
        if (moving.includes(target)) return false;
        const retainedMembers = this._groupMembers(target)
            .filter((widget) => !moving.includes(widget));
        let nextOrder = retainedMembers.reduce(
            (highest, widget) => Math.max(highest, widget.order),
            -1
        ) + 1;

        this._ensureGroupPosition(target);

        this._closeGroup(source.groupLeadId ? this.get(source.groupLeadId) : source);
        this._closeGroup(target);
        if (source.groupLeadId) {
            source.groupLeadId = null;
            this._clearGroupPresentation(source);
        }
        for (const widget of moving) {
            widget.groupLeadId = target.id;
            widget.order = nextOrder++;
            widget.groupPopoutDirection = 'auto';
            widget.cornerSlot = null;
            delete widget.el.dataset.cornerSlot;
            if (Number.isFinite(target.x) && Number.isFinite(target.y)) {
                this.setPosition(widget.id, target.x, target.y, {
                    persist: false,
                    notify: false,
                    detachCorner: true,
                    detachGroup: false,
                    propagateGroup: false
                });
            }
            if (persist) this._persist(widget);
        }
        this._syncGroups();
        if (persist) this._persist(target);
        if (notify) {
            this.grid.modules.emit?.('widget:group-changed', {
                id: source.id,
                groupLeadId: target.id,
                members: this._groupMembers(target).map((widget) => widget.id)
            });
        }
        return true;
    }

    ungroupWidget(id, { persist = true, notify = true, arrange = true } = {}) {
        const widget = this.get(id);
        if (!widget) return false;
        const members = this._groupMembers(widget);
        if (!widget.groupLeadId && !members.length) return false;

        if (widget.groupLeadId) {
            const lead = this.get(widget.groupLeadId);
            this._closeGroup(lead);
            widget.groupLeadId = null;
            this._clearGroupPresentation(widget);
            if (arrange) this._placeUngroupedWidget(widget, lead, 1);
            if (persist) this._persist(widget);
            if (lead) {
                if (!this._groupMembers(lead).length) lead.groupPopoutDirection = 'auto';
                this._refreshGroupLead(lead);
                if (persist) this._persist(lead);
            }
        } else {
            this._closeGroup(widget);
            members.forEach((member, index) => {
                member.groupLeadId = null;
                this._clearGroupPresentation(member);
                if (arrange) this._placeUngroupedWidget(member, widget, index + 1);
                if (persist) this._persist(member);
            });
            widget.groupPopoutDirection = 'auto';
            this._refreshGroupLead(widget);
            if (persist) this._persist(widget);
        }

        if (notify) {
            this.grid.modules.emit?.('widget:group-changed', {
                id,
                groupLeadId: null,
                members: []
            });
        }
        return true;
    }

    _detachWidgetGroup(widget, { arrange = false } = {}) {
        if (widget.groupLeadId) {
            this.ungroupWidget(widget.id, { persist: false, notify: true, arrange });
        } else if (this._groupMembers(widget).length) {
            this.ungroupWidget(widget.id, { persist: true, notify: true, arrange });
        }
    }

    hasSavedState(id) {
        return Object.prototype.hasOwnProperty.call(this.layout, id);
    }

    /**
     * Forget every saved widget choice and come back up on the shipped
     * defaults — the screen a profile would have had if nobody had arranged it.
     *
     * Defaults are resolved by `create()` against an empty saved layout, and
     * only there, so this is a teardown and a rebuild rather than a patch.
     * Rebuilding in creation order is what makes it come back the same: a
     * member built before its lead still finds it, and a corner slot is only
     * stepped over when something is genuinely already in it.
     *
     * Returns and emits three id lists, because a reset does not reach every
     * widget the same way. `restored` came back on its defaults. `skipped` had
     * no kind to rebuild from — an inline widget — and is still on screen
     * where it was. `failed` is a builder that declined or threw on the way
     * back up; its descriptor is queued, and it is off screen until something
     * rebuilds it. Reporting them apart is the point: "reset" over a screen
     * that visibly did not fully move is a lie either way.
     */
    resetLayout() {
        const rebuildable = [];
        const skipped = [];
        for (const widget of this.widgets.values()) {
            if (widget.kind && this.kinds.has(widget.kind)) {
                rebuildable.push({
                    id: widget.id,
                    kind: widget.kind,
                    params: widget.params,
                    owner: widget.owner,
                    // Set by the current view, not by the user's layout: the
                    // Flatland toolbar stays out of the 3D view after a reset.
                    temporarilyHidden: widget.temporarilyHidden === true
                });
            } else {
                skipped.push(widget);
            }
        }

        // preserveGroups: the groups being torn down here are the ones this
        // is about to rebuild. Letting each removal ungroup its members would
        // be work done against a layout that is discarded a moment later.
        for (const { id } of rebuildable) {
            const widget = this.widgets.get(id);
            if (widget) this._destroy(widget, { notify: false, preserveGroups: true });
        }

        this.layout = {};
        // Pending reload descriptors also carry saved placement/visibility.
        // Keep their identity, but let a returning kind resolve fresh defaults.
        this.pendingWidgets = this.pendingWidgets.map(({ id, kind, params, owner }) =>
            ({ id, kind, params, owner }));
        this.grid.modules.get('core.storage')?.api?.set?.(WIDGET_LAYOUT_KEY, this.layout);
        // A skipped widget is still on screen, so its entry has to be written
        // back rather than dropped with the rest. Storage describes the screen;
        // clearing an entry for something still sitting there would move it on
        // the next restart, which is not what leaving it in place means.
        for (const widget of skipped) this._persist(widget);

        const restored = [];
        const failed = [];
        for (const { temporarilyHidden, ...descriptor } of rebuildable) {
            if (this.create(descriptor)) {
                if (temporarilyHidden) this.setTemporarilyVisible(descriptor.id, false, { notify: false });
                restored.push(descriptor.id);
                continue;
            }
            // A builder can decline or throw for reasons that have nothing to
            // do with layout — a module mid-reload, hardware that went away.
            // The descriptor goes back on the pending queue, which is the same
            // road an instance takes when its kind is registered later, so the
            // owner's next registration brings it back on its own.
            this.pendingWidgets.push(descriptor);
            failed.push(descriptor.id);
        }

        const result = { restored, skipped: skipped.map((widget) => widget.id), failed };
        this.grid.modules.emit?.('widget:layout-reset', result);
        return result;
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
        if (state.groupLeadId) widget.groupLeadId = normalizeGroupLeadId(state.groupLeadId);
        widget.groupPopoutDirection = widget.groupLeadId
            ? 'auto'
            : normalizeGroupPopoutDirection(state.groupPopoutDirection);
        this.setMovementLocked(widget.id, state.movementLocked ?? false, { persist: false, notify: false });
        this.setCollapsed(widget.id, state.collapsed ?? widget.collapsed, { persist: false });
        this.setVisible(widget.id, state.visible ?? widget.visible, { persist: false });
        this._syncGroups();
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
        const circular = this._isCircularControl(widget);
        const layer = circular ? this.circularLayer : this.layer;
        const regions = circular ? this.circularRegions : this.regions;
        if (floating) {
            if (widget.el.parentElement !== layer) layer.appendChild(widget.el);
            widget.el.style.position = 'absolute';
            widget.el.style.left = `${widget.x}px`;
            widget.el.style.top = `${widget.y}px`;
            widget.el.style.order = '';
            widget.el.dataset.placement = 'free';
            return;
        }

        const region = regions.get(widget.placement);
        if (!region) return;
        widget.el.style.position = '';
        widget.el.style.left = '';
        widget.el.style.top = '';
        widget.el.style.zIndex = '';
        widget.el.style.order = String(widget.order);
        widget.el.dataset.placement = widget.placement;
        if (widget.el.parentElement !== region) region.appendChild(widget.el);
    }

    /**
     * A circular control: no chrome of its own, docked by the corner model.
     * This is what the launchers, chat bubble and microphone have in common,
     * and what tells them apart from the panel widgets in Settings.
     */
    _isCircularControl(widget) {
        return !!widget && widget._options.chrome === 'bare'
            && !!widget._options.cornerSnapping;
    }

    _isGroupable(widget) {
        return this._isCircularControl(widget) && widget._options.groupable !== false;
    }

    _ensureGroupPosition(widget) {
        if (Number.isFinite(widget.x) && Number.isFinite(widget.y)) return;
        const rect = widget.el.getBoundingClientRect?.();
        const layerRect = this.layer?.getBoundingClientRect?.();
        let x = Number.isFinite(rect?.left) && Number.isFinite(layerRect?.left)
            ? rect.left - layerRect.left
            : null;
        let y = Number.isFinite(rect?.top) && Number.isFinite(layerRect?.top)
            ? rect.top - layerRect.top
            : null;
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
            const { width, height } = this._layerSize();
            const config = this._cornerConfig(widget);
            x = widget.placement.endsWith('right')
                ? width - config.edge - config.size
                : config.edge;
            y = widget.placement.startsWith('bottom')
                ? height - config.edge - config.size
                : config.edge;
        }
        this.setPosition(widget.id, x, y, {
            persist: false,
            notify: false,
            detachGroup: false
        });
    }

    _groupMembers(lead) {
        if (!lead) return [];
        return [...this.widgets.values()]
            .filter((widget) => widget !== lead && widget.groupLeadId === lead.id)
            .sort((a, b) => a.order - b.order);
    }

    _groupPopoutLayout(widget) {
        const direction = normalizeGroupPopoutDirection(widget?.groupPopoutDirection);
        return direction !== 'auto' && !widget?.groupLeadId && this._groupMembers(widget).length
            ? { groupPopoutDirection: direction }
            : {};
    }

    _groupRoot(widget) {
        if (!widget) return null;
        return widget.groupLeadId ? (this.get(widget.groupLeadId) || widget) : widget;
    }

    _isWidgetPresented(widget) {
        return !!widget && widget.visible && !widget.temporarilyHidden;
    }

    _groupPresentation(root) {
        const logicalRoot = this._groupRoot(root);
        if (!logicalRoot) return { root: null, lead: null, members: [], items: [] };
        const items = [
            logicalRoot,
            ...this._groupMembers(logicalRoot).filter((widget) => this._isGroupable(widget))
        ];
        const presented = items.filter((widget) => this._isWidgetPresented(widget));
        return {
            root: logicalRoot,
            lead: presented[0] || null,
            members: presented.slice(1),
            items
        };
    }

    _groupMovementRoot(widget) {
        const root = this._groupRoot(widget);
        if (!root || root === widget) return widget;
        return this._groupPresentation(root).lead === widget ? root : widget;
    }

    _applyWidgetVisibility(widget) {
        if (!widget) return;
        const visible = this._isWidgetPresented(widget);
        widget.el.hidden = !visible;
        widget.el.setAttribute('aria-hidden', visible ? 'false' : 'true');
    }

    _syncGroups() {
        for (const widget of this.widgets.values()) {
            if (!widget.groupLeadId) continue;
            const lead = this.get(widget.groupLeadId);
            if (!lead || !this._isGroupable(widget) || !this._isGroupable(lead)) {
                this._clearGroupPresentation(widget);
                continue;
            }
        }
        for (const widget of this.widgets.values()) {
            if (!widget.groupLeadId && this._groupMembers(widget).length) {
                this._refreshGroupLead(widget);
            }
        }
    }

    _initGroupSettings(storage) {
        this._groupPointer = globalThis.window?.matchMedia?.('(pointer: coarse)');
        this._onGroupStyleChanged = () => {
            if (this._destroyed) return;
            const enabled = this._groupPointer?.matches === true || this._desktopFolderButtonGroups;
            if (this._folderButtonGroups === enabled) return;
            this._closeGroup(this._openGroupLead);
            this._folderButtonGroups = enabled;
            this._syncGroups();
        };
        this._groupPointer?.addEventListener?.('change', this._onGroupStyleChanged);
        this._onGroupSettingChanged = ({ key, value } = {}) => {
            if (this._destroyed || key !== 'desktopFolderButtonGroups') return;
            this._groupStyleRevision++;
            this._desktopFolderButtonGroups = value === true;
            this._onGroupStyleChanged();
        };
        this.grid.modules.on?.('settings:changed', this._onGroupSettingChanged);
        this._onGroupStyleChanged();
        const revision = this._groupStyleRevision;
        Promise.resolve(storage?.api?.getUserSettings?.()).then((settings) => {
            if (this._destroyed || this._groupStyleRevision !== revision) return;
            this._desktopFolderButtonGroups = settings?.desktopFolderButtonGroups === true;
            this._onGroupStyleChanged();
        }).catch(() => {});
    }

    _refreshGroupLead(widget) {
        const presentation = this._groupPresentation(widget);
        const { root, lead, members, items } = presentation;
        if (!root) return;
        for (const item of items) {
            this._clearGroupPresentation(item);
            this._applyWidgetVisibility(item);
        }
        if (!lead || !members.length) return;
        lead.el.classList.toggle('grid-widget--group-lead', true);
        lead.el.classList.toggle('grid-widget--folder-group', this._folderButtonGroups);
        lead.el.setAttribute('aria-haspopup', 'true');
        lead.el.setAttribute('aria-expanded', 'false');
        this._layoutGroup(root);
        this._renderGroupDecoration(lead);
    }

    _layoutGroup(widget) {
        const presentation = this._groupPresentation(widget);
        const { root, lead, members } = presentation;
        if (!root || !lead || !members.length) return;
        const direction = this._groupDirection(root);
        lead.el.dataset.groupDirection = direction;
        const config = this._cornerConfig(root);
        const vector = {
            left: [-1, 0],
            right: [1, 0],
            up: [0, -1],
            down: [0, 1]
        }[direction];
        const step = config.step;
        const actionOffset = this._folderButtonGroups ? 1 : 0;
        // The anchor is a folder while open. The original action is the first
        // item in the lane, so it keeps its live DOM and all of its listeners.
        lead.body.style.setProperty?.('--widget-group-x', `${vector[0] * step * actionOffset}px`);
        lead.body.style.setProperty?.('--widget-group-y', `${vector[1] * step * actionOffset}px`);
        lead.body.style['--widget-group-x'] = `${vector[0] * step * actionOffset}px`;
        lead.body.style['--widget-group-y'] = `${vector[1] * step * actionOffset}px`;
        members.forEach((member, index) => {
            member.el.inert = !lead.el.classList.contains('grid-widget--group-open');
            member.el.classList.toggle('grid-widget--group-member', true);
            member.el.dataset.widgetGroup = root.id;
            member.el.dataset.groupDirection = direction;
            member.el.style.setProperty?.('--widget-group-x', `${vector[0] * step * (index + 1 + actionOffset)}px`);
            member.el.style.setProperty?.('--widget-group-y', `${vector[1] * step * (index + 1 + actionOffset)}px`);
            // The test DOM uses a plain style object; direct assignment keeps
            // the state inspectable there while setProperty serves browsers.
            member.el.style['--widget-group-x'] = `${vector[0] * step * (index + 1 + actionOffset)}px`;
            member.el.style['--widget-group-y'] = `${vector[1] * step * (index + 1 + actionOffset)}px`;
            if (Number.isFinite(root.x) && Number.isFinite(root.y)
                && (member.x !== root.x || member.y !== root.y)) {
                this.setPosition(member.id, root.x, root.y, {
                    persist: false,
                    notify: false,
                    detachCorner: true,
                    detachGroup: false,
                    propagateGroup: false
                });
            }
        });
        if (this._openGroupLead === root
            && lead.el.classList.contains('grid-widget--group-open')) {
            this._applyGroupDisplacements(root, direction);
        }
    }

    _groupDirection(lead) {
        const root = this._groupRoot(lead);
        if (!root) return 'down';
        const preferred = normalizeGroupPopoutDirection(root.groupPopoutDirection);
        const automatic = this._automaticGroupDirections(root);
        const candidates = preferred === 'auto'
            ? automatic
            : [preferred, ...automatic.filter((direction) => direction !== preferred)];
        for (const direction of candidates) {
            if (this._groupExpansionPlan(root, direction).fits) return direction;
        }
        return candidates[0] || 'down';
    }

    _automaticGroupDirections(lead) {
        const cornerSlot = lead.cornerSlot;
        if (cornerSlot) {
            const vertical = cornerSlot.corner.startsWith('bottom') ? 'up' : 'down';
            const horizontal = cornerSlot.corner.endsWith('right') ? 'left' : 'right';
            const oppositeVertical = vertical === 'up' ? 'down' : 'up';
            const oppositeHorizontal = horizontal === 'left' ? 'right' : 'left';
            // The actual corner keeps the established inward vertical fan.
            // Once a launcher sits in a row/column, opening perpendicular to
            // that stack avoids sweeping back across its neighboring slots.
            if (cornerSlot.index === 0) {
                return [vertical, horizontal, oppositeHorizontal, oppositeVertical];
            }
            return cornerSlot.axis === 'vertical'
                ? [horizontal, vertical, oppositeVertical, oppositeHorizontal]
                : [vertical, horizontal, oppositeHorizontal, oppositeVertical];
        }
        const { width, height } = this._layerSize();
        const config = this._cornerConfig(lead);
        const centerX = (Number.isFinite(lead.x) ? lead.x : 0) + config.size / 2;
        const centerY = (Number.isFinite(lead.y) ? lead.y : 0) + config.size / 2;
        return [
            ['right', centerX],
            ['left', Math.max(0, width - centerX)],
            ['down', centerY],
            ['up', Math.max(0, height - centerY)]
        ].sort((a, b) => a[1] - b[1]).map(([direction]) => direction);
    }

    _groupExpansionPlan(lead, direction) {
        if (!Number.isFinite(lead?.x) || !Number.isFinite(lead?.y)) {
            return { fits: true, displacements: [] };
        }
        const presentation = this._groupPresentation(lead);
        const groupItems = presentation.items;
        const count = Math.max(1, presentation.members.length + (this._folderButtonGroups ? 1 : 0));
        const config = this._cornerConfig(lead);
        const vector = {
            left: [-1, 0],
            right: [1, 0],
            up: [0, -1],
            down: [0, 1]
        }[direction];
        if (!vector) return { fits: false, displacements: [] };
        const { width, height } = this._layerSize();
        const occupied = [...this.widgets.values()].filter((widget) =>
            widget !== lead
            && !groupItems.includes(widget)
            && this._isWidgetPresented(widget)
            && this._isGroupable(widget)
            && Number.isFinite(widget.x)
            && Number.isFinite(widget.y)
            && (!widget.groupLeadId
                || !this.get(widget.groupLeadId)
                || this._groupPresentation(widget).lead === widget)
        );
        const expansionBounds = [];
        for (let index = 1; index <= count; index += 1) {
            const left = lead.x + vector[0] * config.step * index;
            const top = lead.y + vector[1] * config.step * index;
            const candidate = {
                left,
                top,
                right: left + config.size,
                bottom: top + config.size
            };
            if (candidate.left < 0 || candidate.top < 0
                || candidate.right > width || candidate.bottom > height) {
                return { fits: false, displacements: [] };
            }
            expansionBounds.push(candidate);
        }

        const leadCenter = {
            x: lead.x + config.size / 2,
            y: lead.y + config.size / 2
        };
        const sameLane = occupied.map((widget) => {
            const otherConfig = this._cornerConfig(widget);
            const bounds = {
                left: widget.x,
                top: widget.y,
                right: widget.x + otherConfig.size,
                bottom: widget.y + otherConfig.size
            };
            const crossesLane = vector[0]
                ? bounds.top < lead.y + config.size && bounds.bottom > lead.y
                : bounds.left < lead.x + config.size && bounds.right > lead.x;
            const progress = vector[0]
                ? ((widget.x + otherConfig.size / 2) - leadCenter.x) * vector[0]
                : ((widget.y + otherConfig.size / 2) - leadCenter.y) * vector[1];
            return { widget, bounds, progress, crossesLane };
        }).filter(({ progress, crossesLane }) => crossesLane && progress > 0)
            .sort((a, b) => a.progress - b.progress);

        const firstBlocker = sameLane.find(({ bounds }) => expansionBounds.some((candidate) =>
            candidate.left < bounds.right && candidate.right > bounds.left
            && candidate.top < bounds.bottom && candidate.bottom > bounds.top
        ));
        if (!firstBlocker) return { fits: true, displacements: [] };

        // Reveal space like an opening toolbar: move the first blocking
        // launcher completely beyond the fan's far edge, then carry every
        // launcher beyond it by the same distance to preserve their order.
        // Using only the fan length is insufficient when a free-positioned
        // launcher partially overlaps the first slot.
        const farthest = expansionBounds.at(-1);
        const distance = direction === 'left'
            ? firstBlocker.bounds.right - (farthest.left - config.gap)
            : direction === 'right'
                ? (farthest.right + config.gap) - firstBlocker.bounds.left
                : direction === 'up'
                    ? firstBlocker.bounds.bottom - (farthest.top - config.gap)
                    : (farthest.bottom + config.gap) - firstBlocker.bounds.top;
        const displacements = sameLane.filter(({ progress }) => progress >= firstBlocker.progress)
            .map(({ widget, bounds }) => {
                const x = vector[0] * distance;
                const y = vector[1] * distance;
                const shifted = {
                    left: bounds.left + x,
                    top: bounds.top + y,
                    right: bounds.right + x,
                    bottom: bounds.bottom + y
                };
                return { widget, x, y, shifted };
            });
        if (displacements.some(({ shifted }) => shifted.left < 0 || shifted.top < 0
            || shifted.right > width || shifted.bottom > height)) {
            return { fits: false, displacements: [] };
        }
        return { fits: true, displacements };
    }

    _renderGroupDecoration(lead) {
        if (this._folderButtonGroups && !lead._groupToggle) {
            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'grid-widget__group-toggle';
            setGridIcon(toggle, 'folder', { size: 22 });
            let secondaryTap = null;
            let suppressTouchClick = false;
            const activate = () => {
                if (lead._suppressGroupToggleClick) return;
                if (lead.el.classList.contains('grid-widget--group-open')) this._closeGroup(lead);
                else this._openGroupFor(lead);
            };
            toggle.addEventListener('pointerdown', (event) => {
                suppressTouchClick = false;
                secondaryTap = event.button === 0 && event.pointerType === 'touch' && event.isPrimary === false
                    ? { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false } : null;
                if (event.button !== 0 || lead.movementLocked || lead._options.draggable === false) return;
                this._startDrag(lead, event, { threshold: 5 });
            });
            toggle.addEventListener('pointermove', (event) => {
                if (!secondaryTap || secondaryTap.id !== event.pointerId) return;
                if (Math.hypot(event.clientX - secondaryTap.x, event.clientY - secondaryTap.y) >= 5) {
                    secondaryTap.moved = true;
                }
            });
            toggle.addEventListener('pointerup', (event) => {
                if (!secondaryTap || secondaryTap.id !== event.pointerId) return;
                const tap = secondaryTap;
                secondaryTap = null;
                if (tap.moved || this._dragState?.moved
                    || Math.hypot(event.clientX - tap.x, event.clientY - tap.y) >= 5) return;
                // A world-navigation finger suppresses compatibility clicks;
                // the second finger still needs to activate this folder.
                activate();
                suppressTouchClick = true;
            });
            toggle.addEventListener('pointercancel', (event) => {
                if (secondaryTap?.id === event.pointerId) secondaryTap = null;
            });
            toggle.addEventListener('contextmenu', () => { secondaryTap = null; });
            toggle.addEventListener('click', (event) => {
                if (suppressTouchClick && event?.detail !== 0) {
                    suppressTouchClick = false;
                    return;
                }
                activate();
            });
            lead.el.appendChild(toggle);
            // After expansion, Tab proceeds from the folder to its first action.
            lead.el.appendChild(lead.body);
            lead._groupToggle = toggle;
        }
        this._setGroupExpanded(lead, false);
        if (!lead._groupPeek) {
            const peek = document.createElement('span');
            peek.className = 'grid-widget__group-peek';
            peek.setAttribute('aria-hidden', 'true');
            lead.el.appendChild(peek);
            lead._groupPeek = peek;
        }
    }

    _setGroupExpanded(lead, expanded) {
        if (!lead?._groupToggle) return;
        lead._groupToggle.setAttribute('aria-expanded', String(expanded));
        const label = `${expanded ? 'Collapse' : 'Expand'} ${lead.label} group`;
        lead._groupToggle.setAttribute('aria-label', label);
        lead._groupToggle.title = label;
        // The closed action is only a visual preview under the toggle.
        lead.body.inert = !expanded;
        lead.body.setAttribute('aria-hidden', String(!expanded));
    }

    // Use the browser's hit target, never geometry through a desktop window.
    // The layer stays below windows even while a group fan is open, so covered
    // pixels cannot receive hover, clicks or focus from a pointer.
    _revealCircleAtPointer(event) {
        if (this._destroyed || event.buttons || this._dragState || this._groupReorderState) return;
        if (event.sourceCapabilities?.firesTouchEvents
            || globalThis.window?.matchMedia?.('(pointer: coarse)')?.matches) return;
        const hit = this.circularLayer?.contains?.(event.target) && [...this.widgets.values()].reverse().find((widget) =>
            this._isCircularControl(widget) && widget.visible && !widget.el.hidden && !widget.el.inert
                && !widget.el.classList.contains('grid-button-tucked') && widget.el.contains(event.target)
        );
        if (hit) this._openGroupFor(hit);
        else if (this._openGroupLead && !this._groupCloseTimer) this._scheduleGroupClose(this._openGroupLead);
    }

    _openGroupFor(widget) {
        const presentation = this._groupPresentation(widget);
        const { root, lead, members } = presentation;
        if (!root || !lead || !members.length) return;
        clearTimeout(this._groupCloseTimer);
        this._groupCloseTimer = null;
        if (this._openGroupLead === root
            && lead.el.classList.contains('grid-widget--group-open')) return;
        if (this._openGroupLead && this._openGroupLead !== root) {
            this._closeGroup(this._openGroupLead);
        }
        this._layoutGroup(root);
        this._applyGroupDisplacements(root, lead.el.dataset.groupDirection);
        this._openGroupLead = root;
        lead.el.classList.toggle('grid-widget--group-open', true);
        lead.el.setAttribute('aria-expanded', 'true');
        this._setGroupExpanded(lead, true);
        lead._groupPreviousZIndex = lead.el.style.zIndex;
        lead.el.style.zIndex = String(++this.zCounter + 1000);
        members.forEach((member, index) => {
            member.el.inert = false;
            member.el.classList.toggle('grid-widget--group-open', true);
            member.el.style.zIndex = String(this.zCounter + 999 - index);
        });
    }

    _scheduleGroupClose(widget) {
        clearTimeout(this._groupCloseTimer);
        const root = this._groupRoot(widget);
        if (this._groupReorderState?.root === root) return;
        if (this._dragState && this._groupRoot(this._dragState.widget) === root) return;
        const closeRoot = this._groupDisplacedWidgets.has(widget) && this._openGroupLead
            ? this._openGroupLead
            : root;
        this._groupCloseTimer = setTimeout(() => this._closeGroup(closeRoot), GROUP_CLOSE_DELAY);
    }

    _closeGroup(widget) {
        const presentation = this._groupPresentation(widget);
        const { root, lead, members, items } = presentation;
        if (!root) return;
        clearTimeout(this._groupCloseTimer);
        this._groupCloseTimer = null;
        if (this._openGroupLead === root || !this._openGroupLead) {
            this._clearGroupDisplacements();
        }
        for (const item of items) {
            item.el.classList.toggle('grid-widget--group-open', false);
            if (item._groupPreviousZIndex !== undefined) {
                item.el.style.zIndex = item._groupPreviousZIndex;
                delete item._groupPreviousZIndex;
            } else {
                item.el.style.zIndex = '';
            }
        }
        if (lead && members.length) lead.el.setAttribute('aria-expanded', 'false');
        this._setGroupExpanded(lead, false);
        for (const member of members) member.el.inert = true;
        if (lead) lead.el.inert = false;
        if (this._openGroupLead === root) this._openGroupLead = null;
    }

    _applyGroupDisplacements(root, direction) {
        this._clearGroupDisplacements();
        const plan = this._groupExpansionPlan(root, direction);
        if (!plan.fits) return;
        for (const { widget, x, y } of plan.displacements) {
            widget.el.classList.toggle('grid-widget--group-displaced', true);
            widget.el.style.setProperty?.('--widget-group-shift-x', `${x}px`);
            widget.el.style.setProperty?.('--widget-group-shift-y', `${y}px`);
            widget.el.style['--widget-group-shift-x'] = `${x}px`;
            widget.el.style['--widget-group-shift-y'] = `${y}px`;
            this._groupDisplacedWidgets.add(widget);
        }
    }

    _clearGroupDisplacements() {
        for (const widget of this._groupDisplacedWidgets) {
            widget.el.classList.toggle('grid-widget--group-displaced', false);
            widget.el.style['--widget-group-shift-x'] = '';
            widget.el.style['--widget-group-shift-y'] = '';
        }
        this._groupDisplacedWidgets.clear();
    }

    _clearGroupPresentation(widget) {
        if (this._groupReorderState?.widget === widget) {
            this._clearGroupReorder({ restore: false });
        }
        widget.el.inert = false;
        widget.el.classList.toggle('grid-widget--group-lead', false);
        widget.el.classList.toggle('grid-widget--folder-group', false);
        widget.el.classList.toggle('grid-widget--group-member', false);
        widget.el.classList.toggle('grid-widget--group-open', false);
        widget.el.classList.toggle('grid-widget--group-displaced', false);
        widget.el.removeAttribute?.('aria-haspopup');
        widget.el.removeAttribute?.('aria-expanded');
        widget._groupToggle?.remove();
        widget._groupToggle = null;
        widget.body.inert = false;
        widget.body.removeAttribute?.('aria-hidden');
        widget.body.style['--widget-group-x'] = '';
        widget.body.style['--widget-group-y'] = '';
        widget._groupPeek?.remove();
        widget._groupPeek = null;
        delete widget.el.dataset.widgetGroup;
        delete widget.el.dataset.groupDirection;
        widget.el.style['--widget-group-x'] = '';
        widget.el.style['--widget-group-y'] = '';
        widget.el.style['--widget-group-reorder-x'] = '';
        widget.el.style['--widget-group-reorder-y'] = '';
        widget.el.style['--widget-group-shift-x'] = '';
        widget.el.style['--widget-group-shift-y'] = '';
        widget.el.style.zIndex = '';
    }

    /**
     * Keep a dragged, expanded member inside its group while it follows the
     * fan's lane. Moving across another member changes their persisted order;
     * moving away from the lane falls through to the normal ungroup-and-move
     * behavior.
     */
    _updateGroupReorder(widget, x, y) {
        const root = this.get(widget?.groupLeadId);
        const presentation = this._groupPresentation(root);
        if (!root || presentation.lead === widget
            || this._openGroupLead !== root
            || !widget.el.classList.contains('grid-widget--group-open')) return false;

        const direction = presentation.lead?.el.dataset.groupDirection
            || this._groupDirection(root);
        const vector = {
            left: [-1, 0],
            right: [1, 0],
            up: [0, -1],
            down: [0, 1]
        }[direction];
        const visibleMembers = presentation.members;
        if (!vector || !visibleMembers.includes(widget)) return false;

        const config = this._cornerConfig(root);
        const actionOffset = this._folderButtonGroups ? 1 : 0;
        const deltaX = x - root.x;
        const deltaY = y - root.y;
        const progress = deltaX * vector[0] + deltaY * vector[1];
        const crossProgress = Math.abs(deltaX * vector[1] - deltaY * vector[0]);
        const withinLane = crossProgress <= config.size * 0.75
            && progress >= config.step * (0.5 + actionOffset)
            && progress <= config.step * (visibleMembers.length + 0.5 + actionOffset);
        if (!withinLane) return false;

        if (!this._groupReorderState) {
            clearTimeout(this._groupCloseTimer);
            this._groupCloseTimer = null;
            this._groupReorderState = {
                root,
                widget,
                changed: false,
                orders: new Map(this._groupMembers(root).map((member) => [member, member.order]))
            };
            widget.el.classList.add('grid-widget--group-reordering');
        } else if (this._groupReorderState.root !== root
            || this._groupReorderState.widget !== widget) {
            return false;
        }

        widget.el.style.setProperty?.('--widget-group-reorder-x', `${deltaX}px`);
        widget.el.style.setProperty?.('--widget-group-reorder-y', `${deltaY}px`);
        widget.el.style['--widget-group-reorder-x'] = `${deltaX}px`;
        widget.el.style['--widget-group-reorder-y'] = `${deltaY}px`;

        const targetIndex = Math.min(
            visibleMembers.length - 1,
            Math.max(0, Math.round(progress / config.step) - 1 - actionOffset)
        );
        const currentIndex = visibleMembers.indexOf(widget);
        if (targetIndex !== currentIndex) {
            const reorderedVisible = [...visibleMembers];
            reorderedVisible.splice(currentIndex, 1);
            reorderedVisible.splice(targetIndex, 0, widget);

            const visibleSet = new Set(visibleMembers);
            let visibleIndex = 0;
            const reorderedMembers = this._groupMembers(root).map((member) =>
                visibleSet.has(member) ? reorderedVisible[visibleIndex++] : member
            );
            // Normalize the whole group so reloads have one unambiguous
            // sequence, while hidden members retain their relative slots.
            reorderedMembers.forEach((member, index) => {
                member.order = index;
            });
            this._groupReorderState.changed = true;
            this._layoutGroup(root);
        }
        return true;
    }

    _clearGroupReorder({ restore = false } = {}) {
        const state = this._groupReorderState;
        if (!state) return null;
        this._groupReorderState = null;
        if (restore) {
            for (const [member, order] of state.orders) member.order = order;
        }
        state.widget.el.classList.remove('grid-widget--group-reordering');
        state.widget.el.style['--widget-group-reorder-x'] = '';
        state.widget.el.style['--widget-group-reorder-y'] = '';
        this._layoutGroup(state.root);
        return state;
    }

    _finishGroupReorder({ persist = true, notify = true } = {}) {
        const state = this._clearGroupReorder({ restore: false });
        if (!state) return false;
        const members = this._groupMembers(state.root);
        if (persist) {
            for (const member of members) this._persist(member);
        }
        if (notify && state.changed) {
            this.grid.modules.emit?.('widget:group-order-changed', {
                groupLeadId: state.root.id,
                members: members.map((member) => member.id)
            });
        }
        return true;
    }

    _placeUngroupedWidget(widget, lead, offset) {
        if (lead?.cornerSlot && widget._options.cornerSnapping) {
            const slot = {
                ...lead.cornerSlot,
                index: lead.cornerSlot.index + offset
            };
            if (this.setCornerSlot(widget.id, slot, { persist: false, notify: false })) return;
        }
        if (Number.isFinite(lead?.x) && Number.isFinite(lead?.y)) {
            const config = this._cornerConfig(widget);
            const vector = {
                left: [-1, 0],
                right: [1, 0],
                up: [0, -1],
                down: [0, 1]
            }[this._groupDirection(lead)];
            this.setPosition(
                widget.id,
                lead.x + vector[0] * config.step * offset,
                lead.y + vector[1] * config.step * offset,
                { persist: false, notify: false, detachGroup: false }
            );
        }
    }

    _findGroupDropTarget(source) {
        if (!this._isGroupable(source) || !Number.isFinite(source.x) || !Number.isFinite(source.y)) {
            return null;
        }
        const sourceConfig = this._cornerConfig(source);
        const sourceCenter = {
            x: source.x + sourceConfig.size / 2,
            y: source.y + sourceConfig.size / 2
        };
        let nearest = null;
        for (const candidate of this.widgets.values()) {
            if (candidate === source || !candidate.visible || !this._isGroupable(candidate)
                || candidate.groupLeadId || !Number.isFinite(candidate.x) || !Number.isFinite(candidate.y)) {
                continue;
            }
            if (this._groupMembers(source).includes(candidate)) continue;
            const config = this._cornerConfig(candidate);
            const distance = Math.hypot(
                sourceCenter.x - (candidate.x + config.size / 2),
                sourceCenter.y - (candidate.y + config.size / 2)
            );
            const threshold = Math.min(sourceConfig.size, config.size) * 0.65;
            if (distance <= threshold && (!nearest || distance < nearest.distance)) {
                nearest = { widget: candidate, distance };
            }
        }
        return nearest?.widget || null;
    }

    _updateGroupDropTarget(source) {
        const target = this._findGroupDropTarget(source);
        if (target === this._groupDropTarget) return;
        this._clearGroupDropTarget();
        this._groupDropTarget = target;
        target?.el.classList.toggle('grid-widget--group-drop-target', true);
    }

    _clearGroupDropTarget() {
        this._groupDropTarget?.el?.classList?.toggle('grid-widget--group-drop-target', false);
        this._groupDropTarget = null;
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

    _beginCircularPointerDrag(widget, event) {
        if (event.pointerType === 'mouse') {
            // A real mouse pointerdown precedes its own mouse events. The
            // compatibility mouse sequence from a touch has no such down.
            widget._compatibilityMouseUntil = 0;
            widget._suppressPointerClickUntil = 0;
            return;
        }
        if (!['touch', 'pen'].includes(event.pointerType) || event.button !== 0
            || widget.movementLocked || widget._options.draggable === false
            || widget._options.pointerDrag === false) return;
        // Folder toggles already own their pointer gesture, including a second
        // finger tapping the folder while the first drives the world.
        if (event.target.closest?.('.grid-widget__group-toggle')) return;
        if (event.target.closest?.('[data-no-widget-drag]')) return;
        const editable = event.target.closest?.('input, textarea, select, [contenteditable]');
        const keyboardProxy = editable?.getAttribute?.('data-grid-mobile-keyboard-proxy') === 'true';
        if (editable && !keyboardProxy) return;
        if (this._dragState?.pointerId !== undefined
            && this._dragState.pointerId !== event.pointerId) return;
        widget._suppressPointerClickUntil = 0;
        this._startDrag(widget, event, {
            threshold: 5,
            onStart: () => {
                // The real keyboard input must receive an ordinary native tap.
                // Moving it instead ends that focus only once movement is clear.
                if (keyboardProxy) editable.blur?.();
            }
        });
    }

    _startDrag(widget, event, { threshold = 0, onStart = null } = {}) {
        if (this._dragState?.pointerId !== undefined && event.type === 'pointerdown'
            && this._dragState.pointerId !== event.pointerId) return false;
        this._stopDrag({ persist: true, notify: false });
        this.grid.modules.get('core.ui')?.api?.hideContextMenu?.();

        const widgetRect = widget.el.getBoundingClientRect();
        const layerRect = this.layer.getBoundingClientRect();
        const offsetX = event.clientX - widgetRect.left;
        const offsetY = event.clientY - widgetRect.top;
        const pointer = event.type === 'pointerdown';
        const directPointer = pointer && ['touch', 'pen'].includes(event.pointerType);
        if (directPointer) widget._compatibilityMouseUntil = Date.now() + 1000;
        const begin = () => {
            onStart?.();
            widget.el.classList.add('grid-widget--dragging');
            this.setPosition(
                widget.id,
                widgetRect.left - layerRect.left,
                widgetRect.top - layerRect.top,
                { persist: false, notify: false }
            );
            widget.el.style.zIndex = String(++this.zCounter);
            // Mounting a formerly docked widget can move its element. Capture
            // after that move, so its owning pointer survives leaving the icon.
            if (pointer) {
                try { widget.el.setPointerCapture?.(event.pointerId); } catch {}
            }
        };
        const move = (moveEvent) => {
            if (pointer && moveEvent.pointerId !== event.pointerId) return;
            if (!state.moved) {
                if (Math.hypot(moveEvent.clientX - event.clientX,
                    moveEvent.clientY - event.clientY) < threshold) return;
                state.moved = true;
                begin();
            }
            if (directPointer) moveEvent.preventDefault?.();
            this.setPosition(
                widget.id,
                moveEvent.clientX - layerRect.left - offsetX,
                moveEvent.clientY - layerRect.top - offsetY,
                { persist: false, notify: false }
            );
        };
        const up = (upEvent) => {
            const pageExit = ['blur', 'pagehide'].includes(upEvent?.type);
            if (pointer && upEvent && !pageExit && upEvent.pointerId !== event.pointerId) return;
            // Touch has implicit capture on the original child. Replacing that
            // with the widget's explicit capture is not a lost owning gesture.
            if (upEvent?.type === 'lostpointercapture' && upEvent.target
                && upEvent.target !== widget.el) return;
            this._stopDrag({ grouping: !pageExit && !['pointercancel', 'lostpointercapture'].includes(upEvent?.type) });
        };
        const visibility = () => {
            if (document.visibilityState === 'hidden') this._stopDrag({ grouping: false });
        };
        const state = {
            widget, move, up, visibility, moved: threshold === 0,
            ...(pointer ? { pointerId: event.pointerId } : {}),
            directPointer,
            suppressClick: threshold > 0,
            moveType: pointer ? 'pointermove' : 'mousemove',
            upType: pointer ? 'pointerup' : 'mouseup'
        };
        this._dragState = state;
        if (state.moved) begin();
        globalThis.window.addEventListener(state.moveType, move);
        globalThis.window.addEventListener(state.upType, up);
        if (pointer) {
            globalThis.window.addEventListener('pointercancel', up);
            globalThis.window.addEventListener('lostpointercapture', up);
        }
        globalThis.window.addEventListener('blur', up);
        globalThis.window.addEventListener('pagehide', up);
        document.addEventListener?.('visibilitychange', visibility);
        return true;
    }

    _stopDrag({ persist = true, notify = true, grouping = true } = {}) {
        const state = this._dragState;
        if (!state) return;
        globalThis.window?.removeEventListener?.(state.moveType, state.move);
        globalThis.window?.removeEventListener?.(state.upType, state.up);
        globalThis.window?.removeEventListener?.('pointercancel', state.up);
        globalThis.window?.removeEventListener?.('lostpointercapture', state.up);
        globalThis.window?.removeEventListener?.('blur', state.up);
        globalThis.window?.removeEventListener?.('pagehide', state.up);
        document.removeEventListener?.('visibilitychange', state.visibility);
        state.widget.el.classList.remove('grid-widget--dragging');
        this._dragState = null;
        if (state.pointerId !== undefined) {
            try {
                if (state.widget.el.hasPointerCapture?.(state.pointerId)) {
                    state.widget.el.releasePointerCapture?.(state.pointerId);
                }
            } catch {}
        }
        if (state.directPointer) {
            state.widget._compatibilityMouseUntil = Date.now() + 1000;
            if (state.moved) {
                state.widget._suppressedPointerId = state.pointerId;
                state.widget._suppressPointerClickUntil = Date.now() + 1000;
            }
        }
        if (state.moved === false) return;
        if (state.suppressClick) {
            state.widget._suppressGroupToggleClick = true;
            setTimeout(() => { state.widget._suppressGroupToggleClick = false; }, 0);
        }
        if (state.widget._options.cornerSnapping) {
            this.snapToCorner(state.widget.id, { persist, notify, grouping });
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
        const groupRoot = this._groupRoot(widget);
        const presentation = this._groupPresentation(groupRoot);
        const actsAsGroupLead = presentation.lead === widget && presentation.members.length > 0;
        // A widget's own entries come first and are separated from the
        // manager's: a bare widget has no chrome to hide itself from, so this
        // menu is the only place its own commands can live.
        let own = [];
        try {
            own = widget._options.contextMenuItems?.(widget) || [];
        } catch (error) {
            console.error(`[Widgets] Context menu failed for '${widget.id}':`, error);
        }
        const grouped = !!widget.groupLeadId || presentation.members.length > 0;
        const currentDirection = normalizeGroupPopoutDirection(groupRoot?.groupPopoutDirection);
        const directionLabels = {
            auto: 'Auto',
            left: 'Left',
            right: 'Right',
            up: 'Up',
            down: 'Down'
        };
        const directionIcons = {
            auto: 'grid:sparkles',
            left: 'grid:arrowLeft',
            right: 'grid:arrowRight',
            up: 'grid:arrowUp',
            down: 'grid:arrowDown'
        };
        const items = [
            ...own,
            ...(own.length ? [{ separator: true }] : []),
            ...(widget.groupLeadId && !actsAsGroupLead ? [{
                label: 'Remove from widget group',
                icon: 'grid:layers',
                action: () => this.ungroupWidget(widget.id)
            }] : []),
            ...(actsAsGroupLead ? [{
                label: 'Ungroup widgets',
                icon: 'grid:layers',
                action: () => this.ungroupWidget(groupRoot.id)
            }] : []),
            ...(grouped ? [{
                label: 'Preferred pop-out',
                icon: 'grid:move',
                submenu: GROUP_POPOUT_DIRECTIONS.map((direction) => ({
                    label: directionLabels[direction],
                    icon: direction === currentDirection ? 'grid:check' : directionIcons[direction],
                    checked: direction === currentDirection,
                    role: 'menuitemradio',
                    action: () => this.setGroupPopoutDirection(groupRoot.id, direction)
                }))
            }, { separator: true }]
                : []),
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
            ...(widget.groupLeadId ? { groupLeadId: widget.groupLeadId } : {}),
            ...this._groupPopoutLayout(widget),
            ...(widget.movementLocked ? { movementLocked: true } : {})
        };
        this.grid.modules.get('core.storage')?.api?.set?.(WIDGET_LAYOUT_KEY, this.layout);
    }

    _destroy(widget, { notify = true, preserveGroups = false } = {}) {
        if (!this.widgets.has(widget.id)) return;
        if (this._dragState?.widget === widget) this._stopDrag({ persist: false, notify: false });
        if (!this._destroyed && !preserveGroups) {
            if (widget.groupLeadId) {
                const lead = this.get(widget.groupLeadId);
                widget.groupLeadId = null;
                this._clearGroupPresentation(widget);
                if (lead) {
                    if (!this._groupMembers(lead).length) lead.groupPopoutDirection = 'auto';
                    this._refreshGroupLead(lead);
                    this._persist(lead);
                }
            } else if (this._groupMembers(widget).length) {
                this.ungroupWidget(widget.id, { persist: true, notify: false, arrange: true });
            }
        }
        this.widgets.delete(widget.id);
        if (!this._destroyed && preserveGroups) this._syncGroups();
        try {
            widget._options.onDestroy?.(widget);
        } catch (error) {
            console.error(`[Widgets] onDestroy failed for '${widget.id}':`, error);
        }
        widget.el.remove();
        if (notify) this.grid.modules.emit?.('widget:removed', { id: widget.id, kind: widget.kind });
    }

    _createRegions() {
        const createLayer = (id, label, regions) => {
            const layer = document.createElement('div');
            layer.id = id;
            layer.className = 'grid-widget-layer';
            layer.setAttribute('aria-label', label);
            for (const placement of WIDGET_PLACEMENTS) {
                const region = document.createElement('div');
                region.className = `grid-widget-region grid-widget-region--${placement}`;
                region.dataset.placement = placement;
                layer.appendChild(region);
                regions.set(placement, region);
            }
            return layer;
        };

        this.layer = createLayer('grid-widget-layer', 'Widgets', this.regions);
        this.circularLayer = createLayer(
            'grid-circular-widget-layer',
            'Circular controls',
            this.circularRegions
        );
        // Panel widgets retain their established above-window layer. Circular
        // launchers and their expanded fans stay below desktop windows so native
        // hit-testing keeps covered pixels inert and exposed portions usable.
        document.body.appendChild(this.circularLayer);
        document.body.appendChild(this.layer);
    }

    _injectStyles() {
        document.getElementById('grid-widget-styles')?.remove();
        const style = document.createElement('style');
        style.id = 'grid-widget-styles';
        style.textContent = `
            .grid-button-edges { position: fixed; inset: 0; pointer-events: none; z-index: 9000; }
            /* Document mouse movement reveals edges without intercepting
               scrollbars or resize handles. Targets remain keyboard reachable. */
            .grid-button-edge { position: absolute; pointer-events: none; border: 0; padding: 0;
                background: transparent; color: #818cf8; }
            /* Edge targets are invisible hit areas, including on hover.
               Override the shared menu button hover background. */
            .grid-button-edge:hover, .grid-button-edge:active { background: transparent; }
            .grid-button-edge[hidden] { display: none; }
            .grid-button-edge[data-edge="left"] { left: 0; top: 12px; bottom: 12px; width: 8px; }
            .grid-button-edge[data-edge="right"] { right: 0; top: 12px; bottom: 12px; width: 8px; }
            .grid-button-edge[data-edge="top"] { top: 0; left: 12px; right: 12px; height: 8px; }
            .grid-button-edge[data-edge="bottom"] { bottom: 0; left: 12px; right: 12px; height: 8px; }
            .grid-button-edge:focus-visible { outline: 2px solid #818cf8; outline-offset: -2px; }
            .grid-button-auto-hide { transition: opacity 220ms ease-out; }
            .grid-button-auto-hide > .grid-widget__body { transition: translate 220ms cubic-bezier(.2,.8,.2,1); }
            .grid-button-tucked { opacity: 0 !important; pointer-events: none !important; }
            .grid-button-tucked * { pointer-events: none !important; }
            .grid-button-tucked > .grid-widget__body {
                translate: var(--button-hide-x, 0px) var(--button-hide-y, 0px);
            }
            @media (prefers-reduced-motion: reduce) {
                .grid-button-auto-hide, .grid-button-auto-hide > .grid-widget__body { transition: none; }
            }
            .grid-widget-layer {
                --widget-gap: 12px;
                --widget-edge: 20px;
                position: fixed;
                inset: 0;
                bottom: env(safe-area-inset-bottom, 0px);
                left: env(safe-area-inset-left, 0px);
                right: env(safe-area-inset-right, 0px);
                display: grid;
                grid-template-columns: repeat(3, minmax(0, 1fr));
                grid-template-rows: repeat(2, minmax(0, 1fr));
                gap: var(--widget-gap);
                padding: var(--widget-edge);
                box-sizing: border-box;
                pointer-events: none;
            }
            #grid-circular-widget-layer { z-index: 9000; }
            #grid-widget-layer { z-index: 9999; }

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
            /* Scope browser-pan suppression to movable circular controls.
               Native editable-input taps still focus and open the keyboard. */
            .grid-widget--circular-control { touch-action: none; }
            .grid-widget--bare .grid-widget__body {
                max-height: none;
                padding: 0;
                overflow: visible;
            }

            /* Closed groups preview their first action. Opening leaves a
               folder at the anchor and reveals every action along the lane. */
            .grid-widget--group-lead {
                isolation: isolate;
                overflow: visible;
            }
            .grid-widget--group-lead > .grid-widget__body {
                position: relative;
                z-index: 1;
                transition: transform 170ms cubic-bezier(.2,.8,.2,1);
            }
            .grid-widget--folder-group.grid-widget--group-open > .grid-widget__body {
                transform: translate3d(var(--widget-group-x, 0), var(--widget-group-y, 0), 0);
            }
            .grid-widget__group-toggle {
                position: absolute;
                inset: 0;
                z-index: 2;
                width: 100%;
                height: 100%;
                padding: 0;
                box-sizing: border-box;
                border: 1px solid transparent;
                border-radius: 50%;
                background: transparent;
                color: transparent;
                cursor: pointer;
                touch-action: none;
            }
            .grid-widget__group-toggle:focus-visible {
                outline: 2px solid #a5b4fc;
                outline-offset: 3px;
            }
            .grid-widget--group-open > .grid-widget__group-toggle {
                color: #e2e8f0;
                border-color: rgba(255, 255, 255, 0.22);
                background: rgba(37, 41, 55, 0.94);
                box-shadow: 0 5px 16px rgba(0, 0, 0, 0.3);
            }
            .grid-widget--group-open > .grid-widget__group-peek {
                opacity: 0;
            }
            .grid-widget__group-peek {
                position: absolute;
                inset: 3px;
                z-index: -1;
                box-sizing: border-box;
                border: 1px solid rgba(255, 255, 255, 0.22);
                border-radius: 50%;
                background: rgba(37, 41, 55, 0.94);
                box-shadow: 0 5px 16px rgba(0, 0, 0, 0.3);
                pointer-events: none;
            }
            .grid-widget--group-lead[data-group-direction="left"] .grid-widget__group-peek { transform: translateX(-7px); }
            .grid-widget--group-lead[data-group-direction="right"] .grid-widget__group-peek { transform: translateX(7px); }
            .grid-widget--group-lead[data-group-direction="up"] .grid-widget__group-peek { transform: translateY(-7px); }
            .grid-widget--group-lead[data-group-direction="down"] .grid-widget__group-peek { transform: translateY(7px); }
            .grid-widget--group-member {
                opacity: 0;
                pointer-events: none;
                transform: translate3d(0, 0, 0) scale(0.76);
                transition: transform 170ms cubic-bezier(.2,.8,.2,1), opacity 120ms ease;
            }
            .grid-widget--group-member.grid-widget--group-open {
                opacity: 1;
                pointer-events: auto;
                transform: translate3d(var(--widget-group-x, 0), var(--widget-group-y, 0), 0) scale(1);
            }
            .grid-widget--group-member.grid-widget--group-open.grid-widget--group-reordering {
                opacity: 0.92;
                transform: translate3d(
                    var(--widget-group-reorder-x, 0),
                    var(--widget-group-reorder-y, 0),
                    0
                ) scale(1.04);
                transition: none;
            }
            .grid-widget--group-displaced {
                transform: translate3d(
                    var(--widget-group-shift-x, 0),
                    var(--widget-group-shift-y, 0),
                    0
                );
                transition: transform 170ms cubic-bezier(.2,.8,.2,1);
            }
            .grid-widget--group-drop-target > .grid-widget__body { position: relative; }
            .grid-widget--group-drop-target > .grid-widget__body::after {
                content: '';
                position: absolute;
                inset: -5px;
                border: 2px solid #a5b4fc;
                border-radius: 50%;
                box-shadow: 0 0 0 5px rgba(99, 102, 241, 0.22);
                pointer-events: none;
            }
            @media (prefers-reduced-motion: reduce) {
                .grid-widget--group-lead > .grid-widget__body,
                .grid-widget--group-member,
                .grid-widget--group-displaced { transition: none; }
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
                .grid-widget-layer { --widget-gap: 8px; --widget-edge: 10px; }
                .grid-widget__header { flex-wrap: wrap; }
                .grid-widget__actions { order: 3; width: 100%; }
                .grid-widget__body { max-height: 42vh; }
            }
        `;
        document.head.appendChild(style);
    }
}
