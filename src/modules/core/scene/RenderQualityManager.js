// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const RENDER_QUALITY_SETTING = 'renderQuality';
export const SHADOW_QUALITY_SETTING = 'shadowQuality';

export const DEFAULT_RENDER_QUALITY = 'auto';
export const DEFAULT_SHADOW_QUALITY = 'auto';

export const RENDER_QUALITY_OPTIONS = Object.freeze([
    Object.freeze({ value: 'auto', label: 'Auto' }),
    Object.freeze({ value: 'quality', label: 'Quality' }),
    Object.freeze({ value: 'balanced', label: 'Balanced' }),
    Object.freeze({ value: 'performance', label: 'Performance' })
]);

export const SHADOW_QUALITY_OPTIONS = Object.freeze([
    Object.freeze({ value: 'auto', label: 'Auto' }),
    Object.freeze({ value: 'high', label: 'High' }),
    Object.freeze({ value: 'medium', label: 'Medium' }),
    Object.freeze({ value: 'low', label: 'Low' }),
    Object.freeze({ value: 'off', label: 'Off' })
]);

const RENDER_QUALITY_VALUES = new Set(RENDER_QUALITY_OPTIONS.map(({ value }) => value));
const SHADOW_QUALITY_VALUES = new Set(SHADOW_QUALITY_OPTIONS.map(({ value }) => value));

const MIN_DEVICE_PIXEL_RATIO = 0.5;
const MAX_DEVICE_PIXEL_RATIO = 4;
const AUTO_INITIAL_PIXEL_RATIO = 1.5;
const AUTO_MAX_PIXEL_RATIO = 2;
const AUTO_MIN_PIXEL_RATIO = 0.75;
const AUTO_PIXEL_RATIO_STEP = 0.25;
const AUTO_SLOW_FRAME_SECONDS = 1 / 50;
const AUTO_FAST_FRAME_SECONDS = 1 / 57;
const AUTO_DEGRADE_SECONDS = 0.75;
const AUTO_RECOVER_SECONDS = 3;
const AUTO_CHANGE_COOLDOWN_SECONDS = 1.5;
const FRAME_TIME_EMA_WEIGHT = 0.1;

function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
}

