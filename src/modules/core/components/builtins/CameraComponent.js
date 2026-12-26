// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    CAMERA_ACTIVATION_POLICIES,
    CAMERA_CLEAR_MODES
} from '../../scene/CameraDirector.js';
import {
    createComponentGizmoController,
    createFrustumGizmo
} from '../ComponentGizmos.js';

const CAMERA_GIZMO_COLOR = 0x22d3ee;

export const CAMERA_COMPONENT_TYPE = 'camera';
export const CAMERA_COMPONENT_VERSION = 1;

const DEFAULTS = Object.freeze({
    projection: 'perspective',
    fieldOfView: 50,
    orthographicSize: 10,
    near: 0.1,
    far: 1000,
    clearMode: 'space',
    clearColor: '#000000',
    clearAlpha: 1,
    cullingMask: 0xffffffff,
    priority: 0,
    activationPolicy: 'manual',
    blendSeconds: 0.35,
    showGizmo: false
});

const ANIMATABLE_CAMERA_PROPERTIES = new Set([
    'fieldOfView',
    'orthographicSize',
    'near',
    'far',
    'clearMode',
    'clearColor',
    'clearAlpha',
    'cullingMask'
]);

function finite(value, fallback) {
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
}

function sceneFor(context) {
    return context.grid.modules.get('core.scene');
}

function cameraDirectorFor(context) {
    const scene = sceneFor(context);
    return scene?.api?.getCameraDirector?.() || scene?.cameraDirector || null;
}

function viewportAspect(scene) {
    const canvas = scene?.renderer?.domElement;
    const width = Number(canvas?.clientWidth || canvas?.width || globalThis.innerWidth || 1);
    const height = Number(canvas?.clientHeight || canvas?.height || globalThis.innerHeight || 1);
    return width > 0 && height > 0 ? width / height : 1;
}

export function normalizeCameraComponentProperties(raw = {}) {
    const near = clamp(finite(raw.near, DEFAULTS.near), 0.001, 100_000);
    const far = clamp(finite(raw.far, DEFAULTS.far), near + 0.001, 1_000_000);
    return {
        projection: raw.projection === 'orthographic' ? 'orthographic' : 'perspective',
        fieldOfView: clamp(finite(raw.fieldOfView, DEFAULTS.fieldOfView), 1, 179),
        orthographicSize: clamp(
            finite(raw.orthographicSize, DEFAULTS.orthographicSize),
            0.001,
            100_000
        ),
        near,
        far,
        clearMode: CAMERA_CLEAR_MODES.includes(raw.clearMode) ? raw.clearMode : 'space',
        clearColor: typeof raw.clearColor === 'string'
            && /^#[a-f0-9]{6}(?:[a-f0-9]{2})?$/i.test(raw.clearColor)
            ? raw.clearColor
            : DEFAULTS.clearColor,
        clearAlpha: clamp(finite(raw.clearAlpha, DEFAULTS.clearAlpha), 0, 1),
        cullingMask: Math.max(0, Math.min(
            0xffffffff,
            Math.floor(finite(raw.cullingMask, DEFAULTS.cullingMask))
        )),
        priority: Math.max(-10_000, Math.min(10_000,
            Math.round(finite(raw.priority, DEFAULTS.priority)))),
        activationPolicy: CAMERA_ACTIVATION_POLICIES.includes(raw.activationPolicy)
            ? raw.activationPolicy
            : DEFAULTS.activationPolicy,
        blendSeconds: clamp(finite(raw.blendSeconds, DEFAULTS.blendSeconds), 0, 60)
    };
}

export function createComponentCamera(properties = {}, aspect = 1) {
    const normalized = normalizeCameraComponentProperties(properties);
    if (normalized.projection === 'orthographic') {
        const halfHeight = normalized.orthographicSize / 2;
        const halfWidth = halfHeight * Math.max(0.001, finite(aspect, 1));
        return new THREE.OrthographicCamera(
            -halfWidth,
            halfWidth,
            halfHeight,
            -halfHeight,
            normalized.near,
            normalized.far
        );
    }
    return new THREE.PerspectiveCamera(
        normalized.fieldOfView,
        Math.max(0.001, finite(aspect, 1)),
        normalized.near,
        normalized.far
    );
}

