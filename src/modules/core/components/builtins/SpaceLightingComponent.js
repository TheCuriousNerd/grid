// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { sampleCloudTransmission } from './skyClouds.js';
import { solarEclipseCoverage, resolveMoonlight } from './skyEclipses.js';
import { createSharedPlaybackReplication, createSharedPlaybackState, validateSharedPlaybackState,
    usesSharedPlayback, sharedPlaybackDelta, sharedPlaybackSampleClock, sharedPlaybackResolveNow,
    resolveSharedPlaybackState, reanchorSharedPlaybackDelta } from '../SharedPlaybackReplication.js';
import * as THREE from 'three';
import { ProceduralSkyGenerator } from './proceduralSkyGpu.js';
import { resolveSkyTime, resolveMoon, MOON_DEFAULTS } from './skyTime.js';
import { PROCEDURAL_SKY_DEFAULTS, cloudAnimationPlaying, skyConfiguration, createProceduralSkyTexture } from './proceduralSky.js';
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
        this.skyTexture = null;
        this.skyKey = null;
        this.elapsed = 0;
        this.clockTracker = {};
        this.gpuSky = null;
        this.schedule = [{ id: 'sky-cycle', phase: 'render-adjacent', method: 'updateFrame',
            continuous: true, updateRateHz: 30, cost: { cpuMs: 0.1, gpu: 1 } }];
    }

    _apply(frame = false) {
        if (this.destroyed) return false;
        const scene = this.context.grid.modules.get('core.scene');
        if (!scene?.api?.applyLighting) throw new Error('Scene lighting is unavailable');
        const component = this.context.getComponent();
        const properties = component?.properties || {};
        const lighting = toSceneLighting(properties, component?.version);
        if (properties.skySunControl === 'time') {
            const time = resolveSkyTime(properties, this.elapsed);
            lighting.directionalDirection = time.direction;
            lighting.directionalIntensity = (Number(lighting.directionalIntensity) || 0) * time.sunlight;
            lighting.hemisphereIntensity = (Number(lighting.hemisphereIntensity) || 0) * time.ambient;
            lighting.directionalColor = '#' + new THREE.Color(properties.keyColor || '#ffffff').multiply(time.tint).getHexString();
        }
        const moon=resolveMoon(properties,this.elapsed);
        const sky=skyConfiguration(properties,lighting.directionalDirection,this.elapsed);
        const solarCoverage=solarEclipseCoverage(sky.sun,moon,sky.sunSize,
            properties.skyEclipses !== false && properties.sunEnabled !== false);
        if (solarCoverage > 0) {
            lighting.directionalIntensity=(Number(lighting.directionalIntensity)||0)*(1-solarCoverage);
            lighting.hemisphereIntensity=(Number(lighting.hemisphereIntensity)||0)*(1-.975*Math.pow(solarCoverage,3));
        }
        let nightFill=0, moonCloudLight=0;
        if (properties.skyMode === 'procedural') {
            const cloudAttenuation=sky.clouds*THREE.MathUtils.clamp(Number(properties.skyCloudLightAttenuation ?? .8)||0,0,1);
            lighting.directionalIntensity=(Number(lighting.directionalIntensity)||0)*(1-cloudAttenuation)*sampleCloudTransmission(sky.sun,sky);
            lighting.hemisphereIntensity=(Number(lighting.hemisphereIntensity)||0)*(1-cloudAttenuation*.5);
            const reflected=properties.sunEnabled === false ? 0 : resolveMoonlight(sky.sun,moon,properties.skyEclipses !== false);
            const night=1-THREE.MathUtils.smoothstep(sky.sun[1],-.12,.08);
            const intensity=THREE.MathUtils.clamp(Number(properties.moonLightIntensity ?? .35)||0,0,100);
            moonCloudLight=reflected*intensity;
            const floor=THREE.MathUtils.clamp(Number(properties.nightAmbientIntensity ?? .06)||0,0,100);
            lighting.moonLight={castShadow:properties.moonCastShadow !== false,direction:moon.direction,intensity:reflected*intensity*(1-cloudAttenuation)*sampleCloudTransmission(moon.direction,sky)};
            lighting.hemisphereIntensity=(Number(lighting.hemisphereIntensity)||0)+night*(floor+reflected*intensity*.3)*(1-cloudAttenuation*.5);
            nightFill=night*(floor*.08+reflected*intensity*.04)*(1-cloudAttenuation*.5);
        }
        const applied = scene.api.applyLighting(this.ownerToken, lighting);
        if (!applied) throw new Error('Scene lighting could not be applied');
        if (properties.skyMode === 'procedural') {
            if (!scene.api.applyAtmosphere) throw new Error('Procedural sky is unavailable');
            const direction = lighting.directionalDirection;
            const config = { ...sky, nightFill, moonCloudLight, moon, solarCoverage, eclipsesEnabled: properties.skyEclipses !== false };
            const key = JSON.stringify(config);
            const previous = this.skyTexture;
            if (scene.api.renderAtmosphereTexture) {
                this.gpuSky ||= new ProceduralSkyGenerator();
                if (key !== this.skyKey) this.skyTexture = scene.api.renderAtmosphereTexture(this.gpuSky, config, frame ? this.elapsed : 0);
            } else if (key !== this.skyKey) this.skyTexture = createProceduralSkyTexture(config);
            const accepted = scene.api.applyAtmosphere(this.ownerToken, {
                texture: this.skyTexture, proceduralUniforms: this.gpuSky?.material.uniforms, environmentTexture: this.gpuSky?.environmentTarget.texture, live: !!this.gpuSky, dynamicEnvironment: !!this.gpuSky, environment: properties.skyEnvironment !== false
            });
            if (!accepted) {
                if (this.skyTexture !== previous) this.skyTexture.dispose();
                this.skyTexture = previous;
                throw new Error('Procedural sky could not be applied');
            }
            this.skyKey = key;
            if (previous && previous !== this.skyTexture && !this.gpuSky) previous.dispose();
        } else {
            scene.api.resetAtmosphere?.(this.ownerToken);
            if (this.gpuSky) this.gpuSky.dispose(); else this.skyTexture?.dispose();
            this.gpuSky = null; this.skyTexture = null; this.skyKey = null;
        }
        return true;
    }

    start() {
        this.update();
    }

    update() {
        const p = this.context.getComponent()?.properties || {};
        const key = JSON.stringify([p.skyTimeOfDay,p.skyCycle,p.skyDayMinutes,p.skySunControl,p.skyCloudAnimate,p.skyCloudSpeed,p.skyCloudWind,p.skyCloudEvolutionSpeed]);
        if (key !== this.timeKey) { this.elapsed = 0; this.timeKey = key; }
        if (this.usesSharedPlayback() && this.context.replication?.isAuthority?.()) {
            reanchorSharedPlaybackDelta(this.context,this.clockTracker);
            this.context.replication.publishBaseline(this.captureReplicatedState())?.catch?.(() => {});
        }
        this._apply();
    }

    usesSharedPlayback() { return usesSharedPlayback(this.context,true); }

    async onReplicationRegistered(options = {}) {
        if (!this.usesSharedPlayback()) return;
        reanchorSharedPlaybackDelta(this.context,this.clockTracker);
        if (this.context.replication.isAuthority()) {
            await this.context.replication.publishBaseline(this.captureReplicatedState(),
                options.restored ? {preserveRevision:true} : {});
        }
    }

    captureReplicatedState() {
        const p=this.context.getComponent()?.properties || {};
        const clock=sharedPlaybackSampleClock(this.context,this.clockTracker);
        return {...createSharedPlaybackState({enabled:true,time:this.elapsed,rate:1,
            playing:p.skyCycle===true || cloudAnimationPlaying(p),sampledAt:clock.now,clockSynchronized:clock.synchronized,
            clockId:clock.id,phaseAge:clock.phaseAge}),configuration:this.timeKey || ''};
    }

    applyReplicatedState(state) {
        if (this.destroyed || !validateSharedPlaybackState(state)
            || state.configuration !== this.timeKey) return false;
        this.elapsed=resolveSharedPlaybackState(state,{now:sharedPlaybackResolveNow(this.context,state)}).time;
        reanchorSharedPlaybackDelta(this.context,this.clockTracker);
        this._apply();
        return true;
    }

    updateFrame(deltaTime = 0) {
        if (this.destroyed) return;
        const p = this.context.getComponent()?.properties || {};
        if (!(p.skySunControl === 'time' && p.skyCycle === true)
            && !cloudAnimationPlaying(p)) return;
        this.elapsed += this.usesSharedPlayback()
            ? sharedPlaybackDelta(this.context,this.clockTracker,deltaTime)
            : Math.max(0, Number(deltaTime) || 0);
        this._apply(true);
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.context.grid.modules.get('core.scene')?.api?.resetAtmosphere?.(this.ownerToken);
        if (this.gpuSky) this.gpuSky.dispose(); else this.skyTexture?.dispose();
        this.gpuSky = null; this.skyTexture = null;
        this.context.grid.modules.get('core.scene')?.api
            ?.resetLighting?.(this.ownerToken);
    }
}

