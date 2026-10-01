import * as THREE from 'three';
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
                ...this.buildWindow(panel.key), title: panel.label, width: 280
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

    buildWindow(buttonKey = null) {
        const root = document.createElement('div');
        root.dataset.pointerTools = '';
        if (buttonKey) root.dataset.pointerButton = buttonKey;
        root.style.cssText = 'display:grid;gap:14px;padding:4px;color:#ddd;font:13px system-ui;';
        const text = document.createElement('p');
        text.textContent = buttonKey
            ? 'Draw replaces this button’s usual world action. Brush properties are shared by both mouse buttons.'
            : 'Assign a tool to each mouse button. Draw replaces that button’s usual world action. Show the separate mouse panels in Settings → UI → Panels.';
        text.style.margin = '0';
        root.append(text);
        root.addEventListener('keydown', (event) => event.stopPropagation());
        root.addEventListener('keyup', (event) => event.stopPropagation());
        for (const [key, label, defaultLabel] of [
            ['left', 'Left mouse', 'Selection / drag box'], ['right', 'Right mouse', 'Context menu / camera look']
        ]) {
            if (buttonKey && key !== buttonKey) continue;
            const row = document.createElement('label');
            row.style.cssText = 'display:grid;gap:6px;';
            row.append(document.createTextNode(label));
            const select = document.createElement('select');
            select.dataset.preference = key;
            select.setAttribute('aria-label', label);
            for (const [value, title] of [['default', defaultLabel], ['draw', 'Draw']]) {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = title;
                select.append(option);
            }
            select.addEventListener('change', () => this.setPreferences({ [key]: select.value }));
            row.append(select);
            root.append(row);
        }
        const properties = document.createElement('fieldset');
        properties.dataset.drawProperties = '';
        properties.style.cssText = 'display:grid;gap:12px;border:1px solid #555;padding:12px;';
        const legend = document.createElement('legend');
        legend.textContent = 'Draw properties';
        properties.append(legend);
        for (const [key, label, type, min, max, step] of [
            ['width', 'Brush width (world units)', 'number', 0.005, 2, 0.005],
            ['color', 'Ink color', 'color'],
            ['distance', 'Distance in front of camera (world units)', 'number', 0.2, 100, 0.1]
        ]) {
            const row = document.createElement('label');
            row.style.cssText = 'display:grid;gap:6px;';
            row.append(document.createTextNode(label));
            const input = document.createElement('input');
            input.type = type;
            input.style.cssText = 'box-sizing:border-box;min-height:30px;border:1px solid #555;border-radius:5px;background:#262630;color:#eee;padding:4px 8px;';
            input.dataset.preference = key;
            input.setAttribute('aria-label', label);
            if (min !== undefined) { input.min = min; input.max = max; input.step = step; }
            input.addEventListener('change', () => {
                if (!input.checkValidity()) { this.refreshPanel(root); return; }
                this.setPreferences({ [key]: type === 'number' ? input.valueAsNumber : input.value });
            });
            row.append(input);
            properties.append(row);
        }
        const detail = document.createElement('p');
        detail.textContent = 'Regular view: draw on a plane in front of you, fixed when you press. Flatland: draw on the ground grid. Release to save a drawing object. Escape cancels the current stroke.';
        detail.style.cssText = 'margin:0;color:#aaa;font-size:12px;line-height:1.5;';
        const reset = document.createElement('button');
        reset.textContent = buttonKey ? 'Restore default mouse action' : 'Restore default mouse actions';
        reset.addEventListener('click', () => this.setPreferences(buttonKey
            ? { [buttonKey]: 'default' } : { left: 'default', right: 'default' }));
        root.append(properties, detail, reset);
        this.refreshPanel(root);
        return { title: 'Pointer Tools', content: root, width: 360, height: 570, resizable: true };
    }

    refreshPanel(root) {
        for (const input of root.querySelectorAll('[data-preference]')) {
            if (input !== document.activeElement) input.value = this.preferences[input.dataset.preference];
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
        if (!this.isAssigned(event.button)) return false;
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
