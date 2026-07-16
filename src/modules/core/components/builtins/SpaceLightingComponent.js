import {
    DEFAULT_SCENE_ENVIRONMENT,
    DEFAULT_SCENE_LIGHTING
} from '../../scene/index.js';

const MIN_FOG_SPAN = 0.01;

export const SPACE_LIGHTING_DEFAULTS = Object.freeze({
    skyColor: DEFAULT_SCENE_LIGHTING.hemisphereSkyColor,
    groundColor: DEFAULT_SCENE_LIGHTING.hemisphereGroundColor,
    fillIntensity: DEFAULT_SCENE_LIGHTING.hemisphereIntensity,
    keyColor: DEFAULT_SCENE_LIGHTING.directionalColor,
    keyIntensity: DEFAULT_SCENE_LIGHTING.directionalIntensity,
    keyX: DEFAULT_SCENE_LIGHTING.directionalPosition.x,
    keyY: DEFAULT_SCENE_LIGHTING.directionalPosition.y,
    keyZ: DEFAULT_SCENE_LIGHTING.directionalPosition.z,
    toneMapping: DEFAULT_SCENE_ENVIRONMENT.toneMapping,
    exposure: DEFAULT_SCENE_ENVIRONMENT.exposure,
    keyCastShadow: DEFAULT_SCENE_ENVIRONMENT.keyCastShadow,
    shadowCatcher: DEFAULT_SCENE_ENVIRONMENT.shadowCatcher,
    fogEnabled: DEFAULT_SCENE_ENVIRONMENT.fog.enabled,
    fogColor: DEFAULT_SCENE_ENVIRONMENT.fog.color,
    fogNear: DEFAULT_SCENE_ENVIRONMENT.fog.near,
    fogFar: DEFAULT_SCENE_ENVIRONMENT.fog.far
});

export function toSceneLighting(properties = {}) {
    const fogNear = Number.isFinite(Number(properties.fogNear))
        ? Number(properties.fogNear)
        : SPACE_LIGHTING_DEFAULTS.fogNear;
    const fogFar = Number.isFinite(Number(properties.fogFar))
        ? Number(properties.fogFar)
        : SPACE_LIGHTING_DEFAULTS.fogFar;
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
        },
        toneMapping: properties.toneMapping === 'none' ? 'none' : 'aces',
        exposure: properties.exposure,
        keyCastShadow: properties.keyCastShadow !== false,
        shadowCatcher: properties.shadowCatcher !== false,
        fog: {
            enabled: properties.fogEnabled === true,
            color: properties.fogColor,
            near: fogNear,
            far: Math.max(fogFar, fogNear + MIN_FOG_SPAN)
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
        description: 'Configures the hemisphere fill, directional key light, tone mapping, shadows, and fog for this space.',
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
            },
            toneMapping: {
                type: 'enum',
                label: 'Tone mapping',
                options: [
                    { value: 'aces', label: 'Filmic (ACES)' },
                    { value: 'none', label: 'None' }
                ],
                description: 'Filmic tone mapping rolls bright highlights off naturally; None keeps raw colors.'
            },
            exposure: {
                type: 'number', label: 'Exposure', min: 0.1, max: 4, step: 0.05
            },
            keyCastShadow: {
                type: 'boolean', label: 'Key light shadows',
                description: 'The directional key light casts real-time shadows.'
            },
            shadowCatcher: {
                type: 'boolean', label: 'Ground shadow catcher',
                description: 'A transparent ground plane that only renders shadows falling on it.'
            },
            fogEnabled: { type: 'boolean', label: 'Fog' },
            fogColor: {
                type: 'color', label: 'Fog color',
                visibleWhen: { property: 'fogEnabled', equals: true }
            },
            fogNear: {
                type: 'number', label: 'Fog near', min: 0, max: 100000, step: 1,
                visibleWhen: { property: 'fogEnabled', equals: true }
            },
            fogFar: {
                type: 'number', label: 'Fog far', min: 0, max: 100000, step: 1,
                description: 'Distance where fog fully obscures the scene; kept beyond fog near.',
                visibleWhen: { property: 'fogEnabled', equals: true }
            }
        },
        createRuntime: (context) => new SpaceLightingComponentRuntime(context)
    };
}
