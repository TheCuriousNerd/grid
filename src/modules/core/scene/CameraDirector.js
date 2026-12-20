// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

export const CAMERA_ACTIVATION_POLICIES = Object.freeze([
    'manual',
    'timeline',
    'automatic'
]);

export const CAMERA_CLEAR_MODES = Object.freeze(['space', 'color', 'transparent']);

const POLICY_SET = new Set(CAMERA_ACTIVATION_POLICIES);
const CLEAR_MODE_SET = new Set(CAMERA_CLEAR_MODES);
const MAX_BLEND_SECONDS = 60;

export function setLayerAwareRaycasterFromCamera(raycaster, coordinates, camera) {
    if (!raycaster?.setFromCamera || !camera?.isCamera) return false;
    if (raycaster.layers && camera.layers) raycaster.layers.mask = camera.layers.mask;
    raycaster.setFromCamera(coordinates, camera);
    return true;
}

function finite(value, fallback = 0) {
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
}

function clone(value, fallback = null) {
    if (value === undefined) return fallback;
    try {
        return structuredClone(value);
    } catch {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return fallback;
        }
    }
}

function projectionKind(camera) {
    if (camera?.isOrthographicCamera) return 'orthographic';
    if (camera?.isPerspectiveCamera) return 'perspective';
    return 'camera';
}

function normalizedClear(raw = {}) {
    const mode = CLEAR_MODE_SET.has(raw.mode) ? raw.mode : 'space';
    return {
        mode,
        color: typeof raw.color === 'string' && /^#[a-f0-9]{6}(?:[a-f0-9]{2})?$/i.test(raw.color)
            ? raw.color
            : '#000000',
        alpha: clamp(finite(raw.alpha, mode === 'transparent' ? 0 : 1), 0, 1)
    };
}

function normalizeDescriptor(raw, previous = null) {
    if (!raw?.camera?.isCamera) throw new TypeError('Camera registration requires a THREE.Camera');
    const id = String(raw.id || previous?.id || '').trim();
    if (!id) throw new TypeError('Camera registration requires a stable ID');
    const policy = POLICY_SET.has(raw.activationPolicy)
        ? raw.activationPolicy
        : previous?.activationPolicy || 'manual';
    const cullingMask = Math.max(0, Math.min(0xffffffff,
        Math.floor(finite(raw.cullingMask, previous?.cullingMask ?? 0xffffffff))));
    raw.camera.layers.mask = cullingMask >>> 0;
    return {
        id,
        camera: raw.camera,
        enabled: raw.enabled !== false,
        priority: Math.round(finite(raw.priority, previous?.priority || 0)),
        activationPolicy: policy,
        blendSeconds: clamp(
            finite(raw.blendSeconds, previous?.blendSeconds || 0),
            0,
            MAX_BLEND_SECONDS
        ),
        clear: normalizedClear(raw.clear || previous?.clear),
        cullingMask,
        label: String(raw.label || previous?.label || id).slice(0, 256),
        metadata: clone(raw.metadata, previous?.metadata || null)
    };
}

function copyCommonCamera(target, source) {
    target.position.copy(source.position);
    target.quaternion.copy(source.quaternion);
    target.scale.copy(source.scale);
    target.up.copy(source.up);
    target.near = source.near;
    target.far = source.far;
    target.zoom = source.zoom;
    target.layers.mask = source.layers.mask;
    target.updateProjectionMatrix?.();
    target.updateMatrixWorld?.(true);
}

function makeBlendCamera(source, target) {
    if (source?.isPerspectiveCamera && target?.isPerspectiveCamera) {
        const camera = new THREE.PerspectiveCamera(
            source.fov,
            source.aspect,
            source.near,
            source.far
        );
        copyCommonCamera(camera, source);
        camera.filmGauge = source.filmGauge;
        camera.filmOffset = source.filmOffset;
        camera.focus = source.focus;
        return camera;
    }
    if (source?.isOrthographicCamera && target?.isOrthographicCamera) {
        const camera = new THREE.OrthographicCamera(
            source.left,
            source.right,
            source.top,
            source.bottom,
            source.near,
            source.far
        );
        copyCommonCamera(camera, source);
        return camera;
    }
    return null;
}

