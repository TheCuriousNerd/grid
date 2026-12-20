// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { RendererLocalTextureCache, UnsupportedRendererTextureError } from './RendererLocalTextures.js';

export const BROADCAST_DEFAULTS = Object.freeze({ width: 1280, height: 720, fps: 30, transparent: false });
export const BROADCAST_LIMITS = Object.freeze({ width: 3840, height: 2160, fps: 60 });

export function normalizeBroadcastOptions(raw = {}, previous = BROADCAST_DEFAULTS) {
    const result = {};
    for (const key of ['width', 'height', 'fps']) {
        const value = raw[key] === undefined ? previous[key] : raw[key];
        if (typeof value !== 'number' || !Number.isFinite(value)
            || value < 1 || value > BROADCAST_LIMITS[key]) {
            throw new RangeError(`Broadcast ${key} must be between 1 and ${BROADCAST_LIMITS[key]}`);
        }
        result[key] = Math.round(value);
    }
    if (raw.transparent !== undefined && typeof raw.transparent !== 'boolean') {
        throw new TypeError('Broadcast transparent must be a boolean');
    }
    result.transparent = raw.transparent ?? previous.transparent ?? false;
    return result;
}

/** A separate projection of the same live scene; never changes the editor camera. */
export function copyBroadcastCamera(source, aspect, previous = null) {
    if (!source?.isCamera) return null;
    const compatible = previous && previous.type === source.type;
    const camera = compatible ? previous.copy(source, false) : source.clone(false);
    source.updateWorldMatrix?.(true, false);
    source.matrixWorld.decompose(camera.position, camera.quaternion, camera.scale);
    camera.parent = null;
    camera.matrixAutoUpdate = true;
    if (camera.isPerspectiveCamera) {
        camera.aspect = aspect;
    } else if (camera.isOrthographicCamera) {
        const halfHeight = (source.top - source.bottom) / 2;
        const centerX = (source.left + source.right) / 2;
        camera.left = centerX - halfHeight * aspect;
        camera.right = centerX + halfHeight * aspect;
    }
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    return camera;
}

function editorOnly(object) {
    return object.userData?.componentGizmo === true
        || object.userData?.gridGaussianSplatRenderer === true
        || object.type === 'SelectionBoxHelper'
        || object.type === 'TransformControlsRoot'
        || object.type === 'TransformControlsGizmo'
        || object.type === 'TransformControlsPlane'
        || object.isGridHelper === true
        || object.type === 'GridHelper'
        || object.name === 'grid-scene-grid';
}

/**
 * Owns one additional GPU view without cloning the world or ticking simulation.
 * The canvas may belong to a same-origin native output window. A second WebGL
 * context avoids a GPU-to-CPU pixel readback/IPC copy for every video frame.
 */
export class BroadcastRenderer {
    constructor({ resolveScene, createRenderer, previousState, prepareFrame, restoreFrame,
        onStateChange, punchLayer = 31, now = () => performance.now() } = {}) {
        this.resolveScene = resolveScene;
        this.createRenderer = createRenderer || ((canvas) => new THREE.WebGLRenderer({
            canvas, antialias: true, alpha: true, powerPreference: 'high-performance'
        }));
        this.prepareFrame = prepareFrame;
        this.restoreFrame = restoreFrame;
        this.onStateChange = onStateChange;
        this.punchLayer = punchLayer;
        this.now = now;
        this.options = normalizeBroadcastOptions(previousState || {});
        this.cameraId = typeof previousState?.cameraId === 'string' ? previousState.cameraId : null;
        this.allowAuthoredSwitches = false;
        this.renderer = null;
        this.textureResources = null;
        this.canvas = null;
        this.camera = null;
        this.renderedFrames = 0;
        this.lastFrameTime = -Infinity;
        this.error = null;
        this.destroyed = false;
        this._contextLost = (event) => {
            event?.preventDefault?.();
            this.stop('Output graphics context was lost. Reopen the output window.');
        };
    }

    _source() {
        const module = this.resolveScene?.();
        const director = module?.cameraDirector;
        const camera = this.cameraId === null
            ? module?.navigationCamera || module?.camera
            : director?.getCamera?.(this.cameraId);
        return { module, camera, descriptor: this.cameraId === null
            ? null : director?.getCameraDescriptor?.(this.cameraId) };
    }

