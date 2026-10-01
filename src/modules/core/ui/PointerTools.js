import * as THREE from 'three';
import { createGridIcon } from './icons/GridIcon.js';
import { createStrokeGeometry, MAX_STROKE_POINTS } from '../entities/default/StrokeEntity.js';

const PREFERENCES_KEY = 'pointerTools:v1';
const TOOL_WINDOW_KIND = 'pointer-tools';
const BUTTONS = [0, 2];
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
        rightDragCamera: typeof value.rightDragCamera === 'boolean' ? value.rightDragCamera : value.right !== 'draw',
        width: bounded(value.width, 0.04, 0.005, 2),
        distance: bounded(value.distance, 3, 0.2, 100),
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
                ...this.buildWindow(panel.key), title: panel.label, width: 296
            }), {
                owner: 'core.ui', label: panel.label,
                description: 'Mouse assignment and shared brush properties. Hiding this panel keeps the assignment active.',
                defaultPlacement: panel.placement, defaultVisible: false, configurable: true
            }));
            // Rebuild a restored descriptor while retaining its saved layout.
            widgets.remove(panel.kind);
            widgets.create({ id: panel.kind, kind: panel.kind, params: {} });
        }
        const listen = (target, event, handler, capture = false) => {
            target.addEventListener(event, handler, capture);
            this.disposers.push(() => target.removeEventListener(event, handler, capture));
        };
        listen(window, 'pointermove', (event) => this.move(event));
        listen(window, 'pointerup', (event) => this.release(event), true);
        listen(window, 'pointercancel', (event) => { if (this.session?.pointerId === event.pointerId) this.cancel(); });
        listen(window, 'lostpointercapture', (event) => { if (this.session?.pointerId === event.pointerId) this.cancel(); });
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
            const handler = () => this.cancel();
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
        return !this.destroyed && BUTTONS.includes(button) && this.preferences[button === 0 ? 'left' : 'right'] === 'draw';
    }

    setPreferences(patch) {
        this.cancel();
        this.preferences = normalizePointerTools({ ...this.preferences, ...patch });
        this.grid.storage?.set?.(PREFERENCES_KEY, this.preferences);
        for (const root of document.querySelectorAll('[data-pointer-tools]')) this.refreshPanel(root);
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
        // Deliberate right-tool selection restores that tool’s camera default,
        // including reselection. Rendering/restoration preserves manual overrides.
        this.setPreferences({ [key]: tool, ...(key === 'right' ? { rightDragCamera: tool !== 'draw' } : {}) });
    }

    isRightDragCameraEnabled() {
        return this.preferences.rightDragCamera;
    }

    buildWindow(buttonKey = null) {
        const root = document.createElement('div');
        root.dataset.pointerTools = '';
        root.className = 'grid-pointer-tools';
        if (buttonKey) root.dataset.pointerButton = buttonKey;
        root.style.cssText = 'display:grid;gap:12px;padding:4px;color:#e2e8f0;font:13px system-ui;';
        const style = document.createElement('style');
        style.textContent = `
            .grid-widget:has(.grid-pointer-tools) { flex:0 0 auto;max-height:calc(100vh - 80px); }
            .grid-widget:has(.grid-pointer-tools) > .grid-widget__body { max-height:min(72vh,520px); }
            .grid-pointer-tools button,.grid-pointer-tools input { font:inherit; box-sizing:border-box; }
            .grid-pointer-tools button { cursor:pointer; }
            .grid-pointer-tools button:focus-visible,.grid-pointer-tools input:focus-visible { outline:2px solid #a5b4fc;outline-offset:3px; }
            .grid-pointer-tools .pointer-tool { display:flex;align-items:center;justify-content:center;gap:8px;min-height:38px;border:1px solid #343849;border-radius:8px;background:#202331;color:#94a3b8; }
            .grid-pointer-tools .pointer-tool:hover { background:#2b3044;color:#e2e8f0; }
            .grid-pointer-tools .pointer-tool[aria-pressed="true"] { border-color:#818cf8;background:rgba(99,102,241,.22);color:#e0e7ff; }
            .grid-pointer-tools input:not([type="checkbox"]) { width:100%;min-width:0;height:34px;border:1px solid #343849;border-radius:6px;background:#202331;color:#e2e8f0;padding:5px 8px; }
            .grid-pointer-tools input[type="checkbox"] { accent-color:#818cf8;width:16px;height:16px;margin:0; }
            .grid-pointer-tools input[type="color"] { padding:3px;cursor:pointer; }
        `;
        root.append(style);
        root.addEventListener('keydown', (event) => event.stopPropagation());
        root.addEventListener('keyup', (event) => event.stopPropagation());
        const make = (tag, text, css = '') => {
            const element = document.createElement(tag);
            if (text) element.textContent = text;
            if (css) element.style.cssText = css;
            return element;
        };
        for (const [key, label, defaultLabel] of [
            ['left', 'Left mouse', 'Select'], ['right', 'Right mouse', 'Menu']
        ]) {
            if (buttonKey && key !== buttonKey) continue;
            const section = make('section', '', 'display:grid;gap:10px;');
            const heading = make('div', '', 'display:flex;align-items:center;gap:8px;');
            const badge = make('span', key === 'left' ? 'L' : 'R', 'display:grid;place-items:center;width:25px;height:25px;border-radius:6px;background:#30354c;color:#a5b4fc;font-size:11px;font-weight:700;');
            heading.append(badge, make('strong', label));
            section.append(heading);
            if (key === 'right') {
                const cameraRow = make('label', '', 'display:flex;gap:9px;align-items:center;font-size:12px;cursor:pointer;');
                const camera = document.createElement('input');
                camera.type = 'checkbox';
                camera.dataset.preference = 'rightDragCamera';
                camera.title = 'When enabled, right-drag moves the camera instead of drawing. Selecting Draw turns this off; selecting Menu turns it on.';
                camera.addEventListener('change', () => this.setPreferences({ rightDragCamera: camera.checked }));
                cameraRow.append(camera, make('span', 'Right-drag moves camera'));
                section.append(cameraRow);
            }
            const choices = make('div', '', 'display:grid;grid-template-columns:1fr 1fr;gap:8px;');
            choices.setAttribute('role', 'group');
            choices.setAttribute('aria-label', `${label} tool`);
            for (const [tool, title, icon] of [['default', defaultLabel, key === 'left' ? 'pointer' : 'menu'], ['draw', 'Draw', 'edit']]) {
                const button = make('button', '');
                button.type = 'button';
                button.className = 'pointer-tool';
                button.dataset.toolButton = key;
                button.dataset.tool = tool;
                button.setAttribute('aria-label', `${label}: ${key === 'right' && tool === 'default' ? 'Context menu' : title}`);
                button.title = tool === 'draw' && key === 'right' ? 'Draw with the right mouse button. Selecting this turns camera drag off.' : key === 'right' ? 'Open context menus. Selecting Menu turns camera drag on.' : `${label}: ${title}`;
                button.append(createGridIcon(icon, { size: 18 }), make('span', title));
                button.addEventListener('click', () => this.selectTool(key, tool));
                choices.append(button);
            }
            const status = make('p', '', 'margin:0;color:#94a3b8;font-size:11px;line-height:1.5;');
            status.dataset.pointerStatus = key;
            section.append(choices, status);
            root.append(section);
        }
        const properties = make('section', '', 'display:grid;gap:12px;border-top:1px solid #343849;padding-top:14px;');
        properties.dataset.drawProperties = '';
        const brushTitle = make('div', '', 'display:flex;align-items:center;gap:8px;color:#c7d2fe;font-weight:600;');
        brushTitle.append(createGridIcon('edit', { size:16 }), make('span', 'Brush'));
        properties.append(brushTitle);
        const fields = make('div', '', 'display:grid;grid-template-columns:1fr 72px;gap:10px;');
        for (const [key, label, type, min, max, step] of [
            ['width', 'Width', 'number', 0.005, 2, 0.005],
            ['color', 'Ink', 'color'],
            ['distance', 'Camera distance', 'number', 0.2, 100, 0.1]
        ]) {
            const row = make('label', '', 'display:grid;gap:6px;color:#94a3b8;font-size:11px;');
            if (key === 'distance') row.style.gridColumn = '1 / -1';
            row.append(make('span', label));
            const input = document.createElement('input');
            input.type = type;
            input.dataset.preference = key;
            input.setAttribute('aria-label', key === 'width' ? 'Brush width (world units)' : key === 'distance' ? 'Distance in front of camera (world units)' : 'Ink color');
            if (min !== undefined) { input.min = min; input.max = max; input.step = step; }
            input.addEventListener('change', () => {
                if (!input.checkValidity()) { this.refreshPanel(root); return; }
                this.setPreferences({ [key]: type === 'number' ? input.valueAsNumber : input.value });
            });
            row.append(input);
            fields.append(row);
        }
        properties.append(fields, make('p', 'Shared by both buttons · distances in world units', 'margin:0;color:#64748b;font-size:10px;line-height:1.5;'));
        const detail = make('p', 'Drag to draw · release to save · Esc to cancel. Flatland draws on the ground grid.', 'margin:0;color:#94a3b8;font-size:11px;line-height:1.6;');
        const reset = make('button', '', 'display:flex;align-items:center;justify-content:center;gap:7px;min-height:32px;border:1px solid #343849;border-radius:7px;background:transparent;color:#94a3b8;font-size:11px;');
        reset.type = 'button';
        reset.append(createGridIcon('reset', {size:14}), make('span', 'Reset mouse action' + (buttonKey ? '' : 's')));
        reset.addEventListener('click', () => this.setPreferences(buttonKey
            ? { [buttonKey]: 'default', ...(buttonKey === 'right' ? { rightDragCamera: true } : {}) }
            : { left: 'default', right: 'default', rightDragCamera: true }));
        root.append(properties, detail, reset);
        if (!buttonKey) root.append(make('p', 'Separate panels: Settings → UI → Panels', 'margin:0;color:#64748b;font-size:11px;'));
        this.refreshPanel(root);
        return { title: 'Pointer Tools', content: root, width: 340, height: buttonKey ? 460 : 600, resizable: true };
    }

    refreshPanel(root) {
        for (const input of root.querySelectorAll('[data-preference]')) {
            if (input.type === 'checkbox') input.checked = this.preferences[input.dataset.preference];
            else if (input !== document.activeElement) input.value = this.preferences[input.dataset.preference];
        }
        for (const button of root.querySelectorAll('[data-tool-button]')) {
            button.setAttribute('aria-pressed', String(this.preferences[button.dataset.toolButton] === button.dataset.tool));
        }
        for (const status of root.querySelectorAll('[data-pointer-status]')) {
            const key = status.dataset.pointerStatus;
            status.textContent = key === 'right' && this.preferences.rightDragCamera
                ? 'Camera drag enabled' + (this.preferences.right === 'draw' ? ' · Draw paused' : ' · click for menu')
                : this.preferences[key] === 'draw' ? 'Draw on the canvas with this button'
                    : key === 'left' ? 'Select objects or drag a selection box' : 'Click for menu · camera drag off';
        }
        const properties = root.querySelector('[data-draw-properties]');
        const buttonKey = root.dataset.pointerButton;
        const visible = buttonKey ? this.preferences[buttonKey] === 'draw'
            : this.preferences.left === 'draw' || this.preferences.right === 'draw';
        properties.hidden = !visible;
        properties.style.display = visible ? 'grid' : 'none';
    }

    begin(event) {
        if (event.pointerType && event.pointerType !== 'mouse') return false;
        if (this.session && event.pointerId === this.session.pointerId && event.button !== this.session.button) this.cancel();
        if (!this.isAssigned(event.button) || (event.button === 2 && this.isRightDragCameraEnabled())) return false;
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
            || !wi._canLocally('entity:spawn')) return true;
        const normal = scene.api.getViewMode?.() === 'flatland'
            ? new THREE.Vector3(0, 1, 0) : camera.getWorldDirection(new THREE.Vector3()).negate();
        const origin = scene.api.getViewMode?.() === 'flatland' ? new THREE.Vector3(0, 0.01, 0)
            : camera.getWorldPosition(new THREE.Vector3()).addScaledVector(normal, -this.preferences.distance);
        const session = {
            button: event.button, pointerId: event.pointerId, canvas: scene.renderer.domElement,
            camera, plane: new THREE.Plane().setFromNormalAndCoplanarPoint(normal, origin),
            normal, points: [], preferences: { ...this.preferences }, preview: null, scene: scene.scene, dirty: true
        };
        this.session = session;
        document.activeElement?.blur?.();
        this.sample(event);
        if (!session.points.length) { this.cancel(); return true; }
        try { session.canvas.setPointerCapture(event.pointerId); } catch { /* Window release remains a fallback. */ }
        this.update();
        return true;
    }

    sample(event) {
        const s = this.session;
        if (!s || document.elementFromPoint(event.clientX, event.clientY) !== s.canvas) return;
        const rect = s.canvas.getBoundingClientRect();
        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(new THREE.Vector2(
            (event.clientX - rect.left) / rect.width * 2 - 1,
            -(event.clientY - rect.top) / rect.height * 2 + 1
        ), s.camera);
        const point = raycaster.ray.intersectPlane(s.plane, new THREE.Vector3());
        if (!point || !point.toArray().every(Number.isFinite)) return;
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
        if (!(event.buttons & mask)) { this.cancel(); return; }
        this.sample(event);
    }

    strokeData(s) {
        const origin = s.points[0];
        return {
            position: { x: origin.x, y: origin.y, z: origin.z },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 },
            name: 'Drawing', annotationKind: 'drawing',
            strokePoints: s.points.map((p) => p.clone().sub(origin).toArray()),
            strokeNormal: s.normal.toArray(), strokeWidth: s.preferences.width, color: s.preferences.color
        };
    }

    update() {
        const s = this.session;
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
        this.sample(event);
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
