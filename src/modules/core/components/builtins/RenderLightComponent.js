// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import {
    createComponentGizmoController,
    createDirectionGizmo,
    createPathGizmo,
    createPoseMarkerGizmo,
    createWireRectGizmo,
    createWireSphereGizmo
} from '../ComponentGizmos.js';

const LIGHT_TYPES = new Set(['point', 'spot', 'directional', 'hemisphere', 'rect-area']);
const GIZMO_UP = new THREE.Vector3(0, 1, 0);
const GIZMO_COLOR = 0xfacc15;
// Every light draws this cross at its emission point. Without it a light with
// no finite range or cone has nothing on screen to locate it by, which is the
// whole reason the range shell and cone below are not enough on their own.
const ORIGIN_MARKER_SIZE = 0.18;
// Only these Three.js lights allocate a shadow map, so the shadow settings are
// meaningless on a hemisphere or area light even if an older record enabled them.
const SHADOW_CAPABLE_TYPES = ['point', 'spot', 'directional'];
const SHADOW_SETTING_VISIBILITY = Object.freeze({
    allOf: [
        { property: 'castShadow', equals: true },
        { property: 'type', oneOf: SHADOW_CAPABLE_TYPES }
    ]
});
const REPLICATION = Object.freeze({
    runtime: 'local-only',
    fields: { '*': 'authored-configuration' }
});

function finite(value, fallback, min = -Infinity, max = Infinity) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function color(value, fallback = '#ffffff') {
    try { return new THREE.Color(typeof value === 'string' ? value : fallback); }
    catch { return new THREE.Color(fallback); }
}

function disposeShadow(light) {
    light?.shadow?.map?.dispose?.();
    light?.shadow?.mapPass?.dispose?.();
    if (light?.shadow) {
        light.shadow.map = null;
        light.shadow.mapPass = null;
    }
}

function estimateShadowCasterCost(scene) {
    const cost = { drawCalls: 0, triangles: 0 };
    scene?.traverse?.((node) => {
        if (!node?.isMesh || node.visible === false || node.castShadow !== true) return;
        const groups = node.geometry?.groups?.length || 0;
        cost.drawCalls += groups
            || Math.max(1, Array.isArray(node.material) ? node.material.length : 1);
        const count = node.geometry?.index?.count
            || node.geometry?.attributes?.position?.count
            || 0;
        cost.triangles += Math.max(0, Math.ceil(count / 3));
    });
    return cost;
}

export class RenderLightComponentRuntime {
    constructor(context) {
        this.context = context;
        this.group = null;
        this.light = null;
        this.target = null;
        this.feature = null;
        // The helper is drawn in world space against a cached inverse of the
        // host transform, so it has to be re-derived while the object moves.
        this.needsUpdate = true;
        this.updatePriority = 110;
        this.ownerToken = Symbol('render-light');
        this._gizmoPosition = new THREE.Vector3();
        this._gizmoTarget = new THREE.Vector3();
        this._gizmoDirection = new THREE.Vector3();
        this._gizmoQuaternion = new THREE.Quaternion();
        this.gizmos = createComponentGizmoController(context, {
            build: (info) => this._buildGizmo(info),
            resolve: () => this._resolveGizmoPlacement()
        });
    }

    get gizmo() {
        return this.gizmos.current;
    }

    start() {
        if (!this.context.object?.mesh) throw new Error('Render Light requires an object host');
        this._build();
    }

