// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { applyMediaElementVolume } from '../../../../core/mediaVolume.js';
import {
    DEFAULT_SCENE_GRID,
    MAX_SCENE_GRID_SIZE,
    MAX_SCENE_GRID_TILES,
    MIN_SCENE_GRID_SIZE,
    MIN_SCENE_GRID_TILES
} from '../../scene/index.js';
import {
    imageNeedsFrameUpdates,
    readAnimatedImageFrameDurations
} from '../../files/FileTypeSupport.js';
import {
    compileShaderAssetPlan,
    normalizeShaderAsset
} from '../../scene/ShaderAssetManager.js';
import {
    createSharedPlaybackReplication,
    createSharedPlaybackState,
    reanchorSharedPlaybackDelta,
    resolveSharedPlaybackState,
    sharedPlaybackDelta,
    sharedPlaybackResolveNow,
    sharedPlaybackSampleClock,
    usesSharedPlayback,
    validateSharedPlaybackState
} from '../SharedPlaybackReplication.js';
import { updateSharedPresentationTime } from '../SharedPresentationTime.js';
import {
    SharedMediaPlaybackController,
    validateSharedMediaPlaybackState
} from './mediaPlayback.js';
import {
    CUSTOM_SHADER_BLOCKED_MESSAGE,
    GLSL_BODY_RULES,
    assetHasAuthoredSource,
    injectShaderPlan,
    readCustomShaderConsent,
    registerMaterialShaderLayer,
    shaderAssetFallback,
    shaderLayerPresentation,
    shaderUniformListSchema,
    shaderUniformValue
} from './materialShaderLayer.js';

const DEFAULT_TEXTURE_REPEAT = 1;
const MAX_TEXTURE_REPEAT = 100;

const IMAGE_EXTENSIONS = new Set([
    'apng', 'avif', 'bmp', 'gif', 'jpeg', 'jpg', 'png', 'svg', 'webp'
]);
const VIDEO_EXTENSIONS = new Set(['m4v', 'mov', 'mp4', 'ogv', 'webm']);
const ANIMATED_IMAGE_EXTENSIONS = new Set(['apng', 'gif']);
const ANIMATED_IMAGE_MIMES = new Set(['image/apng', 'image/gif']);
const HDR_IMAGE_EXTENSIONS = new Set(['exr', 'hdr']);
const HDR_IMAGE_MIMES = new Set(['image/vnd.radiance', 'image/x-exr', 'image/x-hdr']);

export function normalizeTextureRepeat(value) {
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    if (!Number.isFinite(numeric)) return DEFAULT_TEXTURE_REPEAT;
    return THREE.MathUtils.clamp(
        Math.round(numeric),
        DEFAULT_TEXTURE_REPEAT,
        MAX_TEXTURE_REPEAT
    );
}

