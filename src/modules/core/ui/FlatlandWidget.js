import { CANVAS_TOOLS } from './PointerPalette.js';
import { setGridIcon } from './icons/GridIcon.js';

export const FLATLAND_WIDGET_KIND = 'core.ui:flatland-toggle';
export const FLATLAND_WIDGET_ID = 'core.ui:flatland-toggle';

const BUTTON_SIZE = 48;
const SCREEN_EDGE = 20;
const STACK_GAP = 10;
const CORNER_SNAP_DISTANCE = 80;
const DRAG_THRESHOLD = 5;

/**
 * Managed circular launcher for the local Flatland camera view.
 *
 * The scene module owns the mode and persistence. This component is only its
 * screen-space control, resolving core.scene live so scene and UI reloads do
 * not leave it attached to an obsolete API object.
 */
export class FlatlandWidget {
    constructor(grid, widgetManager) {
        this.grid = grid;
        this.widgetManager = widgetManager;
        this.button = null;
        this._unregisterKind = null;
        this._drag = null;
        this._dragListeners = null;
        this._suppressClick = false;
        this._destroyed = false;
    }

    init() {
        this._destroyed = false;
        this._injectStyles();

        this._unregisterKind = this.widgetManager.registerKind(
            FLATLAND_WIDGET_KIND,
            () => this._buildWidget(),
            {
                owner: this.grid.moduleId || 'core.ui',
                label: 'Flatland button',
                description:
                    'Round launcher that toggles the local top-down Flatland camera view.',
                defaultPlacement: 'bottom-right',
                defaultVisible: true,
                configurable: true
            }
        );

        // Replace a descriptor restored with the previous core.ui builder.
        // WidgetManager deliberately retains the user's saved layout, and
        // preserveGroups holds the rest: this is a rebuild, so removing a
        // circle that is currently leading a group must not ungroup its
        // members and persist that.
        this.widgetManager.remove?.(FLATLAND_WIDGET_ID, { preserveGroups: true });
        this.widgetManager.create({
            id: FLATLAND_WIDGET_ID,
            kind: FLATLAND_WIDGET_KIND,
            params: {}
        });

        this._onViewModeChanged = () => this._render();
        this._onSceneModuleChanged = ({ id } = {}) => {
            if (id === 'core.scene') this._render();
        };
        this.grid.modules.on?.('camera:view-mode-changed', this._onViewModeChanged);
        this.grid.modules.on?.('module:loaded', this._onSceneModuleChanged);
        this.grid.modules.on?.('module:reloaded', this._onSceneModuleChanged);
        this.grid.modules.on?.('module:unloaded', this._onSceneModuleChanged);
        this._render();
    }

    destroy() {
        this._destroyed = true;
        this._finishDrag({ persist: false });
        this.grid.modules.off?.('camera:view-mode-changed', this._onViewModeChanged);
        this.grid.modules.off?.('module:loaded', this._onSceneModuleChanged);
        this.grid.modules.off?.('module:reloaded', this._onSceneModuleChanged);
        this.grid.modules.off?.('module:unloaded', this._onSceneModuleChanged);
        this._onViewModeChanged = null;
        this._onSceneModuleChanged = null;
        this._unregisterKind?.();
        this._unregisterKind = null;
        this.button = null;
        globalThis.document?.getElementById?.('grid-flatland-widget-styles')?.remove();
    }

    get _scene() {
        return this.grid.modules.get('core.scene')?.api || null;
    }

    _render() {
        if (!this.button) return;
        const scene = this._scene;
        const available = typeof scene?.toggleFlatlandMode === 'function';
        const active = available && scene.getViewMode?.() === 'flatland';
        const label = !available
            ? 'Flatland view is unavailable'
            : active ? 'Exit Flatland view' : 'Enter Flatland view';

        this.button.disabled = !available;
        this.button.classList.toggle('grid-flatland-toggle--active', active);
        this.button.setAttribute('aria-pressed', String(active));
        this.button.setAttribute('aria-label', label);
        this.button.title = `${label}\nRight-click for options`;
    }