    listCameras() {
        const module = this.resolveScene?.();
        const entities = module?.grid?.modules?.get?.('core.entities')?.api;
        return (module?.cameraDirector?.list?.() || []).map((descriptor) => {
            const objectId = descriptor.metadata?.target?.id || descriptor.metadata?.objectId;
            const name = objectId && entities?.get?.(objectId)?.data?.name;
            return typeof name === 'string' && name.trim()
                ? { ...descriptor, label: name.trim().slice(0, 256) } : descriptor;
        });
    }

    selectCamera(id, { source = 'manual' } = {}) {
        if (this.destroyed) return false;
        if (source === 'authored' && (!this.renderer || !this.allowAuthoredSwitches)) return false;
        if (id !== null && (typeof id !== 'string'
            || !this.resolveScene?.()?.cameraDirector?.getCamera?.(id))) return false;
        this.cameraId = id;
        this.camera = null;
        this.lastFrameTime = -Infinity;
        this.error = null;
        this._notify();
        return true;
    }

    setActionConsent(enabled) {
        this.allowAuthoredSwitches = !!this.renderer && enabled === true;
        this._notify();
        return this.allowAuthoredSwitches;
    }

    configure(options = {}) {
        this.options = normalizeBroadcastOptions(options, this.options);
        this.renderer?.setSize?.(this.options.width, this.options.height, false);
        this.lastFrameTime = -Infinity;
        this._notify();
        return this.getState();
    }

    start(canvas, options = {}) {
        if (this.destroyed) throw new Error('Broadcast renderer is destroyed');
        if (!canvas?.getContext || canvas.ownerDocument?.defaultView?.closed) {
            throw new TypeError('Broadcast output requires a live canvas');
        }
        const normalized = normalizeBroadcastOptions(options, this.options);
        // A scene reload retains its selected ID before component runtimes
        // have necessarily registered their cameras. Keep that exact selection
        // and open black until it returns; never accept a new unknown ID.
        if (Object.hasOwn(options, 'cameraId') && options.cameraId !== this.cameraId
            && !this.selectCamera(options.cameraId)) {
            throw new Error('The selected broadcast camera is unavailable');
        }
        if (this.resolveScene?.()?.renderer?.xr?.isPresenting) {
            throw new Error('Broadcast output is unavailable during immersive XR');
        }
        this.stop();
        try {
            this.renderer = this.createRenderer(canvas);
            this.textureResources = new RendererLocalTextureCache(this.renderer);
            this.canvas = canvas;
            this.options = normalized;
            this.renderer.setPixelRatio?.(1);
            this.renderer.setSize(this.options.width, this.options.height, false);
            this.renderer.setClearColor?.('#000000', this.options.transparent ? 0 : 1);
            canvas.addEventListener?.('webglcontextlost', this._contextLost);
            this.error = null;
            this.renderedFrames = 0;
            this.lastFrameTime = -Infinity;
            this._notify();
            return this.getState();
        } catch (error) {
            this.stop('The broadcast graphics context could not be created.');
            throw error;
        }
    }