function finite(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function roundPixelRatio(value) {
    return Math.round(value * 100) / 100;
}

export function normalizeRenderQuality(value) {
    return RENDER_QUALITY_VALUES.has(value) ? value : DEFAULT_RENDER_QUALITY;
}

export function normalizeShadowQuality(value) {
    return SHADOW_QUALITY_VALUES.has(value) ? value : DEFAULT_SHADOW_QUALITY;
}

export function normalizeDevicePixelRatio(value) {
    return clamp(
        finite(value, 1),
        MIN_DEVICE_PIXEL_RATIO,
        MAX_DEVICE_PIXEL_RATIO
    );
}

export function effectiveShadowQuality(renderQuality, shadowQuality) {
    const requested = normalizeShadowQuality(shadowQuality);
    if (requested !== 'auto') return requested;
    switch (normalizeRenderQuality(renderQuality)) {
        case 'quality': return 'high';
        case 'performance': return 'off';
        case 'balanced':
        case 'auto':
        default: return 'medium';
    }
}

function fixedPixelRatio(mode, devicePixelRatio) {
    switch (mode) {
        case 'quality': return devicePixelRatio;
        case 'performance': return Math.min(devicePixelRatio, 1);
        case 'balanced':
        default: return Math.min(devicePixelRatio, 1.5);
    }
}

function renderQualityLabel(value) {
    return RENDER_QUALITY_OPTIONS.find((option) => option.value === value)?.label || 'Auto';
}

function shadowQualityLabel(value) {
    return SHADOW_QUALITY_OPTIONS.find((option) => option.value === value)?.label || 'Auto';
}

/**
 * Viewer-local display quality state. It never mutates authored scene records:
 * callers apply its pixel-ratio and global shadow recommendations only to the
 * active renderer.
 */
export class RenderQualityManager {
    constructor({
        renderQuality = DEFAULT_RENDER_QUALITY,
        shadowQuality = DEFAULT_SHADOW_QUALITY,
        devicePixelRatio = 1,
        previousState = null
    } = {}) {
        this.renderQuality = normalizeRenderQuality(renderQuality);
        this.shadowQuality = normalizeShadowQuality(shadowQuality);
        this.devicePixelRatio = normalizeDevicePixelRatio(devicePixelRatio);
        this.averageFrameSeconds = 0;
        this.slowSeconds = 0;
        this.fastSeconds = 0;
        this.cooldownSeconds = 0;

        const previousRatio = previousState?.renderQuality === this.renderQuality
            ? Number(previousState?.autoPixelRatio)
            : NaN;
        this.autoPixelRatio = this._clampAutoPixelRatio(
            Number.isFinite(previousRatio)
                ? previousRatio
                : Math.min(this.devicePixelRatio, AUTO_INITIAL_PIXEL_RATIO)
        );
    }

    _autoFloor() {
        return Math.min(this.devicePixelRatio, AUTO_MIN_PIXEL_RATIO);
    }

    _autoCeiling() {
        return Math.min(this.devicePixelRatio, AUTO_MAX_PIXEL_RATIO);
    }

    _clampAutoPixelRatio(value) {
        return roundPixelRatio(clamp(
            finite(value, Math.min(this.devicePixelRatio, AUTO_INITIAL_PIXEL_RATIO)),
            this._autoFloor(),
            this._autoCeiling()
        ));
    }

    _resetStreaks() {
        this.slowSeconds = 0;
        this.fastSeconds = 0;
    }

    setRenderQuality(value) {
        const next = normalizeRenderQuality(value);
        if (next === this.renderQuality) return false;
        this.renderQuality = next;
        if (next === 'auto') {
            this.autoPixelRatio = this._clampAutoPixelRatio(this.autoPixelRatio);
        }
        this.cooldownSeconds = 0;
        this._resetStreaks();
        return true;
    }

    setShadowQuality(value) {
        const next = normalizeShadowQuality(value);
        if (next === this.shadowQuality) return false;
        this.shadowQuality = next;
        return true;
    }

    setDevicePixelRatio(value) {
        const next = normalizeDevicePixelRatio(value);
        if (next === this.devicePixelRatio) return false;
        this.devicePixelRatio = next;
        this.autoPixelRatio = this._clampAutoPixelRatio(this.autoPixelRatio);
        this.cooldownSeconds = 0;
        this._resetStreaks();
        return true;
    }

    /**
     * Observe full frame intervals. Returns true only when Auto changed the
     * renderer pixel ratio and the caller needs to resize render targets.
     */
    sampleFrame(deltaSeconds, { suspended = false } = {}) {
        const delta = Number(deltaSeconds);
        if (!Number.isFinite(delta) || delta <= 0 || suspended) {
            this._resetStreaks();
            return false;
        }

        // A long foreground frame can be genuine GPU overload, so do not
        // discard it. Cap how much one frame contributes instead: an isolated
        // hitch still washes out on the next healthy frame, while repeated
        // very-slow frames make Auto step down promptly.
        const sampledDelta = Math.min(delta, 0.25);

        this.averageFrameSeconds = this.averageFrameSeconds > 0
            ? this.averageFrameSeconds * (1 - FRAME_TIME_EMA_WEIGHT)
                + sampledDelta * FRAME_TIME_EMA_WEIGHT
            : sampledDelta;

        if (this.renderQuality !== 'auto') return false;
        if (this.cooldownSeconds > 0) {
            this.cooldownSeconds = Math.max(0, this.cooldownSeconds - sampledDelta);
            this._resetStreaks();
            return false;
        }

        if (sampledDelta >= AUTO_SLOW_FRAME_SECONDS) {
            this.slowSeconds += sampledDelta;
            this.fastSeconds = 0;
        } else if (sampledDelta <= AUTO_FAST_FRAME_SECONDS) {
            this.fastSeconds += sampledDelta;
            this.slowSeconds = 0;
        } else {
            this._resetStreaks();
        }

        const floor = this._autoFloor();
        const ceiling = this._autoCeiling();
        let next = this.autoPixelRatio;
        if (this.slowSeconds >= AUTO_DEGRADE_SECONDS && next > floor) {
            next = Math.max(floor, next - AUTO_PIXEL_RATIO_STEP);
        } else if (this.fastSeconds >= AUTO_RECOVER_SECONDS && next < ceiling) {
            next = Math.min(ceiling, next + AUTO_PIXEL_RATIO_STEP);
        }
        next = roundPixelRatio(next);
        if (next === this.autoPixelRatio) return false;

        this.autoPixelRatio = next;
        this.cooldownSeconds = AUTO_CHANGE_COOLDOWN_SECONDS;
        this._resetStreaks();
        return true;
    }

    getPixelRatio() {
        return this.renderQuality === 'auto'
            ? this.autoPixelRatio
            : fixedPixelRatio(this.renderQuality, this.devicePixelRatio);
    }

    getStatus() {
        const pixelRatio = roundPixelRatio(this.getPixelRatio());
        const effectiveShadows = effectiveShadowQuality(
            this.renderQuality,
            this.shadowQuality
        );
        const averageFrameMs = this.averageFrameSeconds > 0
            ? this.averageFrameSeconds * 1000
            : null;
        return {
            renderQuality: this.renderQuality,
            renderQualityLabel: renderQualityLabel(this.renderQuality),
            adaptive: this.renderQuality === 'auto',
            pixelRatio,
            devicePixelRatio: this.devicePixelRatio,
            renderScale: this.devicePixelRatio > 0 ? pixelRatio / this.devicePixelRatio : 1,
            averageFrameMs,
            estimatedFps: averageFrameMs ? 1000 / averageFrameMs : null,
            shadowQuality: this.shadowQuality,
            shadowQualityLabel: shadowQualityLabel(this.shadowQuality),
            effectiveShadowQuality: effectiveShadows,
            effectiveShadowQualityLabel: shadowQualityLabel(effectiveShadows),
            shadowsEnabled: effectiveShadows !== 'off'
        };
    }

    getRetainedState() {
        return {
            renderQuality: this.renderQuality,
            autoPixelRatio: this.autoPixelRatio
        };
    }
}

/** Aggregate every renderer.render() in one Grid frame, including shadows and post-processing. */
export function beginRendererInfoFrame(renderer) {
    const info = renderer?.info;
    if (!info) return null;
    const autoReset = info.autoReset;
    info.autoReset = false;
    try {
        info.reset?.();
    } catch (error) {
        info.autoReset = autoReset;
        throw error;
    }
    return { info, autoReset };
}

export function endRendererInfoFrame(frame) {
    if (!frame?.info) return null;
    const { info } = frame;
    try {
        const render = info.render || {};
        const memory = info.memory || {};
        return {
            calls: Math.max(0, Number(render.calls) || 0),
            triangles: Math.max(0, Number(render.triangles) || 0),
            points: Math.max(0, Number(render.points) || 0),
            lines: Math.max(0, Number(render.lines) || 0),
            geometries: Math.max(0, Number(memory.geometries) || 0),
            textures: Math.max(0, Number(memory.textures) || 0)
        };
    } finally {
        info.autoReset = frame.autoReset;
    }
}
