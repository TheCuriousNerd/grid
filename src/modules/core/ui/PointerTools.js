// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { updateInkButton } from './InkPicker.js';
import { canvasTextData, openCanvasText } from './CanvasText.js';
import { nextStrokeOrder } from '../../../core/FlatlandDrawingOrder.js';
import { INK_DEPTH } from '../../../core/surfaceDepth.js';
import { splitSerializedColor } from '../../../core/color.js';
import * as THREE from 'three';
import { pointerLayout, DEFAULT_TOOLBAR_WIDTH } from './PointerLayout.js';
import { buildPalette, CANVAS_TOOLS, SPATIAL_TOOLS, choices, inkModes, transformModes, populate, PointerRegistry } from './PointerPalette.js';
import { cutStroke } from './StrokeErase.js';
import { buildDrawingTools, openBrushSettings, refreshDrawingTools } from './DrawingToolsPanel.js';
import { createStrokeGeometry, MAX_STROKE_POINTS } from '../entities/default/StrokeEntity.js';

const PREFERENCES_KEY = 'pointerTools:v1';
const TOOL_WINDOW_KIND = 'pointer-tools';
const BUTTONS = [0, 2];
// Just above the grid floor so flat ink does not depth-fight it.
const FLOOR_DRAW_HEIGHT = 0.01;
// A perspective ray near the horizon meets the floor arbitrarily far away.
const FLOOR_DRAW_REACH = 250;
// A finger has no pointer stream this tool may own (the touch layer claims the
// touch and cancels its compatibility events), so it drives a stroke directly
// under an id no real pointer event can carry.
const TOUCH_POINTER_ID = 'touch';
export const DRAWING_TOOLS_KIND = 'core.ui:drawing-tools';
export const POINTER_TOOL_PANELS = Object.freeze([
    { key: 'left', label: 'Left mouse tools', kind: 'core.ui:pointer-tools:left', placement: 'top-left' },
    { key: 'right', label: 'Right mouse tools', kind: 'core.ui:pointer-tools:right', placement: 'top-right' }
]);

export function normalizePointerTools(value = {}) {
    const bounded = (n, fallback, min, max) => typeof n === 'number' && Number.isFinite(n)
        ? Math.min(max, Math.max(min, n)) : fallback;
    const assignment = key => key === 'draw' || transformModes.includes(key) ? key : 'default';
    const left = assignment(value.left);
    const right = assignment(value.right);
    const leftMode = value.otherMode && value.editing === 'right' ? value.otherMode : value.drawingTool;
    const lastShape = ['rectangle','ellipse'].includes(leftMode) ? leftMode : value.lastShape;
    return {
        left, right,
        drawingTool: inkModes.includes(value.drawingTool) ? value.drawingTool : 'brush',
        ...(lastShape === 'ellipse' ? {lastShape:'ellipse'} : {}),
        opacity: bounded(value.opacity, 1, 0.05, 1),
        ...(value.left === 'draw' && value.right === 'draw' && inkModes.includes(value.otherMode)
            ? { otherMode:value.otherMode, editing:value.editing === 'right' ? 'right' : 'left' } : {}),
        leftDragCamera: value.leftDragCamera === true,
        rightDragCamera: typeof value.rightDragCamera === 'boolean' ? value.rightDragCamera : right === 'default',
        leftClickSelection: left === 'default' && value.leftClickSelection === true,
        leftDragSelection: typeof value.leftDragSelection === 'boolean' ? value.leftDragSelection : left === 'default' && value.leftDragCamera !== true,
        width: bounded(value.width, 0.04, 0.005, 2),
        thickness: bounded(value.thickness, 0.01, 0, 2),
        eraserMode: value.eraserMode === 'whole' ? 'whole' : 'sections',
        eraserSize: bounded(value.eraserSize, 0.2, 0.01, 2),
        distance: bounded(value.distance, 3, 0.2, 100),
        flatDrawing: value.flatDrawing === true,
        color: /^#[0-9a-f]{6}$/i.test(value.color) ? value.color : '#ffcc00'
    };
}

// Only the button mappings and tool choices travel with the camera view.
function splitPreferences({ color, opacity, width, thickness, eraserSize, eraserMode, distance, flatDrawing, ...buttons }) {
    return { buttons, ink: { color, opacity, width, thickness, eraserSize, eraserMode, distance, flatDrawing } };
}

/** Owned by WorldInteractions: assignments intercept its existing scene route,
 * never compete with selection/menu gestures. Only the live preview is local;
 * release creates one normal undoable object through the active-world API. */
export class PointerTools {
    constructor(grid, windowManager, interactions) {
        this.grid = grid;
        this.windowManager = windowManager;
        this.interactions = interactions;
        this.preferences = normalizePointerTools();
        this.view = 'spatial';
        this.buttons = { spatial: {}, flatland: {} };
        this.session = null;
        this.pending = new Set();
        this.disposers = [];
        this.destroyed = false;
        this.registry = new PointerRegistry();
        this.layout = pointerLayout();
    }