    _build() {
        this._disposeResources();
        const properties = this.context.getComponent()?.properties || {};
        const type = LIGHT_TYPES.has(properties.type) ? properties.type : 'point';
        const tint = color(properties.color);
        const intensity = finite(properties.intensity, 1, 0, 100000);
        if (type === 'spot') {
            this.light = new THREE.SpotLight(
                tint,
                intensity,
                finite(properties.range, 0, 0, 1_000_000),
                THREE.MathUtils.degToRad(finite(properties.angle, 45, 0.1, 179)),
                finite(properties.penumbra, 0.1, 0, 1),
                finite(properties.decay, 2, 0, 10)
            );
        } else if (type === 'directional') {
            this.light = new THREE.DirectionalLight(tint, intensity);
        } else if (type === 'hemisphere') {
            this.light = new THREE.HemisphereLight(
                tint,
                color(properties.groundColor, '#334155'),
                intensity
            );
        } else if (type === 'rect-area') {
            RectAreaLightUniformsLib.init();
            this.light = new THREE.RectAreaLight(
                tint,
                intensity,
                finite(properties.width, 1, 0.001, 10000),
                finite(properties.height, 1, 0.001, 10000)
            );
        } else {
            this.light = new THREE.PointLight(
                tint,
                intensity,
                finite(properties.range, 0, 0, 1_000_000),
                finite(properties.decay, 2, 0, 10)
            );
        }
        // Three.js seeds SpotLight, DirectionalLight, and HemisphereLight at
        // (0, 1, 0). Leaving that in place puts every aimed light one unit above
        // its authored offset, so the inspector's Local offset would not be
        // where the light actually emits from. The group owns placement.
        this.light.position.set(0, 0, 0);
        this.group = new THREE.Group();
        this.group.name = `grid-render-light:${this.context.component.id}`;
        this.group.position.set(
            finite(properties.offset?.x, 0, -100000, 100000),
            finite(properties.offset?.y, 0, -100000, 100000),
            finite(properties.offset?.z, 0, -100000, 100000)
        );
        this.group.rotation.set(
            THREE.MathUtils.degToRad(finite(properties.rotation?.x, 0, -36000, 36000)),
            THREE.MathUtils.degToRad(finite(properties.rotation?.y, 0, -36000, 36000)),
            THREE.MathUtils.degToRad(finite(properties.rotation?.z, 0, -36000, 36000))
        );
        this.group.userData.entityId = this.context.object.id;
        this.group.userData.componentId = this.context.component.id;
        this.group.add(this.light);
        if (this.light.target) {
            this.target = this.light.target;
            this.target.position.set(
                finite(properties.target?.x, 0, -100000, 100000),
                finite(properties.target?.y, 0, -100000, 100000),
                finite(properties.target?.z, -1, -100000, 100000)
            );
            this.group.add(this.target);
        }
        this.light.layers.mask = Math.max(1, Math.round(
            finite(properties.layerMask, 1, 1, 0x7fffffff)
        ));
        const supportsShadow = !!this.light.shadow;
        this.light.castShadow = supportsShadow && properties.castShadow === true;
        if (this.light.castShadow) {
            const mapSize = 2 ** Math.round(Math.log2(
                finite(properties.shadowMapSize, 1024, 128, 4096)
            ));
            this.light.shadow.mapSize.set(mapSize, mapSize);
            this.light.shadow.bias = finite(properties.shadowBias, -0.0001, -0.1, 0.1);
            this.light.shadow.normalBias = finite(properties.shadowNormalBias, 0.02, 0, 10);
            if (this.light.shadow.camera) {
                this.light.shadow.camera.near = finite(properties.shadowNear, 0.1, 0.001, 10000);
                this.light.shadow.camera.far = finite(properties.shadowFar, 100, 0.01, 1_000_000);
                this.light.shadow.camera.updateProjectionMatrix?.();
            }
        }
        this.context.object.mesh.add(this.group);
        const sceneModule = this.context.grid.modules.get('core.scene');
        const manager = sceneModule?.api
            ?.getRenderFeatureManager?.();
        const shadowFaces = type === 'point' ? 6 : 1;
        const shadowCost = this.light.castShadow
            ? estimateShadowCasterCost(sceneModule?.scene)
            : { drawCalls: 0, triangles: 0 };
        this.feature = manager?.register(this.ownerToken, {
            id: `render-light:${this.context.component.id}`,
            type: 'render-light',
            priority: properties.priority,
            enabled: properties.enabled !== false,
            cost: {
                lights: 1,
                shadowLights: this.light.castShadow ? 1 : 0,
                drawCalls: this.light.castShadow
                    ? Math.max(1, shadowCost.drawCalls) * shadowFaces
                    : 0,
                triangles: this.light.castShadow
                    ? shadowCost.triangles * shadowFaces
                    : 0,
                textureBytes: this.light.castShadow
                    ? this.light.shadow.mapSize.width * this.light.shadow.mapSize.height
                        * 4 * shadowFaces
                    : 0
            },
            apply: () => { if (this.light) this.light.visible = true; },
            suspend: () => { if (this.light) this.light.visible = false; }
        }) || null;
        this._updateGizmo();
        const status = this.feature?.getStatus?.();
        this.context.setStatus(
            status?.active === false ? 'sleeping' : 'ready',
            `${type} light${this.light.castShadow ? '; shadowed' : ''}${status?.reason === 'budget' ? '; budget-suspended' : ''}`
        );
    }

    update() {
        this._build();
    }

    _updateGizmo() {
        this.gizmos.refresh();
    }

