// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const FEEDBACK_URL = 'https://github.com/TheCuriousNerd/grid/issues';
export const FEEDBACK_WIDGET_KIND = 'core.feedback:launcher';
export const FEEDBACK_WIDGET_ID = 'core.feedback:launcher';

const LAUNCHER_SIZE = 48;
const LAUNCHER_GAP = 10;
const LAUNCHER_EDGE = 20;
const LAUNCHER_SNAP_DISTANCE = 88;
const DRAG_THRESHOLD = 5;

function installStyles(ctx) {
    document.getElementById('grid-feedback-styles')?.remove();
    const style = document.createElement('style');
    style.id = 'grid-feedback-styles';
    style.textContent = `
        .grid-feedback-widget { width: ${LAUNCHER_SIZE}px; }
        .grid-feedback-launcher {
            display:grid;
            place-items:center;
            width:${LAUNCHER_SIZE}px;
            height:${LAUNCHER_SIZE}px;
            padding:0;
            color:#ffcf70;
            background:rgba(19,22,30,.94);
            border:1px solid rgba(255,207,112,.42);
            border-radius:50%;
            box-shadow:0 6px 24px rgba(0,0,0,.35);
            cursor:pointer;
            transition:border-color 120ms ease, color 120ms ease, transform 120ms ease,
                box-shadow 120ms ease;
        }
        .grid-feedback-launcher:hover {
            color:#ffe3a5;
            border-color:rgba(255,207,112,.8);
            transform:translateY(-1px);
            box-shadow:0 8px 28px rgba(0,0,0,.42), 0 0 18px rgba(255,183,77,.1);
        }
        .grid-feedback-launcher:focus-visible {
            outline:2px solid #ffcf70;
            outline-offset:3px;
        }
        .grid-feedback-launcher svg { width:23px;height:23px;pointer-events:none; }
    `;
    document.head.appendChild(style);
    ctx.use(() => {
        if (style.isConnected) style.remove();
    });
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this._launcherDrag = null;
        this._launcherDragListeners = null;
        this._suppressLauncherClick = false;
        this._surfaceDisposers = [];
        this._surfacesActive = false;
        this.api.open = this.api.open.bind(this);

        installStyles(ctx);
        ctx.use(() => this._deactivateSurfaces());
        this._activateSurfaces();
    },

    onDisable() {
        this._deactivateSurfaces();
    },

    onEnable() {
        this._activateSurfaces();
    },

    onUnload() {
        this._deactivateSurfaces();
        this._launcherDrag = null;
        this.ctx = null;
        this.grid = null;
    },

    _activateSurfaces() {
        if (this._surfacesActive) return;
        const ui = this.grid?.modules?.get('core.ui')?.api;
        if (!ui) throw new Error('core.feedback requires core.ui');

        const disposers = [];
        this._surfaceDisposers = disposers;
        const track = (disposer) => {
            if (typeof disposer === 'function') disposers.push(disposer);
            return disposer;
        };

        track(ui.registerWidgetKind(
            FEEDBACK_WIDGET_KIND,
            () => this._buildWidgetOptions(),
            {
                owner: this.grid.moduleId,
                label: 'Feedback button',
                description: 'Browse GitHub Issues, report a bug or suggest an improvement.',
                defaultPlacement: 'bottom-right',
                defaultVisible: true,
                configurable: true
            }
        ));
        ui.createWidget({
            id: FEEDBACK_WIDGET_ID,
            kind: FEEDBACK_WIDGET_KIND,
            params: {}
        });

        track(ui.registerHelpPage?.({
            id: `${this.grid.moduleId}:manual`,
            icon: 'grid:bug',
            title: 'Open GitHub Issues',
            blurb: 'Find an existing issue or open a new one.',
            section: 'System',
            order: 910,
            keywords: ['feedback', 'bug', 'issue', 'github', 'public'],
            html: `
                <p>The bug button opens Grid’s issue list on GitHub. Search for similar reports
                before you open a new issue. Sign in to GitHub to post.
                Treat reports as public. Leave out passwords, personal information and
                private space data. Grid sends no report automatically.</p>
                <p>The button can be moved like the chat and microphone
                controls, hidden from its context menu, and restored under
                <strong>Cyberdeck → Settings → UI → Buttons</strong>.</p>
            `
        }, { owner: this.grid.moduleId }));

        this._surfacesActive = true;
    },

    _deactivateSurfaces() {
        if (!this._surfacesActive && !this._surfaceDisposers?.length) return;
        this._surfacesActive = false;
        this._detachLauncherDragListeners();
        this._launcherDrag = null;
        for (const dispose of [...(this._surfaceDisposers || [])].reverse()) {
            try {
                dispose();
            } catch (error) {
                console.warn('[Feedback] Could not remove a feedback surface:', error);
            }
        }
        this._surfaceDisposers = [];
    },

    _buildWidgetOptions() {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'grid-feedback-launcher';
        button.title = 'Open GitHub Issues';
        button.setAttribute('aria-label', 'Open GitHub Issues');
        button.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
                aria-hidden="true">
                <path d="M9 9.5h6M8.3 5.8 6.7 4.2M15.7 5.8l1.6-1.6M7 13H4M20 13h-3"/>
                <path d="M8 9.5v7a4 4 0 0 0 8 0v-7a4 4 0 0 0-8 0Z"/>
                <path d="M8 17H5.5M18.5 17H16M12 9.5V21"/>
            </svg>
        `;
        button.addEventListener('mousedown', (event) => this._beginLauncherDrag(event));
        button.addEventListener('click', (event) => {
            if (this._suppressLauncherClick) {
                this._suppressLauncherClick = false;
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            void this.open();
        });

        return {
            chrome: 'bare',
            content: button,
            width: LAUNCHER_SIZE,
            className: 'grid-feedback-widget',
            ariaLabel: 'Open GitHub Issues',
            cornerSnapping: {
                size: LAUNCHER_SIZE,
                gap: LAUNCHER_GAP,
                edge: LAUNCHER_EDGE,
                snapDistance: LAUNCHER_SNAP_DISTANCE
            },
            // The top of the bottom-right column: chat, push-to-talk, the
            // Inventory launcher and Flatland hold the slots below it.
            cornerSlot: {
                corner: 'bottom-right',
                axis: 'vertical',
                index: 4
            },
            contextMenuItems: (widget) => [{
                label: 'Hide feedback button',
                icon: 'grid:close',
                action: () => widget.hide()
            }],
            onDestroy: () => {
                this._detachLauncherDragListeners();
                this._launcherDrag = null;
            }
        };
    },

    open() {
        if (!this._surfacesActive) return null;
        const ui = this.grid?.modules?.get('core.ui')?.api;
        // A web iframe cannot reliably host GitHub. Keep the tab open
        // synchronous with the user gesture and isolate the opener.
        if (typeof globalThis.window?.open === 'function' && !globalThis.gridDesktop) {
            globalThis.window.open(FEEDBACK_URL, '_blank', 'noopener,noreferrer');
            return null;
        }
        const browser = this.grid?.modules?.get('core.browser')?.api;
        if (typeof browser?.open !== 'function') {
            ui?.showNotification?.('Enable the Web Browser to open GitHub Issues', 5000);
            return null;
        }
        return browser.open(FEEDBACK_URL, { mode: 'panel' }).catch((error) => {
            ui?.showNotification?.(
                `Could not open GitHub Issues: ${error?.message || error}`,
                5000
            );
            return null;
        });
    },

    _beginLauncherDrag(event) {
        const widgetManager = this.grid?.modules?.get('core.ui')?.widgetManager;
        const widget = widgetManager?.get?.(FEEDBACK_WIDGET_ID);
        if (event.button !== 0 || !widget || widget.movementLocked) return;
        event.preventDefault();
        event.stopPropagation();
        this._detachLauncherDragListeners();
        this._launcherDrag = {
            widget,
            widgetManager,
            startX: event.clientX,
            startY: event.clientY,
            moved: false,
            offsetX: 0,
            offsetY: 0
        };
        const move = (moveEvent) => this._moveLauncherDrag(moveEvent);
        const up = () => this._finishLauncherDrag();
        const blur = () => this._finishLauncherDrag();
        globalThis.window?.addEventListener?.('mousemove', move);
        globalThis.window?.addEventListener?.('mouseup', up);
        globalThis.window?.addEventListener?.('blur', blur);
        this._launcherDragListeners = { move, up, blur };
    },

    _moveLauncherDrag(event) {
        const drag = this._launcherDrag;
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
        const layerRect = drag.widgetManager.layer?.getBoundingClientRect?.()
            || { left: 0, top: 0 };
        drag.widgetManager.setPosition(
            FEEDBACK_WIDGET_ID,
            event.clientX - layerRect.left - drag.offsetX,
            event.clientY - layerRect.top - drag.offsetY,
            { persist: false, notify: false }
        );
    },

    _finishLauncherDrag() {
        const drag = this._launcherDrag;
        this._launcherDrag = null;
        this._detachLauncherDragListeners();
        if (!drag) return;
        drag.widget.el.classList.remove('grid-widget--dragging');
        if (!drag.moved) return;
        this._suppressLauncherClick = true;
        this.ctx?.setTimeout?.(() => {
            this._suppressLauncherClick = false;
        }, 0);
        if (!drag.widgetManager.snapToCorner(
            FEEDBACK_WIDGET_ID,
            { distance: LAUNCHER_SNAP_DISTANCE, grouping: true }
        )) {
            drag.widgetManager.setPosition(
                FEEDBACK_WIDGET_ID,
                drag.widget.x,
                drag.widget.y
            );
        }
    },

    _detachLauncherDragListeners() {
        const listeners = this._launcherDragListeners;
        if (!listeners) return;
        globalThis.window?.removeEventListener?.('mousemove', listeners.move);
        globalThis.window?.removeEventListener?.('mouseup', listeners.up);
        globalThis.window?.removeEventListener?.('blur', listeners.blur);
        this._launcherDragListeners = null;
    },

    api: {
        open() {
            return this.open();
        }
    }
};