export class CameraComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Object.freeze({
            type: CAMERA_COMPONENT_TYPE,
            componentId: context.component?.id || null,
            generation: Symbol('camera-component')
        });
        this.camera = null;
        this.director = null;
        this.registration = null;
        this.previewLease = null;
        this.destroyed = false;
        this.lastAspect = 1;
        this.lastProperties = null;
        this.presentationProperties = null;
        this.presentationOverrides = new Map();
        this.scheduleTasks = [{
            id: 'camera-pose',
            phase: 'late-transform',
            method: 'updateFrame',
            continuous: true,
            dirty: true,
            budgets: { cpuMs: 1 }
        }];
        this._gizmoPosition = new THREE.Vector3();
        this._gizmoQuaternion = new THREE.Quaternion();
        this.gizmos = createComponentGizmoController(context, {
            build: ({ componentId }) => {
                // Draw what the camera will actually render, which is the
                // normalized/animated projection rather than raw authored text.
                const effective = this.presentationProperties || this.lastProperties;
                if (!effective) return null;
                return createFrustumGizmo({
                    projection: effective.projection,
                    fieldOfView: effective.fieldOfView,
                    orthographicSize: effective.orthographicSize,
                    aspect: this.lastAspect,
                    near: effective.near,
                    far: effective.far,
                    color: CAMERA_GIZMO_COLOR,
                    componentId
                });
            },
            resolve: () => {
                const visual = this.context.object?.mesh;
                if (!visual?.getWorldPosition) return null;
                visual.updateMatrixWorld?.(true);
                visual.getWorldPosition(this._gizmoPosition);
                visual.getWorldQuaternion(this._gizmoQuaternion);
                return { position: this._gizmoPosition, quaternion: this._gizmoQuaternion };
            }
        });
    }

    start() {
        const component = this.context.getComponent();
        const scene = sceneFor(this.context);
        this.director = cameraDirectorFor(this.context);
        if (!this.director?.register) {
            throw new Error('Camera director is unavailable');
        }
        this.lastAspect = viewportAspect(scene);
        this.lastProperties = normalizeCameraComponentProperties(component.properties || {});
        this.presentationProperties = this._buildPresentationProperties();
        this.camera = createComponentCamera(this.presentationProperties, this.lastAspect);
        this.camera.name = `grid-component-camera:${component.id}`;
        this.camera.userData.componentId = component.id;
        this._syncPose();
        this.registration = this.director.register(
            this.ownerToken,
            this._descriptor(component, this.presentationProperties)
        );
        this.gizmos.refresh();
        this._setStatus();
    }

    update(nextComponent) {
        if (this.destroyed) return;
        const next = normalizeCameraComponentProperties(nextComponent?.properties || {});
        const previousEffective = this.presentationProperties || this.lastProperties;
        this.lastProperties = next;
        this.presentationProperties = this._buildPresentationProperties();
        const projectionChanged = this.presentationProperties.projection
            !== previousEffective?.projection;
        if (projectionChanged) {
            const oldCamera = this.camera;
            this.camera = createComponentCamera(this.presentationProperties, this.lastAspect);
            this.camera.name = oldCamera?.name || `grid-component-camera:${nextComponent.id}`;
            this.camera.userData.componentId = nextComponent.id;
            if (oldCamera) {
                this.camera.position.copy(oldCamera.position);
                this.camera.quaternion.copy(oldCamera.quaternion);
                this.camera.scale.copy(oldCamera.scale);
            }
        }
        this._syncProjection(this.presentationProperties);
        this._syncPose();
        this.registration?.update?.(this._descriptor(nextComponent, this.presentationProperties));
        this.gizmos.refresh();
        this._setStatus();
    }

    updateFrame() {
        if (this.destroyed || !this.camera) return;
        const nextAspect = viewportAspect(sceneFor(this.context));
        if (Math.abs(nextAspect - this.lastAspect) > 1e-9) {
            this.lastAspect = nextAspect;
            this._syncProjection(this.presentationProperties || this.lastProperties);
            this.registration?.update?.(this._descriptor(
                this.context.getComponent(),
                this.presentationProperties || this.lastProperties
            ));
            // A changed viewport aspect changes the frustum's actual shape.
            this.gizmos.refresh();
        }
        this._syncPose();
        this.gizmos.sync();
    }

    _syncProjection(properties = this.lastProperties) {
        if (!this.camera || !properties) return;
        this.camera.near = properties.near;
        this.camera.far = properties.far;
        if (this.camera.isPerspectiveCamera) {
            this.camera.fov = properties.fieldOfView;
            this.camera.aspect = this.lastAspect;
        } else if (this.camera.isOrthographicCamera) {
            const halfHeight = properties.orthographicSize / 2;
            const halfWidth = halfHeight * this.lastAspect;
            this.camera.left = -halfWidth;
            this.camera.right = halfWidth;
            this.camera.top = halfHeight;
            this.camera.bottom = -halfHeight;
        }
        this.camera.layers.mask = properties.cullingMask >>> 0;
        this.camera.updateProjectionMatrix();
    }

    _syncPose() {
        const object = this.context.object;
        if (!this.camera || !object) return false;
        const visual = object.mesh;
        if (visual?.getWorldPosition && visual?.getWorldQuaternion) {
            visual.updateMatrixWorld?.(true);
            visual.getWorldPosition(this.camera.position);
            visual.getWorldQuaternion(this.camera.quaternion);
        } else {
            if (object.position) this.camera.position.copy(object.position);
            if (object.quaternion) {
                this.camera.quaternion.copy(object.quaternion);
            } else if (object.rotation) {
                this.camera.quaternion.setFromEuler(object.rotation);
            }
        }
        this.camera.updateMatrixWorld(true);
        return true;
    }

    _descriptor(component, properties) {
        return {
            id: component.id,
            label: this.context.object?.data?.name || component.properties?.name
                || `Camera ${component.id.slice(0, 8)}`,
            camera: this.camera,
            enabled: component.enabled !== false,
            priority: properties.priority,
            activationPolicy: properties.activationPolicy,
            blendSeconds: properties.blendSeconds,
            cullingMask: properties.cullingMask,
            clear: {
                mode: properties.clearMode,
                color: properties.clearColor,
                alpha: properties.clearMode === 'transparent' ? 0 : properties.clearAlpha
            },
            metadata: {
                target: { ...this.context.target },
                componentId: component.id,
                projection: properties.projection
            }
        };
    }

    _buildPresentationProperties() {
        const raw = { ...(this.lastProperties || DEFAULTS) };
        for (const { value } of this.presentationOverrides.values()) {
            Object.assign(raw, value);
        }
        return normalizeCameraComponentProperties(raw);
    }

    _refreshPresentation() {
        this.presentationProperties = this._buildPresentationProperties();
        this._syncProjection(this.presentationProperties);
        this.registration?.update?.(this._descriptor(
            this.context.getComponent(),
            this.presentationProperties
        ));
        this._setStatus();
    }

    captureAnimationValue(path) {
        const property = Array.isArray(path) && path.length === 1 ? String(path[0]) : '';
        if (!ANIMATABLE_CAMERA_PROPERTIES.has(property)) return undefined;
        return this.presentationProperties?.[property] ?? this.lastProperties?.[property];
    }

    applyAnimationPresentation(path, value, meta = {}) {
        if (this.destroyed) return false;
        const property = Array.isArray(path) && path.length === 1 ? String(path[0]) : '';
        if (!ANIMATABLE_CAMERA_PROPERTIES.has(property)) return false;
        const key = property;
        const current = this.presentationOverrides.get(key);
        if (current && current.ownerToken !== meta.ownerToken) return false;
        this.presentationOverrides.set(key, {
            ownerToken: meta.ownerToken,
            value: { [property]: value }
        });
        this._refreshPresentation();
        return true;
    }

    clearAnimationPresentation(path, meta = {}) {
        const property = Array.isArray(path) && path.length === 1 ? String(path[0]) : '';
        const current = this.presentationOverrides.get(property);
        if (!current || current.ownerToken !== meta.ownerToken) return false;
        this.presentationOverrides.delete(property);
        this._refreshPresentation();
        return true;
    }

    _isEditorInvocation(source, actionName) {
        const componentId = this.context.getComponent()?.id || null;
        const focus = this.context.manager?.editorFocus || null;
        const targetKey = this.context.host?.key || null;
        return source?.kind === 'component-editor'
            && this.context.isTrustedEditorInvocation?.(source, actionName) === true
            && focus?.componentId === componentId
            && focus?.key === targetKey;
    }

    _activationRequest(source, blendSeconds, actionName) {
        if (this._isEditorInvocation(source, actionName)) {
            return { reason: 'manual', explicit: true, blendSeconds };
        }
        const policy = this.lastProperties?.activationPolicy;
        return {
            reason: policy === 'timeline' ? 'timeline' : 'automatic',
            explicit: false,
            blendSeconds
        };
    }

    activate(args = {}, source = null) {
        if (this.destroyed || !this.registration) return false;
        const blendSeconds = Number.isFinite(Number(args?.blendSeconds))
            ? clamp(Number(args.blendSeconds), 0, 60)
            : this.lastProperties.blendSeconds;
        const activated = this.registration.activate(
            this._activationRequest(source, blendSeconds, 'activate')
        );
        this._setStatus(activated ? 'Active locally' : null);
        return activated;
    }

    release(args = {}) {
        if (this.destroyed || !this.director) return false;
        this._endPreview();
        const released = this.director.release({
            cameraId: this.context.getComponent()?.id,
            reason: 'manual-release',
            blendSeconds: Number.isFinite(Number(args?.blendSeconds))
                ? clamp(Number(args.blendSeconds), 0, 60)
                : 0
        });
        this._setStatus(released ? 'Navigation restored' : null);
        return released;
    }

    broadcast() {
        if (this.destroyed || !this.registration) return false;
        const api = sceneFor(this.context)?.api;
        const state = api?.getBroadcastState?.();
        // Authored interactions can cut only a locally armed, already-running
        // output. They never open windows or change the editor's camera.
        if (state?.running !== true || state.allowAuthoredSwitches !== true) return false;
        const selected = api?.selectBroadcastCamera?.(
            this.context.getComponent()?.id, { source: 'authored' }
        ) === true;
        if (selected) this._setStatus('Selected for local broadcast');
        return selected;
    }

    preview(args = {}, source = null) {
        if (this.destroyed || !this.registration) return false;
        this._endPreview();
        const blendSeconds = Number.isFinite(Number(args?.blendSeconds))
            ? clamp(Number(args.blendSeconds), 0, 60)
            : 0;
        this.previewLease = this.registration.preview({
            ...this._activationRequest(source, blendSeconds, 'preview'),
            restoreBlendSeconds: 0
        });
        this._setStatus(this.previewLease ? 'Previewing locally' : null);
        return !!this.previewLease;
    }

    endPreview() {
        const changed = this._endPreview();
        this._setStatus(changed ? 'Preview ended' : null);
        return changed;
    }

    _endPreview() {
        const lease = this.previewLease;
        this.previewLease = null;
        return lease?.end?.() === true;
    }

    setEditorFocused(focused) {
        if (!focused) this.endPreview();
        this.gizmos.refresh();
    }

    getEditorState() {
        const state = this.director?.getState?.() || null;
        const componentId = this.context.getComponent()?.id || null;
        return {
            camera: {
                available: !!this.registration,
                componentId,
                active: state?.activeId === componentId,
                previewing: !!this.previewLease,
                projection: this.lastProperties?.projection || 'perspective',
                activationPolicy: this.lastProperties?.activationPolicy || 'manual',
                automaticConsent: state?.automaticConsent === true,
                director: state
            }
        };
    }

    _setStatus(message = null) {
        const componentId = this.context.getComponent()?.id;
        const state = this.director?.getState?.();
        const active = state?.activeId === componentId;
        const summary = message || [
            (this.presentationProperties || this.lastProperties)?.projection === 'orthographic'
                ? 'Orthographic' : 'Perspective',
            active ? 'active locally' : 'standby',
            this.lastProperties?.activationPolicy || 'manual'
        ].join(' · ');
        this.context.setStatus('ready', summary);
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.gizmos.destroy();
        this._endPreview();
        this.registration?.dispose?.();
        this.registration = null;
        this.director = null;
        this.camera = null;
        this.presentationOverrides.clear();
        this.presentationProperties = null;
    }
}

