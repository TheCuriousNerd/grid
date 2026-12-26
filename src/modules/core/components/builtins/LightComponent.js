// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';
import {
    createDirectionGizmo,
    createWireSphereGizmo,
    disposeComponentGizmo,
    syncComponentGizmoWorldTransform
} from '../ComponentGizmos.js';

const LIGHT_TYPES = new Set(['point', 'spot', 'directional']);
const GIZMO_UP = new THREE.Vector3(0, 1, 0);
const SHADOW_MAP_SIZES = new Set([512, 1024, 2048]);
const DEFAULT_SHADOW_MAP_SIZE = 1024;
const DEFAULT_SHADOW_BIAS = -0.0005;
const DIRECTIONAL_SHADOW_EXTENT = 60;
const DIRECTIONAL_SHADOW_NEAR = 0.5;
const DIRECTIONAL_SHADOW_FAR = 150;

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric)
        ? THREE.MathUtils.clamp(numeric, min, max)
        : fallback;
}

function lightTypeOf(properties = {}) {
    return LIGHT_TYPES.has(properties.lightType) ? properties.lightType : 'point';
}

export class LightComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.light = null;
        this.target = null;
        this.gizmo = null;
        this.destroyed = false;
        this.updatePriority = 110;
        // updateFrame re-derives the gizmo's world placement. Without this the
        // task is never scheduled, so a helper built against the host's old
        // matrix keeps that stale inverse and skews when the object is rescaled.
        this.needsUpdate = true;
        this._gizmoPosition = new THREE.Vector3();
        this._gizmoTarget = new THREE.Vector3();
        this._gizmoDirection = new THREE.Vector3();
        this._gizmoQuaternion = new THREE.Quaternion();
    }

    start() {
        if (!this.object?.mesh?.add) {
            throw new Error('This object has no visual root for a light');
        }
        this._rebuild(this.context.getComponent());
    }

    update(component, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* rebuild */ }
        if (!this.light || lightTypeOf(previous?.properties) !== lightTypeOf(component?.properties)) {
            this._rebuild(component);
            return;
        }
        this._apply(component);
    }

    _rebuild(component) {
        this._removeLight();
        if (this.destroyed) return;

        const properties = component?.properties || {};
        const type = lightTypeOf(properties);
        if (type === 'spot') {
            this.light = new THREE.SpotLight();
            this.target = new THREE.Object3D();
            this.light.target = this.target;
        } else if (type === 'directional') {
            this.light = new THREE.DirectionalLight();
            this.target = new THREE.Object3D();
            this.light.target = this.target;
        } else {
            this.light = new THREE.PointLight();
        }

        this.light.name = `grid-object-light:${component?.id || 'unknown'}`;
        this.light.userData.componentId = component?.id || null;
        this.object.mesh.add(this.light);
        if (this.target) {
            this.target.name = `grid-object-light-target:${component?.id || 'unknown'}`;
            this.target.userData.componentId = component?.id || null;
            this.object.mesh.add(this.target);
        }
        this._apply(component);
    }

    _apply(component = this.context.getComponent()) {
        if (!this.light || this.destroyed) return;
        const properties = component?.properties || {};
        const offsetX = finiteNumber(properties.offsetX, 0, -10000, 10000);
        const offsetY = finiteNumber(properties.offsetY, 0, -10000, 10000);
        const offsetZ = finiteNumber(properties.offsetZ, 0, -10000, 10000);
        this.light.color.set(splitSerializedColor(properties.color, '#ffffff').rgb);
        this.light.intensity = finiteNumber(properties.intensity, 5, 0, 100);
        this.light.position.set(offsetX, offsetY, offsetZ);

        if (this.light.isPointLight || this.light.isSpotLight) {
            this.light.distance = finiteNumber(properties.distance, 12, 0, 10000);
            this.light.decay = finiteNumber(properties.decay, 2, 0, 10);
        }
        if (this.light.isSpotLight) {
            this.light.angle = THREE.MathUtils.degToRad(
                finiteNumber(properties.angle, 45, 1, 90)
            );
            this.light.penumbra = finiteNumber(properties.penumbra, 0.2, 0, 1);
        }
        if (this.target) {
            let directionX = finiteNumber(properties.directionX, 0, -10000, 10000);
            let directionY = finiteNumber(properties.directionY, -1, -10000, 10000);
            let directionZ = finiteNumber(properties.directionZ, 0, -10000, 10000);
            if (Math.hypot(directionX, directionY, directionZ) < 1e-6) {
                directionX = 0;
                directionY = -1;
                directionZ = 0;
            }
            this.target.position.set(
                offsetX + directionX,
                offsetY + directionY,
                offsetZ + directionZ
            );
        }
        this._applyShadow(properties);
        this._updateGizmo(component);
        this.context.setStatus('ready', '');
    }

    _applyShadow(properties = {}) {
        const shadow = this.light?.shadow;
        if (!shadow) return;
        this.light.castShadow = properties.castShadow === true;
        const authoredSize = Number(properties.shadowMapSize);
        const mapSize = SHADOW_MAP_SIZES.has(authoredSize)
            ? authoredSize
            : DEFAULT_SHADOW_MAP_SIZE;
        if (shadow.mapSize.x !== mapSize || shadow.mapSize.y !== mapSize) {
            shadow.mapSize.set(mapSize, mapSize);
            // A live shadow map keeps its old allocation; drop it so the
            // renderer re-creates the render target at the new resolution.
            shadow.map?.dispose?.();
            shadow.map = null;
            shadow.mapPass?.dispose?.();
            shadow.mapPass = null;
        }
        shadow.bias = finiteNumber(properties.shadowBias, DEFAULT_SHADOW_BIAS, -0.05, 0.05);
        if (this.light.isDirectionalLight && shadow.camera) {
            // The light is authorable at offsets up to ±10000 from its object;
            // a fixed far plane would silently drop shadows once the offset
            // exceeds it, so far scales with the authored reach.
            const reach = this.light.position.length();
            shadow.camera.left = -DIRECTIONAL_SHADOW_EXTENT;
            shadow.camera.right = DIRECTIONAL_SHADOW_EXTENT;
            shadow.camera.top = DIRECTIONAL_SHADOW_EXTENT;
            shadow.camera.bottom = -DIRECTIONAL_SHADOW_EXTENT;
            shadow.camera.near = DIRECTIONAL_SHADOW_NEAR;
            shadow.camera.far = Math.max(DIRECTIONAL_SHADOW_FAR, reach + DIRECTIONAL_SHADOW_EXTENT * 2);
            shadow.camera.updateProjectionMatrix();
        }
    }

    _updateGizmo(component = this.context.getComponent()) {
        disposeComponentGizmo(this.gizmo);
        this.gizmo = null;
        if (this.destroyed || (component?.properties?.showGizmo !== true
            && this.context.isEditorFocused?.() !== true) || !this.object?.mesh?.add) {
            return;
        }
        const properties = component.properties || {};
        const type = lightTypeOf(properties);
        const authoredRange = finiteNumber(properties.distance, 12, 0, 10000);
        if (type === 'point') {
            // distance=0 is Three.js' unlimited range. A finite shell would
            // communicate a cutoff that does not exist, so there is no range
            // volume to draw for that configuration.
            if (authoredRange <= 0) return;
            this.gizmo = createWireSphereGizmo({
                radius: Math.max(0.05, authoredRange),
                color: 0xfacc15,
                componentId: component.id
            });
        } else {
            const length = type === 'spot' && authoredRange > 0
                ? authoredRange
                : 3;
            this.gizmo = createDirectionGizmo({
                // The helper is oriented from the light's actual world-space
                // target below, so its authored geometry uses one stable axis.
                direction: GIZMO_UP,
                length,
                angle: type === 'spot'
                    ? THREE.MathUtils.degToRad(finiteNumber(properties.angle, 45, 1, 90))
                    : null,
                unbounded: type === 'spot' && authoredRange <= 0,
                color: 0xfacc15,
                componentId: component.id
            });
        }
        this.object.mesh.add(this.gizmo);
        this._syncGizmoWorldTransform();
    }

    _syncGizmoWorldTransform() {
        if (!this.gizmo || !this.light || this.destroyed || !this.object?.mesh) return;
        this.light.updateWorldMatrix?.(true, false);
        this.light.getWorldPosition(this._gizmoPosition);
        this._gizmoQuaternion.identity();
        if (this.target) {
            this.target.updateWorldMatrix?.(true, false);
            this.target.getWorldPosition(this._gizmoTarget);
            this._gizmoDirection.subVectors(this._gizmoTarget, this._gizmoPosition);
            if (this._gizmoDirection.lengthSq() < 1e-12) {
                this._gizmoDirection.set(0, -1, 0);
            } else {
                this._gizmoDirection.normalize();
            }
            this._gizmoQuaternion.setFromUnitVectors(GIZMO_UP, this._gizmoDirection);
        }
        syncComponentGizmoWorldTransform(this.gizmo, this.object.mesh, {
            position: this._gizmoPosition,
            quaternion: this._gizmoQuaternion
        });
    }

    updateFrame() {
        this._syncGizmoWorldTransform();
    }

    setEditorFocused() {
        this._updateGizmo();
    }

    _removeLight() {
        const light = this.light;
        const target = this.target;
        this.light = null;
        this.target = null;
        light?.removeFromParent?.();
        target?.removeFromParent?.();
        light?.shadow?.map?.dispose?.();
        light?.shadow?.mapPass?.dispose?.();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        disposeComponentGizmo(this.gizmo);
        this.gizmo = null;
        this._removeLight();
    }
}

