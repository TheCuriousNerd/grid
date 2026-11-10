import * as THREE from 'three';
import { createGridIcon } from './icons/GridIcon.js';
import { cutStroke } from './StrokeErase.js';
import { buildDrawingTools, refreshDrawingTools } from './DrawingToolsPanel.js';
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
    return {
        left: value.left === 'draw' ? 'draw' : 'default',
        right: value.right === 'draw' ? 'draw' : 'default',
        drawingTool: value.drawingTool === 'erase' ? 'erase' : 'brush',
        leftDragCamera: value.leftDragCamera === true,
        rightDragCamera: typeof value.rightDragCamera === 'boolean' ? value.rightDragCamera : value.right !== 'draw',
        leftClickSelection: value.left !== 'draw' && value.leftClickSelection === true,
        leftDragSelection: typeof value.leftDragSelection === 'boolean' ? value.leftDragSelection : value.left !== 'draw' && value.leftDragCamera !== true,
        width: bounded(value.width, 0.04, 0.005, 2),
        thickness: bounded(value.thickness, 0.01, 0, 2),
        eraserMode: value.eraserMode === 'whole' ? 'whole' : 'sections',
        eraserSize: bounded(value.eraserSize, 0.2, 0.01, 2),
        distance: bounded(value.distance, 3, 0.2, 100),
        flatDrawing: value.flatDrawing === true,
        color: /^#[0-9a-f]{6}$/i.test(value.color) ? value.color : '#ffcc00'
    };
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
        this.session = null;
        this.pending = new Set();
        this.disposers = [];
        this.destroyed = false;
    }

    init() {
        this.preferences = normalizePointerTools(this.grid.storage?.get?.(PREFERENCES_KEY, {}));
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
        for (const event of ['camera:view-mode-changed', 'camera:mode-changed', 'space:loaded',
            'space:leave', 'layer:changed', 'context:changed', 'camera:active-changed', 'webxr:session-started']) {
            const handler = () => {
                this.cancel();
                for (const root of document.querySelectorAll('[data-drawing-tools]')) refreshDrawingTools(root, this.preferences, this.isFlatland());
            };
            this.grid.modules.on(event, handler);
            this.disposers.push(() => this.grid.modules.off?.(event, handler));
        }
        const beforeUnload = ({ id } = {}) => {
            if (['core.scene', 'core.entities', 'core.ui', 'core.input', 'core.spaces', 'core.webxr'].includes(id)) this.cancel();
        };
        this.grid.modules.on('module:before-unload', beforeUnload);
        this.grid.modules.on('module:disabled', beforeUnload);
        this.disposers.push(() => this.grid.modules.off?.('module:before-unload', beforeUnload));
        this.disposers.push(() => this.grid.modules.off?.('module:disabled', beforeUnload));
    }

    isAssigned(button) {
        if (typeof this.grid.modules?.getState === 'function' && this.grid.modules.getState('core.ui') !== 'active') return false;
        return !this.destroyed && BUTTONS.includes(button) && !this.isDragSelectionEnabled(button)
            && this.preferences[button === 0 ? 'left' : 'right'] === 'draw';
    }

    setPreferences(patch) {
        this.cancel();
        this.interactions._endBoxSelect?.();
        this.grid.modules.get('core.scene')?._cancelLeftCameraDrag?.();
        patch = { ...patch };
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
        this.preferences = normalizePointerTools({ ...this.preferences, ...patch });
        this.grid.storage?.set?.(PREFERENCES_KEY, this.preferences);
        for (const root of document.querySelectorAll('[data-pointer-tools]')) this.refreshPanel(root);
        for (const root of document.querySelectorAll('[data-drawing-tools]')) refreshDrawingTools(root, this.preferences, this.isFlatland());
    }

    open() {
        const existing = [...this.windowManager.windows.values()].find((win) => win.kind === TOOL_WINDOW_KIND);
        if (existing) {
            if (existing.minimized) existing.restore?.();
            existing.activate?.();
            return;
        }
        this.windowManager.create({ kind: TOOL_WINDOW_KIND, params: {}, ...this.buildWindow() });
    }

    selectTool(key, tool) {
        // Deliberate tool selection restores that side’s camera default,
        // including reselection. Rendering/restoration preserves manual overrides.
        this.setPreferences({ [key]: tool, [`${key}DragCamera`]: key === 'right' && tool !== 'draw',
            ...(key === 'left' ? { leftClickSelection:false, leftDragSelection:tool !== 'draw' } : {}) });
        if (tool === 'draw') this.openDrawingTools();
    }

    isLeftDragCameraEnabled() {
        return this.preferences.leftDragCamera && !this.preferences.leftDragSelection;
    }

    isRightDragCameraEnabled() {
        return this.preferences.rightDragCamera;
    }

    isClickSelectionEnabled(button) {
        return button === 0 && this.preferences.leftClickSelection;
    }

    isDragSelectionEnabled(button) {
        return button === 0 && this.preferences.leftDragSelection;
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
        this.windowManager.create({ kind:DRAWING_TOOLS_KIND, params:{}, ...buildDrawingTools(this) });
    }

    buildWindow(buttonKey = null) {
        const root = document.createElement('div');
        root.dataset.pointerTools = '';
        root.className = 'grid-pointer-tools';
        if (buttonKey) root.dataset.pointerButton = buttonKey;
        const style = document.createElement('style');
        // One block per mouse button: a heading line with the live status, then
        // a single wrapping line holding the tool switch and its option chips.
        style.textContent = `
            .grid-pointer-tools { display:grid;gap:8px;color:#e2e8f0;font:12px/1.35 system-ui; }
            .grid-pointer-tools button,.grid-pointer-tools input { font:inherit;box-sizing:border-box; }
            .grid-pointer-tools button { cursor:pointer; }
            .grid-pointer-tools button:focus-visible,.grid-pointer-tools input:focus-visible { outline:2px solid #a5b4fc;outline-offset:2px; }
            .grid-pointer-tools .pointer-row { display:grid;gap:6px; }
            .grid-pointer-tools .pointer-row + .pointer-row { border-top:1px solid #343849;padding-top:8px; }
            .grid-pointer-tools .pointer-head { display:flex;align-items:center;gap:6px;min-width:0; }
            .grid-pointer-tools .pointer-badge { flex:none;display:grid;place-items:center;width:18px;height:18px;border-radius:5px;background:rgba(99,102,241,.22);color:#c7d2fe;font-weight:700;font-size:11px;border:1px solid #4b527a; }
            .grid-pointer-tools .pointer-status { margin:0 0 0 auto;min-width:0;color:#94a3b8;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis; }
            .grid-pointer-tools .pointer-controls { display:flex;flex-wrap:wrap;align-items:center;gap:5px; }
            .grid-pointer-tools .pointer-choices { display:inline-flex;border:1px solid #343849;border-radius:6px;overflow:hidden; }
            .grid-pointer-tools .pointer-tool { display:flex;align-items:center;gap:5px;height:26px;padding:0 9px;border:0;background:#202331;color:#94a3b8; }
            .grid-pointer-tools .pointer-tool + .pointer-tool { border-left:1px solid #343849; }
            .grid-pointer-tools .pointer-tool:hover { background:#2b3044;color:#e2e8f0; }
            .grid-pointer-tools .pointer-tool[aria-pressed="true"] { background:rgba(99,102,241,.3);color:#e0e7ff; }
            .grid-pointer-tools .pointer-camera { display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 8px;border:1px solid #343849;border-radius:6px;color:#94a3b8;font-size:11px;white-space:nowrap;cursor:pointer; }
            .grid-pointer-tools .pointer-camera:hover { color:#e2e8f0; }
            .grid-pointer-tools .pointer-camera:has(input:checked) { border-color:#4b527a;color:#e0e7ff; }
            .grid-pointer-tools input[type="checkbox"] { accent-color:#818cf8;width:13px;height:13px;margin:0; }
            .grid-pointer-tools .pointer-footer { display:flex;align-items:center;justify-content:space-between;gap:8px;border-top:1px solid #343849;padding-top:8px; }
            .grid-pointer-tools .pointer-action { display:flex;align-items:center;gap:5px;height:24px;padding:0 8px;border:1px solid #343849;border-radius:6px;background:#202331;color:#c7d2fe;font-size:11px; }
            .grid-pointer-tools .pointer-action.pointer-reset { border-color:transparent;background:transparent;color:#94a3b8; }
            .grid-pointer-tools .pointer-action:hover { color:#e2e8f0; }
        `;
        root.append(style);
        root.addEventListener('keydown', (event) => event.stopPropagation());
        root.addEventListener('keyup', (event) => event.stopPropagation());
        const make = (tag, text, className = '') => {
            const element = document.createElement(tag);
            if (text) element.textContent = text;
            if (className) element.className = className;
            return element;
        };
        const chip = (preference, text, label, help) => {
            const row = make('label', '', 'pointer-camera');
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.dataset.preference = preference;
            input.setAttribute('aria-label', label);
            row.title = input.title = help;
            input.addEventListener('change', () => this.setPreferences({ [preference]: input.checked }));
            row.append(input, make('span', text));
            return row;
        };
        for (const [key, label, defaultLabel] of [['left', 'Left mouse', 'Select'], ['right', 'Right mouse', 'Menu']]) {
            if (buttonKey && key !== buttonKey) continue;
            const section = make('section', '', 'pointer-row');
            const head = make('div', '', 'pointer-head');
            const status = make('p', '', 'pointer-status');
            status.dataset.pointerStatus = key;
            head.append(make('span', key === 'left' ? 'L' : 'R', 'pointer-badge'), make('strong', label), status);
            const controls = make('div', '', 'pointer-controls');
            const choices = make('div', '', 'pointer-choices');
            choices.setAttribute('role', 'group');
            choices.setAttribute('aria-label', `${label} tool`);
            for (const [tool, title, icon] of [['default', defaultLabel, key === 'left' ? 'pointer' : 'menu'], ['draw', 'Draw', 'edit']]) {
                const button = make('button', '', 'pointer-tool');
                button.type = 'button';
                button.dataset.toolButton = key;
                button.dataset.tool = tool;
                button.setAttribute('aria-label', `${label}: ${key === 'right' && tool === 'default' ? 'Context menu' : title}`);
                button.title = tool === 'draw' ? 'Draw in the scene and open Drawing Tools. Camera drag turns off.'
                    : key === 'right' ? 'Open context menus. Selecting Menu turns camera drag on.' : 'Restore drag selection. Toggle click selection beside it.';
                button.append(createGridIcon(icon, { size:14 }), make('span', title));
                button.addEventListener('click', () => this.selectTool(key, tool));
                choices.append(button);
            }
            controls.append(choices);
            if (key === 'left') controls.append(
                chip('leftClickSelection', 'Click select', 'Left mouse click selection',
                    'Click an object to select it; drag the object to move it. Shift-click adds or removes objects. Works with drag selection; turns off drawing.'),
                chip('leftDragSelection', 'Drag select', 'Left mouse drag selection',
                    'Drag a box to select objects. Works with click selection; turns off camera drag and drawing.'));
            controls.append(chip(`${key}DragCamera`, 'Camera drag', `${key === 'left' ? 'Left' : 'Right'}-drag moves camera`, key === 'left'
                ? 'When enabled, left-drag moves the camera instead of box selection or drawing; in Flatland it drags the canvas. Clicks still select. Draw and Select turn this off; you can override it afterward.'
                : 'When enabled, right-drag moves the camera; in Flatland it drags the canvas. Movement style is set in Cyberdeck Settings → General. Draw turns this off; Menu turns it on. You can override it afterward.'));
            section.append(head, controls);
            root.append(section);
        }
        const footer = make('div', '', 'pointer-footer');
        const draw = make('button', '', 'pointer-action');
        draw.type = 'button';
        draw.append(createGridIcon('edit', {size:13}), make('span', 'Drawing Tools'));
        draw.addEventListener('click', () => this.openDrawingTools());
        const reset = make('button', '', 'pointer-action pointer-reset');
        reset.type = 'button';
        reset.append(createGridIcon('reset', {size:13}), make('span', 'Reset'));
        reset.setAttribute('aria-label', buttonKey ? `Reset ${buttonKey} mouse action` : 'Reset mouse actions');
        reset.addEventListener('click', () => this.setPreferences(buttonKey
            ? { [buttonKey]: 'default', [`${buttonKey}DragCamera`]: buttonKey === 'right', ...(buttonKey === 'left' ? { leftDragSelection:true, leftClickSelection:false } : {}) }
            : { left:'default', right:'default', leftDragCamera:false, rightDragCamera:true, leftDragSelection:true, leftClickSelection:false }));
        footer.append(draw, reset);
        root.append(footer);
        this.refreshPanel(root);
        return { title:'Pointer Tools', content:root, width:buttonKey ? 300 : 400, height:buttonKey ? 200 : 268, resizable:true };
    }

    refreshPanel(root) {
        for (const input of root.querySelectorAll('[data-preference]')) input.checked = this.preferences[input.dataset.preference];
        for (const button of root.querySelectorAll('[data-tool-button]')) {
            button.setAttribute('aria-pressed', String(this.preferences[button.dataset.toolButton] === button.dataset.tool));
        }
        for (const status of root.querySelectorAll('[data-pointer-status]')) {
            const key = status.dataset.pointerStatus;
            status.textContent = key === 'left' && this.preferences.leftClickSelection
                ? this.preferences.leftDragSelection ? 'Click or drag to select · Shift to toggle'
                    : this.preferences.leftDragCamera ? 'Click to select + camera drag' : 'Click to select · Shift-click to toggle'
                : key === 'left' && this.preferences.leftDragSelection ? 'Drag to select objects' : this.preferences[`${key}DragCamera`]
                ? this.preferences[key] === 'draw' ? 'Camera drag · Draw paused' : key === 'left' ? 'Select clicks + camera drag' : 'Menu + camera drag'
                : this.preferences[key] === 'draw' ? 'Draw in the scene' : key === 'left' ? 'Select objects' : 'Context menu';
        }
    }

    begin(event) {
        if (event.pointerType && event.pointerType !== 'mouse') return false;
        if (this.session && event.pointerId === this.session.pointerId && event.button !== this.session.button) this.cancel();
        if (!this.isAssigned(event.button) || this.preferences[`${event.button === 0 ? 'left' : 'right'}DragCamera`]) return false;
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
            || this.grid.modules.get('core.webxr')?.api?.isPresenting?.()
            || (this.preferences.drawingTool !== 'erase' && !wi._canLocally('entity:spawn'))) return true;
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
            normal, points: [], eraseEdits:new Map(), preferences: { ...this.preferences }, preview: null, scene: scene.scene, dirty: true
        };
        this.session = session;
        document.activeElement?.blur?.();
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

    sample(event) {
        const s = this.session;
        if (!s || document.elementFromPoint(event.clientX, event.clientY) !== s.canvas) return;
        if (s.preferences.drawingTool === 'erase') { this.sampleErase(event); return; }
        const rect = s.canvas.getBoundingClientRect();
        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(new THREE.Vector2(
            (event.clientX - rect.left) / rect.width * 2 - 1,
            -(event.clientY - rect.top) / rect.height * 2 + 1
        ), s.camera);
        const point = raycaster.ray.intersectPlane(s.plane, new THREE.Vector3());
        if (!point || !point.toArray().every(Number.isFinite)) return;
        if (raycaster.ray.origin.distanceTo(point) > s.reach) return;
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
                const permission=s.preferences.eraserMode==='whole'?'entity:delete':'entity:modify';
                if(!allowed.has(entity.id))allowed.set(entity.id,this.interactions._canLocally(permission,entity.data.owner,entity.data.mutationAccess));
                if(!allowed.get(entity.id))continue;
                const cut=cutStroke(data,entity.mesh.matrixWorld,point,s.preferences.eraserSize/2,s.preferences.eraserMode==='whole');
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
            strokeNormal: s.normal.toArray(), strokeWidth: s.preferences.width, strokeThickness:s.preferences.thickness, color: s.preferences.color
        };
    }

    update() {
        const s = this.session;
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
                color: data.color, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1
            }));
            s.preview.raycast = () => {};
            s.preview.position.copy(s.points[0]);
            s.scene.add(s.preview);
        } else { s.preview.geometry.dispose(); s.preview.geometry = geometry; }
    }

    release(event) {
        const s = this.session;
        if (!s || event.pointerId !== s.pointerId || event.button !== s.button) return;
        if (document.elementFromPoint(event.clientX, event.clientY) !== s.canvas) { this.cancel(); return; }
        this.sampleEvent(event);
        if (s.preferences.drawingTool === 'erase') {
            const edits=[...s.eraseEdits.values()].map(({id,before,after})=>({id,before,after}));
            this.clearPreview();
            this.interactions.applyDrawingEraseEdits(edits);
            return;
        }
        const data = this.strokeData(s);
        this.clearPreview();
        const controller = new AbortController();
        this.pending.add(controller);
        // Cancellation/lifecycle is rechecked after async onCreate before the
        // spawn gets an undo entry, matching graph placement's commit boundary.
        Promise.resolve(this.grid.modules.get('core.ui')?.api?.spawnEntityFromData?.(
            'core:stroke', data, 'draw', { signal: controller.signal, placement: false }
        )).catch((error) => {
            if (!controller.signal.aborted) this.grid.modules.get('core.ui')?.api?.showNotification?.(error.message || 'Drawing could not be saved', 2500);
        }).finally(() => this.pending.delete(controller));
    }

    clearPreview() {
        const s = this.session;
        this.session = null;
        if (!s) return;
        for(const edit of s.eraseEdits.values()) {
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

    cancel() {
        this.clearPreview();
        for (const controller of this.pending) controller.abort();
    }

    destroy() {
        this.destroyed = true;
        this.cancel();
        for (const dispose of this.disposers.reverse()) dispose?.();
        this.disposers = [];
    }
}