    _buildGizmo({ properties, componentId }) {
        if (!this.light) return null;
        const type = LIGHT_TYPES.has(properties.type) ? properties.type : 'point';
        const range = finite(properties.range, 0, 0, 1_000_000);
        const root = new THREE.Group();
        root.add(createPathGizmo({
            points: [new THREE.Vector3()],
            markerSize: ORIGIN_MARKER_SIZE,
            color: GIZMO_COLOR,
            componentId
        }));

        if (type === 'point') {
            // range 0 is Three.js' unlimited falloff. Drawing a shell there
            // would claim a cutoff the runtime does not have, so the origin
            // cross alone locates an unbounded point light.
            if (range > 0) {
                root.add(createWireSphereGizmo({
                    radius: range, color: GIZMO_COLOR, componentId
                }));
            }
        } else if (type === 'spot') {
            root.add(createDirectionGizmo({
                // Built along one stable axis; the world sync below aims it.
                direction: GIZMO_UP,
                length: range > 0 ? range : 3,
                angle: THREE.MathUtils.degToRad(finite(properties.angle, 45, 0.1, 179)),
                unbounded: range <= 0,
                color: GIZMO_COLOR,
                componentId
            }));
        } else if (type === 'directional') {
            root.add(createDirectionGizmo({
                direction: GIZMO_UP, length: 3, color: GIZMO_COLOR, componentId
            }));
        } else if (type === 'rect-area') {
            root.add(createWireRectGizmo({
                width: finite(properties.width, 1, 0.001, 10000),
                height: finite(properties.height, 1, 0.001, 10000),
                normalLength: 0.75,
                // Three.js area lights emit along their local -Z.
                normalDirection: new THREE.Vector3(0, 0, -1),
                color: GIZMO_COLOR,
                componentId
            }));
        } else if (type === 'hemisphere') {
            // A hemisphere light has no position-based falloff; the ring marks
            // the sky/ground split plane and the post marks which way is up.
            root.add(createPoseMarkerGizmo({
                radius: 0.9, height: 0.9, color: GIZMO_COLOR, componentId
            }));
        }

        return root;
    }

