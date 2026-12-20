// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

const SIZE = 1024;
const PANEL_WIDTH = 1.12;
const PAGE_SIZE = 5;
const OMIT_TEXT = new Set([
    'INPUT', 'TEXTAREA', 'SELECT', 'SCRIPT', 'STYLE', 'IFRAME', 'WEBVIEW', 'CANVAS'
]);

// Deliberately a text preview: no DOM rasterization, guest access, input values,
// or synthetic DOM clicks. The source window remains owned by WindowManager.
export function readXRWindowText(element) {
    let visited = 0;
    let text = '';
    const visit = (node) => {
        if (!node || ++visited > 1000 || text.length >= 4096) return;
        if (node.nodeType === 3) {
            text += `${String(node.textContent || '').trim()} `;
            return;
        }
        if (OMIT_TEXT.has(String(node.tagName || '').toUpperCase())
            || node.hidden || node.getAttribute?.('aria-hidden') === 'true'
            || node.isContentEditable) return;
        try {
            const style = globalThis.getComputedStyle?.(node);
            if (style?.display === 'none' || style?.visibility === 'hidden') return;
        } catch { /* A detached window may not have computed style. */ }
        for (const child of node.childNodes || []) visit(child);
    };
    visit(element);
    return text.replace(/\s+/g, ' ').trim().slice(0, 4096);
}

function poseMatrix(pose, matrix) {
    const values = pose?.transform?.matrix;
    if (!values || values.length !== 16 || !Array.from(values).every(Number.isFinite)) return false;
    matrix.fromArray(values);
    return true;
}

/** Viewer-local, compositor-visible controls and readable managed-window previews. */
export class XRPanelManager {
    constructor({ grid, session, referenceSpace, toggleMovementMode, getMovementMode,
        exit, canvas = null } = {}) {
        this.grid = grid;
        this.session = session;
        this.referenceSpace = referenceSpace;
        this.toggleMovementMode = toggleMovementMode;
        this.getMovementMode = getMovementMode;
        this.exit = exit;
        this.canvas = canvas || globalThis.document?.createElement?.('canvas');
        this.context = this.canvas?.getContext?.('2d');
        this.rows = [];
        this.pressed = new Map();
        this.page = 0;
        this.previewPage = 0;
        this.selectedWindow = null;
        this.lastFrame = null;
        this.lastSignature = '';
        this.pendingShow = false;
        this.destroyed = false;
        this.raycaster = new THREE.Raycaster();
        this.matrix = new THREE.Matrix4();
        this.group = new THREE.Group();
        this.group.name = 'grid-xr-controls';
        this.group.visible = false;
        if (this.context) {
            this.canvas.width = SIZE;
            this.canvas.height = SIZE;
            this.texture = new THREE.CanvasTexture(this.canvas);
            this.texture.colorSpace = THREE.SRGBColorSpace;
            this.mesh = new THREE.Mesh(
                new THREE.PlaneGeometry(PANEL_WIDTH, PANEL_WIDTH),
                new THREE.MeshBasicMaterial({ map: this.texture, toneMapped: false,
                    depthTest: false, depthWrite: false })
            );
            this.mesh.renderOrder = 10000;
            this.group.add(this.mesh);
            this.cursor = new THREE.Mesh(new THREE.CircleGeometry(0.008, 16),
                new THREE.MeshBasicMaterial({ color: 0x7de8ff, depthTest: false, depthWrite: false }));
            this.cursor.position.z = 0.002;
            this.cursor.renderOrder = 10001;
            this.cursor.visible = false;
            this.group.add(this.cursor);
            grid?.modules?.get?.('core.scene')?.scene?.add?.(this.group);
        }
    }

    get visible() { return this.group.visible; }

    setReferenceSpace(space) {
        this.referenceSpace = space;
    }