    init(previousRegistry) {
        if (previousRegistry) this.registry = previousRegistry;
        this.layout = pointerLayout(this.grid.storage?.get?.('pointerLayout:v1', {}));
        this.registry.changed = () => this.refreshRegistry();
        this.registry.flatlandAssigned ??= {};
        const saved = this.grid.storage?.get?.(PREFERENCES_KEY, {}) || {};
        const { buttons, ink } = splitPreferences(normalizePointerTools(saved));
        // Legacy profiles used one set of buttons in both views.
        this.buttons = { spatial:buttons, flatland:splitPreferences(normalizePointerTools(saved.flatland ?? saved)).buttons };
        this.view = this.isFlatland() ? 'flatland' : 'spatial';
        this.preferences = { ...ink, ...this.buttons[this.view] };
        this.disposers.push(this.windowManager.registerKind(TOOL_WINDOW_KIND, () => this.buildWindow()));
        const widgets = this.grid.modules.get('core.ui')?.widgetManager;
        for (const panel of POINTER_TOOL_PANELS) {
            if (!widgets) break;
            this.disposers.push(widgets.registerKind(panel.kind, () => ({
                ...this.buildWindow(panel.key), title: panel.label
            }), {
                owner: 'core.ui', label: panel.label,
                description: 'Mouse tool assignment. Brush controls live in Drawing Tools. Hiding this panel keeps its assignment active.',
                defaultPlacement: panel.placement, defaultVisible: false, configurable: true
            }));
            // Rebuild a restored descriptor while retaining its saved layout.
            widgets.remove(panel.kind);
            widgets.create({ id: panel.kind, kind: panel.kind, params: {} });
        }
        this.disposers.push(this.windowManager.registerKind(DRAWING_TOOLS_KIND, () => buildDrawingTools(this)));
        for (const kind of [CANVAS_TOOLS, SPATIAL_TOOLS]) {
            if (!widgets) break;
            const flatland = kind === CANVAS_TOOLS;
            const label = flatland ? 'Flatland toolbar' : 'Pointer toolbar';
            this.disposers.push(widgets.registerKind(kind, () => ({
                content:buildPalette(this, 'left', true).content, chrome:'bare', width:this.layout.width,
                // The dock is a three-column grid. Limit the two-row palette
                // to the available viewport, not one third of its width.
                maxWidth:'calc(100vw - 2 * var(--widget-edge) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px))',
                ariaLabel:label,
                contextMenuItems: widget => [{
                    label:flatland ? 'Hide Flatland toolbar' : 'Hide pointer toolbar', icon:'grid:visibilityOff', action:() => widget.hide()
                }]
            }), { owner:'core.ui', label, defaultPlacement:'top-center',
                defaultVisible:flatland, configurable:true, description:flatland
                    ? 'Quick access to tools in Flatland.' : 'Quick access to tools in regular camera mode.' }));
            widgets.remove(kind);
            widgets.create({ id:kind, kind, params:{} });
            widgets.setTemporarilyVisible?.(kind, flatland === this.isFlatland());
        }
        const listen = (target, event, handler, capture = false) => {
            target.addEventListener(event, handler, capture);
            this.disposers.push(() => target.removeEventListener(event, handler, capture));
        };
        listen(window, 'pointermove', (event) => this.move(event));
        listen(window, 'pointerup', (event) => this.release(event), true);
        // Mouse release is a fallback when pointer capture transitions or another
        // listener prevent the pointer release route. The matching session is
        // consumed exactly once; ordinary mouseup after pointerup is a no-op.
        listen(window, 'mouseup', (event) => {
            if (event.isTrusted === false || event.sourceCapabilities?.firesTouchEvents === true) return;
            const session = this.session;
            if (session) this.release({ pointerId:session.pointerId, button:event.button,
                clientX:event.clientX, clientY:event.clientY });
        }, true);
        listen(window, 'pointercancel', (event) => { if (this.session?.pointerId === event.pointerId) this.cancel(); });
        listen(window, 'lostpointercapture', (event) => {
            if (this.session?.pointerId === event.pointerId && event.buttons !== 0) this.cancel();
        });
        listen(document, 'pointerlockchange', () => this.cancel());
        listen(window, 'blur', () => this.cancel());
        listen(window, 'keydown', (event) => {
            if (event.key !== 'Escape' || (!this.session && !this.pending.size)) return;
            this.cancel();
            event.preventDefault();
            event.stopImmediatePropagation();
        }, true);
        const refreshView = () => {
            if (this.interactions.freeTransform) this.interactions._endFreeTransform({cancelActive:true});
            for (const root of document.querySelectorAll('[data-canvas-tools]')) this.refreshPanel(root);
        };
        this.grid.modules.on('camera:flatland-model-view-changed',refreshView);
        this.disposers.push(()=>this.grid.modules.off?.('camera:flatland-model-view-changed',refreshView));
        for (const event of ['camera:view-mode-changed', 'camera:mode-changed', 'space:loaded',
            'space:leave', 'layer:changed', 'context:changed', 'camera:active-changed', 'webxr:session-started']) {
            const handler = () => {
                this.cancel();
                if (event === 'camera:view-mode-changed') this.refreshRegistry();
                else this.refreshDrawing();
            };
            this.grid.modules.on(event, handler);
            this.disposers.push(() => this.grid.modules.off?.(event, handler));
        }
        const beforeUnload = ({ id } = {}) => {
            if (['core.scene', 'core.entities', 'core.ui', 'core.input', 'core.spaces', 'core.webxr'].includes(id)) this.cancel();
        };
        for (const name of ['module:loaded','module:enabled','module:disabled','module:before-unload','module:unloaded']) {
            const sync = ({ id } = {}) => {
                const owned = [...this.registry.entries.values()].filter(entry => entry.owner === id);
                if (name === 'module:before-unload' || name === 'module:unloaded') {
                    for (const entry of owned) this.registry.entries.delete(entry.id);
                }
                if (owned.length || id === 'core.scene') this.refreshRegistry();
            };
            this.grid.modules.on(name, sync);
            this.disposers.push(() => this.grid.modules.off?.(name, sync));
        }
        this.grid.modules.on('module:before-unload', beforeUnload);
        this.grid.modules.on('module:disabled', beforeUnload);
        this.disposers.push(() => this.grid.modules.off?.('module:before-unload', beforeUnload));
        this.disposers.push(() => this.grid.modules.off?.('module:disabled', beforeUnload));
    }

