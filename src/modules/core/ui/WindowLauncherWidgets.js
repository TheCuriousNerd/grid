// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { pointerToolbarMenu } from './PointerPalette.js';
import { formatKeyName } from './HelpContent.js';
import { setGridIcon } from './icons/GridIcon.js';

// Same circle geometry as every other launcher, so one dragged out of the
// rail docks into the shared corner slots alongside chat and push-to-talk.
const BUTTON_SIZE = 48;
const SCREEN_EDGE = 20;
const STACK_GAP = 10;
const CORNER_SNAP_DISTANCE = 80;
const DRAG_THRESHOLD = 5;

const STYLE_ID = 'grid-window-launcher-styles';

export const LAUNCHER_KIND_PREFIX = 'core.ui:launcher:';

export function launcherWidgetId(key) {
    return `${LAUNCHER_KIND_PREFIX}${key}`;
}

/**
 * One circular button per window Grid can open, in the order they appear in
 * Settings. `action` is the input action the window's own keybind fires, so
 * button and key are the same path and a rebound or cleared key changes
 * nothing here. Screen Share has no toggle action — it opens a new share each
 * time — so it names the call to make instead.
 *
 * `slot` is where the button docks on a screen nobody has arranged yet, and
 * `groupUnder` names the launcher it starts stacked behind instead. The two
 * are exclusive: a group member takes its position from its lead, and a
 * corner slot of its own would pull it straight back out of the group.
 */
export const WINDOW_LAUNCHERS = Object.freeze([
    {
        key: 'cyberdeck', label: 'Cyberdeck', icon: 'desktop', action: 'toggleCyberdeck',
        slot: { corner: 'bottom-right', axis: 'horizontal', index: 3 }
    },
    { key: 'objects', label: 'Objects', icon: 'cube', action: 'toggleObjectsMenu', groupUnder: 'inventory' },
    {
        key: 'inventory', label: 'Inventory', icon: 'backpack', action: 'toggleInventory',
        slot: { corner: 'bottom-right', axis: 'vertical', index: 2 }
    },
    { key: 'trash', label: 'Trash', icon: 'delete', uiAPI: 'openTrash', groupUnder: 'inventory' },
    { key: 'network', label: 'Network', icon: 'network', action: 'toggleNetworkPanel', groupUnder: 'cyberdeck' },
    {
        key: 'space-map', label: 'Space Map', icon: 'world', action: 'toggleSpaceMap',
        slot: { corner: 'bottom-right', axis: 'horizontal', index: 2 }
    },
    { key: 'browser', label: 'Web Browser', icon: 'browser', action: 'toggleBrowser', groupUnder: 'cyberdeck' },
    { key: 'editor', label: 'Grid Editor', icon: 'code', uiAPI: 'openGridEditor', groupUnder: 'cyberdeck' },
    { key: 'broadcast', label: 'Broadcast', icon: 'camera', uiAPI: 'openBroadcast', groupUnder: 'cyberdeck' },
    {
        key: 'help', label: 'Help', icon: 'help', action: 'toggleHelp',
        slot: { corner: 'top-right', axis: 'vertical', index: 0 }
    },
    { key: 'party', label: 'Party', icon: 'sparkles', action: 'toggleParty', groupUnder: 'friends' },
    {
        key: 'friends', label: 'Friends', icon: 'users', action: 'toggleFriends',
        slot: { corner: 'bottom-right', axis: 'horizontal', index: 1 }
    },
    {
        key: 'console', label: 'Console', icon: 'terminal', action: 'toggleConsole',
        slot: { corner: 'bottom-left', axis: 'vertical', index: 0 }
    },
    {
        key: 'pointer-tools', label: 'Pointer Tools', icon: 'edit', uiAPI: 'openPointerTools',
        slot: { corner: 'bottom-left', axis: 'horizontal', index: 1 }
    },
    {
        key: 'screen-share', label: 'Screen Share', icon: 'share', share: true,
        slot: { corner: 'top-right', axis: 'vertical', index: 1 }
    }
].map((launcher, index) => Object.freeze({ ...launcher, order: index })));

/**
 * WindowLauncherWidgets - a round button for every window, on and arranged.
 *
 * Grid's windows are reachable by key and from the deck; these are the same
 * doors for anyone who would rather click one. They ship visible in the
 * layout the corner model was built for: a column and a row growing inward
 * from the bottom-right, alongside the chat and microphone circles; Help and
 * Screen Share down the top right; Console in the bottom-left corner. Windows
 * that belong together travel as groups behind one face — Objects and Trash behind
 * Inventory, Network, Web Browser, Grid Editor and Broadcast behind the Cyberdeck, Party behind
 * Friends — so the screen of doors stays compact.
 *
 * None of that is fixed. Every button can be dragged to any corner or dropped
 * onto another circle to regroup, hidden from its own right-click menu, and
 * turned back on from Cyberdeck → Settings → UI → Buttons. `WINDOW_LAUNCHERS` only
 * says where each one begins.
 */