function extension(name) {
    return String(name || '').toLowerCase().match(/\.([a-z0-9]+)(?:[?#].*)?$/)?.[1] || '';
}

/**
 * The floor accepts the browser-decodable surface media: still images, animated
 * GIF/APNG, and video. PDFs belong to Media Screen, and HDR/EXR panoramas
 * belong to the skybox — TextureLoader cannot decode either, so classifying
 * them here would only turn a wrong pick into a decode failure.
 */
export function classifySpaceGridAsset(asset = {}) {
    if (!asset || typeof asset !== 'object') return null;
    const mime = String(asset.mimeType || '').toLowerCase();
    const ext = extension(asset.name);
    if (mime.startsWith('video/') || VIDEO_EXTENSIONS.has(ext)) return 'video';
    if (HDR_IMAGE_MIMES.has(mime) || HDR_IMAGE_EXTENSIONS.has(ext)) return null;
    if (ANIMATED_IMAGE_MIMES.has(mime) || ANIMATED_IMAGE_EXTENSIONS.has(ext)) {
        return 'animated-image';
    }
    if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';
    return null;
}

function floorAssetSourceKey(asset) {
    if (!asset || typeof asset !== 'object') return 'none';
    return JSON.stringify([
        String(asset.hash || '').toLowerCase(),
        String(asset.mimeType || '').trim().toLowerCase(),
        extension(asset.name),
        classifySpaceGridAsset(asset)
    ]);
}

function textureUniformKey(value) {
    if (!value || typeof value !== 'object') return 'none';
    return JSON.stringify([
        String(value.hash || '').toLowerCase(),
        String(value.mimeType || '').toLowerCase(),
        String(value.name || '')
    ]);
}

/**
 * Blend and depth are useful floor presentation controls even when an asset
 * does not carry authored GLSL. The default opaque/depth-writing tuple is a
 * no-op without source or a floor texture; every other tuple needs the borrowed
 * material layer.
 */
export function spaceGridShaderHasPresentationEffect(asset, { hasTexture = false } = {}) {
    if (!asset || typeof asset !== 'object') return false;
    return hasTexture === true
        || ['cutout', 'fade', 'additive', 'multiply'].includes(asset.blend)
        || asset.depth === false;
}

/**
 * What actually forces a shader rebuild. Numeric, color and vector overrides are
 * read live in updateFrame, so dragging a slider must not recompile the program
 * or re-register the asset; only the source, its identity, and the bytes behind
 * its texture uniforms do.
 */
export function spaceGridShaderSourceKey(properties = {}) {
    const asset = properties?.shader || null;
    const textures = {};
    for (const uniform of Array.isArray(asset?.uniforms) ? asset.uniforms : []) {
        if (uniform?.type !== 'texture') continue;
        const name = String(uniform.name || '');
        if (!name) continue;
        textures[name] = textureUniformKey(
            properties?.shaderUniforms?.[name] ?? uniform.default
        );
    }
    return JSON.stringify([
        properties?.shaderEnabled !== false,
        String(properties?.shaderExpectedHash || ''),
        asset || null,
        textures
    ]);
}

function resolveAnimatedFloorFrame(
    frameCount,
    frameDurations,
    uniformFrameDuration,
    rawTime,
    repetitionCount = Infinity
) {
    const count = Math.max(1, Math.floor(Number(frameCount) || 1));
    const exactDurations = frameDurations?.length === count ? frameDurations : null;
    const durationAt = (index) => exactDurations
        ? Math.max(0.02, Number(exactDurations[index]) || 0.1)
        : Math.max(0.02, Number(uniformFrameDuration) || 0.1);
    let cycleDuration = 0;
    for (let index = 0; index < count; index++) cycleDuration += durationAt(index);
    const requested = Math.max(0, Number(rawTime) || 0);
    const repetitions = Number.isFinite(repetitionCount)
        ? Math.max(0, Math.floor(repetitionCount))
        : Infinity;
    if (Number.isFinite(repetitions)
        && requested >= cycleDuration * (repetitions + 1)) {
        return {
            frameIndex: count - 1,
            elapsed: durationAt(count - 1),
            completedRepetitions: repetitions
        };
    }
    const completedRepetitions = Math.floor(requested / cycleDuration);
    const phase = requested % cycleDuration;
    let cursor = 0;
    for (let frameIndex = 0; frameIndex < count; frameIndex++) {
        const next = cursor + durationAt(frameIndex);
        if (phase < next || frameIndex === count - 1) {
            return {
                frameIndex,
                elapsed: Math.max(0, phase - cursor),
                completedRepetitions
            };
        }
        cursor = next;
    }
    return { frameIndex: count - 1, elapsed: 0, completedRepetitions };
}

function waitForVideoMetadata(element, signal, timeoutMs = 8000) {
    if (element.readyState >= 1) return Promise.resolve();
    return new Promise((resolve, reject) => {
        let timer = null;
        const cleanup = () => {
            clearTimeout(timer);
            element.removeEventListener('loadedmetadata', onReady);
            element.removeEventListener('error', onError);
            signal?.removeEventListener?.('abort', onAbort);
        };
        const onReady = () => { cleanup(); resolve(); };
        const onError = () => {
            cleanup();
            reject(new Error('The selected floor video could not be decoded'));
        };
        const onAbort = () => {
            cleanup();
            reject(new Error('Floor video loading was cancelled'));
        };
        element.addEventListener('loadedmetadata', onReady, { once: true });
        element.addEventListener('error', onError, { once: true });
        signal?.addEventListener?.('abort', onAbort, { once: true });
        if (signal?.aborted) {
            onAbort();
            return;
        }
        timer = setTimeout(() => {
            cleanup();
            reject(new Error('Timed out while reading floor video metadata'));
        }, timeoutMs);
    });
}

function errorMessage(error) {
    if (typeof error?.message === 'string' && error.message) return error.message;
    return typeof error === 'string' && error
        ? error
        : 'The selected floor image could not be loaded';
}

export class SpaceGridComponentRuntime {
    constructor(context) {
        this.context = context;
        this.registerReplicationBeforeStart = true;
        this.ownerToken = Symbol('space-grid-runtime');
        this.loadGeneration = 0;
        this.shaderGeneration = 0;
        this.destroyed = false;
        this.texture = null;
        this.video = null;
        this.sourceUrl = null;
        this.referenceId = null;
        this.pendingReferenceIds = new Set();
        this.pendingObjectUrls = new Set();
        this.pendingVideoLoads = new Map();
        this.animatedImage = false;
        this.mountedAnimatedImage = null;
        this.animatedImageElapsed = 0;
        this.animatedImageDecoder = null;
        this.animatedImageCanvasContext = null;
        this.animatedImageDecodePending = false;
        this.animatedImageFrameCount = 0;
        this.animatedImageFrameIndex = 0;
        this.animatedImageFrameDuration = 0;
        this.animatedImageFrameDurations = null;
        this.animatedImageUniformFrameDuration = 0;
        this.animatedImageRepetitionCount = Infinity;
        this.animatedImageCompletedRepetitions = 0;
        this.animatedImageSharedElapsed = 0;
        this.animatedImageSharedClockTracker = {};
        this.hasReplicatedVisualState = false;
        this.visualReplicationInitialized = false;
        this.shaderHandle = null;
        this.shaderPlan = null;
        this.shaderHash = '';
        this.shaderPresentationOnly = false;
        this.shaderMaterial = null;
        this.shaderLayerDispose = null;
        this.shaderUniformSets = new Set();
        this.shaderTextures = new Map();
        this.shaderElapsed = 0;
        this.shaderDelta = 0;
        this.shaderBlocked = false;
        this.shaderHidden = false;
        this.shaderError = '';
        this.allowCustomShaders = false;
        this.presentationTime = { time: 0, delta: 0, synchronized: false, clockId: '' };
        this.mediaStatus = { state: 'ready', message: '' };
        this.shaderStatus = { state: 'ready', message: '' };
        this.lastStatus = { state: 'loading', message: '' };
        this.appliedSurfaceFlags = null;
        // The floor ticks for two independent reasons — explicitly decoded
        // GIF/APNG frames and live shader uniforms — and both can start long
        // after the runtime registered. One declared task keeps that from
        // depending on when the schedule signature happens to be recomputed;
        // updateFrame returns immediately when neither is active.
        this.schedule = [{
            id: 'space-grid-floor',
            phase: 'render-adjacent',
            method: 'updateFrame',
            continuous: true,
            updateRateHz: 60,
            cost: { cpuMs: 0.05, gpu: 0.05 }
        }];
        this.playback = new SharedMediaPlaybackController(context, {
            enabled: () => {
                const properties = this.context.getComponent?.()?.properties || {};
                return properties.syncPlayback !== false
                    && classifySpaceGridAsset(properties.texture) === 'video';
            },
            getAssetId: () => this.context.getComponent?.()?.properties?.texture?.hash || '',
            getRate: () => {
                const rate = Number(this.context.getComponent?.()?.properties?.playbackRate);
                return Number.isFinite(rate) ? THREE.MathUtils.clamp(rate, 0.1, 4) : 1;
            },
            getLoop: () => this.context.getComponent?.()?.properties?.loop !== false,
            shouldAutoplay: () => this.context.getComponent?.()?.properties?.autoplay !== false,
            peekElement: () => this.video,
            ensureElement: async () => this.video,
            applySettings: (element) => this._applyLocalVideoSettings(element),
            onPlaybackBlocked: () => {
                this._setMediaStatus(
                    'ready',
                    'Synchronized floor video is waiting for local playback permission'
                );
            },
            onPlaybackError: (error) => {
                if (!this.destroyed) {
                    this._setMediaStatus(
                        'error',
                        `Floor video is unavailable locally: ${errorMessage(error)}`
                    );
                }
            }
        });
    }

    async start() {
        // Media and shader are independent: a broken image must not cancel an
        // authored shader, and a blocked shader must not hide a working floor.
        const media = await this._applyConfiguredAppearance();
        const shader = await this._applyConfiguredShader();
        return media && shader;
    }

    async update(nextComponent, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* rebuild below */ }
        const before = previous?.properties || {};
        const next = nextComponent?.properties || {};
        // The source key deliberately omits the descriptor fields that decide
        // whether an asset can be *reached* (fileId, share capability). A
        // configured asset with no live texture is therefore always retried:
        // otherwise repairing an unreachable descriptor in place would take the
        // presentation-only branch and leave the floor stuck on its old error.
        const assetChanged = !nextComponent || !previous
            || floorAssetSourceKey(before.texture) !== floorAssetSourceKey(next.texture)
            || (!!next.texture && !this.texture);
        const shaderChanged = !previous
            || spaceGridShaderSourceKey(before) !== spaceGridShaderSourceKey(next);

        let media = true;
        if (assetChanged) {
            this.playback.stop();
            this.animatedImageSharedElapsed = 0;
            this.hasReplicatedVisualState = false;
            this.visualReplicationInitialized = false;
            this.animatedImageSharedClockTracker = {};
            media = await this._applyConfiguredAppearance();
            if (media && (this.usesSharedPlayback() || this.usesSharedVisualTime())
                && this.context.replication?.isAuthority?.() === true) {
                if (this.video && next.autoplay !== false) await this.playback.play();
                await this.context.replication.publishBaseline(
                    this.captureReplicatedState()
                );
            }
        } else {
            // Presentation-only edits keep the decoded image: repeat, colors,
            // footprint and visibility are all texture-transform or scene work.
            this._apply(next, this.texture);
            const settingsChanged = before.loop !== next.loop
                || before.playbackRate !== next.playbackRate;
            this._applyVideoSettings(this.video, { publish: settingsChanged });
            if (next.autoplay !== false && before.autoplay === false && this.video?.paused
                && (!this.usesSharedPlayback()
                    || this.context.replication?.isAuthority?.() === true)) {
                await this.playback.play();
                if (this.usesSharedPlayback()) {
                    await this.context.replication.publishBaseline(
                        this.captureReplicatedState()
                    );
                }
            }
        }

        const shader = shaderChanged ? await this._applyConfiguredShader() : true;
        // ComponentRuntimeManager marks an in-place update as `updating`.
        // Republishing restores the real load result instead of leaving the
        // transient state, or hiding a decode error behind a shader success.
        this._publishStatus();
        return media && shader;
    }

    usesSharedPlayback() {
        return this.playback.usesSharedPlayback();
    }

    usesSharedVisualTime() {
        const properties = this.context.getComponent?.()?.properties || {};
        return properties.syncVisualTime !== false
            && this.animatedImage
            && usesSharedPlayback(this.context, true);
    }

    async onReplicationRegistered(options = {}) {
        await this.playback.onReplicationRegistered(options);
        if (this.visualReplicationInitialized || !this.usesSharedVisualTime()) return true;
        this.visualReplicationInitialized = true;
        if (!this.context.replication?.isAuthority?.()) return true;
        if (options.restored !== true && !this.hasReplicatedVisualState) {
            this.animatedImageSharedElapsed = 0;
            reanchorSharedPlaybackDelta(
                this.context,
                this.animatedImageSharedClockTracker
            );
        }
        await this.context.replication.publishBaseline(
            this.captureReplicatedState(),
            options.restored === true ? { preserveRevision: true } : {}
        );
        return true;
    }

    captureReplicatedState() {
        const state = this.playback.captureReplicatedState();
        if (!this.usesSharedVisualTime()) return state;
        const clock = sharedPlaybackSampleClock(
            this.context,
            this.animatedImageSharedClockTracker
        );
        return {
            ...state,
            visual: createSharedPlaybackState({
                enabled: true,
                time: this.animatedImageSharedElapsed,
                playing: true,
                rate: 1,
                sampledAt: clock.now,
                clockSynchronized: clock.synchronized,
                clockId: clock.id,
                phaseAge: clock.phaseAge
            })
        };
    }

    applyReplicatedState(state) {
        const playbackApplied = this.playback.applyReplicatedState(state);
        if (!this.usesSharedVisualTime()
            || state?.visual?.enabled !== true
            || !validateSharedPlaybackState(state.visual)) {
            return playbackApplied;
        }
        const localAsset = this.context.getComponent?.()?.properties?.texture?.hash || '';
        if (state.assetId && localAsset && state.assetId !== localAsset) {
            return playbackApplied;
        }
        const resolved = resolveSharedPlaybackState(state.visual, {
            now: sharedPlaybackResolveNow(this.context, state.visual)
        });
        this.animatedImageSharedElapsed = resolved.time;
        this.hasReplicatedVisualState = true;
        reanchorSharedPlaybackDelta(
            this.context,
            this.animatedImageSharedClockTracker
        );
        return true;
    }

    validateReplicatedCommand(name, args) {
        return this.playback.validateReplicatedCommand(name, args);
    }

    executeReplicatedCommand(name, args) {
        return this.playback.executeReplicatedCommand(name, args);
    }

    requestCommand(name, args = {}, source = null) {
        return this.playback.requestCommand(name, args, source);
    }

    _sceneApi() {
        return this.context.grid.modules.get('core.scene')?.api || null;
    }

    _setMediaStatus(state, message = '') {
        this.mediaStatus = { state, message: String(message || '') };
        this._publishStatus();
    }

    _setShaderStatus(state, message = '') {
        this.shaderStatus = { state, message: String(message || '') };
        this._publishStatus();
    }

    /**
     * One component status has to speak for two independent subsystems. An
     * error outranks a warning, and a healthy half never erases the other
     * half's message.
     */
    _publishStatus() {
        const reported = [this.mediaStatus, this.shaderStatus]
            .filter((entry) => entry && entry.state !== 'ready');
        const state = reported.find((entry) => entry.state === 'error')?.state
            || reported[0]?.state
            || 'ready';
        const message = reported.map((entry) => entry.message).filter(Boolean).join(' ');
        this.lastStatus = { state, message };
        this.context.setStatus(state, message);
    }

    _configureTexture(texture, properties, { decoded = false } = {}) {
        if (!texture) return;
        let samplerChanged = false;
        if (texture.colorSpace !== THREE.SRGBColorSpace) {
            texture.colorSpace = THREE.SRGBColorSpace;
            samplerChanged = true;
        }
        if (texture.wrapS !== THREE.RepeatWrapping) {
            texture.wrapS = THREE.RepeatWrapping;
            samplerChanged = true;
        }
        if (texture.wrapT !== THREE.RepeatWrapping) {
            texture.wrapT = THREE.RepeatWrapping;
            samplerChanged = true;
        }
        const repeat = normalizeTextureRepeat(properties?.textureRepeat);
        if (texture.repeat.x !== repeat || texture.repeat.y !== repeat) {
            // Repeat is represented by the texture transform uniform. It does
            // not require re-uploading an otherwise retained image.
            texture.repeat.set(repeat, repeat);
        }
        // A newly decoded texture needs one upload after its color/sampler
        // setup. Retained presentation edits leave its version untouched.
        if (decoded || samplerChanged) texture.needsUpdate = true;
    }

    _apply(properties, texture = null) {
        const scene = this._sceneApi();
        if (!scene?.applyGridAppearance) throw new Error('Scene grid controls are unavailable');
        this._configureTexture(texture, properties);
        // A `hidden` shader fallback covers the surface the shader would have
        // drawn, which on this component is the whole floor image layer.
        if (!scene.applyGridAppearance(this.ownerToken, {
            ...properties,
            texture: this.shaderHidden ? null : texture,
            surface: !this.shaderHidden && !!this.shaderLayerDispose
        })) {
            throw new Error('Scene grid appearance could not be applied');
        }
        this.appliedSurfaceFlags = this._surfaceFlags();
    }

    _surfaceFlags() {
        return `${this.shaderHidden ? 1 : 0}:${this.shaderLayerDispose ? 1 : 0}`;
    }

    /**
     * Only the shader path changes floor-surface visibility, and a space
     * without an authored shader must not pay a redundant scene apply on every
     * start and edit.
     */
    _reapplyAppearance() {
        if (this.appliedSurfaceFlags === this._surfaceFlags()) return;
        this._apply(this.context.getComponent()?.properties || {}, this.texture);
    }

    _configurationStillCurrent(generation, assetSourceKey) {
        if (this.destroyed || generation !== this.loadGeneration) return false;
        const properties = this.context.getComponent()?.properties || {};
        // Presentation and playback settings can update around an in-flight
        // decode without invalidating the resolved media bytes.
        return floorAssetSourceKey(properties.texture) === assetSourceKey;
    }

    _loadTexture(url) {
        return new Promise((resolve, reject) => {
            new THREE.TextureLoader().load(url, resolve, undefined, reject);
        });
    }

    async _loadVideoTexture(url) {
        if (typeof document === 'undefined') {
            throw new Error('Video floors require a renderer');
        }
        const video = document.createElement('video');
        const controller = new AbortController();
        this.pendingVideoLoads.set(video, controller);
        video.src = url;
        video.preload = 'auto';
        video.playsInline = true;
        video.crossOrigin = 'anonymous';
        this._applyVideoSettings(video);
        try {
            video.load();
            await waitForVideoMetadata(video, controller.signal);
            const texture = new THREE.VideoTexture(video);
            texture.minFilter = THREE.LinearFilter;
            texture.magFilter = THREE.LinearFilter;
            texture.generateMipmaps = false;
            return { texture, video };
        } catch (error) {
            this._disposeVideo(video);
            throw error;
        } finally {
            this.pendingVideoLoads.delete(video);
        }
    }

    _applyLocalVideoSettings(video = this.video) {
        if (!video) return;
        const properties = this.context.getComponent()?.properties || {};
        video.muted = properties.muted !== false;
        video.defaultMuted = video.muted;
        const volume = Number(properties.volume);
        applyMediaElementVolume(video,
            Number.isFinite(volume) ? THREE.MathUtils.clamp(volume, 0, 1) : 1);
    }

    _applyVideoSettings(video = this.video, { publish = false } = {}) {
        const properties = this.context.getComponent()?.properties || {};
        if (video === this.video) {
            this.playback.syncAuthoredSettings({ publish });
        }
        if (!video) return;
        if (video !== this.video) {
            video.loop = properties.loop !== false;
            const rate = Number(properties.playbackRate);
            video.defaultPlaybackRate = Number.isFinite(rate)
                ? THREE.MathUtils.clamp(rate, 0.1, 4)
                : 1;
            video.playbackRate = video.defaultPlaybackRate;
        }
        this._applyLocalVideoSettings(video);
    }

    async _prepareAnimatedImageTexture(blob, mimeType, sourceTexture) {
        const Decoder = globalThis.ImageDecoder;
        const source = sourceTexture?.image;
        if (!Decoder || !blob?.arrayBuffer || !source || typeof document === 'undefined') {
            return null;
        }
        const declaredType = String(mimeType || '').split(';', 1)[0].trim().toLowerCase();
        const blobType = String(blob.type || '').split(';', 1)[0].trim().toLowerCase();
        const type = declaredType.startsWith('image/') ? declaredType : blobType;
        if (!type.startsWith('image/')) return null;

        let decoder = null;
        let frame = null;
        try {
            const data = await blob.arrayBuffer();
            const frameDurations = readAnimatedImageFrameDurations(data);
            decoder = new Decoder({ data, type });
            await decoder.tracks.ready;
            const track = decoder.tracks.selectedTrack;
            if (!track || track.frameCount <= 1) return null;
            const result = await decoder.decode({ frameIndex: 0 });
            frame = result.image;
            const width = Math.max(
                1,
                Math.round(Number(
                    frame.displayWidth || frame.codedWidth
                    || source.naturalWidth || source.width
                ) || 1)
            );
            const height = Math.max(
                1,
                Math.round(Number(
                    frame.displayHeight || frame.codedHeight
                    || source.naturalHeight || source.height
                ) || 1)
            );
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const context = canvas.getContext?.('2d');
            if (!context) return null;
            context.drawImage(frame, 0, 0, width, height);
            const texture = new THREE.CanvasTexture(canvas);
            sourceTexture.dispose();
            const prepared = {
                texture,
                decoder,
                context,
                frameCount: track.frameCount,
                frameIndex: 0,
                frameDuration: Math.max(
                    Number(frame.duration) / 1_000_000 || 0.1,
                    0.02
                ),
                frameDurations: frameDurations?.length === track.frameCount
                    ? frameDurations
                    : null,
                repetitionCount: Number.isFinite(track.repetitionCount)
                    ? Math.max(0, track.repetitionCount)
                    : Infinity
            };
            decoder = null;
            return prepared;
        } catch {
            return null;
        } finally {
            frame?.close?.();
            decoder?.close?.();
        }
    }

    _mountAnimatedImageSource(image) {
        const body = globalThis.document?.body;
        if (!image || !body?.appendChild || image.isConnected) return null;
        try {
            image.setAttribute?.('aria-hidden', 'true');
            image.setAttribute?.(
                'data-grid-animated-floor',
                this.context.getComponent()?.id || ''
            );
            if (image.style) {
                image.style.cssText =
                    'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0.001;' +
                    'pointer-events:none;z-index:-1;';
            }
            body.appendChild(image);
            return image;
        } catch {
            return null;
        }
    }

    _disposeVideo(video) {
        if (!video) return;
        try { video.pause(); } catch { /* already stopped */ }
        video.removeAttribute?.('src');
        try { video.load?.(); } catch { /* already detached */ }
    }

    _cancelPendingVideoLoads() {
        for (const [video, controller] of this.pendingVideoLoads) {
            controller.abort();
            this._disposeVideo(video);
        }
        this.pendingVideoLoads.clear();
    }

    _releaseReference(referenceId) {
        if (!referenceId) return;
        const owned = this.pendingReferenceIds.has(referenceId)
            || this.referenceId === referenceId;
        if (!owned) return;
        this.pendingReferenceIds.delete(referenceId);
        if (this.referenceId === referenceId) this.referenceId = null;
        this.context.releaseAsset(referenceId);
    }

    _revokeObjectUrl(url) {
        if (!url || !this.pendingObjectUrls.has(url)) return;
        this.pendingObjectUrls.delete(url);
        URL.revokeObjectURL(url);
    }

    _disposeCurrent() {
        const texture = this.texture;
        const video = this.video;
        const sourceUrl = this.sourceUrl;
        const mountedAnimatedImage = this.mountedAnimatedImage;
        const animatedImageDecoder = this.animatedImageDecoder;
        const referenceId = this.referenceId;
        this.texture = null;
        this.video = null;
        this.sourceUrl = null;
        this.animatedImage = false;
        this.mountedAnimatedImage = null;
        this.animatedImageElapsed = 0;
        this.animatedImageDecoder = null;
        this.animatedImageCanvasContext = null;
        this.animatedImageDecodePending = false;
        this.animatedImageFrameCount = 0;
        this.animatedImageFrameIndex = 0;
        this.animatedImageFrameDuration = 0;
        this.animatedImageFrameDurations = null;
        this.animatedImageUniformFrameDuration = 0;
        this.animatedImageRepetitionCount = Infinity;
        this.animatedImageCompletedRepetitions = 0;
        mountedAnimatedImage?.remove?.();
        animatedImageDecoder?.close?.();
        if (video) this.playback.unbindElement(video);
        this._disposeVideo(video);
        texture?.dispose?.();
        if (sourceUrl) this._revokeObjectUrl(sourceUrl);
        if (referenceId) this._releaseReference(referenceId);
    }

    async _applyConfiguredAppearance() {
        const generation = ++this.loadGeneration;
        this._cancelPendingVideoLoads();
        const properties = this.context.getComponent()?.properties || {};
        const textureAsset = properties.texture || null;
        const assetSourceKey = floorAssetSourceKey(textureAsset);
        const assetKind = classifySpaceGridAsset(textureAsset);

        // Detach the previous borrowed texture before disposing it. Grid
        // lines, the solid underlay and any floor shader remain usable while a
        // new image loads or after a load failure.
        this._apply(properties, null);
        this._disposeCurrent();
        if (!textureAsset) {
            this._setMediaStatus('ready', '');
            return true;
        }
        if (!assetKind) {
            this._setMediaStatus(
                'error',
                'Floor media must be an image, animated GIF/APNG, or video.'
            );
            return false;
        }

        let referenceId = null;
        let objectUrl = null;
        let texture = null;
        let video = null;
        let animatedImage = false;
        let mountedAnimatedImage = null;
        let animatedDecoder = null;
        try {
            const resolved = await this.context.resolveAsset(textureAsset, 'texture');
            referenceId = resolved.referenceId;
            this.pendingReferenceIds.add(referenceId);
            if (!this._configurationStillCurrent(generation, assetSourceKey)) {
                this._releaseReference(referenceId);
                return false;
            }

            objectUrl = URL.createObjectURL(resolved.blob);
            this.pendingObjectUrls.add(objectUrl);
            if (assetKind === 'video') {
                const loaded = await this._loadVideoTexture(objectUrl);
                texture = loaded.texture;
                video = loaded.video;
            } else {
                const animationCheck = imageNeedsFrameUpdates(resolved.blob, {
                    mimeType: textureAsset.mimeType,
                    name: textureAsset.name
                }).catch(() => false);
                texture = await this._loadTexture(objectUrl);
                animatedImage = await animationCheck;
                if (!animatedImage) {
                    this._revokeObjectUrl(objectUrl);
                    objectUrl = null;
                } else {
                    const prepared = await this._prepareAnimatedImageTexture(
                        resolved.blob,
                        textureAsset.mimeType,
                        texture
                    );
                    if (prepared) {
                        texture = prepared.texture;
                        animatedDecoder = prepared;
                    }
                }
            }
            if (!this._configurationStillCurrent(generation, assetSourceKey)) {
                this._disposeVideo(video);
                animatedDecoder?.decoder?.close?.();
                texture?.dispose?.();
                if (objectUrl) this._revokeObjectUrl(objectUrl);
                this._releaseReference(referenceId);
                return false;
            }

            if (animatedImage || video) {
                // Live sources re-upload every frame, so mipmap chains would be
                // rebuilt for nothing.
                texture.generateMipmaps = false;
                texture.minFilter = THREE.LinearFilter;
                texture.magFilter = THREE.LinearFilter;
            }
            if (animatedImage) {
                // Older runtimes keep the browser-owned image decoder alive by
                // mounting its source. ImageDecoder-capable runtimes select an
                // authority-stamped frame explicitly instead.
                mountedAnimatedImage = animatedDecoder
                    ? null
                    : this._mountAnimatedImageSource(texture.image);
            }
            this._configureTexture(texture, properties, { decoded: true });
            this.texture = texture;
            this.video = video;
            this.sourceUrl = objectUrl;
            this.animatedImage = animatedImage;
            this.mountedAnimatedImage = mountedAnimatedImage;
            if (animatedDecoder) {
                this.animatedImageDecoder = animatedDecoder.decoder;
                this.animatedImageCanvasContext = animatedDecoder.context;
                this.animatedImageFrameCount = animatedDecoder.frameCount;
                this.animatedImageFrameIndex = animatedDecoder.frameIndex;
                this.animatedImageFrameDuration = animatedDecoder.frameDuration;
                this.animatedImageFrameDurations = animatedDecoder.frameDurations;
                this.animatedImageUniformFrameDuration = animatedDecoder.frameDuration;
                this.animatedImageRepetitionCount = animatedDecoder.repetitionCount;
                animatedDecoder = null;
            }
            this._apply(properties, texture);
            this.pendingReferenceIds.delete(referenceId);
            this.referenceId = referenceId;
            this._setMediaStatus('ready', '');
            if (video) {
                this.playback.bindElement(video);
                this._applyVideoSettings(video);
                this.playback.retryPending();
                if (this.playback.desiredStatus === 'playing'
                    && this.context.replication?.isAuthority?.() === true) {
                    void this.playback.retryLocalPlayback();
                }
            }
            const currentProperties = this.context.getComponent()?.properties || properties;
            if (video && currentProperties.autoplay !== false
                && !this.usesSharedPlayback()) {
                await this.playback.play();
            }
            return true;
        } catch (error) {
            if (this.texture === texture) {
                // Publication already happened, so tear the whole media down:
                // a half-installed element or frame decoder must not survive.
                this._disposeCurrent();
            } else {
                mountedAnimatedImage?.remove?.();
                animatedDecoder?.decoder?.close?.();
                this._disposeVideo(video);
                texture?.dispose?.();
            }
            if (objectUrl) this._revokeObjectUrl(objectUrl);
            if (referenceId) this._releaseReference(referenceId);
            if (!this._configurationStillCurrent(generation, assetSourceKey)) {
                return false;
            }
            // The detach at the top already left lines and the underlay
            // applied, so a failure never takes the authored settings with it.
            this._setMediaStatus(
                'error',
                `Floor texture failed to load; grid and solid background settings remain active. ${errorMessage(error)}`
            );
            return false;
        }
    }

    _removeShaderLayer() {
        this.shaderLayerDispose?.();
        this.shaderLayerDispose = null;
        this.shaderMaterial = null;
        this.shaderUniformSets.clear();
        this.shaderPlan = null;
        this.shaderHash = '';
        this.shaderPresentationOnly = false;
        this.shaderHandle?.release?.();
        this.shaderHandle = null;
        for (const entry of this.shaderTextures.values()) {
            entry.texture?.dispose?.();
            if (entry.referenceId) this.context.releaseAsset(entry.referenceId);
        }
        this.shaderTextures.clear();
    }

    _installShaderLayer() {
        const material = this._sceneApi()?.getGridFloorMaterial?.(this.ownerToken) || null;
        if (!material) return false;
        const runtime = this;
        const compile = function gridFloorShaderCompile(shader) {
            if (runtime.shaderPresentationOnly) return;
            if (!injectShaderPlan(shader, runtime.shaderPlan)) {
                runtime.shaderError =
                    'The floor surface material does not expose standard shader hooks';
                runtime._setShaderStatus('warning', runtime.shaderError);
                return;
            }
            shader.uniforms.gridShaderTime = { value: runtime.shaderElapsed };
            shader.uniforms.gridShaderDeltaTime = { value: runtime.shaderDelta };
            const overrides = runtime.context.getComponent()?.properties?.shaderUniforms || {};
            for (const definition of runtime.shaderPlan.uniforms) {
                shader.uniforms[definition.name] = {
                    value: shaderUniformValue(
                        definition,
                        overrides[definition.name],
                        runtime.shaderTextures
                    )
                };
            }
            runtime.shaderUniformSets.add(shader.uniforms);
        };
        this.shaderMaterial = material;
        this.shaderLayerDispose = registerMaterialShaderLayer(material, {
            ownerToken: this.ownerToken,
            cacheKey: this.shaderPresentationOnly
                ? `space-grid:presentation:${this.shaderPlan.blend}:${this.shaderPlan.depth}`
                : `space-grid:${this.shaderHash}`,
            compile,
            presentation: shaderLayerPresentation(this.shaderPlan, material)
        });
        return true;
    }

    async _loadShaderTextures(plan, overrides, generation) {
        const definitions = plan.uniforms.filter((uniform) => uniform.type === 'texture');
        await Promise.all(definitions.map(async (definition) => {
            const authored = overrides[definition.name] ?? definition.default;
            if (!authored || typeof authored !== 'object') return;
            const resolved = await this.context.resolveAsset(
                authored,
                `shaderUniforms.${definition.name}`
            );
            if (this.destroyed || generation !== this.shaderGeneration) {
                this.context.releaseAsset(resolved.referenceId);
                return;
            }
            const url = URL.createObjectURL(resolved.blob);
            let texture = null;
            try {
                texture = await this._loadTexture(url);
            } catch (error) {
                // The entry only reaches shaderTextures once decoding succeeds,
                // so the shared teardown cannot see this lease. Release it here
                // or every failed decode strands one for the runtime's life.
                this.context.releaseAsset(resolved.referenceId);
                throw error;
            } finally {
                URL.revokeObjectURL(url);
            }
            if (this.destroyed || generation !== this.shaderGeneration) {
                texture?.dispose?.();
                this.context.releaseAsset(resolved.referenceId);
                return;
            }
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.needsUpdate = true;
            this.shaderTextures.set(definition.name, {
                texture,
                referenceId: resolved.referenceId
            });
        }));
    }

    async _applyConfiguredShader() {
        const generation = ++this.shaderGeneration;
        this._removeShaderLayer();
        this.shaderBlocked = false;
        this.shaderHidden = false;
        this.shaderError = '';
        const properties = this.context.getComponent()?.properties || {};
        const asset = properties.shader || null;
        const hasAuthoredSource = assetHasAuthoredSource(asset);
        const hasPresentationEffect = spaceGridShaderHasPresentationEffect(asset, {
            hasTexture: !!this.texture
        });
        if (properties.shaderEnabled === false
            || (!hasAuthoredSource && !hasPresentationEffect)) {
            this._reapplyAppearance();
            this._setShaderStatus('ready', '');
            return true;
        }

        this.allowCustomShaders = await readCustomShaderConsent(this.context);
        if (this.destroyed || generation !== this.shaderGeneration) return false;
        if (hasAuthoredSource && !this.allowCustomShaders) {
            // The authored GLSL stays serialized and synchronized; only this
            // client declines to compile it, so consent needs no world edit.
            this.shaderBlocked = true;
            this.shaderHidden = shaderAssetFallback(asset) === 'hidden';
            this._reapplyAppearance();
            this._setShaderStatus('warning', CUSTOM_SHADER_BLOCKED_MESSAGE);
            return true;
        }

        const scene = this._sceneApi();
        if (hasAuthoredSource && !scene?.registerShaderAsset) {
            this._setShaderStatus('error', 'The scene shader-asset service is unavailable');
            return false;
        }
        try {
            const normalized = normalizeShaderAsset(asset);
            if (!hasAuthoredSource) {
                // Blend/depth-only presentation does not need the shader-asset
                // compiler, authored-source consent, or any declared uniform
                // bytes. Keep it as a material layer with a no-op compile hook.
                this.shaderPlan = compileShaderAssetPlan(normalized);
                this.shaderPresentationOnly = true;
            } else {
                this.shaderHandle = await scene.registerShaderAsset(normalized, {
                    expectedHash: properties.shaderExpectedHash || undefined
                });
                if (this.destroyed || generation !== this.shaderGeneration) {
                    this._removeShaderLayer();
                    return false;
                }
                this.shaderHash = this.shaderHandle?.hash || '';
                this.shaderPlan = await this.shaderHandle?.compile?.({
                    owner: this.context.getComponent()?.id || 'space-grid',
                    target: 'surface-material'
                });
                if (this.destroyed || generation !== this.shaderGeneration) {
                    this._removeShaderLayer();
                    return false;
                }
                if (!this.shaderPlan) {
                    const record = scene.getShaderDiagnostics?.()
                        ?.assets?.find?.((entry) => entry.hash === this.shaderHash);
                    this.shaderError = record?.error
                        || 'The floor shader used its declared fallback';
                    this.shaderHidden = shaderAssetFallback(asset) === 'hidden';
                    this._removeShaderLayer();
                    this._reapplyAppearance();
                    this._setShaderStatus('warning', this.shaderError);
                    return false;
                }
                await this._loadShaderTextures(
                    this.shaderPlan,
                    properties.shaderUniforms || {},
                    generation
                );
            }
            if (this.destroyed || generation !== this.shaderGeneration) {
                this._removeShaderLayer();
                return false;
            }
            if (!this._installShaderLayer()) {
                this.shaderError = 'The scene floor surface is unavailable';
                this._removeShaderLayer();
                this._reapplyAppearance();
                this._setShaderStatus('error', this.shaderError);
                return false;
            }
            // The floor image layer has to render for the shader to draw on it,
            // even when no image was chosen.
            this._reapplyAppearance();
            this._setShaderStatus('ready', '');
            return true;
        } catch (error) {
            this.shaderError = String(error?.message || error).slice(0, 2000);
            this._removeShaderLayer();
            if (this.destroyed || generation !== this.shaderGeneration) return false;
            this.shaderHidden = shaderAssetFallback(asset) === 'hidden';
            this._reapplyAppearance();
            this._setShaderStatus('error', this.shaderError);
            return false;
        }
    }

    updateFrame(deltaTime = 0) {
        this._updateShaderUniforms(deltaTime);
        this._advanceAnimatedImage(deltaTime);
    }

    _updateShaderUniforms(deltaTime = 0) {
        if (!this.shaderPlan || this.shaderUniformSets.size === 0) return;
        const properties = this.context.getComponent()?.properties || {};
        updateSharedPresentationTime(
            this.context,
            this.presentationTime,
            deltaTime,
            properties.syncShaderTime !== false
        );
        this.shaderDelta = this.presentationTime.delta;
        this.shaderElapsed = this.presentationTime.time;
        for (const uniforms of this.shaderUniformSets) {
            if (uniforms.gridShaderTime) uniforms.gridShaderTime.value = this.shaderElapsed;
            if (uniforms.gridShaderDeltaTime) {
                uniforms.gridShaderDeltaTime.value = this.shaderDelta;
            }
            for (const definition of this.shaderPlan.uniforms) {
                if (uniforms[definition.name]) {
                    uniforms[definition.name].value = shaderUniformValue(
                        definition,
                        properties.shaderUniforms?.[definition.name],
                        this.shaderTextures
                    );
                }
            }
        }
    }

    _advanceAnimatedImage(deltaTime = 0) {
        if (!this.animatedImage || !this.texture) return;
        const elapsed = Number.isFinite(deltaTime) ? Math.max(0, deltaTime) : 0;
        if (this.animatedImageDecoder) {
            if (this.animatedImageDecodePending) return;
            const sharedElapsed = this._sharedAnimatedImageElapsed(elapsed);
            if (Number.isFinite(sharedElapsed) && this.animatedImageFrameCount > 0) {
                const resolved = resolveAnimatedFloorFrame(
                    this.animatedImageFrameCount,
                    this.animatedImageFrameDurations,
                    this.animatedImageUniformFrameDuration
                        || this.animatedImageFrameDuration,
                    sharedElapsed,
                    this.animatedImageRepetitionCount
                );
                this.animatedImageElapsed = resolved.elapsed;
                this.animatedImageCompletedRepetitions = resolved.completedRepetitions;
                if (resolved.frameIndex !== this.animatedImageFrameIndex) {
                    void this._decodeAnimatedImageFrame(resolved.frameIndex);
                }
                return;
            }
            this.animatedImageElapsed += elapsed;
            if (this.animatedImageElapsed < this.animatedImageFrameDuration) return;
            const framesToAdvance = Math.floor(
                this.animatedImageElapsed / this.animatedImageFrameDuration
            );
            this.animatedImageElapsed %= this.animatedImageFrameDuration;
            const remainingRepetitions = Number.isFinite(this.animatedImageRepetitionCount)
                ? Math.max(
                    0,
                    this.animatedImageRepetitionCount
                        - this.animatedImageCompletedRepetitions
                )
                : Infinity;
            const framesUntilCompletion = Number.isFinite(remainingRepetitions)
                ? (this.animatedImageFrameCount - 1 - this.animatedImageFrameIndex)
                    + remainingRepetitions * this.animatedImageFrameCount
                : Infinity;
            if (framesToAdvance > framesUntilCompletion) {
                this.animatedImageCompletedRepetitions = this.animatedImageRepetitionCount;
                this.animatedImageElapsed = 0;
                const finalFrame = this.animatedImageFrameCount - 1;
                if (finalFrame !== this.animatedImageFrameIndex) {
                    void this._decodeAnimatedImageFrame(finalFrame);
                }
                return;
            }
            const absoluteFrame = this.animatedImageFrameIndex + framesToAdvance;
            this.animatedImageCompletedRepetitions += Math.floor(
                absoluteFrame / this.animatedImageFrameCount
            );
            void this._decodeAnimatedImageFrame(
                absoluteFrame % this.animatedImageFrameCount
            );
            return;
        }

        // A mounted HTML image has no seekable frame API. It remains a
        // compatibility fallback with browser-owned local cadence.
        this.animatedImageElapsed += elapsed;
        if (elapsed > 0 && this.animatedImageElapsed < 1 / 30) return;
        this.animatedImageElapsed %= 1 / 30;
        this.texture.needsUpdate = true;
    }

    _sharedAnimatedImageElapsed(deltaTime = 0) {
        if (!this.usesSharedVisualTime()) return null;
        const mayAdvance = this.context.replication?.isAuthority?.() === true
            || this.hasReplicatedVisualState;
        if (!mayAdvance) return null;
        this.animatedImageSharedElapsed += sharedPlaybackDelta(
            this.context,
            this.animatedImageSharedClockTracker,
            deltaTime
        );
        return this.animatedImageSharedElapsed;
    }

    async _decodeAnimatedImageFrame(frameIndex) {
        const decoder = this.animatedImageDecoder;
        if (!decoder || this.animatedImageDecodePending) return;
        this.animatedImageDecodePending = true;
        let frame = null;
        try {
            const result = await decoder.decode({ frameIndex });
            frame = result.image;
            if (this.destroyed || decoder !== this.animatedImageDecoder) return;
            const canvas = this.animatedImageCanvasContext?.canvas;
            if (!canvas) return;
            this.animatedImageCanvasContext.drawImage(
                frame,
                0,
                0,
                canvas.width,
                canvas.height
            );
            this.animatedImageFrameIndex = frameIndex;
            this.animatedImageFrameDuration = Math.max(
                Number(frame.duration) / 1_000_000 || 0.1,
                0.02
            );
            this.texture.needsUpdate = true;
        } catch {
            // Closing or hot-reloading can reject an in-flight decode.
        } finally {
            frame?.close?.();
            if (decoder === this.animatedImageDecoder) {
                this.animatedImageDecodePending = false;
            }
        }
    }

    play(args = {}, source = null) {
        return this.requestCommand('play', args, source);
    }

    pause(args = {}, source = null) {
        return this.requestCommand('pause', args, source);
    }

    stop(args = {}, source = null) {
        return this.requestCommand('stop', args, source);
    }

    toggle(args = {}, source = null) {
        return this.requestCommand('toggle', args, source);
    }

    seek(args = {}, source = null) {
        return this.requestCommand('seek', args, source);
    }

    replay(args = {}, source = null) {
        return this.requestCommand('replay', args, source);
    }

    setPlaybackRate(args = {}, source = null) {
        return this.requestCommand('set-rate', args, source);
    }

    setLoop(args = {}, source = null) {
        return this.requestCommand('set-loop', args, source);
    }

    getEditorState() {
        return {
            ...this.playback.getEditorState(),
            shaderHash: this.shaderHash,
            shaderActive: !!this.shaderLayerDispose,
            customBlocked: this.shaderBlocked,
            allowCustomShaders: this.allowCustomShaders,
            error: this.shaderError,
            // Drives the typed override editor: without a compiled plan it
            // falls back to the authored declarations so a shader can be set up
            // before it first compiles.
            uniforms: (this.shaderPlan?.uniforms
                || this.context.getComponent()?.properties?.shader?.uniforms
                || []).map((uniform) => ({
                name: uniform.name,
                type: uniform.type,
                min: uniform.min ?? null,
                max: uniform.max ?? null,
                assetKind: uniform.assetKind || 'image/',
                default: uniform.default ?? null,
                hasTexture: uniform.type !== 'texture'
                    || this.shaderTextures.has(uniform.name)
            }))
        };
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.loadGeneration++;
        this.shaderGeneration++;
        this._cancelPendingVideoLoads();
        // Restore the borrowed material before the scene resets, then reset
        // first so the scene no longer borrows the texture that this runtime is
        // about to dispose. A stale token cannot reset a successor.
        this._removeShaderLayer();
        this._sceneApi()?.resetGridAppearance?.(this.ownerToken);
        this._disposeCurrent();
        for (const url of [...this.pendingObjectUrls]) this._revokeObjectUrl(url);
        for (const referenceId of [...this.pendingReferenceIds]) {
            this._releaseReference(referenceId);
        }
        this.playback.destroy();
    }
}

const FLOOR_SHADER_SCHEMA = Object.freeze({
    type: 'struct',
    label: 'Shader asset',
    group: 'Floor shader',
    fields: {
        name: { type: 'string', label: 'Asset name', maxLength: 256 },
        fragmentBody: {
            type: 'string', label: 'Fragment body', multiline: true, rows: 10,
            group: 'GLSL',
            description: `Runs per floor fragment before Three.js writes its output. Reads gridShaderTime, gridShaderDeltaTime, gridLocalPosition, gridUv, and your declared uniforms; modifies outgoingLight and diffuseColor.a. Requires Custom shaders in Cyberdeck > Settings > Graphics > Visual Effects. ${GLSL_BODY_RULES}`
        },
        vertexBody: {
            type: 'string', label: 'Vertex body', multiline: true, rows: 8,
            group: 'GLSL',
            description: `Runs per floor vertex before the projection. The floor plane is authored in local XY, so "transformed.z" displaces it upward. Requires Custom shaders in Cyberdeck > Settings > Graphics > Visual Effects. ${GLSL_BODY_RULES}`
        },
        uniforms: shaderUniformListSchema({
            description: 'Each entry becomes a GLSL uniform of the same name. Values below are the defaults; Shader uniform values overrides them without re-hashing the asset.'
        }),
        blend: {
            type: 'enum', label: 'Blend mode', group: 'Rendering',
            description: 'Controls how the floor surface combines with the scene. This also works with a floor texture when both GLSL bodies are empty.',
            options: [
                { value: 'opaque', label: 'Opaque' },
                { value: 'cutout', label: 'Cutout' },
                { value: 'fade', label: 'Fade' },
                { value: 'additive', label: 'Additive' },
                { value: 'multiply', label: 'Multiply' }
            ]
        },
        depth: { type: 'boolean', label: 'Write depth', group: 'Rendering' },
        fallback: {
            type: 'enum', label: 'If the shader cannot run', group: 'Rendering',
            description: 'Used when compilation fails or a viewer has not enabled Custom shaders.',
            options: [
                { value: 'original', label: 'Keep the plain floor' },
                { value: 'hidden', label: 'Hide the floor image layer' }
            ]
        },
        compatibility: {
            type: 'string', label: 'Renderer compatibility', readOnly: true, group: 'Rendering',
            description: 'Only three-0.160 compiles in this release.'
        },
        version: { type: 'integer', label: 'Asset version', readOnly: true, group: 'Rendering' }
    }
});

export function createSpaceGridComponentDefinition() {
    const invoke = (command, label) => ({
        displayName: label,
        execute(runtime, args, _context, source) {
            return runtime.requestCommand(command, args, source);
        }
    });
    const whenMedia = {
        type: 'boolean',
        group: 'Floor media playback'
    };
    return {
        type: 'space-grid',
        version: 1,
        displayName: 'Grid & Floor',
        description: 'Changes the grid lines and floor of this space.',
        keywords: ['floor', 'ground', 'lines'],
        essentials: ['floorEnabled', 'infinite', 'size', 'showGrid', 'gridLineColor', 'texture',
            'showBackground', 'backgroundColor'],
        category: 'Environment',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: {
            ...DEFAULT_SCENE_GRID,
            textureRepeat: DEFAULT_TEXTURE_REPEAT,
            texture: null,
            autoplay: true,
            syncPlayback: true,
            syncVisualTime: true,
            loop: true,
            muted: true,
            volume: 1,
            playbackRate: 1,
            shaderEnabled: true,
            syncShaderTime: true,
            shaderExpectedHash: '',
            shaderUniforms: {},
            shader: {
                version: 1,
                name: 'Floor shader',
                stage: 'surface',
                vertexBody: '',
                fragmentBody: '',
                uniforms: [],
                blend: 'opaque',
                depth: true,
                compatibility: 'three-0.160',
                fallback: 'original'
            }
        },
        propertySchema: {
            floorEnabled: {
                type: 'boolean',
                label: 'Enable grid floor',
                description: 'Shows the grid floor and enables its ground collision. Turn off to remove all floor layers and shadows.'
            },
            infinite: {
                type: 'boolean',
                label: 'Infinite floor',
                description: 'Extends the floor and ground collision in every direction. Grid side length sets the repeat distance for tiles and media.'
            },
            size: {
                type: 'number',
                editor: 'range-number',
                label: 'Grid side length',
                min: MIN_SCENE_GRID_SIZE,
                max: MAX_SCENE_GRID_SIZE,
                step: 1,
                description: 'World-space length of one side; also the diameter in circle mode.'
            },
            tileCount: {
                type: 'integer',
                editor: 'range-number',
                label: 'Tiles per side',
                min: MIN_SCENE_GRID_TILES,
                max: MAX_SCENE_GRID_TILES,
                step: 1,
                description: 'Number of evenly spaced grid tiles across the full diameter or side.'
            },
            circular: {
                type: 'boolean',
                label: 'Circular floor',
                visibleWhen: { property: 'infinite', equals: false },
                description: 'Clips grid lines and floor layers to a circle whose diameter is the side length.'
            },
            showGrid: {
                type: 'boolean',
                label: 'Show grid lines'
            },
            gridLineColor: {
                type: 'color',
                label: 'Grid line color',
                visibleWhen: { property: 'showGrid', equals: true }
            },
            centerLineColor: {
                type: 'color',
                label: 'Center line color',
                visibleWhen: { property: 'showGrid', equals: true }
            },
            texture: {
                type: 'asset',
                assetKind: 'floor-media',
                label: 'Floor image, animation, or video',
                description: 'Optional image, animated GIF/APNG, or video tiled across the authored GRID floor.'
            },
            textureRepeat: {
                type: 'integer',
                label: 'Texture tiles per side',
                min: DEFAULT_TEXTURE_REPEAT,
                max: MAX_TEXTURE_REPEAT,
                step: 1,
                description: 'Repeats the selected media evenly across both floor axes.'
            },
            showBackground: {
                type: 'boolean',
                label: 'Show solid underlay',
                description: 'Shows beneath grid lines and through transparent parts of the floor texture.'
            },
            backgroundColor: {
                type: 'color',
                label: 'Underlay color',
                visibleWhen: { property: 'showBackground', equals: true }
            },
            autoplay: {
                ...whenMedia,
                label: 'Autoplay video',
                description: 'Animated images always animate; this setting applies to floor videos.'
            },
            syncPlayback: {
                ...whenMedia,
                label: 'Synchronize video',
                description: 'Aligns floor video transport and position for visitors; playback permission remains local.'
            },
            syncVisualTime: {
                ...whenMedia,
                label: 'Synchronize animation',
                description: 'Aligns explicitly decoded GIF/APNG frames to the space authority phase.'
            },
            loop: { ...whenMedia, label: 'Loop video' },
            muted: {
                ...whenMedia,
                label: 'Mute video',
                description: 'Muted video is more likely to autoplay under browser media policy. An unmuted floor video plays through the global mixer, not from a position.'
            },
            volume: {
                type: 'number', group: 'Floor media playback',
                label: 'Video volume', min: 0, max: 1, step: 0.05
            },
            playbackRate: {
                type: 'number', group: 'Floor media playback',
                label: 'Video speed', min: 0.1, max: 4, step: 0.1
            },
            shaderEnabled: {
                type: 'boolean', label: 'Run floor shader', group: 'Floor shader',
                description: 'Turn off to keep the authored GLSL without compiling it.'
            },
            syncShaderTime: {
                type: 'boolean', label: 'Synchronize shader time', group: 'Floor shader',
                description: 'Resolve gridShaderTime from the shared network clock.'
            },
            shaderExpectedHash: {
                type: 'string', label: 'Expected SHA-256', maxLength: 64, group: 'Floor shader',
                description: 'Optional. Refuses the shader below unless it hashes to this value.'
            },
            shaderUniforms: {
                type: 'object',
                editor: 'shader-uniforms',
                runtimeOptions: 'uniforms',
                group: 'Floor shader',
                label: 'Shader uniform values',
                description: 'Per-space values for the uniforms this shader declares. Untouched uniforms use their declared default.'
            },
            shader: FLOOR_SHADER_SCHEMA
        },
        validate(component) {
            const properties = component?.properties || {};
            const issues = [];
            const asset = properties.texture;
            if (asset && !classifySpaceGridAsset(asset)) {
                issues.push({
                    path: 'properties.texture',
                    message: 'Floor media must be an image, animated GIF/APNG, or video'
                });
            }
            try {
                compileShaderAssetPlan(properties.shader || {});
            } catch (error) {
                issues.push({
                    path: 'properties.shader',
                    message: error?.message || String(error)
                });
            }
            return issues;
        },
        replication: createSharedPlaybackReplication({
            commands: [
                'play', 'pause', 'stop', 'toggle', 'seek', 'replay',
                'set-rate', 'set-loop'
            ],
            snapshotHz: 2,
            validateState: validateSharedMediaPlaybackState
        }),
        actions: {
            play: invoke('play', 'Play floor video'),
            pause: invoke('pause', 'Pause floor video'),
            stop: invoke('stop', 'Stop floor video'),
            toggle: invoke('toggle', 'Toggle floor video'),
            seek: invoke('seek', 'Seek floor video'),
            replay: invoke('replay', 'Replay floor video'),
            setPlaybackRate: invoke('set-rate', 'Set floor video rate'),
            setLoop: invoke('set-loop', 'Set floor video loop')
        },
        runtimeControls: [{
            type: 'time-progress',
            stateKey: 'playback',
            action: 'seek',
            label: 'Playback',
            visibleWhen(properties = {}) {
                return classifySpaceGridAsset(properties.texture) === 'video';
            }
        }],
        createRuntime: (context) => new SpaceGridComponentRuntime(context)
    };
}