    isAssigned(button) {
        if (typeof this.grid.modules?.getState === 'function' && this.grid.modules.getState('core.ui') !== 'active') return false;
        if (this.destroyed || !BUTTONS.includes(button)) return false;
        const key = button === 0 ? 'left' : 'right';
        return !!this.external(key) || (!this.isDragSelectionEnabled(button) && this.preferences[key] !== 'default');
    }

    setPreferences(patch) {
        this.cancel(false);
        this.interactions._endBoxSelect?.();
        this.grid.modules.get('core.scene')?._cancelLeftCameraDrag?.();
        patch = { ...patch };
        for (const key of ['left','right']) {
            if (Object.keys(patch).some(name => name.startsWith(key))) delete this.assigned[key];
        }
        if ('drawingTool' in patch && !('otherMode' in patch)) patch.otherMode = undefined;
        if (patch.leftClickSelection === true) {
            patch.left = 'default';
        } else if (patch.left === 'draw') {
            patch.leftClickSelection = false;
        }
        if (patch.leftDragSelection === true) {
            patch.leftDragCamera = false;
            patch.left = 'default';
        } else if (patch.leftDragCamera === true || patch.left === 'draw') {
            patch.leftDragSelection = false;
        }
        if (this.preferences.otherMode && patch[this.preferences.editing] && patch[this.preferences.editing] !== 'draw') {
            patch.drawingTool = this.preferences.otherMode;
        }
        this.preferences = normalizePointerTools({ ...this.preferences, ...patch });
        const { buttons, ink } = splitPreferences(this.preferences);
        this.buttons[this.view] = buttons;
        this.grid.storage?.set?.(PREFERENCES_KEY, { ...ink, ...this.buttons.spatial, flatland:this.buttons.flatland });
        for (const root of document.querySelectorAll('[data-pointer-tools]')) this.refreshPanel(root);
        this.refreshDrawing();
    }

    open() {
        const existing = [...this.windowManager.windows.values()].find((win) => win.kind === TOOL_WINDOW_KIND);
        if (existing) {
            if (existing.minimized) existing.restore?.();
            existing.activate?.();
            return existing;
        }
        return this.openBeside(TOOL_WINDOW_KIND, this.buildWindow(), DRAWING_TOOLS_KIND);
    }

    selectTool(key, tool) {
        // Deliberate tool selection restores that side’s camera default,
        // including reselection. Rendering/restoration preserves manual overrides.
        this.setPreferences({ [key]: tool, [`${key}DragCamera`]: key === 'right' && tool !== 'draw',
            ...(key === 'left' ? { leftClickSelection:false, leftDragSelection:tool !== 'draw' } : {}) });
        if (tool === 'draw') this.openDrawingTools();
    }

    isLeftDragCameraEnabled() {
        return !this.external('left') && this.preferences.leftDragCamera && !this.preferences.leftDragSelection;
    }

    isRightDragCameraEnabled() {
        return !this.external('right') && this.preferences.rightDragCamera;
    }

    isClickSelectionEnabled(button) {
        return button === 0 && !this.external('left') && this.preferences.leftClickSelection;
    }

    isDragSelectionEnabled(button) {
        return button === 0 && !this.external('left') && this.preferences.leftDragSelection;
    }

    isFlatland() {
        return this.grid.modules.get('core.scene')?.api?.getViewMode?.() === 'flatland';
    }

    openDrawingTools() {
        const existing = [...this.windowManager.windows.values()].find(win => win.kind === DRAWING_TOOLS_KIND);
        if (existing) {
            if (existing.minimized) existing.restore?.();
            existing.activate?.();
            return;
        }
        this.openBeside(DRAWING_TOOLS_KIND, buildDrawingTools(this), TOOL_WINDOW_KIND);
    }

    openBeside(kind, options, otherKind) {
        const other = [...this.windowManager.windows.values()].find(win => win.kind === otherKind && !win.minimized && !win.cssObj);
        const rect = other?.el?.getBoundingClientRect();
        if (rect) {
            options.y = rect.top;
            if (rect.right + options.width + 24 <= window.innerWidth) options.x = rect.right + 12;
            else if (rect.left >= options.width + 24) options.x = rect.left - options.width - 12;
            else {
                options.x = rect.left;
                const height = kind === TOOL_WINDOW_KIND ? 230 : 360;
                options.y = rect.top >= height + 24 ? rect.top - height - 12 : rect.bottom + 12;
            }
        }
        return this.windowManager.create({ kind, params:{}, ...options });
    }

    buildWindow(buttonKey = null) {
        return buildPalette(this, buttonKey);
    }

    available(entry) {
        return !!entry && (!this.grid.modules.getState || this.grid.modules.getState(entry.owner) === 'active');
    }

    get assigned() {
        return this.view === 'flatland' ? this.registry.flatlandAssigned : this.registry.assigned;
    }

    external(key) {
        const entry = this.registry.entries.get(this.assigned[key]);
        return this.available(entry) && !entry.onActivate ? entry : null;
    }

    openBrushSettings(anchor) {
        openBrushSettings(this, anchor);
    }

    refreshDrawing() {
        this.brushPopup?.refresh();
        for (const root of document.querySelectorAll('[data-drawing-tools]')) {
            refreshDrawingTools(root, this.preferences, this.isFlatland(), this);
        }
    }