export class WindowLauncherWidgets {
    constructor(grid, widgetManager) {
        this.grid = grid;
        this.widgetManager = widgetManager;
        this.buttons = new Map();
        this._unregisterKinds = [];
        this._drag = null;
        this._dragListeners = null;
        this._suppressClick = false;
        this._destroyed = false;
    }

    init() {
        this._destroyed = false;
        this._injectStyles();

        for (const launcher of WINDOW_LAUNCHERS) {
            const kind = launcherWidgetId(launcher.key);
            const dispose = this.widgetManager.registerKind(
                kind,
                () => this._buildWidget(launcher),
                {
                    owner: this.grid.moduleId || 'core.ui',
                    label: `${launcher.label} button`,
                    description: launcher.share
                        ? 'Round launcher that opens a new Screen Share window.'
                        : `Round launcher that opens and closes the ${launcher.label} window.`,
                    defaultPlacement: 'top-left',
                    defaultVisible: true,
                    configurable: true
                }
            );
            if (dispose) this._unregisterKinds.push(dispose);

            // A reload may have restored the instance against the previous
            // core.ui's builder. Rebuild from this one; the saved layout is
            // manager-owned and survives the removal.
            //
            // Groups have to be held across that gap. These are built in rail
            // order, so a launcher grouped under a later one is remade while
            // its lead is still live — and removing a live lead would ungroup
            // its members and write that away, dissolving the group for good.
            this.widgetManager.remove?.(kind, { preserveGroups: true });
            this.widgetManager.create({ id: kind, kind, params: {} });
        }

        // A button is only as live as the module behind it, and those come and
        // go: core.browser, core.inventory, core.console and core.desktops all
        // load after core.ui and can be unloaded, paused or reloaded later.
        this._onModulesChanged = () => this._render();
        this.grid.modules.on?.('module:loaded', this._onModulesChanged);
        this.grid.modules.on?.('module:reloaded', this._onModulesChanged);
        this.grid.modules.on?.('module:unloaded', this._onModulesChanged);
        this.grid.modules.on?.('module:enabled', this._onModulesChanged);
        this.grid.modules.on?.('module:disabled', this._onModulesChanged);
        this._render();
    }

    destroy() {
        this._destroyed = true;
        this._finishDrag({ persist: false });
        this.grid.modules.off?.('module:loaded', this._onModulesChanged);
        this.grid.modules.off?.('module:reloaded', this._onModulesChanged);
        this.grid.modules.off?.('module:unloaded', this._onModulesChanged);
        this.grid.modules.off?.('module:enabled', this._onModulesChanged);
        this.grid.modules.off?.('module:disabled', this._onModulesChanged);
        this._onModulesChanged = null;
        while (this._unregisterKinds.length) this._unregisterKinds.pop()();
        this.buttons.clear();
        globalThis.document?.getElementById?.(STYLE_ID)?.remove();
    }

    // --- state ---

    get _input() {
        return this.grid.modules.get('core.input')?.api || null;
    }

    /** Whether clicking this launcher would actually open anything. */
    _isAvailable(launcher) {
        if (launcher.uiAPI) return typeof this.grid.modules.get('core.ui')?.api?.[launcher.uiAPI] === 'function';
        if (launcher.share) {
            // core.desktops owns the authoritative bridge probe. All this
            // needs to know is whether a desktop bridge exists at all, so a
            // browser tab shows the button as unavailable rather than
            // offering a share that cannot start.
            return typeof this.grid.modules.get('core.desktops')?.api?.openShare === 'function'
                && typeof globalThis.gridDesktop?.desktopShare?.prepare === 'function';
        }
        return this._input?.hasActionListeners?.(launcher.action) === true;
    }

    /** The key that does the same thing, if the layout still has one. */
    _keyHint(launcher) {
        if (launcher.share) return null;
        const binding = (this._input?.getBindings?.() || [])
            .find(({ action }) => action === launcher.action);
        return binding?.key ? formatKeyName(binding.key) : null;
    }

    _render() {
        for (const launcher of WINDOW_LAUNCHERS) this._renderOne(launcher);
    }

    _renderOne(launcher) {
        const button = this.buttons.get(launcher.key);
        if (!button) return;
        const available = this._isAvailable(launcher);
        const key = available ? this._keyHint(launcher) : null;
        const label = !available
            ? `${launcher.label} is unavailable`
            : launcher.share
                ? 'Share a screen or window'
                : `Open ${launcher.label}`;

        button.disabled = !available;
        button.setAttribute('aria-label', label);
        button.title = `${label}${key ? ` (${key})` : ''}\nRight-click for options`;
    }

    // --- interaction ---

    _activate(launcher) {
        if (launcher.uiAPI) {
            this.grid.modules.get('core.ui')?.api?.[launcher.uiAPI]?.();
            return;
        }
        if (launcher.share) {
            void this._openShare();
            return;
        }
        this._input?.triggerAction?.(launcher.action);
    }