function interpolateCamera(camera, source, target, amount) {
    camera.position.lerpVectors(source.position, target.position, amount);
    camera.quaternion.copy(source.quaternion).slerp(target.quaternion, amount).normalize();
    camera.scale.lerpVectors(source.scale, target.scale, amount);
    camera.up.lerpVectors(source.up, target.up, amount).normalize();
    camera.near = THREE.MathUtils.lerp(source.near, target.near, amount);
    camera.far = THREE.MathUtils.lerp(source.far, target.far, amount);
    camera.zoom = THREE.MathUtils.lerp(source.zoom, target.zoom, amount);
    camera.layers.mask = amount < 0.5 ? source.layers.mask : target.layers.mask;
    if (camera.isPerspectiveCamera) {
        camera.fov = THREE.MathUtils.lerp(source.fov, target.fov, amount);
        camera.aspect = THREE.MathUtils.lerp(source.aspect, target.aspect, amount);
        camera.filmGauge = THREE.MathUtils.lerp(source.filmGauge, target.filmGauge, amount);
        camera.filmOffset = THREE.MathUtils.lerp(source.filmOffset, target.filmOffset, amount);
        camera.focus = THREE.MathUtils.lerp(source.focus, target.focus, amount);
    } else if (camera.isOrthographicCamera) {
        for (const property of ['left', 'right', 'top', 'bottom']) {
            camera[property] = THREE.MathUtils.lerp(source[property], target[property], amount);
        }
    }
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
}

/**
 * Scene-owned arbitration for every component/timeline camera. Components only
 * register descriptors; they never assign SceneModule.camera themselves.
 *
 * `onCameraChange` is the one integration seam. core.scene should assign its
 * public active camera and update renderer/PostProcessManager consumers there.
 */
export class CameraDirector {
    constructor(options = {}) {
        if (!options.navigationCamera?.isCamera) {
            throw new TypeError('CameraDirector requires the local navigation camera');
        }
        this.navigationCamera = options.navigationCamera;
        this.onCameraChange = typeof options.onCameraChange === 'function'
            ? options.onCameraChange
            : () => {};
        this.onStateChange = typeof options.onStateChange === 'function'
            ? options.onStateChange
            : () => {};
        this.consentResolver = typeof options.consentResolver === 'function'
            ? options.consentResolver
            : null;
        this.automaticConsent = options.automaticConsent === true;
        this.registrations = new Map();
        this.ownerIds = new Map();
        this.activeId = null;
        this.activeCamera = this.navigationCamera;
        this.activeReason = 'navigation';
        this.activeClear = normalizedClear({ mode: 'space' });
        this.transition = null;
        this.previewStack = [];
        this.activationRevision = 0;
        this.selectionRevision = 0;
        this.destroyed = false;
        this.lastRejection = null;
        this._notifyCamera('initial');
    }

    setAutomaticConsent(enabled) {
        this.automaticConsent = enabled === true;
        if (!this.automaticConsent && ['automatic', 'timeline'].includes(this.activeReason)) {
            this.release({ reason: 'consent-revoked', immediate: true });
        } else if (this.automaticConsent && this.activeId === null) {
            this._activateBestAutomatic();
        }
        this._notifyState('consent');
        return this.automaticConsent;
    }

    getAutomaticConsent() {
        return this.automaticConsent;
    }