    _buildWidget() {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'grid-flatland-toggle';
        const icon = document.createElement('span');
        icon.className = 'grid-flatland-toggle__icon';
        icon.setAttribute('aria-hidden', 'true');
        setGridIcon(icon, 'grid', { size: 22 });
        button.appendChild(icon);

        button.addEventListener('mousedown', (event) => this._beginDrag(event));
        button.addEventListener('click', (event) => {
            if (this._suppressClick) {
                this._suppressClick = false;
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            const scene = this._scene;
            if (typeof scene?.toggleFlatlandMode !== 'function') return;
            scene.toggleFlatlandMode();
            this._render();
        });

        this.button = button;
        this._render();

        return {
            chrome: 'bare',
            content: button,
            width: BUTTON_SIZE,
            className: 'grid-flatland-widget',
            ariaLabel: 'Toggle Flatland view',
            cornerSnapping: {
                size: BUTTON_SIZE,
                gap: STACK_GAP,
                edge: SCREEN_EDGE,
                snapDistance: CORNER_SNAP_DISTANCE
            },
            // Chat owns the corner, push-to-talk the slot above it, and the
            // Inventory launcher the one above that. WebXR starts stacked
            // behind this button rather than beside it.
            cornerSlot: {
                corner: 'bottom-right',
                axis: 'vertical',
                index: 3
            },
            contextMenuItems: (widget) => {
                const toolbar = this.widgetManager.get(CANVAS_TOOLS);
                const items = [];
                if (toolbar) items.push({
                    label: toolbar.visible ? 'Hide Flatland toolbar' : 'Show Flatland toolbar',
                    icon: toolbar.visible ? 'grid:visibilityOff' : 'grid:visibility',
                    action: () => this.widgetManager.toggle(CANVAS_TOOLS)
                });
                items.push({
                    label: 'Hide Flatland button',
                    icon: 'grid:close',
                    action: () => widget.hide()
                });
                return items;
            },
            onCreate: () => this._render(),
            onDestroy: () => {
                this._detachDragListeners();
                this._drag = null;
                if (this.button === button) this.button = null;
            }
        };
    }

    _beginDrag(event) {
        const widget = this.widgetManager.get?.(FLATLAND_WIDGET_ID);
        if (event.button !== 0 || !widget || widget.movementLocked) return;
        event.preventDefault();
        event.stopPropagation();
        this._detachDragListeners();
        this._drag = {
            widget,
            startX: event.clientX,
            startY: event.clientY,
            moved: false,
            offsetX: 0,
            offsetY: 0
        };
        const move = (moveEvent) => this._moveDrag(moveEvent);
        const up = () => this._finishDrag();
        const blur = () => this._finishDrag();
        globalThis.window?.addEventListener?.('mousemove', move);
        globalThis.window?.addEventListener?.('mouseup', up);
        globalThis.window?.addEventListener?.('blur', blur);
        this._dragListeners = { move, up, blur };
    }

    _moveDrag(event) {
        const drag = this._drag;
        if (!drag || drag.widget.movementLocked) return;
        if (!drag.moved) {
            const travelled = Math.hypot(
                event.clientX - drag.startX,
                event.clientY - drag.startY
            );
            if (travelled < DRAG_THRESHOLD) return;
            drag.moved = true;
            const rect = drag.widget.el.getBoundingClientRect();
            drag.offsetX = drag.startX - rect.left;
            drag.offsetY = drag.startY - rect.top;
            drag.widget.el.classList.add('grid-widget--dragging');
        }
        const layerRect = this.widgetManager.layer?.getBoundingClientRect?.()
            || { left: 0, top: 0 };
        this.widgetManager.setPosition(
            FLATLAND_WIDGET_ID,
            event.clientX - layerRect.left - drag.offsetX,
            event.clientY - layerRect.top - drag.offsetY,
            { persist: false, notify: false }
        );
    }

    _finishDrag({ persist = true } = {}) {
        const drag = this._drag;
        this._drag = null;
        this._detachDragListeners();
        if (!drag) return;
        drag.widget.el.classList.remove('grid-widget--dragging');
        if (!drag.moved) return;
        this._suppressClick = true;
        setTimeout(() => {
            this._suppressClick = false;
        }, 0);
        if (!persist) return;
        if (!this.widgetManager.snapToCorner(
            FLATLAND_WIDGET_ID,
            { distance: CORNER_SNAP_DISTANCE, grouping: true }
        )) {
            this.widgetManager.setPosition(
                FLATLAND_WIDGET_ID,
                drag.widget.x,
                drag.widget.y
            );
        }
    }

    _detachDragListeners() {
        const listeners = this._dragListeners;
        if (!listeners) return;
        globalThis.window?.removeEventListener?.('mousemove', listeners.move);
        globalThis.window?.removeEventListener?.('mouseup', listeners.up);
        globalThis.window?.removeEventListener?.('blur', listeners.blur);
        this._dragListeners = null;
    }

    _injectStyles() {
        document.getElementById('grid-flatland-widget-styles')?.remove();
        const style = document.createElement('style');
        style.id = 'grid-flatland-widget-styles';
        style.textContent = `
            .grid-flatland-widget { width: ${BUTTON_SIZE}px; }
            .grid-flatland-toggle {
                display: grid;
                place-items: center;
                width: ${BUTTON_SIZE}px;
                height: ${BUTTON_SIZE}px;
                padding: 0;
                box-sizing: border-box;
                color: #d8dee9;
                background: rgba(19, 22, 30, 0.92);
                border: 1px solid rgba(255, 255, 255, 0.14);
                border-radius: 50%;
                box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
                cursor: pointer;
                transition: color 120ms ease, border-color 120ms ease,
                    background 120ms ease, box-shadow 120ms ease, transform 120ms ease;
            }
            .grid-flatland-toggle:hover:not(:disabled) {
                color: #fff;
                border-color: rgba(125, 211, 252, 0.62);
                transform: translateY(-1px);
            }
            .grid-flatland-toggle:focus-visible {
                outline: 2px solid #7dd3fc;
                outline-offset: 3px;
            }
            .grid-flatland-toggle--active {
                color: #e0f2fe;
                background: rgba(3, 105, 161, 0.82);
                border-color: rgba(125, 211, 252, 0.9);
                box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35),
                    0 0 20px rgba(56, 189, 248, 0.24);
            }
            .grid-flatland-toggle:disabled {
                opacity: 0.42;
                cursor: not-allowed;
            }
            .grid-flatland-toggle__icon { display: grid; place-items: center; }
        `;
        document.head.appendChild(style);
    }
}
