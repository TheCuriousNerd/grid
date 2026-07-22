import {
    DEFAULT_SCENE_ENVIRONMENT,
    DEFAULT_SCENE_LIGHTING
} from '../../scene/index.js';

const MIN_FOG_SPAN = 0.01;

function sunDirectionFromLegacyPosition(properties = {}) {
    const position = DEFAULT_SCENE_LIGHTING.directionalPosition;
    const values = [
        Number(properties.keyX),
        Number(properties.keyY),
        Number(properties.keyZ)
    ];
    const [x, y, z] = values.map((value, index) => Number.isFinite(value)
        ? value
        : [position.x, position.y, position.z][index]);
    const length = Math.hypot(x, y, z);
    if (length < 1e-8) {
        const fallbackLength = Math.hypot(position.x, position.y, position.z);
        return {
            x: -position.x / fallbackLength,
            y: -position.y / fallbackLength,
            z: -position.z / fallbackLength
        };
    }
    // A DirectionalLight points from its position toward its target. The v2
    // authoring model stores the direction the sun rays travel instead, which
    // is the inverse of the old position vector.
    const normalize = (value) => {
        const normalized = -value / length;
        return Math.abs(normalized) < 1e-12 ? 0 : normalized;
    };
    return { x: normalize(x), y: normalize(y), z: normalize(z) };
}

export const DEFAULT_SPACE_SUN_DIRECTION = Object.freeze(
    sunDirectionFromLegacyPosition()
);

export const SPACE_LIGHTING_DEFAULTS = Object.freeze({
    skyColor: DEFAULT_SCENE_LIGHTING.hemisphereSkyColor,
    groundColor: DEFAULT_SCENE_LIGHTING.hemisphereGroundColor,
    fillIntensity: DEFAULT_SCENE_LIGHTING.hemisphereIntensity,
    sunEnabled: true,
    keyColor: DEFAULT_SCENE_LIGHTING.directionalColor,
    keyIntensity: DEFAULT_SCENE_LIGHTING.directionalIntensity,
    keyX: DEFAULT_SPACE_SUN_DIRECTION.x,
    keyY: DEFAULT_SPACE_SUN_DIRECTION.y,
    keyZ: DEFAULT_SPACE_SUN_DIRECTION.z,
    toneMapping: DEFAULT_SCENE_ENVIRONMENT.toneMapping,
    exposure: DEFAULT_SCENE_ENVIRONMENT.exposure,
    keyCastShadow: DEFAULT_SCENE_ENVIRONMENT.keyCastShadow,
    shadowCatcher: DEFAULT_SCENE_ENVIRONMENT.shadowCatcher,
    fogEnabled: DEFAULT_SCENE_ENVIRONMENT.fog.enabled,
    fogColor: DEFAULT_SCENE_ENVIRONMENT.fog.color,
    fogNear: DEFAULT_SCENE_ENVIRONMENT.fog.near,
    fogFar: DEFAULT_SCENE_ENVIRONMENT.fog.far
});

export function toSceneLighting(properties = {}, componentVersion = 2) {
    const fogNear = Number.isFinite(Number(properties.fogNear))
        ? Number(properties.fogNear)
        : SPACE_LIGHTING_DEFAULTS.fogNear;
    const fogFar = Number.isFinite(Number(properties.fogFar))
        ? Number(properties.fogFar)
        : SPACE_LIGHTING_DEFAULTS.fogFar;
    const direction = componentVersion < 2
        ? sunDirectionFromLegacyPosition(properties)
        : {
            x: properties.keyX,
            y: properties.keyY,
            z: properties.keyZ
        };
    return {
        hemisphereSkyColor: properties.skyColor,
        hemisphereGroundColor: properties.groundColor,
        hemisphereIntensity: properties.fillIntensity,
        directionalColor: properties.keyColor,
        directionalIntensity: properties.sunEnabled === false ? 0 : properties.keyIntensity,
        directionalDirection: direction,
        toneMapping: properties.toneMapping === 'none' ? 'none' : 'aces',
        exposure: properties.exposure,
        keyCastShadow: properties.sunEnabled !== false && properties.keyCastShadow !== false,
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
            toSceneLighting(component?.properties || {}, component?.version)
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
        version: 2,
        displayName: 'Space Lighting',
        description: 'Controls this space\'s ambient world light, directional sun, exposure, shadows, and fog.',
        category: 'Environment',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: { ...SPACE_LIGHTING_DEFAULTS },
        propertySchema: {
            skyColor: {
                type: 'color', alpha: false, label: 'Ambient sky color',
                description: 'Tints upward-facing surfaces. Drag the color picker for a live preview.'
            },
            groundColor: {
                type: 'color', alpha: false, label: 'Ambient ground color',
                description: 'Tints downward-facing surfaces and the lower side of rounded objects.'
            },
            fillIntensity: {
                type: 'number', editor: 'range-number',
                label: 'Ambient intensity', min: 0, max: 100, sliderMax: 10, step: 0.05,
                description: 'Base world illumination. Lower this to make the sun color and shadows more pronounced.'
            },
            sunEnabled: {
                type: 'boolean', label: 'Sun light',
                description: 'Enables the global directional light. It illuminates the whole space like a Unity sun.'
            },
            keyColor: {
                type: 'color', alpha: false, label: 'Sun color',
                description: 'Tints direct sunlight without changing ambient light.',
                visibleWhen: { property: 'sunEnabled', equals: true }
            },
            keyIntensity: {
                type: 'number', editor: 'range-number',
                label: 'Sun intensity', min: 0, max: 100, sliderMax: 20, step: 0.05,
                description: 'Brightness of direct sunlight.',
                visibleWhen: { property: 'sunEnabled', equals: true }
            },
            keyX: {
                type: 'number', editor: 'direction3d', label: 'Sun direction',
                min: -1, max: 1, step: 0.01,
                keys: ['keyX', 'keyY', 'keyZ'],
                defaultDirection: DEFAULT_SPACE_SUN_DIRECTION,
                description: 'Direction the sunlight travels. Use yaw and pitch to place the sun in the sky.',
                visibleWhen: { property: 'sunEnabled', equals: true }
            },
            keyY: {
                type: 'number', editor: 'hidden', label: 'Sun direction Y', min: -1, max: 1, step: 0.01
            },
            keyZ: {
                type: 'number', editor: 'hidden', label: 'Sun direction Z', min: -1, max: 1, step: 0.01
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
                type: 'number', editor: 'range-number',
                label: 'Exposure', min: 0.1, max: 4, step: 0.05,
                description: 'Final scene brightness after ambient and sun lighting are combined.'
            },
            keyCastShadow: {
                type: 'boolean', label: 'Sun shadows',
                description: 'The directional sun casts real-time shadows.',
                visibleWhen: { property: 'sunEnabled', equals: true }
            },
            shadowCatcher: {
                type: 'boolean', label: 'Ground shadow catcher',
                description: 'A transparent ground plane that only renders shadows falling on it.'
            },
            fogEnabled: { type: 'boolean', label: 'Fog' },
            fogColor: {
                type: 'color', alpha: false, label: 'Fog color',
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
        migrations: {
            1(component) {
                const properties = { ...(component.properties || {}) };
                const direction = sunDirectionFromLegacyPosition(properties);
                return {
                    ...component,
                    version: 2,
                    enabled: component.enabled !== false,
                    properties: {
                        ...properties,
                        sunEnabled: true,
                        keyX: direction.x,
                        keyY: direction.y,
                        keyZ: direction.z
                    }
                };
            }
        },
        createRuntime: (context) => new SpaceLightingComponentRuntime(context)
    };
}