    _resolveGizmoPlacement() {
        if (!this.light) return null;
        this.light.updateWorldMatrix?.(true, false);
        this.light.getWorldPosition(this._gizmoPosition);
        this._gizmoQuaternion.identity();
        if (this.light.isRectAreaLight) {
            this.light.getWorldQuaternion(this._gizmoQuaternion);
        } else if (this.target) {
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
        return { position: this._gizmoPosition, quaternion: this._gizmoQuaternion };
    }

    updateFrame() {
        this.gizmos.sync();
    }

    setEditorFocused() {
        this.gizmos.refresh();
    }

    getEditorState() {
        return {
            type: this.light?.type || null,
            castShadow: this.light?.castShadow === true,
            feature: this.feature?.getStatus?.() || null
        };
    }

    _disposeResources() {
        this.gizmos.destroy();
        this.feature?.destroy?.();
        this.feature = null;
        this.group?.removeFromParent?.();
        disposeShadow(this.light);
        this.target?.removeFromParent?.();
        this.target = null;
        this.light = null;
        this.group = null;
    }

    destroy() {
        this._disposeResources();
    }
}

export function createRenderLightComponentDefinition() {
    return {
        type: 'render-light',
        version: 1,
        displayName: 'Render Light',
        category: 'Rendering',
        description: 'Adds area, sky, and other lights with advanced controls. For a simple lamp, use Light.',
        keywords: ['area', 'bright', 'lamp'],
        essentials: ['type', 'color', 'groundColor', 'intensity', 'range', 'angle', 'width', 'height',
            'castShadow'],
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: true,
        replication: REPLICATION,
        defaultProperties: {
            type: 'point',
            enabled: true,
            color: '#ffffff',
            groundColor: '#334155',
            intensity: 1,
            range: 0,
            decay: 2,
            angle: 45,
            penumbra: 0.1,
            width: 1,
            height: 1,
            offset: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            target: { x: 0, y: 0, z: -1 },
            layerMask: 1,
            castShadow: false,
            shadowMapSize: 1024,
            shadowBias: -0.0001,
            shadowNormalBias: 0.02,
            shadowNear: 0.1,
            shadowFar: 100,
            priority: 0,
            showGizmo: false
        },
        propertySchema: {
            type: {
                type: 'enum', label: 'Light type',
                options: [
                    { value: 'point', label: 'Point' },
                    { value: 'spot', label: 'Spot' },
                    { value: 'directional', label: 'Directional' },
                    { value: 'hemisphere', label: 'Hemisphere' },
                    { value: 'rect-area', label: 'Rectangular area' }
                ]
            },
            showGizmo: {
                type: 'boolean', label: 'Show light gizmo',
                description: 'Marks the emission point and draws range, cone, or area bounds. Shown automatically while this card is open.'
            },
            color: {
                type: 'color', label: 'Color',
                description: 'Sky color for a hemisphere light.'
            },
            groundColor: {
                type: 'color', label: 'Ground color',
                visibleWhen: { property: 'type', equals: 'hemisphere' }
            },
            intensity: { type: 'number', label: 'Intensity', min: 0, max: 100000, step: 0.1 },
            range: {
                type: 'number', label: 'Range', min: 0, max: 1000000, step: 0.25,
                group: 'Shape & falloff',
                description: 'Maximum reach; 0 means no cutoff.',
                visibleWhen: { property: 'type', oneOf: ['point', 'spot'] }
            },
            decay: {
                type: 'number', label: 'Distance decay', min: 0, max: 10, step: 0.1,
                group: 'Shape & falloff',
                description: 'How quickly brightness drops with distance. 2 is physically correct.',
                visibleWhen: { property: 'type', oneOf: ['point', 'spot'] }
            },
            angle: {
                type: 'number', label: 'Cone angle degrees', min: 0.1, max: 179, step: 1,
                group: 'Shape & falloff',
                visibleWhen: { property: 'type', equals: 'spot' }
            },
            penumbra: {
                type: 'number', label: 'Soft edge', min: 0, max: 1, step: 0.05,
                group: 'Shape & falloff',
                description: 'Softness of the cone edge. 0 is a hard edge, 1 fades across the whole cone.',
                visibleWhen: { property: 'type', equals: 'spot' }
            },
            width: {
                type: 'number', label: 'Width', min: 0.001, max: 10000, step: 0.1,
                group: 'Shape & falloff',
                visibleWhen: { property: 'type', equals: 'rect-area' }
            },
            height: {
                type: 'number', label: 'Height', min: 0.001, max: 10000, step: 0.1,
                group: 'Shape & falloff',
                visibleWhen: { property: 'type', equals: 'rect-area' }
            },
            castShadow: {
                type: 'boolean', label: 'Cast shadows', group: 'Shadows',
                description: 'Real-time shadow maps cost GPU time; enable them on the few lights that matter.',
                visibleWhen: { property: 'type', oneOf: SHADOW_CAPABLE_TYPES }
            },
            shadowMapSize: {
                type: 'integer', label: 'Shadow map size', min: 128, max: 4096, step: 128,
                group: 'Shadows',
                description: 'Rounded to the nearest power of two.',
                visibleWhen: SHADOW_SETTING_VISIBILITY
            },
            shadowBias: {
                type: 'number', label: 'Shadow bias', min: -0.1, max: 0.1, step: 0.0001,
                group: 'Shadows',
                description: 'Small negative values reduce shadow acne; too much detaches shadows.',
                visibleWhen: SHADOW_SETTING_VISIBILITY
            },
            shadowNormalBias: {
                type: 'number', label: 'Shadow normal bias', min: 0, max: 10, step: 0.01,
                group: 'Shadows',
                description: 'Pushes the shadow test along the surface normal. Raise it to close gaps on curved geometry.',
                visibleWhen: SHADOW_SETTING_VISIBILITY
            },
            shadowNear: {
                type: 'number', label: 'Shadow near plane', min: 0.001, max: 10000, step: 0.01,
                group: 'Shadows',
                visibleWhen: SHADOW_SETTING_VISIBILITY
            },
            shadowFar: {
                type: 'number', label: 'Shadow far plane', min: 0.01, max: 1000000, step: 1,
                group: 'Shadows',
                visibleWhen: SHADOW_SETTING_VISIBILITY
            },
            offset: {
                type: 'vector3', label: 'Local offset', group: 'Placement', step: 0.1,
                description: 'Moves the light away from the object origin without moving the object.'
            },
            rotation: {
                type: 'vector3', label: 'Local rotation degrees', group: 'Placement', step: 1,
                visibleWhen: { property: 'type', oneOf: ['spot', 'directional', 'rect-area'] }
            },
            target: {
                type: 'vector3', label: 'Aim at offset', group: 'Placement', step: 0.1,
                description: 'Point the light looks at, relative to its own offset.',
                visibleWhen: { property: 'type', oneOf: ['spot', 'directional'] }
            },
            enabled: {
                type: 'boolean', label: 'Contribute to the scene', group: 'Advanced',
                description: 'Turns the light off while keeping it registered against the render budget.'
            },
            layerMask: {
                type: 'integer', editor: 'bitmask', label: 'Affects layers',
                min: 1, max: 2147483647, group: 'Advanced',
                description: 'Renderer layers this light illuminates. Objects are on layer 0 by default.'
            },
            priority: {
                type: 'number', label: 'Budget priority', min: -1000, max: 1000, step: 1,
                group: 'Advanced',
                description: 'Higher priority lights keep their budget when the scene is over its limit.'
            }
        },
        createRuntime: (context) => new RenderLightComponentRuntime(context)
    };
}