    refreshRegistry() {
        this.brushPopup?.close();
        const view = this.isFlatland() ? 'flatland' : 'spatial';
        if (view !== this.view) {
            this.view = view;
            this.preferences = { ...splitPreferences(this.preferences).ink, ...this.buttons[view] };
        }
        for (const assigned of [this.registry.assigned, this.registry.flatlandAssigned]) {
            for (const key of ['left','right']) {
                if (!this.available(this.registry.entries.get(assigned[key]))) delete assigned[key];
            }
        }
        const entry = this.session?.entry;
        if (entry && (this.registry.entries.get(entry.id) !== entry || !this.available(entry))) this.cancel();
        const widgets = this.grid.modules.get('core.ui')?.widgetManager;
        widgets?.setTemporarilyVisible?.(CANVAS_TOOLS, view === 'flatland');
        widgets?.setTemporarilyVisible?.(SPATIAL_TOOLS, view === 'spatial');
        for (const root of document.querySelectorAll('[data-pointer-tools]')) {
            populate(root, this);
            this.refreshPanel(root);
        }
        this.refreshDrawing();
    }

    saveLayout() {
        this.grid.storage?.set?.('pointerLayout:v1', this.layout);
        this.refreshRegistry();
    }

    resizeToolbar(width, persist = true) {
        const widgets = this.grid.modules.get('core.ui')?.widgetManager;
        for (const kind of [CANVAS_TOOLS, SPATIAL_TOOLS]) {
            const widget = widgets?.get(kind);
            if (!widget?.el) continue;
            widget.el.style.width = width + 'px';
            if (!widget.el.hidden && widget.el.dataset.placement === 'free') {
                widget.setPosition(widget.x, widget.y);
            }
        }
        this.layout.width = width;
        if (persist) this.grid.storage?.set?.('pointerLayout:v1', this.layout);
    }

    resetLayout(key) {
        if (key) delete this.layout.order[key];
        else {
            this.layout.order = {};
            this.layout.active = 'drawing';
            this.resizeToolbar(DEFAULT_TOOLBAR_WIDTH, false);
        }
        this.saveLayout();
    }

    reset(key) {
        this.resetLayout(key);
        if (this.interactions.freeTransform?.pointerTool) this.interactions._endFreeTransform();
        const defaults = normalizePointerTools();
        const keys = ['left','right','leftClickSelection','leftDragSelection','leftDragCamera','rightDragCamera'];
        this.setPreferences(Object.fromEntries(keys.filter(k => !key || k.startsWith(key)).map(k => [k, defaults[k]])));
    }

    editingKey() {
        const keys = this.preferences.editing === 'right' ? ['right','left'] : ['left','right'];
        return keys.find(key => !this.external(key) && this.preferences[key] === 'draw' && !this.preferences[key+'DragCamera']);
    }

    // Older profiles have one shared mode. Once both buttons are assigned,
    // drawingTool follows the last edited button and otherMode keeps its peer.
    mode(key) {
        const p = this.preferences;
        return p.otherMode && p.editing !== key ? p.otherMode : p.drawingTool;
    }

    choose(key, id, canvas = false) {
        if (this.interactions.freeTransform?.pointerTool) this.interactions._endFreeTransform();
        if (id === 'default') return this.selectTool(key, id);
        if (transformModes.includes(id)) {
            this.setPreferences({ [key]:id, [key+'DragCamera']:false,
                ...(key === 'left' ? { leftClickSelection:false, leftDragSelection:false } : {}) });
            return;
        }
        if (id === 'pan') {
            this.setPreferences({ [key]:'default', [key+'DragCamera']:true,
                ...(key === 'left' ? { leftClickSelection:false, leftDragSelection:false } : {}) });
            return;
        }
        const mode = id === 'draw' ? 'brush' : id;
        if (inkModes.includes(mode)) {
            const other = key === 'left' ? 'right' : 'left';
            const otherMode = this.preferences[other] === 'draw' ? this.mode(other) : undefined;
            this.setPreferences({ [key]:'draw', [key+'DragCamera']:false, drawingTool:mode, editing:key, otherMode });
            if (!canvas) this.openDrawingTools();
            return;
        }
        const entry = this.registry.entries.get(id);
        if (!this.available(entry) || entry.onActivate) return;
        this.cancel(false);
        this.interactions._endBoxSelect?.();
        this.grid.modules.get('core.scene')?._cancelLeftCameraDrag?.();
        this.assigned[key] = id;
        for (const root of document.querySelectorAll('[data-pointer-tools]')) this.refreshPanel(root);
        this.refreshDrawing();
    }

    openSettings(key) {
        const entry = this.external(key);
        if (entry?.openSettings) this.invoke(entry, 'openSettings', { key });
        else this.openDrawingTools();
    }

    refreshPanel(root) {
        const p = this.preferences;
        for (const input of root.querySelectorAll('[data-preference]')) {
            input.checked = !this.external(input.dataset.preference.startsWith('left') ? 'left' : 'right') && p[input.dataset.preference];
        }
        const canvas = root.dataset.canvasTools === 'true';
        for (const button of root.querySelectorAll('[data-group]')) button.refreshChoice?.();
        root.querySelector('[data-floor-toggle]')?.setAttribute('aria-pressed', String(p.flatDrawing));
        const color = root.querySelector('[data-canvas-color]');
        if (color) updateInkButton(color,p.color);
        const settings = root.querySelector('[data-tool-settings]');

        for (const strip of root.querySelectorAll('[data-tool-strip]')) {
            const key = strip.dataset.toolStrip;
            const entry = this.external(key);
            const camera = p[key+'DragCamera'];
            const mode = this.mode(key);
            const id = entry?.id ?? (camera && key === 'left' ? 'pan' : p[key] === 'draw'
                ? mode === 'brush' ? 'draw' : mode : p[key]);
            const current = choices(this, key, canvas).find(option => option.id === id);
            for (const button of strip.querySelectorAll('[data-tool-button]')) {
                button.setAttribute('aria-pressed', String(button.dataset.tool === id));
            }
            if (settings) {
                settings.title = entry?.openSettings ? entry.label + ' settings' : 'Drawing Tools';
                settings.setAttribute('aria-label', settings.title);
            }
            for (const button of root.querySelectorAll('[data-row-settings]')) {
                if (button.dataset.rowSettings === key) button.hidden = !entry?.openSettings;
            }
            for (const status of root.querySelectorAll('[data-pointer-status]')) {
                if (status.dataset.pointerStatus !== key) continue;
                status.textContent = current.label;
                if (entry) continue;
                if (camera && key === 'right') status.textContent = p.right !== 'default' ? 'Camera · ' + current.label + ' paused' : 'Menu + camera drag';
                else if (key === 'left' && id === 'default') status.textContent =
                    [p.leftClickSelection && 'Click', p.leftDragSelection && 'Drag'].filter(Boolean).join(' + ') || 'Selection off';
            }
        }
    }