export function createSpaceLightingComponentDefinition() {
    return {
        type: 'space-lighting',
        version: 2,
        displayName: 'Space Lighting',
        description: 'Sets the sun, ambient light, shadows, and fog for this space.',
        keywords: ['sun', 'shadow', 'fog', 'bright', 'dark', 'day', 'night', 'brightness'],
        essentials: ['skyMode', 'skyColorMode', 'skyGradient', 'skySunControl', 'skyTimeOfDay', 'skyCycle',
            'skyDayMinutes', 'skyClouds', 'sunEnabled', 'keyColor', 'keyIntensity', 'fillIntensity',
            'exposure', 'fogEnabled', 'fogColor', 'fogNear', 'fogFar'],
        category: 'Environment',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: { ...SPACE_LIGHTING_DEFAULTS, ...PROCEDURAL_SKY_DEFAULTS, ...MOON_DEFAULTS, skyEclipses: true, moonCastShadow: true, moonLightIntensity: .35, nightAmbientIntensity: .06,
            skySunControl: 'direction', skyTimeOfDay: 17.5, skyCycle: false, skyDayMinutes: 20, skyNorth: 0 },
        propertySchema: {
            skyCloudThickness:{type:'number',editor:'range-number',label:'Cloud optical thickness',min:0,max:20,sliderMax:8,step:.1,description:'Depth of light absorption through the cloud volume. Thick clouds hide the sun and moon; zero is transparent.'},
            skyCloudBacklight:{type:'number',editor:'range-number',label:'Cloud backlighting',min:0,max:4,sliderMax:2,step:.05,description:'Sun and phase-dependent moon scattering through thin edges, with darker self-shaded interiors.'},
            moonCastShadow:{type:'boolean',label:'Moon shadows',description:'Cast shadows from the moon direction, fading with phase, clouds and eclipses. Uses the viewer shadow quality setting.'},
            skyCloudAnimate:{type:'boolean',label:'Animate clouds'},
            skyCloudSpeed:{type:'number',editor:'range-number',label:'Cloud speed',min:0,max:10,sliderMax:.2,step:.005,description:'Movement per real second, synchronized through the shared sky clock.'},
            skyCloudEvolutionSpeed:{type:'number',editor:'range-number',label:'Cloud evolution speed',min:0,max:10,sliderMax:.2,step:.005,description:'Shape change per real second, independent of wind. Zero keeps fixed shapes; Animate clouds controls both motion and evolution. Uses the shared sky clock.'},
            skyCloudWind:{type:'number',editor:'range-number',label:'Cloud wind direction °',min:0,max:360,step:1},
            skyCloudLightAttenuation:{type:'number',editor:'range-number',label:'Cloud light attenuation',min:0,max:1,step:.01,description:'Cloud coverage dims direct sun and moon light and softens ambient light. This is overall overcast lighting, not projected moving cloud shadows.'},
            moonLightIntensity:{type:'number',editor:'range-number',label:'Full moon light intensity',min:0,max:100,sliderMax:2,step:.01,description:'Reflected light fades with lunar phase, horizon and lunar eclipse shadow.'},
            nightAmbientIntensity:{type:'number',editor:'range-number',label:'Night visibility floor',min:0,max:100,sliderMax:1,step:.01,description:'Faint indirect night light, including during a new moon or lunar eclipse. Set to zero for deeper darkness.'},
            skyYearDay:{type:'number',editor:'range-number',label:'Starting day of year',min:0,max:365.25,step:.1,description:'Changes alignment with the lunar nodes, creating eclipse seasons rather than an eclipse every month.'},
            skyYearDays:{type:'number',label:'Year length (game days)',min:30,max:10000,step:1},
            skyEclipses:{type:'boolean',label:'Simulate eclipses',description:'Aligned discs produce partial, total or annular solar eclipses; the moon passes through a soft Earth shadow near full moon. Disc sizes and orbital inclination determine alignment.'},
            moonEnabled:{type:'boolean',label:'Moon'},
            moonCycleDays:{type:'number',editor:'range-number',label:'Lunar cycle (game days)',min:2,max:365,sliderMax:60,step:.01,
                description:'Independent lunar phase cycle. About 29.53 days approximates a lunar month.'},
            moonAgeDays:{type:'number',editor:'range-number',label:'Starting moon age (days)',min:0,max:365,sliderMax:30,step:.1,
                description:'0 new moon; half a lunar cycle is full moon. Also sets lunar elongation and moonrise time.'},
            moonInclination:{type:'number',editor:'range-number',label:'Lunar orbit inclination °',min:0,max:90,step:.1},
            moonOrbitRotation:{type:'number',editor:'range-number',label:'Lunar orbit node °',min:0,max:360,step:1,
                description:'Rotates where the inclined lunar orbit crosses the sun path.'},
            moonSize:{type:'number',editor:'range-number',label:'Moon diameter °',min:.1,max:179,sliderMax:5,step:.01},
            skySunControl: { type: 'enum', label: 'Sun position', options: [
                {value:'direction',label:'Manual direction'}, {value:'time',label:'Time of day'} ],
                description: 'Time of day moves the visible sun and fades direct and ambient lighting at night.' },
            skyTimeOfDay: {type:'number',editor:'range-number',label:'Time of day (hours)',min:0,max:24,step:0.05,
                description:'0 midnight · 6 sunrise · 12 noon · 18 sunset. While cycling, this is the starting time. Editing it restarts the preview.',
                visibleWhen:{property:'skySunControl',equals:'time'}},
            skyCycle: {type:'boolean',label:'Animate day / night',
                description:'The layer owner publishes the shared sky clock. Visitors join the current cycle; each client animates between clock updates.',
                visibleWhen:{property:'skySunControl',equals:'time'}},
            skyDayMinutes: {type:'number',editor:'range-number',label:'Full day length (minutes)',min:1,max:1440,sliderMax:120,step:1,
                visibleWhen:{property:'skySunControl',equals:'time'}},
            skyNorth: {type:'number',editor:'range-number',label:'Sun path rotation °',min:0,max:360,step:1,
                description:'Rotate the sunrise/sunset path around the horizon.',
                visibleWhen:{property:'skySunControl',equals:'time'}},
            skyMode: {
                type: 'enum', label: 'Sky', options: [
                    { value: 'none', label: 'Background / authored skybox' },
                    { value: 'procedural', label: 'Procedural atmosphere' }
                ],
                description: 'Generate a seamless sky without assets. The visible sun follows Sun direction; an image/video Space Skybox takes priority.'
            },
            skyColorMode: { type: 'enum', label: 'Sky colors', options: [
                { value: 'natural', label: 'Natural atmosphere' },
                { value: 'gradient', label: 'Custom sky gradient' }
            ], description: 'Colors the visible sky itself. Ambient sky and ground colors below still control surface lighting.',
            visibleWhen: { property: 'skyMode', equals: 'procedural' } },
            skyGradient: { type: 'gradient', colorSpace: 'srgb-linear', label: 'Horizon → overhead colors',
                description: 'Left is the horizon; right is overhead. Add, drag, or remove stops. Stop transparency reveals the natural atmosphere. Colors are also used by sky reflections when enabled.',
                visibleWhen: { allOf: [{ property: 'skyMode', equals: 'procedural' }, { property: 'skyColorMode', equals: 'gradient' }] } },
            skyGradientHeight: { type: 'number', editor: 'range-number', label: 'Gradient height °', min: 1, max: 90, step: 1,
                description: 'Elevation where the final color is reached. Lower values concentrate the gradient near the horizon.',
                visibleWhen: { allOf: [{ property: 'skyMode', equals: 'procedural' }, { property: 'skyColorMode', equals: 'gradient' }] } },
            skyFullSphere: { type: 'boolean', label: 'Full 360° sky',
                description: 'Continue the atmosphere and clouds below the horizon instead of fading to ground. The lower sky mirrors the upper atmosphere; celestial bodies keep their actual directions.',
                visibleWhen: { property: 'skyMode', equals: 'procedural' } },
            skyLowerOverlay: { type: 'boolean', label: 'Lower-half color overlay',
                description: 'Blend a color over the lower half, including clouds and celestial bodies. Works with either a hemisphere or full 360° sky.',
                visibleWhen: { property: 'skyMode', equals: 'procedural' } },
            skyLowerColor: { type: 'color', alpha: false, label: 'Lower-half color',
                visibleWhen: { allOf: [{ property: 'skyMode', equals: 'procedural' }, { property: 'skyLowerOverlay', equals: true }] } },
            skyLowerOpacity: { type: 'number', editor: 'range-number', label: 'Lower-half opacity', min: 0, max: 1, step: 0.01,
                description: 'Zero shows the sky underneath; one fully covers the lower half.',
                visibleWhen: { allOf: [{ property: 'skyMode', equals: 'procedural' }, { property: 'skyLowerOverlay', equals: true }] } },
            skyLowerFeather: { type: 'number', editor: 'range-number', label: 'Lower-half edge softness °', min: 0, max: 90, sliderMax: 30, step: 0.5,
                description: 'Blend below the horizon over this angle. Zero gives a sharp edge.',
                visibleWhen: { allOf: [{ property: 'skyMode', equals: 'procedural' }, { property: 'skyLowerOverlay', equals: true }] } },
            skyHaze: { type: 'number', editor: 'range-number', label: 'Atmospheric haze', min: 0, max: 1, step: 0.01,
                visibleWhen: { property: 'skyMode', equals: 'procedural' } },
            skyBrightness: { type: 'number', editor: 'range-number', label: 'Sky brightness', min: 0, max: 4, step: 0.05,
                visibleWhen: { property: 'skyMode', equals: 'procedural' } },
            skyClouds: { type: 'number', editor: 'range-number', label: 'Cloud coverage', min: 0, max: 1, step: 0.01,
                visibleWhen: { property: 'skyMode', equals: 'procedural' } },
            skyCloudColorMode: { type: 'enum', label: 'Cloud colors', options: [
                { value: 'natural', label: 'Natural lighting' },
                { value: 'custom', label: 'Custom cloud colors' }
            ], description: 'Color the clouds independently of the sky gradient. Their lighting, thickness, and backlighting still provide shading.',
            visibleWhen: { property: 'skyMode', equals: 'procedural' } },
            skyCloudLitColor: { type: 'color', alpha: false, label: 'Lit cloud color',
                description: 'Tint sunlit and moonlit cloud faces and backlit edges.',
                visibleWhen: { allOf: [{ property: 'skyMode', equals: 'procedural' }, { property: 'skyCloudColorMode', equals: 'custom' }] } },
            skyCloudShadowColor: { type: 'color', alpha: false, label: 'Cloud shadow color',
                description: 'Color the darker cloud interiors and ambient fill; night and eclipse dimming still apply.',
                visibleWhen: { allOf: [{ property: 'skyMode', equals: 'procedural' }, { property: 'skyCloudColorMode', equals: 'custom' }] } },
            skyCloudScale: { type: 'number', editor: 'range-number', label: 'Cloud detail', min: 0.25, max: 4, step: 0.05,
                visibleWhen: { property: 'skyMode', equals: 'procedural' } },
            skySunSize: { type: 'number', editor: 'range-number', label: 'Sun diameter °', min: 0.25, max: 179, sliderMax: 5, step: 0.05,
                visibleWhen: { property: 'skyMode', equals: 'procedural' } },
            skyEnvironment: { type: 'boolean', label: 'Sky reflections and ambient light',
                description: 'Use the generated sky to illuminate reflective and rough PBR materials, in addition to Ambient intensity.',
                visibleWhen: { property: 'skyMode', equals: 'procedural' } },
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
                visibleWhen: { allOf: [{ property: 'sunEnabled', equals: true }, { property: 'skySunControl', oneOf: ['direction', null, undefined] }] }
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
        replication: createSharedPlaybackReplication({snapshotHz:2,
            validateState: state => typeof state.configuration === 'string' && state.configuration.length <= 1024}),
        createRuntime: (context) => new SpaceLightingComponentRuntime(context)
    };
}
