// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { AVATAR_DISC_CENTER_HEIGHT, buildAvatarDiscLayers } from '../../../core/avatarDisc.js';
import { AvatarEntity } from '../presence/entities/AvatarEntity.js';

// The world's default lighting (core.scene's DEFAULT_SCENE_LIGHTING), repeated
// rather than imported: the preview should look like a fresh space, and
// importing the scene module here would drag the whole renderer into a panel.
const LIGHTING = Object.freeze({
    sky: '#dde4ff',
    ground: '#30302a',
    hemisphere: 0.9,
    key: 1.6,
    keyPosition: [8, 14, 6]
});

const VIEWS = Object.freeze({
    angle: { azimuth: 0.5, elevation: 0.5, distance: 1.05 },
    top: { azimuth: 0, elevation: 1.5, distance: 1.05 },
    side: { azimuth: 0.35, elevation: 0.08, distance: 1.05 },
    under: { azimuth: 0.5, elevation: -0.5, distance: 1.05 }
});

const MIN_DISTANCE = 0.35;
const MAX_DISTANCE = 3.2;
const MAX_ELEVATION = 1.52;

/**
 * The builder and Cyberdeck stage: a real avatar disc in a private scene.
 *
 * It is not a likeness. The stage holds an actual `AvatarEntity` — the same
 * class every peer's renderer builds — so what the author turns in the stage
 * is, mesh for mesh, what the room will see. The entity is never registered
 * with core.entities: it lives in this scene only, is driven by this loop
 * only, and is destroyed with the window.
 */
export class DiscPreview3D {
    constructor(host) {
        this.host = host;
        this.entity = null;
        this.renderer = null;
        this._disposed = false;
        this._frame = null;
        this._lastTime = 0;
        this._view = { ...VIEWS.angle };
        this._autoTurn = true;
        this._drag = null;
        this._pending = null;
        // How far back the camera has to stand to hold the whole design, as a
        // multiple of the distance that frames a plain disc.
        this._fit = 1;
        this._zoom = 1;
        this._lift = 0;
    }

    /** False when WebGL is unavailable; the window then falls back to SVG. */
    get supported() {
        return !!this.renderer;
    }