    invoke(entry, method, payload) {
        const session = this.session;
        const failure = error => {
            console.error('[Pointer tools]', entry.id, error);
            if (session?.entry === entry && this.session === session) this.cancel();
        };
        try {
            Promise.resolve(entry[method]?.(payload)).catch(failure);
        } catch (error) { failure(error); }
    }

    begin(event) {
        if (event.pointerType && event.pointerType !== 'mouse') return false;
        if (this.session && event.pointerId === this.session.pointerId && event.button !== this.session.button) this.cancel();
        const key = event.button === 0 ? 'left' : 'right';
        const entry = this.external(key);
        const drawingTool = this.mode(key);
        if (!this.isAssigned(event.button) || (!entry && this.preferences[key+'DragCamera'])) return false;
        const wi = this.interactions;
        // Active edit modes own their completion press. Cancelling pointerdown
        // here would suppress the mousedown Rotate/Move need to commit.
        if (wi.moveState || wi.dragState || wi.rotateState || wi.boxState
            || wi.entityPick || wi._gizmoBusy?.()) return false;
        event.preventDefault();
        event.stopPropagation();
        if (this.session || this.destroyed) return true;
        if (typeof this.grid.modules?.getState === 'function'
            && ['core.scene', 'core.entities', 'core.input', 'core.spaces'].some((id) => this.grid.modules.getState(id) !== 'active')) return true;
        const scene = this.grid.modules.get('core.scene');
        const camera = scene?._getInteractionCamera?.() || scene?.camera;
        if (!camera || scene.freeLookActive || scene.cameraDirector?.activeId != null
            || this.grid.modules.get('core.webxr')?.api?.isPresenting?.()) return true;
        this.finishText?.(true);
        const clickTool = this.preferences[key] === 'draw' ? drawingTool : this.preferences[key];
        if (!entry && (transformModes.includes(clickTool) || clickTool === 'fill' || clickTool === 'eyedropper')) {
            const canvas = scene.renderer.domElement;
            this.session = { canvas, pointerId:event.pointerId, button:event.button,
                clickTool, x:event.clientX, y:event.clientY };
            try { canvas.setPointerCapture(event.pointerId); } catch { /* window fallback */ }
            return true;
        }
        if (!entry && drawingTool !== 'erase' && !wi._canLocally('entity:spawn')) return true;
        const flatland = scene.api.getViewMode?.() === 'flatland';
        const floor = flatland || this.preferences.flatDrawing === true;
        const normal = floor
            ? new THREE.Vector3(0, 1, 0) : camera.getWorldDirection(new THREE.Vector3()).negate();
        const origin = floor ? new THREE.Vector3(0, FLOOR_DRAW_HEIGHT, 0)
            : camera.getWorldPosition(new THREE.Vector3()).addScaledVector(normal, -this.preferences.distance);
        const session = {
            // The overhead Flatland ray always meets the floor beneath the
            // cursor; only the 3D view can aim past a usable distance.
            reach: floor && !flatland ? FLOOR_DRAW_REACH : Infinity,
            button: event.button, pointerId: event.pointerId, canvas: scene.renderer.domElement,
            camera, plane: new THREE.Plane().setFromNormalAndCoplanarPoint(normal, origin),
            entry, flatland, x:event.clientX, y:event.clientY,
            orientation:floor ? new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1,0,0), -Math.PI/2)
                : camera.getWorldQuaternion(new THREE.Quaternion()),
            normal, points: [], eraseEdits:new Map(), preferences: { ...this.preferences, drawingTool }, preview: null, scene: scene.scene, dirty: true
        };
        this.session = session;
        document.activeElement?.blur?.();
        if (entry) {
            try { session.canvas.setPointerCapture(event.pointerId); } catch { /* window fallback */ }
            this.invoke(entry, 'onStart', this.toolPoint(session, event));
            return true;
        }
        this.sample(event);
        if (!session.points.length && session.preferences.drawingTool !== 'erase') { this.cancel(); return true; }
        try { session.canvas.setPointerCapture(event.pointerId); } catch { /* Window release remains a fallback. */ }
        this.update();
        return true;
    }

    /** Finger entry points for the touch layer's interact mode. The primary
     * action stands in for the left button; anything else stays a cursor drag. */
    beginTouch(clientX, clientY) {
        return this.begin({ button: 0, pointerId: TOUCH_POINTER_ID, clientX, clientY,
            preventDefault() {}, stopPropagation() {} }) === true;
    }

    moveTouch(clientX, clientY) {
        this.move({ pointerId: TOUCH_POINTER_ID, buttons: 1, clientX, clientY });
    }

    endTouch(clientX, clientY, { cancelled = false } = {}) {
        if (this.session?.pointerId !== TOUCH_POINTER_ID) return;
        if (cancelled) this.cancel();
        else this.release({ pointerId: TOUCH_POINTER_ID, button: 0, clientX, clientY });
    }

    toolPoint(s, event) {
        const { clientX, clientY } = event;
        const rect = s.canvas.getBoundingClientRect();
        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(new THREE.Vector2(
            (clientX - rect.left) / rect.width * 2 - 1,
            -(clientY - rect.top) / rect.height * 2 + 1
        ), s.camera);
        let point = raycaster.ray.intersectPlane(s.plane, new THREE.Vector3());
        if (!point || !point.toArray().every(Number.isFinite) || raycaster.ray.origin.distanceTo(point) > s.reach) point = null;
        return { clientX, clientY, button:s.button, flatland:s.flatland, point };
    }

    sample(event) {
        const s = this.session;
        if (!s || document.elementFromPoint(event.clientX, event.clientY) !== s.canvas) return;
        if (s.preferences.drawingTool === 'erase') { this.sampleErase(event); return; }
        const { point } = this.toolPoint(s, event);
        if (!point) return;
        const mode = s.preferences.drawingTool;
        if (mode !== 'brush' && s.points.length) {
            const start = s.anchor ??= s.points[0];
            const delta = point.clone().sub(start).applyQuaternion(s.orientation.clone().invert());
            const at = (x,y) => new THREE.Vector3(delta.x*x,delta.y*y,0).applyQuaternion(s.orientation).add(start);
            if (mode === 'rectangle') s.points = [start, at(1,0), point, at(0,1), start];
            else if (mode === 'ellipse') {
                s.points = Array.from({ length:65 }, (_, i) => {
                    const angle = i * Math.PI / 32;
                    return at((1-Math.cos(angle))/2, (1+Math.sin(angle))/2);
                });
            } else if (mode === 'line') s.points = [start,point];
            s.dirty = true;
            return;
        }
        if (s.points.length >= MAX_STROKE_POINTS) {
            if (!s.limitNotified) this.grid.modules.get('core.ui')?.api?.showNotification?.('Stroke limit reached. Release and start another stroke to keep drawing.', 3000);
            s.limitNotified = true;
            return;
        }
        const last = s.points.at(-1);
        if (last && last.distanceTo(point) < Math.max(0.002, s.preferences.width * 0.2)) return;
        s.points.push(point);
        s.dirty = true;
    }

    move(event) {
        const s = this.session;
        if (!s || event.pointerId !== s.pointerId) return;
        const mask = s.button === 0 ? 1 : 2;
        if (!(event.buttons & mask)) {
            // A final no-button move/capture transition may precede release.
            // Never sample it as held input, but do not discard a valid press.
            if (event.buttons !== 0) this.cancel();
            return;
        }
        if (s.clickTool) {
            if (Math.hypot(event.clientX - s.x, event.clientY - s.y) > 6) this.cancel();
            return;
        }
        if (s.entry) {
            if (document.elementFromPoint(event.clientX,event.clientY) === s.canvas) this.invoke(s.entry, 'onMove', this.toolPoint(s,event));
            return;
        }
        if (s.preferences.drawingTool === 'erase') {
            // Preserve a bounded path, but do expensive cuts only on a render
            // frame. Coalesced hardware samples otherwise multiply full scans.
            const queue = s.eraseQueue ||= [];
            if (queue.length >= 32) queue.splice(1, 1);
            queue.push({ clientX: event.clientX, clientY: event.clientY });
        } else this.sampleEvent(event);
    }

    flushEraseSamples() {
        const s = this.session;
        const queue = s?.eraseQueue || [];
        s.eraseQueue = [];
        for (const event of queue) this.sample(event);
    }

    sampleEvent(event) {
        if (this.session?.preferences.drawingTool === 'erase') {
            this.flushEraseSamples();
            this.sample(event);
            return;
        }
        const samples = event.getCoalescedEvents?.() || [];
        for (const sample of samples.slice(-(this.session?.preferences.drawingTool === 'erase' ? 32 : MAX_STROKE_POINTS))) this.sample(sample);
        this.sample(event);
    }

    sampleErase(event) {
        const s=this.session, api=this.grid.modules.get('core.entities')?.api;
        if(!s || !api?.getAll)return;
        if(s.eraseCursor?.x===event.clientX && s.eraseCursor?.y===event.clientY)return;
        const rect=s.canvas.getBoundingClientRect();
        const start=s.eraseCursor || {x:event.clientX,y:event.clientY};
        const steps=Math.min(128,Math.max(1,Math.ceil(Math.hypot(event.clientX-start.x,event.clientY-start.y)/6)));
        const entities=Array.from(api.getAll()).filter(entity=>{
            if(!entity.mesh)return false;
            // Raycaster does not honor Object3D.visible. Filtering hits after
            // intersection still traverses hidden models and their triangles.
            for(let object=entity.mesh;object;object=object.parent)if(object.visible===false)return false;
            return true;
        });
        const meshEntities=new Map(entities.map(entity=>[entity.mesh,entity]));
        // Ink never occludes ink. Avoid triangle raycasts on the expensive
        // stroke meshes entirely; only ordinary scene objects can block a cut.
        const meshes=[];
        for(const entity of entities) {
            entity.mesh.updateWorldMatrix?.(true,true);
            if(entity.type!=='core:stroke')entity.mesh.traverseVisible(object=>meshes.push(object));
        }
        const bounds=new Map();
        for(const entity of entities) {
            if(entity.type!=='core:stroke')continue;
            const geometry=entity.mesh.geometry;
            if(!geometry.boundingBox)geometry.computeBoundingBox();
            const scale=new THREE.Vector3().setFromMatrixScale(entity.mesh.matrixWorld);
            const padding=(entity.data.strokeWidth || 0.04)*Math.max(Math.abs(scale.x),Math.abs(scale.y),Math.abs(scale.z))/2;
            bounds.set(entity.id,geometry.boundingBox.clone().applyMatrix4(entity.mesh.matrixWorld)
                .expandByScalar(s.preferences.eraserSize/2+padding));
        }
        const raycaster=new THREE.Raycaster();
        raycaster.layers.mask=s.camera.layers.mask;
        const active=this.interactions._activeEntityIds();
        // Permissions cannot change during this synchronous sweep. Recheck on
        // the next sample and again at commit, rather than once per ray step.
        const allowed=new Map(), canDelete=new Map();
        for(let i=1;i<=steps;i++) {
            const x=start.x+(event.clientX-start.x)*i/steps,y=start.y+(event.clientY-start.y)*i/steps;
            if(document.elementFromPoint(x,y)!==s.canvas)continue;
            raycaster.setFromCamera(new THREE.Vector2((x-rect.left)/rect.width*2-1,-(y-rect.top)/rect.height*2+1),s.camera);
            // Ordinary visible objects occlude the eraser. Drawings do not:
            // the eraser radius should affect every eligible stroke in its path.
            const blocker=raycaster.intersectObjects(meshes,false).find(hit=>{
                let object=hit.object;
                for(let parent=object;parent;parent=parent.parent)if(parent.visible===false)return false;
                while(object && !meshEntities.has(object))object=object.parent;
                return meshEntities.get(object)?.type !== 'core:stroke';
            });
            for(const entity of entities) {
                if(entity.type!=='core:stroke' || !active.has(entity.id) || entity.data.parentDir)continue;
                const existing=s.eraseEdits.get(entity.id);
                if(existing?.after===null || (!existing && s.eraseEdits.size>=128))continue;
                if(!existing && entity.mesh.visible===false)continue;
                if(Math.abs(entity.mesh.matrixWorld.determinant())<1e-12)continue;
                const data=existing?.after || entity.data;
                const normal=new THREE.Vector3(...data.strokeNormal).applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(entity.mesh.matrixWorld));
                const origin=new THREE.Vector3(...data.strokePoints[0]).applyMatrix4(entity.mesh.matrixWorld);
                const point=raycaster.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(normal,origin),new THREE.Vector3());
                if(!point || blocker && raycaster.ray.origin.distanceTo(point)>blocker.distance+s.preferences.eraserSize/2)continue;
                if(!bounds.get(entity.id)?.containsPoint(point))continue;
                const region = data.strokeRegion === true;
                const permission=region || s.preferences.eraserMode==='whole'?'entity:delete':'entity:modify';
                if(!allowed.has(entity.id))allowed.set(entity.id,this.interactions._canLocally(permission,entity.data.owner,entity.data.mutationAccess));
                if(!allowed.get(entity.id))continue;
                // A region has no centerline to cut. Erase it as one face.
                const cut = region ? (raycaster.intersectObject(entity.mesh,false).length ? null : undefined)
                    : cutStroke(data,entity.mesh.matrixWorld,point,s.preferences.eraserSize/2,s.preferences.eraserMode==='whole');
                if(cut===undefined)continue;
                const after=s.preferences.eraserMode==='whole'?null:cut;
                if(!after) {
                    if(!canDelete.has(entity.id))canDelete.set(entity.id,s.preferences.eraserMode==='whole'
                        ? allowed.get(entity.id) : this.interactions._canLocally('entity:delete',entity.data.owner,entity.data.mutationAccess));
                    if(!canDelete.get(entity.id))continue;
                }
                const edit=existing || {entity,id:entity.id,before:JSON.parse(JSON.stringify({strokePoints:entity.data.strokePoints,strokeBreaks:entity.data.strokeBreaks || []})),
                    originalGeometry:entity.mesh.geometry,originalVisible:entity.mesh.visible};
                edit.after=after;
                edit.dirty=true;
                if(!after)entity.mesh.visible=false;
                s.eraseEdits.set(entity.id,edit);
            }
        }
        s.eraseCursor={x:event.clientX,y:event.clientY};
    }

    strokeData(s) {
        const origin = s.points[0];
        return {
            position: { x: origin.x, y: origin.y, z: origin.z },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 },
            name: 'Drawing', annotationKind: 'drawing',
            strokePoints: s.points.map((p) => p.clone().sub(origin).toArray()),
            opacity:s.preferences.opacity,
            strokeNormal: s.normal.toArray(), strokeWidth: s.preferences.width, strokeThickness:s.preferences.thickness, color: s.preferences.color
        };
    }

    update() {
        const s = this.session;
        if (s?.clickTool || s?.entry || s?.preferences.drawingTool === 'text') return;
        if (s?.preferences.drawingTool === 'erase') {
            this.flushEraseSamples();
            // A stroke may be cut many times in one sweep. Upload one final
            // geometry per frame instead of rebuilding at every sample.
            for (const edit of s.eraseEdits.values()) {
                if (!edit.dirty) continue;
                edit.dirty = false;
                if (edit.after) {
                    edit.previewGeometry?.dispose();
                    edit.previewGeometry = createStrokeGeometry(edit.after);
                    edit.entity.mesh.geometry = edit.previewGeometry;
                }
            }
            return;
        }
        if (!s?.dirty || !s.points.length) return;
        s.dirty = false;
        const data = this.strokeData(s);
        const geometry = createStrokeGeometry(data);
        if (!s.preview) {
            s.preview = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
                color: data.color, opacity:data.opacity, transparent:data.opacity < 1, side: THREE.DoubleSide, ...INK_DEPTH
            }));
            if (s.flatland) {
                // Canvas objects render in depth bands above the floor, which
                // would hide the line being drawn over them until release.
                s.preview.material.transparent = true;
                s.preview.material.depthTest = false;
                s.preview.renderOrder = 2;
            }
            s.preview.raycast = () => {};
            s.scene.add(s.preview);
        } else { s.preview.geometry.dispose(); s.preview.geometry = geometry; }
        s.preview.position.copy(s.points[0]);
    }

    release(event) {
        const s = this.session;
        if (!s || event.pointerId !== s.pointerId || event.button !== s.button) return;
        if (document.elementFromPoint(event.clientX, event.clientY) !== s.canvas) { this.cancel(); return; }
        if (s.clickTool) {
            this.clearPreview();
            if (Math.hypot(event.clientX - s.x, event.clientY - s.y) <= 6) {
                if (transformModes.includes(s.clickTool)) this.interactions._pickTransformTarget(s.clickTool, s.x, s.y);
                else {
                    const color = this.interactions.paintDrawing(s.clickTool, s.x, s.y, this.preferences.color);
                    if (color) this.setPreferences({ color });
                    else if (s.clickTool === 'eyedropper') {
                        this.cancelSample?.();
                        this.cancelSample = this.grid.modules.get('core.scene')?._sampleSceneColor?.(s.x, s.y, sampled => {
                            this.cancelSample = null;
                            if (!this.destroyed) this.setPreferences({ color:sampled });
                        });
                    }
                }
            }
            return;
        }
        if (s.entry) {
            const payload = this.toolPoint(s,event);
            this.clearPreview();
            this.invoke(s.entry, 'onEnd', payload);
            return;
        }
        this.sampleEvent(event);
        if (s.preferences.drawingTool === 'erase') {
            const edits=[...s.eraseEdits.values()].map(({id,before,after})=>({id,before,after}));
            this.clearPreview();
            this.interactions.applyDrawingEraseEdits(edits);
            return;
        }
        this.clearPreview();
        if (s.preferences.drawingTool === 'text') {
            const existing = this.interactions.textAt?.(s.x, s.y);
            if (existing) {
                this.interactions.editText(existing);
                return;
            }
            this.finishText = openCanvasText(s, text => {
                this.finishText = null;
                if (text && !this.destroyed && this.interactions._canLocally('entity:spawn')) {
                    this.commitDrawing('core:group', canvasTextData(s, text), 'text');
                }
            });
        } else this.commitDrawing('core:stroke', this.strokeData(s), 'draw');
    }

    /** Edit the words of a sign where it stands. */
    openText(object, properties, done) {
        const scene = this.grid.modules.get('core.scene');
        const camera = scene?._getInteractionCamera?.() || scene?.camera;
        if (!camera || this.destroyed || this.session) return false;
        this.finishText?.(true);
        const rect = scene.renderer.domElement.getBoundingClientRect();
        const at = object.getWorldPosition(new THREE.Vector3()).project(camera);
        const text = String(properties.text ?? '');
        // The editor shows the words itself; two copies would be unreadable.
        object.visible = false;
        this.finishText = openCanvasText({
            x: rect.left + (at.x + 1) / 2 * rect.width,
            y: rect.top + (1 - at.y) / 2 * rect.height,
            preferences: { color: splitSerializedColor(properties.color, '#ffffff').rgb }
        }, next => {
            this.finishText = null;
            object.visible = true;
            if (next && next !== text && !this.destroyed) done(next);
        }, text);
        return true;
    }

    commitDrawing(type, data, label) {
        if (type === 'core:stroke') {
            this.lastStrokeOrder = nextStrokeOrder(
                this.grid.modules.get('core.entities')?.api?.getAll?.(), this.lastStrokeOrder);
            data = { ...data, strokeOrder: this.lastStrokeOrder };
        }
        const controller = new AbortController();
        this.pending.add(controller);
        // Cancellation/lifecycle is rechecked after async onCreate before the
        // spawn gets an undo entry, matching graph placement's commit boundary.
        Promise.resolve(this.grid.modules.get('core.ui')?.api?.spawnEntityFromData?.(
            type, data, label, { signal: controller.signal, placement: false }
        )).catch((error) => {
            if (!controller.signal.aborted) this.grid.modules.get('core.ui')?.api?.showNotification?.(error.message || 'Drawing could not be saved', 2500);
        }).finally(() => this.pending.delete(controller));
    }

    clearPreview() {
        const s = this.session;
        this.session = null;
        if (!s) return;
        for(const edit of s.eraseEdits?.values() || []) {
            const entity=this.grid.modules.get('core.entities')?.api?.get?.(edit.id);
            if(entity === edit.entity) {
                const live={strokePoints:entity.data.strokePoints,strokeBreaks:entity.data.strokeBreaks || []};
                const ownsGeometry=entity.mesh.geometry===edit.previewGeometry || entity.mesh.geometry===edit.originalGeometry;
                if(ownsGeometry) {
                    entity.mesh.geometry=JSON.stringify(live)===JSON.stringify(edit.before)
                        ? edit.originalGeometry : createStrokeGeometry(entity.data);
                }
                entity.mesh.visible=edit.originalVisible && entity.data.visible !== false;
                if(entity.mesh.geometry!==edit.originalGeometry)edit.originalGeometry.dispose();
            } else edit.originalGeometry.dispose();
            edit.previewGeometry?.dispose();
        }
        s.preview?.removeFromParent();
        s.preview?.geometry.dispose();
        s.preview?.material.dispose();
        try { if (s.canvas.hasPointerCapture(s.pointerId)) s.canvas.releasePointerCapture(s.pointerId); } catch { /* already released */ }
    }

    cancel(abortPending = true) {
        this.cancelSample?.();
        this.cancelSample = null;
        if (abortPending) {
            this.brushPopup?.close();
            this.closeInk?.(false);
        }
        this.finishText?.(!abortPending);
        const session = this.session;
        this.clearPreview();
        if (session?.entry) this.invoke(session.entry, 'onCancel', { button:session.button });
        if (abortPending) for (const controller of this.pending) controller.abort();
    }

    destroy() {
        this.destroyed = true;
        this.registry.changed = null;
        this.cancel();
        for (const dispose of this.disposers.reverse()) dispose?.();
        this.disposers = [];
    }
}