    register(ownerToken, rawDescriptor) {
        if (this.destroyed) throw new Error('CameraDirector is destroyed');
        if (ownerToken === null || ownerToken === undefined) {
            throw new TypeError('Camera registration requires an owner token');
        }
        const descriptor = normalizeDescriptor(rawDescriptor);
        const existingForOwner = this.ownerIds.get(ownerToken);
        if (existingForOwner && existingForOwner !== descriptor.id) {
            throw new Error('One camera owner token cannot register multiple IDs');
        }
        const existing = this.registrations.get(descriptor.id);
        if (existing && existing.ownerToken !== ownerToken) {
            throw new Error(`Camera ID '${descriptor.id}' is already registered`);
        }
        const registration = {
            ownerToken,
            descriptor,
            sequence: existing?.sequence ?? this.registrations.size
        };
        this.registrations.set(descriptor.id, registration);
        this.ownerIds.set(ownerToken, descriptor.id);
        if (this.activeId === descriptor.id) {
            this._switchCamera(descriptor.camera, descriptor, 'registration-update');
        }
        this._activateBestAutomatic();
        this._notifyState('register');

        let disposed = false;
        return Object.freeze({
            id: descriptor.id,
            update: (next) => {
                if (disposed) return false;
                return this.updateRegistration(ownerToken, next);
            },
            activate: (options) => {
                if (disposed) return false;
                return this.requestActivation(descriptor.id, options);
            },
            preview: (options) => {
                if (disposed) return null;
                return this.beginPreview(descriptor.id, options);
            },
            dispose: () => {
                if (disposed) return false;
                const changed = this.unregister(ownerToken);
                if (changed) disposed = true;
                return changed;
            }
        });
    }

    updateRegistration(ownerToken, rawDescriptor = {}) {
        if (this.destroyed) return false;
        const id = this.ownerIds.get(ownerToken);
        const registration = id ? this.registrations.get(id) : null;
        if (!registration || registration.ownerToken !== ownerToken) return false;
        const next = normalizeDescriptor(
            { ...registration.descriptor, ...rawDescriptor, id },
            registration.descriptor
        );
        registration.descriptor = next;
        if (!next.enabled && this.activeId === id) {
            this._fallback('active-disabled');
        } else if (this.activeId === id) {
            this._switchCamera(next.camera, next, 'registration-update');
            this._activateBestAutomatic();
        } else {
            this._activateBestAutomatic();
        }
        this._notifyState('update');
        return true;
    }

    unregister(ownerToken) {
        if (this.destroyed) return false;
        const id = this.ownerIds.get(ownerToken);
        const registration = id ? this.registrations.get(id) : null;
        if (!registration || registration.ownerToken !== ownerToken) return false;
        this.ownerIds.delete(ownerToken);
        this.registrations.delete(id);
        this.previewStack = this.previewStack.filter((entry) => entry.cameraId !== id);
        if (this.activeId === id || this.transition?.toId === id) {
            // A deleted/disabled active camera never blends through a stale
            // object. Return control synchronously before the next input frame.
            this._fallback('active-removed');
        } else {
            this._activateBestAutomatic();
        }
        this._notifyState('unregister');
        return true;
    }

    _consentAllows(descriptor, request) {
        const reason = request.reason || 'manual';
        if (reason === 'manual' && request.explicit === true) return true;
        if (reason === 'timeline' && !['timeline', 'automatic'].includes(descriptor.activationPolicy)) {
            return false;
        }
        if (reason === 'automatic' && descriptor.activationPolicy !== 'automatic') return false;
        if (!this.automaticConsent) return false;
        if (!this.consentResolver) return true;
        try {
            return this.consentResolver({
                cameraId: descriptor.id,
                reason,
                descriptor: this._publicDescriptor(descriptor)
            }) === true;
        } catch {
            return false;
        }
    }

    requestActivation(cameraId, options = {}) {
        if (this.destroyed) return false;
        const id = String(cameraId || '').trim();
        const registration = this.registrations.get(id);
        const descriptor = registration?.descriptor;
        if (!descriptor || !descriptor.enabled) {
            return this._reject(id, 'Camera is unavailable');
        }
        const request = {
            reason: options.reason || 'manual',
            explicit: options.explicit === true,
            blendSeconds: clamp(
                finite(options.blendSeconds, descriptor.blendSeconds),
                0,
                MAX_BLEND_SECONDS
            )
        };
        if (!this._consentAllows(descriptor, request)) {
            return this._reject(id, 'Local camera activation consent was not granted');
        }
        this.lastRejection = null;
        if (this.activeId === id && !this.transition) return true;
        this._activateDescriptor(descriptor, request);
        return true;
    }