    async _openShare() {
        const desktops = this.grid.modules.get('core.desktops')?.api;
        if (typeof desktops?.openShare !== 'function') return;
        try {
            await desktops.openShare();
        } catch (error) {
            // openShare refuses for reasons the button cannot see from here —
            // sharing disabled by policy, no desktop bridge, no WebRTC — and
            // its message is the specific one worth reading.
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `Could not start screen sharing: ${error?.message || error}`, 4000);
        }
    }

    // --- building ---

    _buildWidget(launcher) {
        const id = launcherWidgetId(launcher.key);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'grid-window-launcher';
        button.dataset.launcher = launcher.key;
        // Nothing here but an icon, so it is never unlabelled — _renderOne
        // sharpens this into availability and the current key, but a teardown
        // before that runs must not leave an anonymous button behind.
        button.setAttribute('aria-label', launcher.share
            ? 'Share a screen or window'
            : `Open ${launcher.label}`);
        const icon = document.createElement('span');
        icon.className = 'grid-window-launcher__icon';
        icon.setAttribute('aria-hidden', 'true');
        setGridIcon(icon, launcher.icon, { size: 22 });
        button.appendChild(icon);

        button.addEventListener('mousedown', (event) => this._beginDrag(id, event));
        // The tooltip names the key that does the same thing. Rebinding is not
        // an event anything here can hear, so it is resolved when the tooltip
        // is about to be read rather than cached from load time.
        button.addEventListener('mouseenter', () => this._renderOne(launcher));
        button.addEventListener('focus', () => this._renderOne(launcher));
        button.addEventListener('click', (event) => {
            if (this._suppressClick) {
                this._suppressClick = false;
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            this._activate(launcher);
        });

        this.buttons.set(launcher.key, button);

        return {
            chrome: 'bare',
            content: button,
            width: BUTTON_SIZE,
            className: 'grid-window-launcher-widget',
            ariaLabel: `Open ${launcher.label}`,
            // Order holds the listed sequence no matter which buttons are on
            // or in what order they were created.
            order: launcher.order,
            cornerSnapping: {
                size: BUTTON_SIZE,
                gap: STACK_GAP,
                edge: SCREEN_EDGE,
                snapDistance: CORNER_SNAP_DISTANCE
            },
            // Only ever one of the two. A member with a slot of its own would
            // be ungrouped the moment the manager honoured it.
            ...(launcher.groupUnder
                ? { groupLeadId: launcherWidgetId(launcher.groupUnder) }
                : { cornerSlot: { ...launcher.slot } }),
            contextMenuItems: (widget) => [
                ...(launcher.key === 'pointer-tools' ? pointerToolbarMenu(
                    this.widgetManager, this.grid.modules.get('core.scene')?.api?.getViewMode?.() === 'flatland'
                ) : []),
                { label: `Hide ${launcher.label} button`, icon: 'grid:close', action: () => widget.hide() }
            ],
            onCreate: () => this._render(),
            onDestroy: () => {
                if (this._drag?.id === id) {
                    this._detachDragListeners();
                    this._drag = null;
                }
                if (this.buttons.get(launcher.key) === button) {
                    this.buttons.delete(launcher.key);
                }
            }
        };
    }

    // A bare widget normally drags by its body, but the manager stands aside
    // for a <button> so a click can still mean click. That makes press-versus-
    // drag this component's job — one implementation for all of the circles,
    // since only one pointer can be dragging at a time.
    _beginDrag(id, event) {
        const widget = this.widgetManager.get?.(id);
        if (event.button !== 0 || !widget || widget.movementLocked) return;
        event.preventDefault();
        event.stopPropagation();
        this._detachDragListeners();
        this._drag = {
            id,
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
            drag.id,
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
        // The mouseup that ends a real drag is followed by a click; opening a
        // window because the button was moved is not what was asked for.
        this._suppressClick = true;
        setTimeout(() => {
            this._suppressClick = false;
        }, 0);
        if (!persist) return;
        if (!this.widgetManager.snapToCorner(
            drag.id,
            { distance: CORNER_SNAP_DISTANCE, grouping: true }
        )) {
            this.widgetManager.setPosition(drag.id, drag.widget.x, drag.widget.y);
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
        document.getElementById(STYLE_ID)?.remove();
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            .grid-window-launcher-widget { width: ${BUTTON_SIZE}px; }
            .grid-window-launcher {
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
                    background 120ms ease, transform 120ms ease;
            }
            .grid-window-launcher:hover:not(:disabled) {
                color: #fff;
                border-color: rgba(125, 211, 252, 0.62);
                transform: translateY(-1px);
            }
            .grid-window-launcher:focus-visible {
                outline: 2px solid #7dd3fc;
                outline-offset: 3px;
            }
            .grid-window-launcher:disabled {
                opacity: 0.42;
                cursor: not-allowed;
            }
            .grid-widget--dragging .grid-window-launcher {
                cursor: grabbing;
                transform: none;
            }
            .grid-window-launcher__icon { display: grid; place-items: center; }

            @media (prefers-reduced-motion: reduce) {
                .grid-window-launcher { transition: none; }
            }
        `;
        document.head.appendChild(style);
    }
}