    async start({ name = 'You', color = '#6366f1', publicKey = '', disc = null } = {}) {
        if (this._disposed) return false;
        try {
            this.renderer = new THREE.WebGLRenderer({
                antialias: true, alpha: true, powerPreference: 'low-power'
            });
        } catch (error) {
            console.warn('[DiscBuilder] 3D preview unavailable:', error?.message || error);
            this.renderer = null;
            return false;
        }
        const renderer = this.renderer;
        renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, 2));
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1;
        renderer.setClearColor(0x000000, 0);
        const canvas = renderer.domElement;
        canvas.className = 'dsk-canvas';
        canvas.setAttribute('aria-label', 'Live 3D preview of your identity disk. Drag to orbit, scroll to zoom.');
        canvas.setAttribute('role', 'img');
        this.host.appendChild(canvas);

        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(34, 1, 0.02, 30);
        this.scene.add(new THREE.HemisphereLight(LIGHTING.sky, LIGHTING.ground, LIGHTING.hemisphere));
        const key = new THREE.DirectionalLight('#ffffff', LIGHTING.key);
        key.position.set(...LIGHTING.keyPosition);
        this.scene.add(key);

        // A faint floor so the disc reads as hovering, and so an underglow has
        // something to land on.
        this.floor = new THREE.GridHelper(4, 40, 0x3b3f55, 0x23263a);
        this.floor.material.transparent = true;
        this.floor.material.opacity = 0.5;
        this.scene.add(this.floor);

        // The entity billboards its name label toward `core.scene`'s camera;
        // answering that one lookup with this stage's camera is all it needs.
        const camera = this.camera;
        const stageGrid = {
            modules: { get: (id) => id === 'core.scene' ? { camera } : null }
        };
        const entity = new AvatarEntity('disc-builder-preview', 'core:avatar', {
            name, color, publicKey, avatarDisc: disc,
            // Part of nobody's world: never tagged for picking.
            localUser: true
        }, stageGrid);
        await entity.onCreate();
        if (this._disposed) {
            this._destroyEntity(entity);
            return false;
        }
        this.entity = entity;
        this.scene.add(entity.mesh);
        this._frameDisc();
        if (this._pending) {
            const pending = this._pending;
            this._pending = null;
            if (pending.color) this.setColor(pending.color);
            if (pending.disc) this.setDisc(pending.disc);
        }

        this._bindControls(canvas);
        this._resizeObserver = typeof ResizeObserver === 'function'
            ? new ResizeObserver(() => this.resize()) : null;
        this._resizeObserver?.observe(this.host);
        this.resize();
        this._lastTime = performance.now();
        this._loop = (now) => this._tick(now);
        this._frame = requestAnimationFrame(this._loop);
        return true;
    }

    _bindControls(canvas) {
        this._onPointerDown = (event) => {
            if (event.button !== 0) return;
            this._drag = { x: event.clientX, y: event.clientY };
            this._autoTurn = false;
            canvas.setPointerCapture?.(event.pointerId);
            event.preventDefault();
        };
        this._onPointerMove = (event) => {
            if (!this._drag) return;
            this._view.azimuth -= (event.clientX - this._drag.x) * 0.008;
            this._view.elevation = THREE.MathUtils.clamp(
                this._view.elevation + (event.clientY - this._drag.y) * 0.006,
                -MAX_ELEVATION, MAX_ELEVATION);
            this._drag = { x: event.clientX, y: event.clientY };
        };
        this._onPointerUp = (event) => {
            this._drag = null;
            canvas.releasePointerCapture?.(event.pointerId);
        };
        this._onWheel = (event) => {
            // The stage owns this wheel: zooming the disc must not also zoom
            // the world or scroll the window behind it.
            event.preventDefault();
            event.stopPropagation();
            this._zoom = THREE.MathUtils.clamp(
                this._zoom * Math.exp(event.deltaY * 0.0012),
                MIN_DISTANCE / this._view.distance, MAX_DISTANCE / this._view.distance);
        };
        this._onDoubleClick = () => this.setView('angle');
        canvas.addEventListener('pointerdown', this._onPointerDown);
        canvas.addEventListener('pointermove', this._onPointerMove);
        canvas.addEventListener('pointerup', this._onPointerUp);
        canvas.addEventListener('pointercancel', this._onPointerUp);
        canvas.addEventListener('wheel', this._onWheel, { passive: false });
        canvas.addEventListener('dblclick', this._onDoubleClick);
    }

    _tick(now) {
        if (this._disposed) return;
        this._frame = requestAnimationFrame(this._loop);
        const delta = Math.min(0.1, Math.max(0, (now - this._lastTime) / 1000));
        this._lastTime = now;
        // A minimized or placed-and-hidden window has no box; skip the work.
        if (!this.host.isConnected || this.host.offsetWidth === 0) return;
        if (this._autoTurn) this._view.azimuth += delta * 0.18;
        const { azimuth, elevation } = this._view;
        const distance = this._view.distance * this._fit * this._zoom;
        // Look at the middle of the design, not the middle of the disc: a
        // column of floating rings is taller than the face it stands on.
        const target = AVATAR_DISC_CENTER_HEIGHT + 0.03 + this._lift;
        this.camera.position.set(
            Math.sin(azimuth) * Math.cos(elevation) * distance,
            target + Math.sin(elevation) * distance,
            Math.cos(azimuth) * Math.cos(elevation) * distance);
        this.camera.lookAt(0, target, 0);
        this.entity?.onUpdate(delta);
        this.renderer.render(this.scene, this.camera);
    }

    resize() {
        if (!this.renderer || this._disposed) return;
        const width = Math.max(1, Math.round(this.host.clientWidth));
        const height = Math.max(1, Math.round(this.host.clientHeight));
        if (width === this._width && height === this._height) return;
        this._width = width;
        this._height = height;
        this.renderer.setSize(width, height, false);
        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();
    }

    setDisc(disc) {
        if (!this.entity) {
            this._pending = { ...(this._pending || {}), disc };
            return;
        }
        this.entity.setAvatarDisc(disc);
        this._frameDisc();
    }

    // Stand far enough back to hold everything the design reaches: a halo
    // past the rim, a ring tilted upright, a stack floating above the face.
    // The author's own zoom is kept on top of this, so the stage re-frames a
    // growing design without undoing where they chose to look from.
    _frameDisc() {
        const disc = this.entity?.data?.avatarDisc;
        let reach = 1;
        let top = 0;
        try {
            for (const layer of buildAvatarDiscLayers(disc, { seed: this.entity._discSeed })) {
                const extent = layer.reach ?? layer.outer ?? 1;
                reach = Math.max(reach, extent);
                // A tilted layer stands as tall as it is wide.
                top = Math.max(top, (layer.lift || 0) + Math.sin(layer.tilt || 0) * extent);
            }
        } catch {
            reach = 1;
            top = 0;
        }
        this._fit = Math.max(1, reach * 0.94, 0.78 + top * 0.42);
        this._lift = Math.min(0.2, top * 0.05);
    }

    setColor(color) {
        if (!this.entity) {
            this._pending = { ...(this._pending || {}), color };
            return;
        }
        this.entity.setColor(color);
    }

    setName(name) {
        this.entity?.setName(name);
    }

    setLabelVisible(visible) {
        if (this.entity?.nameLabel) this.entity.nameLabel.visible = visible !== false;
    }

    setFloorVisible(visible) {
        if (this.floor) this.floor.visible = visible !== false;
    }

    /** Show the disc as peers see it while its owner is speaking or away. */
    setState({ speaking = false, away = false } = {}) {
        this.entity?.setPresence({
            speaking, audioLevel: speaking ? 0.6 : 0, status: away ? 'away' : 'online'
        });
    }

    setView(name) {
        const view = VIEWS[name];
        if (!view) return;
        this._view = { ...view };
        this._zoom = 1;
        this._autoTurn = name === 'angle';
    }

    setAutoTurn(enabled) {
        this._autoTurn = enabled === true;
    }

    get autoTurn() {
        return this._autoTurn;
    }

    _destroyEntity(entity) {
        const mesh = entity.mesh;
        try {
            entity.onDestroy();
        } catch (error) {
            console.warn('[DiscBuilder] Preview avatar cleanup failed:', error);
        }
        // The base entity disposes its own mesh only; the label, gaze ray, and
        // speaking rings are the registry's to clean up in the world and ours
        // to clean up here.
        mesh?.traverse?.((object) => {
            object.geometry?.dispose?.();
            const materials = Array.isArray(object.material) ? object.material : [object.material];
            for (const material of materials) {
                material?.map?.dispose?.();
                material?.dispose?.();
            }
        });
        mesh?.removeFromParent?.();
    }

    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        if (this._frame !== null) cancelAnimationFrame(this._frame);
        this._frame = null;
        this._resizeObserver?.disconnect();
        this._resizeObserver = null;
        const canvas = this.renderer?.domElement;
        if (canvas) {
            canvas.removeEventListener('pointerdown', this._onPointerDown);
            canvas.removeEventListener('pointermove', this._onPointerMove);
            canvas.removeEventListener('pointerup', this._onPointerUp);
            canvas.removeEventListener('pointercancel', this._onPointerUp);
            canvas.removeEventListener('wheel', this._onWheel);
            canvas.removeEventListener('dblclick', this._onDoubleClick);
            canvas.remove();
        }
        if (this.entity) this._destroyEntity(this.entity);
        this.entity = null;
        this.floor?.geometry?.dispose?.();
        this.floor?.material?.dispose?.();
        if (this.renderer) {
            this.renderer.dispose();
            // Browsers cap live WebGL contexts; give this one back now rather
            // than when the canvas is eventually collected.
            this.renderer.forceContextLoss?.();
        }
        this.renderer = null;
        this.scene = null;
    }
}