export function createLightComponentDefinition() {
    return {
        type: 'light',
        version: 1,
        displayName: 'Light',
        description: 'Shines light from this object.',
        keywords: ['lamp', 'torch', 'shine', 'spotlight', 'bright', 'glow', 'sun'],
        essentials: ['lightType', 'color', 'intensity', 'distance', 'angle', 'castShadow'],
        category: 'Appearance',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: true,
        defaultProperties: {
            lightType: 'point',
            color: '#ffffff',
            intensity: 5,
            distance: 12,
            decay: 2,
            angle: 45,
            penumbra: 0.2,
            offsetX: 0,
            offsetY: 0,
            offsetZ: 0,
            directionX: 0,
            directionY: -1,
            directionZ: 0,
            showGizmo: false,
            castShadow: false,
            shadowMapSize: DEFAULT_SHADOW_MAP_SIZE,
            shadowBias: DEFAULT_SHADOW_BIAS
        },
        propertySchema: {
            lightType: {
                type: 'enum',
                label: 'Light type',
                options: [
                    { value: 'point', label: 'Point' },
                    { value: 'spot', label: 'Spot' },
                    { value: 'directional', label: 'Directional' }
                ]
            },
            color: { type: 'color', label: 'Color' },
            showGizmo: {
                type: 'boolean', label: 'Show light gizmo',
                description: 'Shows finite range for point lights and direction/cone bounds for aimed lights.'
            },
            intensity: {
                type: 'number', label: 'Intensity', min: 0, max: 100, step: 0.1
            },
            distance: {
                type: 'number', label: 'Range', min: 0, max: 10000, step: 0.25,
                description: 'Maximum range; 0 means no cutoff.',
                visibleWhen: { property: 'lightType', oneOf: ['point', 'spot'] }
            },
            decay: {
                type: 'number', label: 'Distance decay', min: 0, max: 10, step: 0.1,
                description: 'How quickly brightness drops with distance. 2 is physically correct.',
                visibleWhen: { property: 'lightType', oneOf: ['point', 'spot'] }
            },
            angle: {
                type: 'number', label: 'Cone angle degrees', min: 1, max: 90, step: 1,
                visibleWhen: { property: 'lightType', equals: 'spot' }
            },
            penumbra: {
                type: 'number', label: 'Soft edge', min: 0, max: 1, step: 0.05,
                description: 'Softness of the cone edge. 0 is a hard edge, 1 fades across the whole cone.',
                visibleWhen: { property: 'lightType', equals: 'spot' }
            },
            castShadow: {
                type: 'boolean', label: 'Cast shadows',
                description: 'Real-time shadow maps cost GPU time; enable them on the few lights that matter.'
            },
            shadowMapSize: {
                type: 'enum', label: 'Shadow map size',
                options: [
                    { value: 512, label: '512' },
                    { value: 1024, label: '1024' },
                    { value: 2048, label: '2048' }
                ],
                visibleWhen: { property: 'castShadow', equals: true }
            },
            shadowBias: {
                type: 'number', label: 'Shadow bias', min: -0.05, max: 0.05, step: 0.0001,
                description: 'Small negative values reduce shadow acne; too much detaches shadows.',
                visibleWhen: { property: 'castShadow', equals: true }
            },
            offsetX: { type: 'number', label: 'Local offset X', min: -10000, max: 10000, step: 0.1 },
            offsetY: { type: 'number', label: 'Local offset Y', min: -10000, max: 10000, step: 0.1 },
            offsetZ: { type: 'number', label: 'Local offset Z', min: -10000, max: 10000, step: 0.1 },
            directionX: {
                type: 'number', label: 'Direction', min: -10000, max: 10000, step: 0.1,
                editor: 'direction3d',
                keys: ['directionX', 'directionY', 'directionZ'],
                defaultDirection: { x: 0, y: -1, z: 0 },
                visibleWhen: { property: 'lightType', oneOf: ['spot', 'directional'] }
            },
            directionY: {
                type: 'number', label: 'Direction Y', min: -10000, max: 10000, step: 0.1,
                editor: 'hidden',
                visibleWhen: { property: 'lightType', oneOf: ['spot', 'directional'] }
            },
            directionZ: {
                type: 'number', label: 'Direction Z', min: -10000, max: 10000, step: 0.1,
                editor: 'hidden',
                visibleWhen: { property: 'lightType', oneOf: ['spot', 'directional'] }
            }
        },
        createRuntime: (context) => new LightComponentRuntime(context)
    };
}
