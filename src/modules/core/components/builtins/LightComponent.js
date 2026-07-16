import * as THREE from 'three';

const LIGHT_TYPES = new Set(['point', 'spot', 'directional']);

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
        this.destroyed = false;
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
        this.light.color.set(properties.color || '#ffffff');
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
        this.context.setStatus('ready', '');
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
        this._removeLight();
    }
}

export function createLightComponentDefinition() {
    return {
        type: 'light',
        version: 1,
        displayName: 'Light',
        description: 'Adds a point, spot, or directional light anchored to this object.',
        category: 'Appearance',
        targets: ['object'],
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
            directionZ: 0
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
                visibleWhen: { property: 'lightType', oneOf: ['point', 'spot'] }
            },
            angle: {
                type: 'number', label: 'Cone angle degrees', min: 1, max: 90, step: 1,
                visibleWhen: { property: 'lightType', equals: 'spot' }
            },
            penumbra: {
                type: 'number', label: 'Soft edge', min: 0, max: 1, step: 0.05,
                visibleWhen: { property: 'lightType', equals: 'spot' }
            },
            offsetX: { type: 'number', label: 'Local offset X', min: -10000, max: 10000, step: 0.1 },
            offsetY: { type: 'number', label: 'Local offset Y', min: -10000, max: 10000, step: 0.1 },
            offsetZ: { type: 'number', label: 'Local offset Z', min: -10000, max: 10000, step: 0.1 },
            directionX: {
                type: 'number', label: 'Direction X', min: -10000, max: 10000, step: 0.1,
                visibleWhen: { property: 'lightType', oneOf: ['spot', 'directional'] }
            },
            directionY: {
                type: 'number', label: 'Direction Y', min: -10000, max: 10000, step: 0.1,
                visibleWhen: { property: 'lightType', oneOf: ['spot', 'directional'] }
            },
            directionZ: {
                type: 'number', label: 'Direction Z', min: -10000, max: 10000, step: 0.1,
                visibleWhen: { property: 'lightType', oneOf: ['spot', 'directional'] }
            }
        },
        createRuntime: (context) => new LightComponentRuntime(context)
    };
}
