import * as THREE from 'three';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';

const LIGHT_TYPES = new Set(['point', 'spot', 'directional', 'hemisphere', 'rect-area']);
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
        this.ownerToken = Symbol('render-light');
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
        const status = this.feature?.getStatus?.();
        this.context.setStatus(
            status?.active === false ? 'sleeping' : 'ready',
            `${type} light${this.light.castShadow ? '; shadowed' : ''}${status?.reason === 'budget' ? '; budget-suspended' : ''}`
        );
    }

    update() {
        this._build();
    }

    getEditorState() {
        return {
            type: this.light?.type || null,
            castShadow: this.light?.castShadow === true,
            feature: this.feature?.getStatus?.() || null
        };
    }

    _disposeResources() {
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
        description: 'Adds a budgeted point, spot, directional, hemisphere, or rectangular-area light with bounded shadow ownership.',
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
            priority: 0
        },
        propertySchema: {
            type: { type: 'enum', options: [...LIGHT_TYPES] },
            enabled: { type: 'boolean' },
            color: { type: 'color' },
            groundColor: { type: 'color' },
            intensity: { type: 'number', min: 0, max: 100000 },
            range: { type: 'number', min: 0, max: 1000000 },
            decay: { type: 'number', min: 0, max: 10 },
            angle: { type: 'number', min: 0.1, max: 179 },
            penumbra: { type: 'number', min: 0, max: 1 },
            width: { type: 'number', min: 0.001, max: 10000 },
            height: { type: 'number', min: 0.001, max: 10000 },
            offset: { type: 'vector3' },
            rotation: { type: 'vector3' },
            target: { type: 'vector3' },
            layerMask: { type: 'integer', min: 1, max: 2147483647 },
            castShadow: { type: 'boolean' },
            shadowMapSize: { type: 'integer', min: 128, max: 4096 },
            shadowBias: { type: 'number', min: -0.1, max: 0.1 },
            shadowNormalBias: { type: 'number', min: 0, max: 10 },
            shadowNear: { type: 'number', min: 0.001, max: 10000 },
            shadowFar: { type: 'number', min: 0.01, max: 1000000 },
            priority: { type: 'number', min: -1000, max: 1000 }
        },
        createRuntime: (context) => new RenderLightComponentRuntime(context)
    };
}