    show(frame = this.lastFrame) {
        if (this.destroyed || !this.mesh) return false;
        let pose;
        try { pose = frame?.getViewerPose?.(this.referenceSpace); } catch { /* tracking unavailable */ }
        if (!poseMatrix(pose, this.matrix)) {
            this.pendingShow = true;
            return false;
        }
        const position = new THREE.Vector3();
        const rotation = new THREE.Quaternion();
        this.matrix.decompose(position, rotation, new THREE.Vector3());
        const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(rotation);
        forward.y = 0;
        if (forward.lengthSq() < 0.0001) forward.set(0, 0, -1);
        forward.normalize();
        this.group.position.copy(position).addScaledVector(forward, 1.5);
        this.group.position.y -= 0.08;
        this.group.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0),
            Math.atan2(-forward.x, -forward.z));
        this.group.visible = true;
        this.group.updateMatrixWorld(true);
        this.pendingShow = false;
        this._draw();
        return true;
    }

    hide() {
        this.group.visible = false;
        this.pendingShow = false;
        // Keep captured presses until end so a UI gesture cannot fall through.
        if (this.cursor) this.cursor.visible = false;
        return true;
    }

    toggle(frame = this.lastFrame) {
        return this.visible || this.pendingShow ? this.hide() : this.show(frame);
    }

    _windows() {
        return [...(this.grid?.modules?.get?.('core.ui')?.windowManager?.windows || [])];
    }

    update(frame) {
        if (this.destroyed) return;
        this.lastFrame = frame;
        if (this.pendingShow) this.show(frame);
        const active = !this.session?.visibilityState || this.session.visibilityState === 'visible';
        if (!active) {
            this.pressed.clear();
            if (this.cursor) this.cursor.visible = false;
            return;
        }
        if (!this.visible) return;
        const windows = this._windows();
        if (this.selectedWindow && !windows.includes(this.selectedWindow)) this.selectedWindow = null;
        const signature = JSON.stringify([this.getMovementMode?.(),
            windows.map(win => win.title), this.selectedWindow?.title || null]);
        if (signature !== this.lastSignature) {
            this.lastSignature = signature;
            this._draw();
        }
        this.cursor.visible = false;
        for (const source of this.session?.inputSources || []) {
            const hit = this.hitTest(source, frame);
            if (hit) {
                this.cursor.position.set((hit.x / SIZE - 0.5) * PANEL_WIDTH,
                    (0.5 - hit.y / SIZE) * PANEL_WIDTH, 0.002);
                this.cursor.visible = true;
                break;
            }
        }
    }

    hitTest(source, frame) {
        if (!this.visible || this.destroyed || !source?.targetRaySpace || !this.referenceSpace
            || (this.session?.visibilityState && this.session.visibilityState !== 'visible')) return null;
        let pose;
        try { pose = frame?.getPose?.(source.targetRaySpace, this.referenceSpace); } catch { return null; }
        if (!poseMatrix(pose, this.matrix)) return null;
        this.raycaster.ray.origin.setFromMatrixPosition(this.matrix);
        this.raycaster.ray.direction.set(0, 0, -1).transformDirection(this.matrix);
        this.group.updateMatrixWorld(true);
        const hit = this.raycaster.intersectObject(this.mesh, false)[0];
        if (!hit?.uv) return null;
        const x = hit.uv.x * SIZE;
        const y = (1 - hit.uv.y) * SIZE;
        return { x, y, row: this.rows.find(row => x >= row.x && x <= row.x + row.width
            && y >= row.y && y <= row.y + row.height) || null };
    }

    handleSelectStart(event) {
        const hit = this.hitTest(event?.inputSource, event?.frame);
        if (!hit) return false;
        this.pressed.set(event.inputSource, { row: hit.row, completed: false });
        return true;
    }

    handleSelect(event) {
        const press = this.pressed.get(event?.inputSource);
        if (press) {
            if (!press.completed) {
                press.completed = true;
                if (this.visible && (!this.session?.visibilityState || this.session.visibilityState === 'visible')) {
                    press.row?.run?.();
                    if (this.visible) this._draw();
                }
            }
            return true;
        }
        const hit = this.hitTest(event?.inputSource, event?.frame);
        if (!hit) return false;
        hit.row?.run?.();
        if (this.visible) this._draw();
        return true;
    }

    handleSelectEnd(event) { return this.pressed.delete(event?.inputSource); }

    _button(label, y, run, { x = 48, width = 928, height = 64 } = {}) {
        const ctx = this.context;
        ctx.fillStyle = '#17344c';
        ctx.fillRect(x, y, width, height);
        ctx.fillStyle = '#e8f5ff';
        ctx.font = '26px sans-serif';
        ctx.fillText(label.slice(0, 62), x + 18, y + 42, width - 36);
        this.rows.push({ x, y, width, height, run });
    }

    _text(text, y, color = '#b8c9dd', size = 24) {
        this.context.fillStyle = color;
        this.context.font = `${size}px sans-serif`;
        this.context.fillText(text, 48, y, 928);
    }

    _draw() {
        if (!this.context || this.destroyed) return;
        const ctx = this.context;
        ctx.fillStyle = '#0c1726';
        ctx.fillRect(0, 0, SIZE, SIZE);
        this.rows = [];
        this._text('Grid · XR controls', 64, '#f1f7ff', 38);
        const mode = this.getMovementMode?.() === 'walk' ? 'Walking' : 'Flying';
        this._button(`${mode} · switch walk / fly`, 94, () => this.toggleMovementMode?.());
        if (this.selectedWindow) this._drawPreview();
        else this._drawWindows();
        this._button('Hide panel', 922, () => this.hide(), { width: 448 });
        this._button('Exit XR', 922, () => this._exit(), { x: 528, width: 448 });
        this.texture.needsUpdate = true;
    }

    _drawWindows() {
        this._text('Left stick: move · Right stick: snap turn', 204);
        this._text('Fly: right stick up/down · Trigger/pinch: select', 243);
        this._text('Windows · read-only text previews', 304, '#7de8ff', 28);
        const windows = this._windows();
        const pages = Math.max(1, Math.ceil(windows.length / PAGE_SIZE));
        this.page = Math.min(this.page, pages - 1);
        windows.slice(this.page * PAGE_SIZE, (this.page + 1) * PAGE_SIZE).forEach((win, index) => {
            this._button(String(win.title || 'Window'), 332 + index * 78, () => {
                if (!this._windows().includes(win)) return;
                this.selectedWindow = win;
                this.previewPage = 0;
                this.previewText = readXRWindowText(win.body);
            });
        });
        if (!windows.length) this._text('No managed windows are open.', 381);
        if (pages > 1) {
            this._button(`Previous · ${this.page + 1}/${pages}`, 738,
                () => { this.page = (this.page - 1 + pages) % pages; }, { width: 448 });
            this._button('Next windows', 738,
                () => { this.page = (this.page + 1) % pages; }, { x: 528, width: 448 });
        }
        this._text('Browser pages, forms, and live DOM need the desktop.', 850, '#e8c989', 23);
        this._text('Reopen: left primary face button or assigned XR panel key.', 886, '#b8c9dd', 23);
    }

    _drawPreview() {
        const win = this.selectedWindow;
        this._text(String(win.title || 'Window'), 206, '#7de8ff', 30);
        this._text('Text preview · snapshot · controls stay on desktop', 247, '#e8c989', 23);
        const words = (this.previewText || 'No readable text. Exit XR to use this window.').split(/\s+/);
        const lines = [];
        let line = '';
        for (const word of words) {
            if (line && line.length + word.length + 1 > 61) { lines.push(line); line = ''; }
            line += `${line ? ' ' : ''}${word}`;
        }
        if (line) lines.push(line);
        const pages = Math.max(1, Math.ceil(lines.length / 12));
        this.previewPage = Math.min(this.previewPage, pages - 1);
        lines.slice(this.previewPage * 12, (this.previewPage + 1) * 12)
            .forEach((text, index) => this._text(text, 295 + index * 32, '#e8f0fa', 25));
        this._button(`Back to windows`, 712, () => { this.selectedWindow = null; }, { width: 448 });
        this._button(`Next page · ${this.previewPage + 1}/${pages}`, 712,
            () => { this.previewPage = (this.previewPage + 1) % pages; }, { x: 528, width: 448 });
        this._button('Exit XR to use window', 802, () => {
            if (this._windows().includes(win)) win.activate?.();
            this._exit();
        });
    }

    _exit() {
        try { Promise.resolve(this.exit?.()).catch(() => {}); } catch { /* module reports exit errors */ }
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.hide();
        this.group.removeFromParent();
        for (const mesh of [this.mesh, this.cursor]) {
            mesh?.geometry?.dispose();
            mesh?.material?.dispose();
        }
        this.texture?.dispose();
        this.pressed.clear();
        this.rows = [];
        this.selectedWindow = null;
        this.previewText = '';
        this.lastFrame = null;
        this.session = null;
        this.referenceSpace = null;
    }
}
