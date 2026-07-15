import { DEFAULT_SCENE_LIGHTING } from '../../scene/index.js';

export const SPACE_LIGHTING_DEFAULTS = Object.freeze({
    skyColor: DEFAULT_SCENE_LIGHTING.hemisphereSkyColor,
    groundColor: DEFAULT_SCENE_LIGHTING.hemisphereGroundColor,
    fillIntensity: DEFAULT_SCENE_LIGHTING.hemisphereIntensity,
    keyColor: DEFAULT_SCENE_LIGHTING.directionalColor,
    keyIntensity: DEFAULT_SCENE_LIGHTING.directionalIntensity,
    keyX: DEFAULT_SCENE_LIGHTING.directionalPosition.x,
    keyY: DEFAULT_SCENE_LIGHTING.directionalPosition.y,
    keyZ: DEFAULT_SCENE_LIGHTING.directionalPosition.z
});

export function toSceneLighting(properties = {}) {
    return {
        hemisphereSkyColor: properties.skyColor,
        hemisphereGroundColor: properties.groundColor,
        hemisphereIntensity: properties.fillIntensity,
        directionalColor: properties.keyColor,
        directionalIntensity: properties.keyIntensity,
        directionalPosition: {
            x: properties.keyX,
            y: properties.keyY,
            z: properties.keyZ
        }
    };
}

export class SpaceLightingComponentRuntime {
    constructor(context) {
        this.context = context;
        // A component ID survives runtime replacement. Use an identity unique
        // to this runtime so stale cleanup cannot reset its successor.
        this.ownerToken = Symbol('space-lighting-runtime');
        this.destroyed = false;
    }

    _apply() {
        if (this.destroyed) return false;
        const scene = this.context.grid.modules.get('core.scene');
        if (!scene?.api?.applyLighting) throw new Error('Scene lighting is unavailable');
        const component = this.context.getComponent();
        const applied = scene.api.applyLighting(
            this.ownerToken,
            toSceneLighting(component?.properties || {})
        );
        if (!applied) throw new Error('Scene lighting could not be applied');
        return true;
    }

    start() {
        this._apply();
    }

    update() {
        this._apply();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.context.grid.modules.get('core.scene')?.api
            ?.resetLighting?.(this.ownerToken);
    }
}

export function createSpaceLightingComponentDefinition() {
    return {
        type: 'space-lighting',
        version: 1,
        displayName: 'Space Lighting',
        description: 'Configures the hemisphere fill and directional key light for this space.',
        category: 'Environment',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: { ...SPACE_LIGHTING_DEFAULTS },
        propertySchema: {
            skyColor: { type: 'color', label: 'Sky color' },
            groundColor: { type: 'color', label: 'Ground color' },
            fillIntensity: {
                type: 'number', label: 'Fill intensity', min: 0, max: 100, step: 0.05
            },
            keyColor: { type: 'color', label: 'Key color' },
            keyIntensity: {
                type: 'number', label: 'Key intensity', min: 0, max: 100, step: 0.05
            },
            keyX: {
                type: 'number', label: 'Key position X', min: -10000, max: 10000, step: 0.25
            },
            keyY: {
                type: 'number', label: 'Key position Y', min: -10000, max: 10000, step: 0.25
            },
            keyZ: {
                type: 'number', label: 'Key position Z', min: -10000, max: 10000, step: 0.25
            }
        },
        createRuntime: (context) => new SpaceLightingComponentRuntime(context)
    };
}