    renderFrame(timestamp = this.now()) {
        const renderer = this.renderer;
        if (!renderer || this.destroyed) return false;
        if (this.canvas?.ownerDocument?.defaultView?.closed || this.canvas?.isConnected === false) {
            this.stop();
            return false;
        }
        const interval = 1000 / this.options.fps;
        const elapsed = timestamp - this.lastFrameTime;
        if (elapsed + 0.5 < interval) return false;
        // Preserve the cadence remainder. Resetting to each actual tick would
        // halve 60 FPS output when a background timer fires every 16ms.
        this.lastFrameTime = Number.isFinite(this.lastFrameTime)
            ? this.lastFrameTime + interval * Math.max(1, Math.floor((elapsed + 0.5) / interval))
            : timestamp;
        const { module, camera: source, descriptor } = this._source();
        if (!module?.scene || !source || module.renderer?.xr?.isPresenting) {
            this._setError(module?.renderer?.xr?.isPresenting
                ? 'Output paused during immersive XR.'
                : 'Selected camera is unavailable. Select a camera to resume.');
            renderer.setClearColor?.('#000000', this.options.transparent ? 0 : 1);
            renderer.clear?.(true, true, true);
            return false;
        }
        const scene = module.scene;
        const previousBackground = scene.background;
        const hidden = [];
        const presence = module.grid?.modules?.get?.('core.presence')?.manager;
        const avatar = presence?.selfAvatar;
        const showAvatar = avatar?.data?.localUser === true && !avatar._avatarPaused
            && !presence._paused && !presence._destroyed;
        const avatarOpacity = avatar?._localAvatarOpacity;
        const avatarVisible = avatar?.mesh?.visible;
        let prepared = false;
        try {
            this.camera = copyBroadcastCamera(source, this.options.width / this.options.height, this.camera);
            this.camera.layers.disable(this.punchLayer);
            renderer.toneMapping = module.renderer?.toneMapping ?? THREE.ACESFilmicToneMapping;
            renderer.toneMappingExposure = module.renderer?.toneMappingExposure ?? 1;
            renderer.outputColorSpace = module.renderer?.outputColorSpace ?? THREE.SRGBColorSpace;
            if (renderer.shadowMap && module.renderer?.shadowMap) {
                renderer.shadowMap.enabled = module.renderer.shadowMap.enabled;
                renderer.shadowMap.type = module.renderer.shadowMap.type;
            }
            prepared = true;
            this.prepareFrame?.(this.camera, renderer);
            scene.traverse((object) => {
                if (object.visible && editorOnly(object)) {
                    hidden.push(object);
                    object.visible = false;
                }
            });
            // Entity labels, voice-quality indicators and gaze rays are
            // editor/presence chrome, rather than authored stream overlays.
            const entities = module.grid?.modules?.get?.('core.entities')?.api?.getAll?.() || [];
            for (const entity of entities) {
                for (const object of [entity.nameTag?.sprite, entity.nameLabel,
                    entity.qualityIndicator, entity.gazeRay]) {
                    if (!object?.visible) continue;
                    hidden.push(object);
                    object.visible = false;
                }
            }
            if (showAvatar) avatar.setLocalAvatarOpacity?.(1);
            this.textureResources.render(scene, () => {
                const clear = descriptor?.clear || { mode: 'space' };
                if (this.options.transparent) {
                    scene.background = null;
                    // Generate environment/probe pixels before hiding the sky
                    // from the final alpha pass; lighting remains authored.
                    for (const surface of [module.liveEquirectangularBackground, module.flatlandBackgroundSurface]) {
                        if (!surface?.visible) continue;
                        hidden.push(surface); surface.visible = false;
                    }
                    renderer.setClearColor?.('#000000', 0);
                } else if (clear.mode === 'color' || clear.mode === 'transparent') {
                    scene.background = null;
                    renderer.setClearColor?.(clear.color || '#000000', 1);
                } else {
                    const color = module.renderer?.getClearColor?.(new THREE.Color()) || '#000000';
                    renderer.setClearColor?.(color, 1);
                }
                renderer.render(scene, this.camera);
            }, { excludedLayers: [this.punchLayer] });
            this.renderedFrames++;
            this._setError(null);
            return true;
        } catch (error) {
            try {
                renderer.setClearColor?.('#000000', this.options.transparent ? 0 : 1);
                renderer.clear?.(true, true, true);
            } catch { /* lost context */ }
            this._setError(error instanceof UnsupportedRendererTextureError
                ? error.message : 'Broadcast rendering failed. Reopen the output window to retry.');
            return false;
        } finally {
            if (showAvatar) {
                avatar.setLocalAvatarOpacity?.(Number.isFinite(avatarOpacity) ? avatarOpacity : 1);
                if (avatar.mesh) avatar.mesh.visible = avatarVisible;
            }
            for (const object of hidden) object.visible = true;
            scene.background = previousBackground;
            if (prepared) {
                try { this.restoreFrame?.(); } catch {
                    this._setError('Broadcast presentation could not be restored.');
                }
            }
        }
    }

    getState() {
        const { camera } = this._source();
        return {
            running: !!this.renderer,
            cameraId: this.cameraId,
            cameraAvailable: !!camera,
            ...this.options,
            allowAuthoredSwitches: this.allowAuthoredSwitches,
            controlsEnabled: this.allowAuthoredSwitches,
            renderedFrames: this.renderedFrames,
            error: this.error
        };
    }

    getRetainedState() {
        return { ...this.options, cameraId: this.cameraId };
    }

    stop(error = null) {
        this.canvas?.removeEventListener?.('webglcontextlost', this._contextLost);
        const renderer = this.renderer;
        this.textureResources?.destroy?.();
        this.textureResources = null;
        this.renderer = null;
        this.canvas = null;
        this.camera = null;
        this.allowAuthoredSwitches = false;
        this.error = error;
        renderer?.dispose?.();
        renderer?.forceContextLoss?.();
        this._notify();
        return this.getState();
    }

    destroy() {
        this.stop();
        this.destroyed = true;
    }

    _notify() {
        this.onStateChange?.(this.getState());
    }

    _setError(error) {
        if (this.error === error) return;
        this.error = error;
        this._notify();
    }
}