function cameraAction(displayName, method) {
    return {
        displayName,
        execute(runtime, args, _context, source) {
            return runtime[method](args, source);
        }
    };
}

function validateCameraComponent(component) {
    const raw = component.properties || {};
    const errors = [];
    if (!['perspective', 'orthographic'].includes(raw.projection)) {
        errors.push({ path: 'properties.projection', message: 'Camera projection is unsupported' });
    }
    if (!Number.isFinite(raw.near) || raw.near < 0.001) {
        errors.push({ path: 'properties.near', message: 'Camera near clipping plane is out of range' });
    }
    if (!Number.isFinite(raw.far) || raw.far <= raw.near || raw.far > 1_000_000) {
        errors.push({ path: 'properties.far', message: 'Camera far clipping plane must exceed near' });
    }
    if (!CAMERA_ACTIVATION_POLICIES.includes(raw.activationPolicy)) {
        errors.push({ path: 'properties.activationPolicy', message: 'Camera activation policy is unsupported' });
    }
    if (!CAMERA_CLEAR_MODES.includes(raw.clearMode)) {
        errors.push({ path: 'properties.clearMode', message: 'Camera clear mode is unsupported' });
    }
    return errors;
}

export function createCameraComponentDefinition() {
    return {
        type: CAMERA_COMPONENT_TYPE,
        version: CAMERA_COMPONENT_VERSION,
        displayName: 'Camera',
        description: 'Adds a camera shot without changing how you look around.',
        keywords: ['film', 'view', 'shot'],
        essentials: ['projection', 'fieldOfView', 'orthographicSize', 'activationPolicy', 'showGizmo'],
        category: 'Camera & Animation',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: { ...DEFAULTS },
        propertySchema: {
            projection: {
                type: 'enum', label: 'Projection', options: [
                    { value: 'perspective', label: 'Perspective' },
                    { value: 'orthographic', label: 'Orthographic' }
                ]
            },
            fieldOfView: {
                type: 'number', label: 'Field of view', min: 1, max: 179, step: 1,
                visibleWhen: { property: 'projection', equals: 'perspective' }
            },
            orthographicSize: {
                type: 'number', label: 'Orthographic height', min: 0.001, max: 100000, step: 0.1,
                visibleWhen: { property: 'projection', equals: 'orthographic' }
            },
            near: { type: 'number', label: 'Near clipping plane', min: 0.001, max: 100000, step: 0.01 },
            far: { type: 'number', label: 'Far clipping plane', min: 0.002, max: 1000000, step: 1 },
            clearMode: {
                type: 'enum', label: 'Clear mode', options: [
                    { value: 'space', label: 'Use space background' },
                    { value: 'color', label: 'Solid color' },
                    { value: 'transparent', label: 'Transparent' }
                ]
            },
            clearColor: {
                type: 'color', label: 'Clear color',
                visibleWhen: { property: 'clearMode', equals: 'color' }
            },
            clearAlpha: {
                type: 'number', label: 'Clear opacity', min: 0, max: 1, step: 0.01,
                visibleWhen: { property: 'clearMode', equals: 'color' }
            },
            cullingMask: {
                type: 'integer', editor: 'bitmask', label: 'Visible layers',
                min: 0, max: 0xffffffff,
                description: 'Renderer layers this camera can see. Objects are on layer 0 by default.'
            },
            priority: { type: 'integer', label: 'Priority', min: -10000, max: 10000 },
            activationPolicy: {
                type: 'enum',
                label: 'Local activation',
                description: 'Timeline and automatic activation still require the local user consent setting.',
                options: [
                    { value: 'manual', label: 'Manual preview only' },
                    { value: 'timeline', label: 'Allow consented timelines' },
                    { value: 'automatic', label: 'Allow consented automatic activation' }
                ]
            },
            blendSeconds: { type: 'number', label: 'Default blend seconds', min: 0, max: 60, step: 0.05 },
            showGizmo: {
                type: 'boolean', label: 'Show frustum',
                description: 'Outlines what this camera can see. The drawn far plane is capped so a distant clip plane stays readable. Shown automatically while this card is open.'
            }
        },
        runtimeControls: [
            { type: 'button', action: 'preview', label: 'Preview locally' },
            { type: 'button', action: 'end-preview', label: 'End preview' },
            { type: 'button', action: 'activate', label: 'Activate locally' },
            { type: 'button', action: 'release', label: 'Return to navigation' }
        ],
        actions: {
            preview: cameraAction('Preview camera locally', 'preview'),
            'end-preview': cameraAction('End camera preview', 'endPreview'),
            activate: cameraAction('Activate camera locally', 'activate'),
            broadcast: cameraAction('Select for armed local broadcast', 'broadcast'),
            release: cameraAction('Return to navigation camera', 'release')
        },
        // Camera activation is deliberately never replicated. Authored camera
        // configuration can use ordinary component configuration replication;
        // every user independently controls whether it affects their view.
        replication: {
            version: 1,
            fields: { '*': 'authored-configuration' },
            runtime: { mode: 'local-only', stateVersion: 1 }
        },
        validate: validateCameraComponent,
        createRuntime: (context) => new CameraComponentRuntime(context)
    };
}

export default createCameraComponentDefinition;
