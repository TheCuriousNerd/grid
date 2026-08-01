import { FeedbackManager } from './FeedbackManager.js';
import { createFeedbackPanel } from './FeedbackPanel.js';

export const FEEDBACK_WINDOW_KIND = 'core.feedback:form';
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

        .grid-feedback {
            display:flex;
            flex-direction:column;
            gap:12px;
            color:#e7eaf0;
        }
        .grid-feedback__intro {
            margin:0;
            color:#c6cad4;
            line-height:1.5;
        }
        .grid-feedback__notice {
            display:flex;
            align-items:center;
            justify-content:space-between;
            gap:10px;
            min-height:20px;
            padding:9px 11px;
            border:1px solid rgba(255,255,255,.12);
            border-radius:7px;
            background:rgba(255,255,255,.04);
            color:#cbd5e1;
        }
        .grid-feedback__notice[data-tone="success"] {
            color:#b8f7d4;
            border-color:rgba(94,230,168,.34);
            background:rgba(94,230,168,.07);
        }
        .grid-feedback__notice[data-tone="warning"] {
            color:#ffdda1;
            border-color:rgba(255,189,102,.35);
            background:rgba(255,189,102,.07);
        }
        .grid-feedback__notice[data-tone="danger"] {
            color:#ffb1b1;
            border-color:rgba(255,102,102,.38);
            background:rgba(255,102,102,.08);
        }
        .grid-feedback__notice-action {
            flex:0 0 auto;
            padding:4px 8px;
            color:inherit;
            background:transparent;
            border:1px solid currentColor;
            border-radius:5px;
            cursor:pointer;
        }
        .grid-feedback__form { display:flex;flex-direction:column;gap:12px; }
        .grid-feedback__field { display:flex;flex-direction:column;gap:6px; }
        .grid-feedback__field[hidden] { display:none; }
        .grid-feedback__label { color:#f3f4f6;font-weight:650; }
        .grid-feedback__hint { color:#8f96a6;font-size:12px; }
        .grid-feedback input[type="text"],
        .grid-feedback select,
        .grid-feedback textarea {
            width:100%;
            box-sizing:border-box;
            padding:9px 10px;
            color:#f5f7fb;
            background:#11141c;
            border:1px solid #3b4150;
            border-radius:6px;
            font:inherit;
        }
        .grid-feedback textarea {
            min-height:64px;
            resize:vertical;
            line-height:1.45;
        }
        .grid-feedback input:focus,
        .grid-feedback select:focus,
        .grid-feedback textarea:focus {
            outline:2px solid rgba(103,175,255,.52);
            outline-offset:1px;
            border-color:#67afff;
        }
        .grid-feedback__system {
            display:flex;
            align-items:flex-start;
            gap:9px;
            padding:10px;
            border:1px solid rgba(255,255,255,.1);
            border-radius:7px;
            background:rgba(255,255,255,.025);
            cursor:pointer;
        }
        .grid-feedback__system input { margin-top:2px; }
        .grid-feedback__system small { color:#9aa1af;line-height:1.45; }
        .grid-feedback__privacy { margin:0;color:#8f96a6;font-size:12px;line-height:1.45; }
        .grid-feedback__actions {
            display:flex;
            justify-content:flex-end;
            gap:8px;
            padding-top:2px;
        }
        .grid-feedback__button {
            padding:8px 12px;
            color:#e5e7eb;
            background:#252a35;
            border:1px solid #444b5a;
            border-radius:6px;
            font:inherit;
            cursor:pointer;
        }
        .grid-feedback__button:hover:not(:disabled) { background:#303645; }
        .grid-feedback__button--primary {
            color:#17130b;
            background:#ffcf70;
            border-color:#ffdc96;
            font-weight:700;
        }
        .grid-feedback__button--primary:hover:not(:disabled) { background:#ffda91; }
        .grid-feedback__button:disabled { opacity:.48;cursor:not-allowed; }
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
        this.manager = new FeedbackManager(grid, ctx);
        this._activeWindow = null;
        this._activePanel = null;
        this._launcherDrag = null;
        this._launcherDragListeners = null;
        this._suppressLauncherClick = false;
        this._surfaceDisposers = [];
        this._surfacesActive = false;
        this._disabledState = null;
        this._pendingDraft = ctx.previousState?.draft || null;
        this.api.open = this.api.open.bind(this);

        installStyles(ctx);
        ctx.use(() => this._deactivateSurfaces());
        this._activateSurfaces();

        if (ctx.previousState?.windowOpen === true) {
            this.open();
        }
    },

    onDisable() {
        this._disabledState = this._captureState();
        this._deactivateSurfaces();
    },

    onEnable() {
        const state = this._disabledState;
        this._disabledState = null;
        this._pendingDraft = state?.draft || null;
        this._activateSurfaces();
        if (state?.windowOpen === true) this.open();
    },

    onUnload(_grid, { reloading } = {}) {
        const state = reloading ? this._captureState() : null;
        this._deactivateSurfaces();
        this._launcherDrag = null;
        this._activeWindow = null;
        this._activePanel = null;
        this._disabledState = null;
        this._pendingDraft = null;
        this.manager = null;
        this.ctx = null;
        this.grid = null;
        if (state) return state;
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

        track(ui.registerWindowKind(
            FEEDBACK_WINDOW_KIND,
            () => this._buildWindowOptions()
        ));
        track(ui.registerWidgetKind(
            FEEDBACK_WIDGET_KIND,
            () => this._buildWidgetOptions(),
            {
                owner: this.grid.moduleId,
                label: 'Feedback button',
                description: 'Round launcher for sending alpha feedback and bug reports.',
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
            title: 'Send feedback',
            blurb: 'Report a bug or idea directly from Grid during the alpha.',
            section: 'System',
            order: 910,
            keywords: ['feedback', 'bug', 'issue', 'github', 'alpha'],
            html: `
                <p>Use the round bug button to report a problem, suggest an
                idea, or send general alpha feedback. The form shows exactly
                what it will include. Optional system information contains
                only Grid/runtime details — never your profile identity,
                worlds, messages, or files.</p>
                <p>The button can be moved like the chat and microphone
                controls, hidden from its context menu, and restored under
                <strong>Cyberdeck → Settings → Widgets</strong>. GitHub may
                show the repository as unavailable while it remains private
                unless your account has access.</p>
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
        this._activeWindow = null;
        this._activePanel = null;
    },

    _captureState() {
        if (this._disabledState && !this._surfacesActive) {
            return {
                windowOpen: this._disabledState.windowOpen === true,
                draft: this._disabledState.draft || null
            };
        }
        const windowOpen = this._activeWindow?.el?.isConnected === true;
        return {
            windowOpen,
            draft: windowOpen
                ? (this._activePanel?.captureState?.() || null)
                : (this._pendingDraft || null)
        };
    },

    _buildWindowOptions(initialState = null) {
        const manager = this.manager;
        const content = createFeedbackPanel(manager, initialState);
        this._activePanel = content;
        return {
            title: 'Send feedback',
            content,
            width: 520,
            height: 640,
            minWidth: 400,
            minHeight: 420,
            resizable: true,
            placeable: false,
            onDispose: () => {
                content.dispose?.();
                if (this._activePanel === content) this._activePanel = null;
                this._activeWindow = null;
            }
        };
    },

    _buildWidgetOptions() {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'grid-feedback-launcher';
        button.title = 'Send feedback';
        button.setAttribute('aria-label', 'Send feedback');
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
            this.open();
        });

        return {
            chrome: 'bare',
            content: button,
            width: LAUNCHER_SIZE,
            className: 'grid-feedback-widget',
            ariaLabel: 'Send feedback',
            cornerSnapping: {
                size: LAUNCHER_SIZE,
                gap: LAUNCHER_GAP,
                edge: LAUNCHER_EDGE,
                snapDistance: LAUNCHER_SNAP_DISTANCE
            },
            cornerSlot: {
                corner: 'bottom-right',
                axis: 'vertical',
                index: 2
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
        if (this._activeWindow?.el?.isConnected) {
            this._activeWindow.activate();
            return this._activeWindow;
        }
        const ui = this.grid?.modules?.get('core.ui')?.api;
        if (!ui) return null;
        const draft = this._pendingDraft;
        const options = this._buildWindowOptions(draft);
        this._activeWindow = ui.createWindow({
            kind: FEEDBACK_WINDOW_KIND,
            params: {},
            ...options
        });
        if (this._activeWindow) this._pendingDraft = null;
        return this._activeWindow;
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
            { distance: LAUNCHER_SNAP_DISTANCE }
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
