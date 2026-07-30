import * as THREE from 'three';
import { TransformGestureManager } from '../ui/TransformGestureManager.js';
import { PLACED_WINDOW_PUNCH_LAYER } from '../ui/WindowManager.js';
import {
    XRInteractionManager,
    matrixFromXRPose,
    summarizeXRInputSources
} from './XRInteractionManager.js';

const SESSION_MODE = 'immersive-vr';
const REFERENCE_SPACE = 'local-floor';
const DEPENDENCY_SESSION_BOUNDARIES = new Set([
    'core.scene',
    'core.ui',
    'core.entities',
    'core.spaces',
    'core.permissions',
    'core.components'
]);

function errorMessage(error) {
    if (!error) return 'Unknown WebXR error';
    const name = typeof error.name === 'string' && error.name ? `${error.name}: ` : '';
    return `${name}${error.message || String(error)}`;
}

function clonePlain(value, fallback = null) {
    try {
        if (typeof structuredClone === 'function') return structuredClone(value);
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this.destroyed = false;
        this.enabled = true;
        this.session = null;
        this.referenceSpace = null;
        this.interactions = null;
        this.transformGestures = null;
        this.currentFrame = null;
        this.renderer = null;
        this.frameDriverToken = null;
        this.releaseFrameDriver = null;
        this.supported = null;
        this.checkingSupport = false;
        this.lastError = null;
        this.enterPromise = null;
        this.exitPromise = null;
        this.teardownPromise = null;
        this.sessionEndHandler = null;
        this.baseReferenceSpace = null;
        this.referenceSpaceCalibrated = false;
        this.referenceSpaceAligned = null;
        this.entryCameraState = null;
        this.sessionAnnounced = false;
        this.supportRevision = 0;

        for (const key of Object.keys(this.api)) {
            if (typeof this.api[key] === 'function') this.api[key] = this.api[key].bind(this);
        }

        this._moduleActionRegistered = false;
        this._attachTransformGestures();
        this._registerModuleAction(grid, ctx);
        this._registerConsoleCommand(grid, ctx);
        grid.modules.on('module:before-unload', ({ id } = {}) => {
            if (DEPENDENCY_SESSION_BOUNDARIES.has(id)) {
                if (this.session) this._prepareForDependencyUnload(id);
                if (id === 'core.ui') {
                    this._moduleActionRegistered = false;
                    this._detachTransformGestures();
                }
            }
        });
        grid.modules.on('module:disabled', ({ id } = {}) => {
            if (!DEPENDENCY_SESSION_BOUNDARIES.has(id)) return;
            if (this.session) this._prepareForDependencyUnload(id);
            if (id === 'core.ui') this._detachTransformGestures();
        });
        grid.modules.on('module:loaded', ({ id } = {}) => {
            if (id === 'core.ui') {
                this._attachTransformGestures();
                this._registerModuleAction(this.grid, this.ctx);
            }
        });
        grid.modules.on('module:enabled', ({ id } = {}) => {
            if (id === 'core.ui') this._attachTransformGestures();
        });
        // Placed DOM windows are not composited into the headset. core.scene
        // enables their punch layer before every render, so disable it again at
        // the final pre-render event while XR is active. The next desktop frame
        // re-enables it through the ordinary scene path.
        grid.modules.on('scene:before-render', ({ camera } = {}) => {
            if (this.session && camera?.layers) {
                camera.layers.disable(PLACED_WINDOW_PUNCH_LAYER);
            }
        });

        const xrSystem = globalThis.navigator?.xr;
        if (xrSystem && ctx?.addDOMListener) {
            ctx.addDOMListener(xrSystem, 'devicechange', () => {
                void this.api.refreshSupport();
            });
        }

        void this.api.refreshSupport();
    },

    onUpdate() {
        if (!this.session || !this.currentFrame || !this.interactions) return;
        this.interactions.update(this.currentFrame);
    },

    async onDisable() {
        this.enabled = false;
        await this.api.exit();
    },

    onEnable() {
        this.enabled = true;
        void this.api.refreshSupport();
    },

    async onUnload() {
        this.destroyed = true;
        await this.api.exit();
        this._releaseRuntimeResources();
        this._detachTransformGestures();
        this.grid = null;
        this.ctx = null;
    },

    _attachTransformGestures() {
        const world = this.grid?.modules?.get?.('core.ui')?.worldInteractions;
        if (!world) return false;
        if (this.transformGestures?.world === world && !this.transformGestures.destroyed) {
            return true;
        }
        this._detachTransformGestures();
        this.transformGestures = new TransformGestureManager(this.grid, world);
        this.transformGestures.init();
        return true;
    },

    _detachTransformGestures() {
        const manager = this.transformGestures;
        this.transformGestures = null;
        try { manager?.destroy?.(); } catch (error) {
            console.warn('[WebXR] Could not release the transform gesture adapter:', error);
        }
        return !!manager;
    },

    _registerModuleAction(grid, ctx) {
        const ui = grid.modules.get('core.ui')?.api;
        if (!ui?.registerModuleAction) return false;
        if (this._moduleActionRegistered) return true;
        const carried = ui.listModuleActions?.().some?.(
            (action) => action?.id === 'core.webxr:toggle'
        );
        if (carried) {
            this._moduleActionRegistered = true;
            return true;
        }
        const dispose = ui.registerModuleAction({
            id: 'core.webxr:toggle',
            label: 'Enter / Exit XR',
            description: 'Start immersive WebXR on Apple Vision Pro, Quest, or another compatible headset.',
            icon: '🥽',
            primary: true,
            order: 10,
            run: () => {
                // Keep requestSession in the original click activation while
                // containing the promise here; the module reports its own
                // actionable error instead of making ModuleActions duplicate it.
                void this.api.toggle().catch(() => {});
                return true;
            }
        }, { owner: grid.moduleId });
        if (!dispose) return false;
        this._moduleActionRegistered = true;
        const trackedDispose = () => {
            this._moduleActionRegistered = false;
            return dispose();
        };
        ctx?.use?.(trackedDispose);
        return true;
    },

    _registerConsoleCommand(grid, ctx) {
        const consoleApi = grid.modules.get('core.console')?.api;
        if (!consoleApi?.registerCommand) return false;
        const dispose = consoleApi.registerCommand(
            'xr',
            (args = []) => this._runConsoleCommand(args),
            'Inspect, enter, or exit WebXR',
            {
                owner: grid.moduleId,
                usage: 'xr [status|refresh|enter|exit]',
                examples: ['xr status', 'xr refresh', 'xr enter', 'xr exit'],
                category: 'XR'
            }
        );
        if (dispose) ctx?.use?.(dispose);
        return !!dispose;
    },

    _consoleLog(message, color = '#cbd5e1', level = 'log') {
        this.grid?.modules?.get?.('core.console')?.api?.log?.(message, color, level);
    },

    _runConsoleCommand(args) {
        const action = String(args[0] || 'status').trim().toLowerCase();
        if (action === 'status') {
            this._consoleLog(JSON.stringify(this.api.getStatus(), null, 2), '#67d8ef', 'info');
            return true;
        }
        if (action === 'refresh') {
            void this.api.refreshSupport().then((supported) => {
                this._consoleLog(
                    supported ? 'Immersive WebXR is supported.' : 'Immersive WebXR is unavailable.',
                    supported ? '#5ee6a8' : '#ffbd66',
                    supported ? 'info' : 'warn'
                );
            });
            return true;
        }
        if (action === 'enter') {
            void this.api.enter().catch((error) => {
                this._consoleLog(`Could not enter XR: ${errorMessage(error)}`, '#ff7272', 'error');
            });
            return true;
        }
        if (action === 'exit') {
            void this.api.exit();
            return true;
        }
        this._consoleLog('Usage: xr [status|refresh|enter|exit]', '#ffbd66', 'warn');
        return false;
    },

    _notify(message, duration = 4000) {
        this.grid?.modules?.get?.('core.ui')?.api?.showNotification?.(message, duration);
    },

    _emitStatus() {
        const status = this.api.getStatus();
        this.grid?.modules?.emit?.('webxr:status', status);
        return status;
    },

    _captureEntryCamera(sceneModule) {
        if (sceneModule?.api?.getCameraDirector?.()?.isNavigationSuspended?.()) {
            throw new Error('Exit the active authored camera before entering WebXR');
        }
        const previousCameraMode = sceneModule?.api?.getCameraMode?.() || 'first';
        const previousWalkMode = sceneModule?.api?.getWalkMode?.() === true;
        if (previousCameraMode !== 'first') {
            sceneModule?.api?.setCameraMode?.('first', { persist: false });
        }
        if (previousWalkMode) {
            sceneModule?.api?.setWalkMode?.(false, {
                persist: false,
                updatePreference: false
            });
        }
        const camera = sceneModule?.camera;
        if (!camera?.isCamera) {
            if (previousWalkMode) {
                sceneModule?.api?.setWalkMode?.(true, {
                    persist: false,
                    updatePreference: false
                });
            }
            if (previousCameraMode !== 'first') {
                sceneModule?.api?.setCameraMode?.(previousCameraMode, { persist: false });
            }
            return null;
        }
        try {
            camera.updateMatrixWorld?.(true);
            const position = new THREE.Vector3();
            const quaternion = new THREE.Quaternion();
            camera.getWorldPosition?.(position) || position.copy(camera.position);
            camera.getWorldQuaternion?.(quaternion) || quaternion.copy(camera.quaternion);
            const yawEuler = new THREE.Euler().setFromQuaternion(quaternion, 'YXZ');
            const yawQuaternion = new THREE.Quaternion().setFromEuler(
                new THREE.Euler(0, yawEuler.y, 0, 'YXZ')
            );
            return {
                camera,
                position: camera.position.clone(),
                quaternion: camera.quaternion.clone(),
                scale: camera.scale.clone(),
                previousCameraMode,
                previousWalkMode,
                desiredWorldPosition: position,
                desiredWorldYaw: yawQuaternion
            };
        } catch (error) {
            if (previousWalkMode) {
                sceneModule?.api?.setWalkMode?.(true, {
                    persist: false,
                    updatePreference: false
                });
            }
            if (previousCameraMode !== 'first') {
                sceneModule?.api?.setCameraMode?.(previousCameraMode, { persist: false });
            }
            throw error;
        }
    },

    _restoreEntryCamera() {
        const state = this.entryCameraState;
        this.entryCameraState = null;
        if (!state?.camera) return false;
        state.camera.position.copy(state.position);
        state.camera.quaternion.copy(state.quaternion);
        state.camera.scale.copy(state.scale);
        state.camera.updateMatrixWorld?.(true);
        const scene = this.grid?.modules?.get?.('core.scene');
        if (scene?.camera === state.camera || scene?.renderCamera === state.camera) {
            scene.api?.setWalkMode?.(state.previousWalkMode === true, {
                persist: false,
                updatePreference: false
            });
            scene.api?.resetMovement?.();
            if (state.previousCameraMode === 'third') {
                scene.api?.setCameraMode?.('third', { persist: false });
            }
        }
        return true;
    },

    _calibrateReferenceSpace(frame) {
        if (this.referenceSpaceCalibrated || !frame || !this.baseReferenceSpace
            || !this.entryCameraState?.desiredWorldPosition
            || !this.entryCameraState?.desiredWorldYaw) return false;
        const OffsetTransform = globalThis.XRRigidTransform;
        if (typeof OffsetTransform !== 'function'
            || typeof this.baseReferenceSpace.getOffsetReferenceSpace !== 'function'
            || typeof this.renderer?.xr?.setReferenceSpace !== 'function') {
            this.referenceSpaceCalibrated = true;
            this.referenceSpaceAligned = false;
            this.grid?.modules?.emit?.('webxr:reference-space-calibrated', {
                aligned: false,
                reason: 'offset-reference-space-unavailable'
            });
            this._emitStatus();
            return false;
        }

        let pose = null;
        try { pose = frame.getViewerPose?.(this.baseReferenceSpace) || null; } catch { return false; }
        const viewerMatrix = matrixFromXRPose(pose, new THREE.Matrix4());
        if (!viewerMatrix) return false;

        const viewerPosition = new THREE.Vector3();
        const viewerQuaternion = new THREE.Quaternion();
        viewerMatrix.decompose(viewerPosition, viewerQuaternion, new THREE.Vector3());
        viewerQuaternion.normalize();
        const viewerEuler = new THREE.Euler().setFromQuaternion(viewerQuaternion, 'YXZ');
        const viewerYaw = new THREE.Quaternion().setFromEuler(
            new THREE.Euler(0, viewerEuler.y, 0, 'YXZ')
        );
        // Reorient only the tracked yaw into the desktop camera's yaw. The
        // viewer's physical pitch and roll stay intact instead of being baked
        // out of the first immersive frame.
        const desiredQuaternion = this.entryCameraState.desiredWorldYaw.clone()
            .multiply(viewerYaw.invert())
            .multiply(viewerQuaternion)
            .normalize();
        const desiredWorldMatrix = new THREE.Matrix4().compose(
            this.entryCameraState.desiredWorldPosition,
            desiredQuaternion,
            new THREE.Vector3(1, 1, 1)
        );

        // pose(newSpace) = inverse(originOffset) * pose(baseSpace). Choose an
        // origin whose inverse maps the first tracked head pose onto Grid's
        // pre-session camera position and yaw while retaining physical
        // pitch/roll so the virtual horizon remains comfortable.
        const originMatrix = viewerMatrix.clone().multiply(desiredWorldMatrix.clone().invert());
        const position = new THREE.Vector3();
        const quaternion = new THREE.Quaternion();
        originMatrix.decompose(position, quaternion, new THREE.Vector3());
        quaternion.normalize();
        try {
            const offset = new OffsetTransform(
                { x: position.x, y: position.y, z: position.z, w: 1 },
                { x: quaternion.x, y: quaternion.y, z: quaternion.z, w: quaternion.w }
            );
            const referenceSpace = this.baseReferenceSpace.getOffsetReferenceSpace(offset);
            this.renderer?.xr?.setReferenceSpace?.(referenceSpace);
            this.referenceSpace = referenceSpace;
            this.interactions?.setReferenceSpace?.(referenceSpace);
            this.referenceSpaceCalibrated = true;
            this.referenceSpaceAligned = true;
            this.grid?.modules?.emit?.('webxr:reference-space-calibrated', {
                aligned: true,
                position: {
                    x: this.entryCameraState.desiredWorldPosition.x,
                    y: this.entryCameraState.desiredWorldPosition.y,
                    z: this.entryCameraState.desiredWorldPosition.z
                }
            });
            this._emitStatus();
            return true;
        } catch (error) {
            console.warn('[WebXR] Could not align XR with the current Grid camera:', error);
            this.referenceSpaceCalibrated = true;
            this.referenceSpaceAligned = false;
            this.grid?.modules?.emit?.('webxr:reference-space-calibrated', {
                aligned: false,
                reason: errorMessage(error)
            });
            this._emitStatus();
            return false;
        }
    },

    _prepareXRFrameInput() {
        // The headset owns navigation while presenting. Clear any keyboard,
        // pointer-lock, touch, or residual camera motion before core.scene runs
        // in this XR frame. Walk Mode is temporarily disabled for the session,
        // so this does not fight its gravity/controller path.
        const input = this.grid?.modules?.get?.('core.input');
        try { input?.controller?._releaseAllInputState?.(); } catch { /* input may be reloading */ }
        const scene = this.grid?.modules?.get?.('core.scene');
        scene?.velocity?.set?.(0, 0, 0);
        if (scene?.freeLookDelta) {
            scene.freeLookDelta.x = 0;
            scene.freeLookDelta.y = 0;
        }
    },

    _inactiveSessionDependency() {
        for (const id of DEPENDENCY_SESSION_BOUNDARIES) {
            const state = this.grid?.modules?.getState?.(id);
            if (state !== 'active') return { id, state: state || 'unavailable' };
        }
        return null;
    },

    _sessionDependencyError() {
        const dependency = this._inactiveSessionDependency();
        return dependency
            ? new Error(
                `WebXR requires '${dependency.id}' to be active; it is ${dependency.state}`
            )
            : null;
    },

    _prepareForDependencyUnload(id) {
        // Stop XR callbacks synchronously before the dependency starts tearing
        // down. Keep Engine's external-driver lease until the session end path,
        // otherwise the desktop rAF loop would resume while XR is still active.
        this.interactions?.destroy?.({ cancelActive: true });
        this.interactions = null;
        try { this.renderer?.setAnimationLoop?.(null); } catch { /* renderer is leaving */ }
        void this.api.exit();
    },

    _releaseRuntimeResources() {
        this.interactions?.destroy?.({ cancelActive: true });
        this.interactions = null;
        this.currentFrame = null;

        const release = this.releaseFrameDriver;
        this.releaseFrameDriver = null;
        this.frameDriverToken = null;
        if (release) {
            try { release(); } catch (error) {
                console.warn('[WebXR] Could not release the XR frame driver:', error);
            }
        } else {
            try { this.renderer?.setAnimationLoop?.(null); } catch { /* already disposed */ }
        }
    },

    async _configureSession(session) {
        if (this.destroyed || !this.enabled) {
            throw new Error('The WebXR module is not active');
        }
        const dependencyError = this._sessionDependencyError();
        if (dependencyError) throw dependencyError;
        const scene = this.grid?.modules?.get?.('core.scene');
        const renderer = scene?.renderer;
        if (!renderer?.xr || typeof renderer.setAnimationLoop !== 'function') {
            throw new Error('Grid\'s active scene renderer is not WebXR-capable');
        }
        this.entryCameraState = this._captureEntryCamera(scene);
        if (!this.entryCameraState) {
            throw new Error("Grid's navigation camera is unavailable");
        }
        this.session = session;
        this.renderer = renderer;
        this.sessionEndHandler = () => {
            void this._teardownSession(session);
        };

        // Stop Grid's ordinary window/worker cadence before Three begins the XR
        // session. Rendering an XR framebuffer from an unrelated window rAF is
        // invalid; the compositor callback below becomes the only engine driver
        // once setSession() has completed.
        const token = Object.freeze({ generation: Symbol('core.webxr-frame-driver') });
        let stepXRFrame = null;
        const release = this.grid.engine?.acquireFrameDriver?.(token, (step) => {
            stepXRFrame = step;
            return () => renderer.setAnimationLoop(null);
        });
        if (typeof release !== 'function' || typeof stepXRFrame !== 'function') {
            throw new Error('Grid could not hand the update loop to the WebXR compositor');
        }
        this.frameDriverToken = token;
        this.releaseFrameDriver = release;

        const assertSessionCurrent = () => {
            if (this.session !== session || renderer.xr.getSession?.() !== session
                || this.destroyed || !this.enabled) {
                throw new Error('The WebXR session was superseded during startup');
            }
        };

        renderer.xr.enabled = true;
        renderer.xr.setReferenceSpaceType?.(REFERENCE_SPACE);
        // Three's renderer-level loop must be installed before setSession().
        // renderer.setAnimationLoop() always starts its ordinary window rAF;
        // Three stops that driver from its `sessionstart` listener and then runs
        // the same callback from XRSession.requestAnimationFrame. Installing it
        // after setSession() would restart a second window loop beside WebXR.
        renderer.setAnimationLoop((time, frame) => {
            if (this.session !== session || this.destroyed || !this.enabled) return;
            this._calibrateReferenceSpace(frame);
            this._prepareXRFrameInput();
            this.currentFrame = frame || null;
            try {
                stepXRFrame(time, frame);
            } finally {
                this.currentFrame = null;
            }
        });
        await renderer.xr.setSession(session);
        session.addEventListener?.('end', this.sessionEndHandler, { once: true });
        assertSessionCurrent();

        this.baseReferenceSpace = renderer.xr.getReferenceSpace?.()
            || await session.requestReferenceSpace(REFERENCE_SPACE);
        assertSessionCurrent();
        if (!this.baseReferenceSpace) {
            throw new Error('The WebXR session did not provide a local-floor reference space');
        }
        this.referenceSpace = this.baseReferenceSpace;
        this.referenceSpaceCalibrated = false;
        this.referenceSpaceAligned = null;
        if (!this._attachTransformGestures()) {
            throw new Error("Grid's permission-aware object transform surface is unavailable");
        }
        this.interactions = new XRInteractionManager({
            grid: this.grid,
            session,
            referenceSpace: this.referenceSpace,
            transformGestures: this.transformGestures
        }).start();

        this.lastError = null;
        this.sessionAnnounced = true;
        const status = this._emitStatus();
        this.grid?.modules?.emit?.('webxr:session-started', status);
        this._notify('Entered WebXR. Pinch or use hand select to grab; Quest controllers use grip/squeeze.', 6500);
        return true;
    },

    async _teardownSession(session) {
        if (this.teardownPromise) return this.teardownPromise;
        this.teardownPromise = (async () => {
            if (this.session !== session) return false;
            this._releaseRuntimeResources();
            session.removeEventListener?.('end', this.sessionEndHandler);
            this.sessionEndHandler = null;

            const renderer = this.renderer;
            const announced = this.sessionAnnounced;
            this.sessionAnnounced = false;
            this.renderer = null;
            this.referenceSpace = null;
            this.session = null;
            // Three r160 performs its XR framebuffer, size, and controller
            // cleanup from its own session `end` listener. Our listener is
            // registered after renderer.xr.setSession(), so that cleanup runs
            // before this path. Calling setSession(null) here would skip those
            // end-listener responsibilities in r160 rather than duplicating them.
            if (renderer?.xr) renderer.xr.enabled = false;
            this._restoreEntryCamera();
            this.baseReferenceSpace = null;
            this.referenceSpaceCalibrated = false;
            this.referenceSpaceAligned = null;
            const status = this._emitStatus();
            if (announced) this.grid?.modules?.emit?.('webxr:session-ended', status);
            return true;
        })().finally(() => {
            this.teardownPromise = null;
        });
        return this.teardownPromise;
    },

    api: {
        async refreshSupport() {
            const revision = ++this.supportRevision;
            const xr = globalThis.navigator?.xr;
            this.checkingSupport = true;
            this.lastError = null;
            this._emitStatus();
            if (!xr?.isSessionSupported) {
                if (revision !== this.supportRevision || this.destroyed) return false;
                this.supported = false;
                this.checkingSupport = false;
                this._emitStatus();
                return false;
            }
            try {
                const supported = await xr.isSessionSupported(SESSION_MODE);
                if (revision !== this.supportRevision || this.destroyed) {
                    return this.supported === true;
                }
                this.supported = supported === true;
                return this.supported;
            } catch (error) {
                if (revision !== this.supportRevision || this.destroyed) {
                    return this.supported === true;
                }
                this.supported = false;
                this.lastError = errorMessage(error);
                return false;
            } finally {
                if (revision === this.supportRevision && !this.destroyed) {
                    this.checkingSupport = false;
                    this._emitStatus();
                }
            }
        },

        enter() {
            if (!this.enabled || this.destroyed) {
                const error = new Error('The WebXR module is disabled or unloading');
                this.lastError = error.message;
                this._emitStatus();
                return Promise.reject(error);
            }
            if (this.session) return Promise.resolve(true);
            if (this.enterPromise) return this.enterPromise;
            const dependencyError = this._sessionDependencyError();
            if (dependencyError) {
                this.lastError = dependencyError.message;
                this._emitStatus();
                return Promise.reject(dependencyError);
            }
            const xr = globalThis.navigator?.xr;
            if (!xr?.requestSession) {
                const secureHint = globalThis.isSecureContext === false
                    ? ' WebXR requires HTTPS; use Grid Mobile access or a private HTTPS proxy.'
                    : '';
                const error = new Error(`This browser does not expose WebXR.${secureHint}`);
                this.lastError = error.message;
                this._emitStatus();
                return Promise.reject(error);
            }
            if (this.supported === false) {
                const error = new Error('This browser or device does not support immersive WebXR');
                this.lastError = error.message;
                this._emitStatus();
                return Promise.reject(error);
            }

            // requestSession is intentionally invoked before any await so the
            // Cyberdeck/module-action click retains transient user activation.
            let request;
            try {
                request = xr.requestSession(SESSION_MODE, {
                    requiredFeatures: [REFERENCE_SPACE],
                    optionalFeatures: ['hand-tracking', 'bounded-floor']
                });
            } catch (error) {
                this.lastError = errorMessage(error);
                this._emitStatus();
                return Promise.reject(error);
            }

            this.enterPromise = Promise.resolve(request)
                .then((session) => this._configureSession(session).catch(async (error) => {
                    try { await session.end?.(); } catch { /* best-effort rollback */ }
                    await this._teardownSession(session);
                    throw error;
                }))
                .catch((error) => {
                    this.lastError = errorMessage(error);
                    this._emitStatus();
                    this._notify(`Could not enter WebXR: ${this.lastError}`, 6500);
                    throw error;
                })
                .finally(() => {
                    this.enterPromise = null;
                });
            return this.enterPromise;
        },

        exit() {
            if (this.exitPromise) return this.exitPromise;
            const session = this.session;
            if (!session) return Promise.resolve(false);
            this.exitPromise = (async () => {
                try {
                    await session.end();
                } catch (error) {
                    console.warn('[WebXR] Session end failed; forcing local teardown:', error);
                }
                await this._teardownSession(session);
                return true;
            })().finally(() => {
                this.exitPromise = null;
            });
            return this.exitPromise;
        },

        toggle() {
            return this.session ? this.api.exit() : this.api.enter();
        },

        isSupported() {
            return this.supported === true;
        },

        isPresenting() {
            return !!this.session;
        },

        getSession() {
            return this.session;
        },

        getHands() {
            return this.interactions?.getHands?.() || [];
        },

        getStatus() {
            const session = this.session;
            const inputs = this.interactions?.getInputSummary?.()
                || summarizeXRInputSources(session);
            return clonePlain({
                available: !!globalThis.navigator?.xr,
                enabled: this.enabled && !this.destroyed,
                secureContext: globalThis.isSecureContext === true,
                supported: this.supported,
                checkingSupport: this.checkingSupport,
                presenting: !!session,
                mode: session ? SESSION_MODE : null,
                referenceSpace: session ? REFERENCE_SPACE : null,
                referenceSpaceCalibrated: session ? this.referenceSpaceCalibrated : false,
                referenceSpaceAligned: session ? this.referenceSpaceAligned : null,
                enabledFeatures: Array.from(session?.enabledFeatures || []),
                inputSources: inputs,
                trackedHands: this.interactions?.getHands?.().length || 0,
                lastError: this.lastError
            }, {
                available: false,
                enabled: false,
                secureContext: false,
                supported: false,
                checkingSupport: false,
                presenting: false,
                mode: null,
                referenceSpace: null,
                referenceSpaceCalibrated: false,
                referenceSpaceAligned: null,
                enabledFeatures: [],
                inputSources: summarizeXRInputSources(null),
                trackedHands: 0,
                lastError: 'Could not serialize WebXR status'
            });
        }
    }
};