    release(options = {}) {
        if (this.destroyed) return false;
        const requested = options.cameraId ? String(options.cameraId) : null;
        if (requested && requested !== this.activeId && requested !== this.transition?.toId) {
            return false;
        }
        if (this.activeId === null && !this.transition) return false;
        const blendSeconds = options.immediate === true
            ? 0
            : clamp(finite(options.blendSeconds, 0), 0, MAX_BLEND_SECONDS);
        this._startTransition(
            null,
            this.navigationCamera,
            {
                id: null,
                camera: this.navigationCamera,
                clear: normalizedClear({ mode: 'space' })
            },
            blendSeconds,
            options.reason || 'release'
        );
        return true;
    }

    beginPreview(cameraId, options = {}) {
        if (this.destroyed) return null;
        const previous = {
            id: this.activeId,
            reason: this.activeReason,
            revision: this.activationRevision
        };
        if (!this.requestActivation(cameraId, {
            ...options,
            reason: options.reason || 'manual',
            explicit: options.explicit === true
        })) return null;
        const token = Symbol(`camera-preview:${cameraId}`);
        const entry = {
            token,
            cameraId: String(cameraId),
            previous,
            selectionRevision: this.selectionRevision
        };
        this.previewStack.push(entry);
        let ended = false;
        return Object.freeze({
            cameraId: String(cameraId),
            end: () => {
                if (ended) return false;
                ended = true;
                return this._endPreview(token, options);
            },
            dispose: () => {
                if (ended) return false;
                ended = true;
                return this._endPreview(token, options);
            }
        });
    }

    _endPreview(token, options = {}) {
        const index = this.previewStack.findIndex((entry) => entry.token === token);
        if (index < 0) return false;
        const [entry] = this.previewStack.splice(index, 1);
        // Only the top-most preview owns the visible selection. Ending a stale
        // lease cannot clobber a later manual/timeline switch.
        if (index !== this.previewStack.length
            || this.activeId !== entry.cameraId
            || this.selectionRevision !== entry.selectionRevision) return true;
        const previousRegistration = entry.previous.id
            ? this.registrations.get(entry.previous.id)
            : null;
        if (previousRegistration?.descriptor?.enabled) {
            this._activateDescriptor(previousRegistration.descriptor, {
                reason: entry.previous.reason || 'manual',
                explicit: true,
                blendSeconds: clamp(finite(options.restoreBlendSeconds, 0), 0, MAX_BLEND_SECONDS)
            });
        } else {
            this.release({ reason: 'preview-end', immediate: options.restoreBlendSeconds == null });
        }
        // A nested preview restored the camera owned by the lease below it.
        // Carry the new selection revision forward so that older lease can
        // still restore its own predecessor when it ends in LIFO order.
        const restoredPreview = this.previewStack.at(-1);
        if (restoredPreview && restoredPreview.cameraId === this.activeId) {
            restoredPreview.selectionRevision = this.selectionRevision;
        }
        return true;
    }

    update(deltaTime) {
        if (this.destroyed || !this.transition) return false;
        const transition = this.transition;
        // A descriptor camera can follow a moving host during the blend. Read
        // its live transform every frame rather than freezing a target pose.
        const registration = transition.toId
            ? this.registrations.get(transition.toId)
            : null;
        if (transition.toId && (!registration?.descriptor?.enabled
            || registration.descriptor.camera !== transition.targetCamera)) {
            this._fallback('transition-target-missing');
            return true;
        }
        transition.elapsed = Math.min(
            transition.duration,
            transition.elapsed + Math.max(0, finite(deltaTime, 0))
        );
        const progress = transition.duration > 0
            ? clamp(transition.elapsed / transition.duration, 0, 1)
            : 1;
        const eased = progress * progress * (3 - 2 * progress);
        if (transition.blendCamera) {
            interpolateCamera(
                transition.blendCamera,
                transition.sourceCamera,
                transition.targetCamera,
                eased
            );
            this.activeCamera = transition.blendCamera;
            this.activeClear = eased < 0.5
                ? transition.sourceClear
                : transition.targetDescriptor.clear;
            this._notifyCamera('blend-frame');
        } else {
            // Perspective <-> orthographic uses a safe projection cut at the
            // midpoint. Both endpoints remain real typed cameras, so raycasts
            // never receive an unsupported generic projection camera.
            const selected = eased < 0.5
                ? transition.sourceCamera
                : transition.targetCamera;
            if (selected !== this.activeCamera) {
                this.activeCamera = selected;
                this.activeClear = eased < 0.5
                    ? transition.sourceClear
                    : transition.targetDescriptor.clear;
                this._notifyCamera('projection-cut');
            }
        }
        if (progress < 1) return true;
        this.transition = null;
        this.activeId = transition.toId;
        this.activeCamera = transition.targetCamera;
        this.activeReason = transition.reason;
        this.activeClear = transition.targetDescriptor.clear;
        this.activationRevision++;
        this._notifyCamera('blend-complete');
        this._notifyState('blend-complete');
        return true;
    }

