// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    CAMERA_EFFECT_PRESETS,
    MAX_CUSTOM_FRAGMENT_BODY_BYTES,
    validateCustomCameraFragmentBody
} from '../../scene/PostProcessManager.js';

export const DEFAULT_CUSTOM_FRAGMENT_BODY =
    'color.rgb = vec3(1.0) - color.rgb;';

export function toCameraEffectConfig(properties = {}) {
    return {
        preset: properties.preset,
        intensity: properties.intensity,
        fragmentBody: properties.fragmentBody
    };
}

export class SpaceCameraEffectsComponentRuntime {
    constructor(context) {
        this.context = context;
        // Component IDs survive replacement. A runtime-only token prevents
        // stale cleanup from disabling the successor's camera pipeline.
        this.ownerToken = Symbol('space-camera-effects-runtime');
        this.destroyed = false;
    }

    _apply() {
        if (this.destroyed) return false;
        const scene = this.context.grid.modules.get('core.scene');
        if (!scene?.api?.applyCameraEffects) {
            throw new Error('Camera effects are unavailable');
        }
        const component = this.context.getComponent();
        const applied = scene.api.applyCameraEffects(
            this.ownerToken,
            toCameraEffectConfig(component?.properties || {}),
            {
                onStatus: (state, message) => {
                    if (!this.destroyed) this.context.setStatus(state, message);
                }
            }
        );
        if (!applied) {
            const message = scene.api.getCameraEffectsStatus?.()?.error;
            throw new Error(message || 'Camera effects could not be applied');
        }
        return true;
    }

    start() {
        if (this.context.target?.kind !== 'space') {
            throw new Error('Camera Effects requires a space host');
        }
        this._apply();
    }

    update() {
        this._apply();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.context.grid.modules.get('core.scene')?.api
            ?.resetCameraEffects?.(this.ownerToken);
    }
}

export function createSpaceCameraEffectsComponentDefinition() {
    return {
        type: 'space-camera-effects',
        version: 1,
        displayName: 'Camera Effects',
        description: 'Applies a color effect to each user’s view of this space while leaving Grid windows and controls readable.',
        category: 'Environment',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: {
            preset: 'vignette',
            intensity: 0.35,
            fragmentBody: DEFAULT_CUSTOM_FRAGMENT_BODY
        },
        propertySchema: {
            preset: {
                type: 'enum',
                label: 'Effect',
                options: CAMERA_EFFECT_PRESETS.map((option) => ({ ...option })),
                description: 'Built-in effects are ready to use. Custom GLSL is preserved but only runs for users who enable Custom shaders locally.'
            },
            intensity: {
                type: 'number',
                editor: 'range-number',
                label: 'Intensity',
                min: 0,
                max: 1,
                step: 0.01
            },
            fragmentBody: {
                type: 'string',
                editor: 'textarea',
                label: 'Custom fragment body',
                rows: 12,
                maxLength: MAX_CUSTOM_FRAGMENT_BODY_BYTES,
                visibleWhen: { property: 'preset', equals: 'custom' },
                description: 'GLSL statements may read uv, originalColor, uTime, uDeltaTime, uFrame, uResolution, uCameraNear, uCameraFar, and uIntensity, and must write color. Direct framebuffer writes and early exits are blocked. Source is capped at 16 KiB.'
            }
        },
        validate(component) {
            const properties = component?.properties || {};
            const body = String(properties.fragmentBody || '');
            const error = validateCustomCameraFragmentBody(body, {
                required: properties.preset === 'custom'
            });
            // Inert source from a built-in preset is preserved for switching
            // back to Custom, but its size is still bounded in snapshots.
            if (error && (properties.preset === 'custom'
                || error.includes('UTF-8 bytes'))) {
                return [{ path: 'properties.fragmentBody', message: error }];
            }
            return [];
        },
        createRuntime: (context) => new SpaceCameraEffectsComponentRuntime(context)
    };
}
