// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { XRLocomotion } from './XRLocomotion.js';
import { XRAvatarTracking } from './XRAvatarTracking.js';
import { XRPanelManager } from './XRPanelManager.js';
import { TransformGestureManager } from '../ui/TransformGestureManager.js';
import { FLATLAND_WIDGET_ID } from '../ui/FlatlandWidget.js';
import { PLACED_WINDOW_PUNCH_LAYER } from '../ui/WindowManager.js';
import {
    XRInteractionManager,
    matrixFromXRPose,
    summarizeXRInputSources
} from './XRInteractionManager.js';

const SESSION_MODE = 'immersive-vr';
const REFERENCE_SPACE = 'local-floor';
export const WEBXR_WIDGET_KIND = 'core.webxr:launcher';
export const WEBXR_WIDGET_ID = 'core.webxr:launcher';
const LAUNCHER_SIZE = 48;
const LAUNCHER_GAP = 10;
const LAUNCHER_EDGE = 20;
const LAUNCHER_SNAP_DISTANCE = 88;
const LAUNCHER_DRAG_THRESHOLD = 5;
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

function installLauncherStyles(ctx) {
    const documentRef = globalThis.document;
    if (!documentRef?.head?.appendChild || !documentRef?.createElement) return;
    documentRef.getElementById?.('grid-webxr-styles')?.remove();
    const style = documentRef.createElement('style');
    style.id = 'grid-webxr-styles';
    style.textContent = `
        .grid-webxr-widget { width: ${LAUNCHER_SIZE}px; }
        .grid-webxr-launcher {
            position:relative;
            display:grid;
            place-items:center;
            width:${LAUNCHER_SIZE}px;
            height:${LAUNCHER_SIZE}px;
            padding:0;
            color:#8de8ff;
            background:rgba(15,20,31,.94);
            border:1px solid rgba(94,216,255,.46);
            border-radius:50%;
            box-shadow:0 6px 24px rgba(0,0,0,.38), 0 0 20px rgba(94,216,255,.08);
            cursor:pointer;
            transition:border-color 120ms ease, color 120ms ease, transform 120ms ease,
                box-shadow 120ms ease, background 120ms ease, opacity 120ms ease;
        }
        .grid-webxr-launcher:hover:not([aria-disabled="true"]) {
            color:#d1f7ff;
            border-color:rgba(94,216,255,.9);
            transform:translateY(-1px);
            box-shadow:0 8px 28px rgba(0,0,0,.44), 0 0 22px rgba(94,216,255,.18);
        }
        .grid-webxr-launcher:focus-visible {
            outline:2px solid #8de8ff;
            outline-offset:3px;
        }
        .grid-webxr-launcher[aria-disabled="true"] { cursor:grab;opacity:.48; }
        .grid-webxr-launcher[aria-disabled="true"]:active { cursor:grabbing; }
        .grid-webxr-launcher[data-state="presenting"] {
            color:#a7f3d0;
            background:rgba(8,45,37,.95);
            border-color:rgba(110,231,183,.86);
            box-shadow:0 6px 24px rgba(0,0,0,.38), 0 0 24px rgba(52,211,153,.25);
        }
        .grid-webxr-launcher[data-state="checking"] .grid-webxr-status {
            background:#fbbf24;
            animation:grid-webxr-pulse 900ms ease-in-out infinite alternate;
        }
        .grid-webxr-launcher[data-state="presenting"] .grid-webxr-status {
            background:#34d399;
            box-shadow:0 0 8px rgba(52,211,153,.9);
        }
        .grid-webxr-launcher[data-state="unavailable"] .grid-webxr-status,
        .grid-webxr-launcher[data-state="disabled"] .grid-webxr-status {
            background:#94a3b8;
        }
        .grid-webxr-launcher svg { width:25px;height:25px;pointer-events:none; }
        .grid-webxr-status {
            position:absolute;
            right:5px;
            bottom:5px;
            width:7px;
            height:7px;
            border:2px solid rgba(15,20,31,.96);
            border-radius:50%;
            background:#5ee6a8;
            pointer-events:none;
        }
        @keyframes grid-webxr-pulse { from { opacity:.45; } to { opacity:1; } }
    `;
    documentRef.head.appendChild(style);
    ctx?.use?.(() => {
        if (style.isConnected) style.remove();
    });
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
        this.locomotion = null;
        this.avatarTracking = null;
        this.panel = null;
        this.lastFrameTime = null;
        this.pendingPanelToggle = false;
        this.inputActionDisposers = [];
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
        this._launcherKindRegistered = false;
        this._launcherWidget = null;
        this._launcherButton = null;
        this._launcherDrag = null;
        this._launcherDragListeners = null;
        this._suppressLauncherClick = false;

        for (const key of Object.keys(this.api)) {
            if (typeof this.api[key] === 'function') this.api[key] = this.api[key].bind(this);
        }

        this._moduleActionRegistered = false;
        installLauncherStyles(ctx);
        this._attachTransformGestures();
        this._registerModuleAction(grid, ctx);
        this._registerLauncherWidget(grid, ctx);
        this._registerConsoleCommand(grid, ctx);
        this._registerInputActions();
        grid.modules.on('module:before-unload', ({ id } = {}) => {
            if (DEPENDENCY_SESSION_BOUNDARIES.has(id)) {
                if (this.session) this._prepareForDependencyUnload(id);
                if (id === 'core.ui') {
                    this._moduleActionRegistered = false;
                    this._launcherKindRegistered = false;
                    this._launcherWidget = null;
                    this._launcherButton = null;
                    this._detachLauncherDragListeners();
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
            if (id === 'core.input') this._registerInputActions();
            if (id === 'core.ui') {
                this._attachTransformGestures();
                this._registerModuleAction(this.grid, this.ctx);
                this._registerLauncherWidget(this.grid, this.ctx);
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
        this.panel?.update(this.currentFrame);
    },

    async onDisable() {
        this.enabled = false;
        this._syncLauncher();
        await this.api.exit();
    },

    onEnable() {
        this.enabled = true;
        this._syncLauncher();
        void this.api.refreshSupport();
    },

    async onUnload() {
        this.destroyed = true;
        await this.api.exit();
        this._releaseRuntimeResources();
        this._detachLauncherDragListeners();
        this._launcherDrag = null;
        this._launcherWidget = null;
        this._launcherButton = null;
        this._detachTransformGestures();
        for (const dispose of this.inputActionDisposers || []) dispose();
        this.inputActionDisposers = [];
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

    _registerInputActions() {
        const input = this.grid?.modules?.get?.('core.input')?.api;
        if (!input?.registerAction || !input.on) return;
        for (const dispose of this.inputActionDisposers || []) dispose();
        this.inputActionDisposers = [];
        for (const [action, run] of [
            ['xrToggleMovementMode', () => this.api.toggleMovementMode()],
            ['xrTogglePanel', () => this.api.togglePanel()]
        ]) {
            const callback = (event) => {
                if (this.session && !event?.repeat) run();
            };
            const dispose = input.registerAction(action, { owner: 'core.webxr' });
            input.on(action, callback);
            this.inputActionDisposers.push(() => {
                this.grid?.modules?.get?.('core.input')?.api?.off?.(action, callback);
                dispose?.();
            });
        }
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
            icon: 'grid:gamepad',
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

    _registerLauncherWidget(grid, ctx) {
        const ui = grid.modules.get('core.ui')?.api;
        if (!ui?.registerWidgetKind || !ui?.createWidget) return false;

        const restored = ui.getWidget?.(WEBXR_WIDGET_ID);
        if (restored) {
            this._launcherKindRegistered = true;
            this._launcherWidget = restored;
            this._syncLauncher();
            return true;
        }

        if (!this._launcherKindRegistered) {
            const dispose = ui.registerWidgetKind(
                WEBXR_WIDGET_KIND,
                () => this._buildLauncherWidgetOptions(),
                {
                    owner: grid.moduleId,
                    label: 'WebXR button',
                    description: 'Round launcher for entering or leaving immersive WebXR.',
                    defaultPlacement: 'bottom-right',
                    defaultVisible: !!globalThis.navigator?.xr,
                    configurable: true
                }
            );
            if (!dispose) return false;
            this._launcherKindRegistered = true;
            ctx?.use?.(dispose);
        }

        this._launcherWidget = ui.createWidget({
            id: WEBXR_WIDGET_ID,
            kind: WEBXR_WIDGET_KIND,
            params: {}
        });
        this._syncLauncher();
        return !!this._launcherWidget;
    },

    _buildLauncherWidgetOptions() {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'grid-webxr-launcher';
        button.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
                aria-hidden="true">
                <path d="M4.5 9.5c.35-1.5 1.45-2.5 3-2.5h9c1.55 0 2.65 1 3 2.5l.65 3.05A2 2 0 0 1 18.2 15h-2.05a2 2 0 0 1-1.66-.89l-.83-1.25a2 2 0 0 0-3.32 0l-.83 1.25A2 2 0 0 1 7.85 15H5.8a2 2 0 0 1-1.95-2.45Z"/>
                <path d="M8 10.5h.01M16 10.5h.01"/>
            </svg>
            <span class="grid-webxr-status" aria-hidden="true"></span>
        `;
        button.addEventListener('mousedown', (event) => this._beginLauncherDrag(event));
        button.addEventListener('click', (event) => {
            if (this._suppressLauncherClick) {
                this._suppressLauncherClick = false;
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            if (button.dataset.actionDisabled === 'true') {
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            // Keep requestSession inside the original button activation.
            void this.api.toggle().catch(() => {});
        });
        this._launcherButton = button;
        this._syncLauncher();

        return {
            chrome: 'bare',
            content: button,
            width: LAUNCHER_SIZE,
            className: 'grid-webxr-widget',
            ariaLabel: 'Enter or exit WebXR',
            cornerSnapping: {
                size: LAUNCHER_SIZE,
                gap: LAUNCHER_GAP,
                edge: LAUNCHER_EDGE,
                snapDistance: LAUNCHER_SNAP_DISTANCE
            },
            // Both of these switch what the local camera is, so the headset
            // starts stacked behind the Flatland button instead of claiming a
            // slot of its own. Dragging it out gives it one.
            groupLeadId: FLATLAND_WIDGET_ID,
            contextMenuItems: (widget) => [{
                label: 'Hide WebXR button',
                icon: 'grid:close',
                action: () => widget.hide()
            }],
            onCreate: (widget) => {
                this._launcherWidget = widget;
                this._syncLauncher();
            },
            onDestroy: (widget) => {
                this._detachLauncherDragListeners();
                this._launcherDrag = null;
                if (this._launcherWidget === widget) this._launcherWidget = null;
                if (this._launcherButton === button) this._launcherButton = null;
            }
        };
    },

    _syncLauncher(status = null) {
        const button = this._launcherButton;
        if (!button) return false;
        const current = status || this.api.getStatus();
        let label = 'Enter WebXR';
        let state = 'ready';
        let disabled = false;

        if (current.presenting) {
            label = 'Exit WebXR';
            state = 'presenting';
        } else if (!current.enabled) {
            label = 'WebXR module is paused';
            state = 'disabled';
            disabled = true;
        } else if (current.checkingSupport) {
            label = 'Checking WebXR support';
            state = 'checking';
            disabled = true;
        } else if (!current.available || current.supported === false) {
            label = current.secureContext
                ? 'Immersive WebXR is unavailable on this device'
                : 'WebXR requires a trusted HTTPS address';
            state = 'unavailable';
            disabled = true;
        }

        button.disabled = false;
        button.dataset.state = state;
        button.dataset.actionDisabled = disabled ? 'true' : 'false';
        button.title = label;
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-disabled', disabled ? 'true' : 'false');
        button.setAttribute('aria-pressed', current.presenting ? 'true' : 'false');
        return true;
    },

    _beginLauncherDrag(event) {
        const widgetManager = this.grid?.modules?.get('core.ui')?.widgetManager;
        const widget = widgetManager?.get?.(WEBXR_WIDGET_ID);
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
            if (travelled < LAUNCHER_DRAG_THRESHOLD) return;
            drag.moved = true;
            const rect = drag.widget.el.getBoundingClientRect();
            drag.offsetX = drag.startX - rect.left;
            drag.offsetY = drag.startY - rect.top;
            drag.widget.el.classList.add('grid-widget--dragging');
        }
        const layerRect = drag.widgetManager.layer?.getBoundingClientRect?.()
            || { left: 0, top: 0 };
        drag.widgetManager.setPosition(
            WEBXR_WIDGET_ID,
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
            WEBXR_WIDGET_ID,
            { distance: LAUNCHER_SNAP_DISTANCE, grouping: true }
        )) {
            drag.widgetManager.setPosition(
                WEBXR_WIDGET_ID,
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

    _registerConsoleCommand(grid, ctx) {
        const consoleApi = grid.modules.get('core.console')?.api;
        if (!consoleApi?.registerCommand) return false;
        const dispose = consoleApi.registerCommand(
            'xr',
            (args = []) => this._runConsoleCommand(args),
            'Inspect, enter, or exit WebXR',
            {
                owner: grid.moduleId,
                usage: 'xr [status|refresh|enter|exit|walk|fly|panel]',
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
        if (action === 'walk' || action === 'fly') return this.api.setMovementMode(action);
        if (action === 'panel') return this.api.togglePanel();
        this._consoleLog('Usage: xr [status|refresh|enter|exit|walk|fly|panel]', '#ffbd66', 'warn');
        return false;
    },

    _notify(message, duration = 4000) {
        this.grid?.modules?.get?.('core.ui')?.api?.showNotification?.(message, duration);
    },

    _emitStatus() {
        const status = this.api.getStatus();
        this._syncLauncher(status);
        this.grid?.modules?.emit?.('webxr:status', status);
        return status;
    },

    _captureEntryCamera(sceneModule) {
        if (sceneModule?.api?.getCameraDirector?.()?.isNavigationSuspended?.()) {
            throw new Error('Exit the active authored camera before entering WebXR');
        }
        const previousViewMode = sceneModule?.api?.getViewMode?.() || 'spatial';
        const previousCameraMode = sceneModule?.api?.getCameraMode?.() || 'first';
        const previousWalkMode = sceneModule?.api?.getWalkMode?.() === true;
        const entryPlayerPose = sceneModule?.api?.getPlayerPose?.();
        if (previousViewMode === 'flatland') {
            sceneModule?.api?.setViewMode?.('spatial', { persist: false });
        }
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
            if (previousViewMode === 'flatland') {
                sceneModule?.api?.setViewMode?.('flatland', { persist: false });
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
                previousViewMode,
                previousCameraMode,
                previousWalkMode,
                previousPlayerYaw: sceneModule.spatialPlayerYaw,
                desiredWorldPosition: position,
                desiredFloorY: previousWalkMode && Number.isFinite(entryPlayerPose?.position?.y)
                    ? entryPlayerPose.position.y : null,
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
            if (previousViewMode === 'flatland') {
                sceneModule?.api?.setViewMode?.('flatland', { persist: false });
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
            scene.spatialPlayerYaw = state.previousPlayerYaw;
            scene.api?.setWalkMode?.(state.previousWalkMode === true, {
                persist: false,
                updatePreference: false
            });
            scene.api?.resetMovement?.();
            if (state.previousCameraMode === 'third') {
                scene.api?.setCameraMode?.('third', { persist: false });
            }
            if (state.previousViewMode === 'flatland') {
                scene.api?.setViewMode?.('flatland', { persist: false });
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
        const desiredWorldPosition = this.entryCameraState.desiredWorldPosition.clone();
        // Desktop eye offsets are avatar-dependent. In Walk mode align the
        // physical floor to the player's feet, rather than embedding the XR
        // capsule below the floor when the desktop eye height is shorter.
        if (Number.isFinite(this.entryCameraState.desiredFloorY)) {
            desiredWorldPosition.y = this.entryCameraState.desiredFloorY + viewerPosition.y;
        }
        const desiredWorldMatrix = new THREE.Matrix4().compose(
            desiredWorldPosition,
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
                    x: desiredWorldPosition.x,
                    y: desiredWorldPosition.y,
                    z: desiredWorldPosition.z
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

    _setReferenceSpace(space) {
        if (!space) return;
        this.referenceSpace = space;
        this.renderer?.xr?.setReferenceSpace?.(space);
        this.interactions?.setReferenceSpace?.(space);
        this.panel?.setReferenceSpace?.(space);
    },

    _syncTrackedCamera(frame) {
        const scene = this.grid?.modules?.get?.('core.scene');
        const camera = scene?.camera;
        if (!camera?.isCamera) return false;
        let pose;
        try { pose = frame.getViewerPose(this.referenceSpace); } catch { return false; }
        const matrix = matrixFromXRPose(pose);
        if (!matrix) return false;
        if (camera.parent) {
            camera.parent.updateWorldMatrix(true, false);
            matrix.premultiply(camera.parent.matrixWorld.clone().invert());
        }
        matrix.decompose(camera.position, camera.quaternion, new THREE.Vector3());
        camera.updateMatrixWorld(true);
        scene.spatialPlayerYaw = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ').y;
        return true;
    },

    _stepImmersiveFrame(time, frame, stepXRFrame) {
        if (!frame) return;
        // Three samples eye cameras before this callback. Let the first
        // calibrated space take effect before rendering or sampling inputs.
        if (this._calibrateReferenceSpace(frame)) {
            this.panel?.setReferenceSpace(this.referenceSpace);
            this.lastFrameTime = time;
            return;
        }
        const delta = this.lastFrameTime == null ? 0
            : Math.min(0.05, Math.max(0, (time - this.lastFrameTime) / 1000));
        this.lastFrameTime = time;
        this._prepareXRFrameInput();
        this._syncTrackedCamera(frame);
        this.currentFrame = frame;
        try {
            if (this.pendingPanelToggle) {
                this.pendingPanelToggle = false;
                this.panel?.toggle(frame);
            }
            this.avatarTracking?.update(frame, this.referenceSpace, this.session);
            stepXRFrame(time, frame);
            // Locomotion changes next frame's space, after this frame's eyes,
            // avatar, rays and object previews have all used the same space.
            const next = this.locomotion?.update(frame, this.referenceSpace,
                this.baseReferenceSpace, delta, this.session);
            if (next && next !== this.referenceSpace) this._setReferenceSpace(next);
        } finally {
            this.currentFrame = null;
        }
    },

    _releaseImmersiveControls() {
        this.panel?.destroy();
        this.panel = null;
        this.avatarTracking?.destroy();
        this.avatarTracking = null;
        this.locomotion?.destroy();
        this.locomotion = null;
        this.pendingPanelToggle = false;
        this.lastFrameTime = null;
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
        this._releaseImmersiveControls?.();
        try { this.renderer?.setAnimationLoop?.(null); } catch { /* renderer is leaving */ }
        void this.api.exit();
    },

    _releaseRuntimeResources() {
        this.interactions?.destroy?.({ cancelActive: true });
        this.interactions = null;
        this._releaseImmersiveControls?.();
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
            this._stepImmersiveFrame(time, frame, stepXRFrame);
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
        this.locomotion = new XRLocomotion({
            scene,
            mode: this.entryCameraState.previousWalkMode ? 'walk' : 'fly',
            onTogglePanel: () => { this.pendingPanelToggle = true; },
            onModeChanged: () => this._emitStatus()
        });
        this.avatarTracking = new XRAvatarTracking(this.grid);
        this.panel = new XRPanelManager({
            grid: this.grid, session, referenceSpace: this.referenceSpace,
            toggleMovementMode: () => this.api.toggleMovementMode(),
            getMovementMode: () => this.locomotion?.mode,
            exit: () => this.api.exit()
        });
        this.panel.show();
        this.interactions = new XRInteractionManager({
            grid: this.grid,
            session,
            referenceSpace: this.referenceSpace,
            transformGestures: this.transformGestures,
            panel: this.panel
        }).start();

        this.lastError = null;
        this.sessionAnnounced = true;
        const status = this._emitStatus();
        this.grid?.modules?.emit?.('webxr:session-started', status);
        this._notify('Entered WebXR. Left stick moves; right stick turns. Right primary button switches walk/fly; left primary opens controls.', 6500);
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

        setMovementMode(mode) {
            return this.locomotion?.setMode(mode) || false;
        },

        toggleMovementMode() {
            return this.locomotion?.toggleMode() || false;
        },

        togglePanel() {
            if (!this.session || !this.panel) return false;
            this.pendingPanelToggle = !this.pendingPanelToggle;
            return true;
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
                inputProfiles: Array.from(session?.inputSources || []).slice(0, 16).map(source => ({
                    handedness: source.handedness,
                    targetRayMode: source.targetRayMode,
                    profiles: Array.from(source.profiles || []).slice(0, 8),
                    gamepadMapping: source.gamepad?.mapping || null
                })),
                trackedHands: this.interactions?.getHands?.().length || 0,
                locomotion: this.locomotion?.getStatus() || null,
                panelVisible: this.panel?.visible === true,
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