    getActiveCamera() {
        return this.activeCamera || this.navigationCamera;
    }

    getNavigationCamera() {
        return this.navigationCamera;
    }

    setNavigationCamera(camera, { reason = 'navigation-camera-changed' } = {}) {
        if (this.destroyed) return false;
        if (!camera?.isCamera) {
            throw new TypeError('Navigation camera must be a Three.js camera');
        }
        if (camera === this.navigationCamera) return true;

        const previous = this.navigationCamera;
        this.navigationCamera = camera;

        // A release transition targets the navigation camera that was active
        // when it began. A local view-mode change during that transition must
        // update the endpoint rather than briefly landing on the stale rig.
        if (this.transition?.toId === null) {
            this.transition.targetCamera = camera;
            this.transition.targetDescriptor = {
                ...this.transition.targetDescriptor,
                camera
            };
            this.transition.blendCamera = makeBlendCamera(
                this.transition.sourceCamera,
                camera
            );
        }

        // Authored cameras keep presentation authority. Only the ordinary
        // navigation state swaps immediately; authored release will read the
        // new fallback through this.navigationCamera.
        if (this.activeId === null && !this.transition) {
            this.activeCamera = camera;
            this.activeReason = 'navigation';
            this.activeClear = normalizedClear({ mode: 'space' });
            this.activationRevision++;
            this.selectionRevision++;
            this._notifyCamera(reason);
        } else if (this.activeCamera === previous && this.activeId === null) {
            this.activeCamera = camera;
            this._notifyCamera(reason);
        }
        this._notifyState(reason);
        return true;
    }

    isNavigationActive() {
        return this.activeId === null && !this.transition;
    }

    isNavigationSuspended() {
        return !this.isNavigationActive();
    }

    getClearSettings() {
        return { ...this.activeClear };
    }

    getState() {
        const registration = this.activeId ? this.registrations.get(this.activeId) : null;
        return {
            activeId: this.activeId,
            activeLabel: registration?.descriptor?.label || 'Navigation',
            activeReason: this.activeReason,
            projection: projectionKind(this.getActiveCamera()),
            blending: !!this.transition,
            blendProgress: this.transition
                ? clamp(this.transition.elapsed / Math.max(this.transition.duration, 1e-12), 0, 1)
                : 1,
            navigationSuspended: this.isNavigationSuspended(),
            automaticConsent: this.automaticConsent,
            clear: this.getClearSettings(),
            registrationCount: this.registrations.size,
            activationRevision: this.activationRevision,
            selectionRevision: this.selectionRevision,
            lastRejection: this.lastRejection ? { ...this.lastRejection } : null
        };
    }

    list() {
        return [...this.registrations.values()]
            .map((entry) => this._publicDescriptor(entry.descriptor))
            .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    }

    // Independent render consumers may inspect a registered camera without
    // activating it, consenting to authored control, or suspending navigation.
    getCamera(id) {
        const descriptor = this.registrations.get(id)?.descriptor;
        return !this.destroyed && descriptor?.enabled ? descriptor.camera : null;
    }

    getCameraDescriptor(id) {
        const descriptor = this.registrations.get(id)?.descriptor;
        return !this.destroyed && descriptor ? this._publicDescriptor(descriptor) : null;
    }

    destroy() {
        if (this.destroyed) return false;
        this.destroyed = true;
        this.transition = null;
        this.previewStack.length = 0;
        this.registrations.clear();
        this.ownerIds.clear();
        this.activeId = null;
        this.activeCamera = this.navigationCamera;
        this.activeReason = 'navigation';
        this.activeClear = normalizedClear({ mode: 'space' });
        this.activationRevision++;
        this.selectionRevision++;
        this._notifyCamera('destroy');
        this._notifyState('destroy');
        return true;
    }

    _activateBestAutomatic() {
        if (!this.automaticConsent || this.destroyed
            || (this.activeId !== null && this.activeReason !== 'automatic')) return false;
        const candidate = [...this.registrations.values()]
            .filter((entry) => entry.descriptor.enabled
                && entry.descriptor.activationPolicy === 'automatic')
            .sort((a, b) => b.descriptor.priority - a.descriptor.priority
                || a.sequence - b.sequence
                || a.descriptor.id.localeCompare(b.descriptor.id))[0];
        if (!candidate) {
            if (this.activeReason === 'automatic' && this.activeId !== null) {
                return this.release({ reason: 'automatic-unavailable', immediate: true });
            }
            return false;
        }
        if (candidate.descriptor.id === this.activeId && !this.transition) return true;
        return this.requestActivation(candidate.descriptor.id, {
            reason: 'automatic',
            blendSeconds: candidate.descriptor.blendSeconds
        });
    }

    _activateDescriptor(descriptor, request) {
        this._startTransition(
            descriptor.id,
            descriptor.camera,
            descriptor,
            request.blendSeconds,
            request.reason
        );
    }

    _startTransition(toId, targetCamera, targetDescriptor, duration, reason) {
        const sourceCamera = this.getActiveCamera();
        const sourceClear = this.getClearSettings();
        this.transition = null;
        if (duration <= 0 || sourceCamera === targetCamera) {
            this.activeId = toId;
            this.activeCamera = targetCamera;
            this.activeReason = reason;
            this.activeClear = targetDescriptor.clear;
            this.activationRevision++;
            this.selectionRevision++;
            this._notifyCamera('switch');
            this._notifyState('switch');
            return;
        }
        const blendCamera = makeBlendCamera(sourceCamera, targetCamera);
        this.transition = {
            toId,
            targetCamera,
            targetDescriptor,
            sourceCamera,
            sourceClear,
            blendCamera,
            duration,
            elapsed: 0,
            reason
        };
        this.activeId = toId;
        this.activeReason = reason;
        this.activeCamera = blendCamera || sourceCamera;
        this.activeClear = sourceClear;
        this.activationRevision++;
        this.selectionRevision++;
        this._notifyCamera('blend-start');
        this._notifyState('blend-start');
    }

    _switchCamera(camera, descriptor, reason) {
        this.transition = null;
        this.activeCamera = camera;
        this.activeClear = descriptor.clear;
        this.activationRevision++;
        this._notifyCamera(reason);
    }

    _fallback(reason) {
        this.transition = null;
        this.activeId = null;
        this.activeCamera = this.navigationCamera;
        this.activeReason = 'navigation';
        this.activeClear = normalizedClear({ mode: 'space' });
        this.activationRevision++;
        this.selectionRevision++;
        this._notifyCamera(reason);
        this._notifyState(reason);
        if (this.automaticConsent) this._activateBestAutomatic();
    }

    _reject(cameraId, message) {
        this.lastRejection = {
            cameraId: cameraId || null,
            message,
            revision: this.activationRevision
        };
        this._notifyState('rejected');
        return false;
    }

    _publicDescriptor(descriptor) {
        return {
            id: descriptor.id,
            label: descriptor.label,
            enabled: descriptor.enabled,
            priority: descriptor.priority,
            activationPolicy: descriptor.activationPolicy,
            blendSeconds: descriptor.blendSeconds,
            projection: projectionKind(descriptor.camera),
            cullingMask: descriptor.cullingMask,
            clear: { ...descriptor.clear },
            metadata: clone(descriptor.metadata, null)
        };
    }

    _notifyCamera(reason) {
        try {
            this.onCameraChange(this.getActiveCamera(), {
                ...this.getState(),
                reason
            });
        } catch {
            // Scene renderer integration is diagnostic-only at this boundary;
            // director state remains recoverable and the next frame retries.
        }
    }

    _notifyState(reason) {
        try { this.onStateChange({ ...this.getState(), reason }); } catch { /* local observer */ }
    }
}

export default CameraDirector;
