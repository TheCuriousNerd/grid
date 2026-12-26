// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { EXRLoader } from 'three/examples/jsm/loaders/EXRLoader.js';
import { applyMediaElementVolume } from '../../../../core/mediaVolume.js';
import { DEFAULT_SCENE_BACKGROUND_COLOR } from '../../scene/index.js';
import {
    imageNeedsFrameUpdates,
    readAnimatedImageFrameDurations
} from '../../files/FileTypeSupport.js';
import {
    createSharedPlaybackState,
    reanchorSharedPlaybackDelta,
    resolveSharedPlaybackState,
    sharedPlaybackDelta,
    sharedPlaybackResolveNow,
    sharedPlaybackSampleClock,
    usesSharedPlayback,
    validateSharedPlaybackState
} from '../SharedPlaybackReplication.js';
import {
    SharedMediaPlaybackController,
    validateSharedMediaPlaybackState
} from './mediaPlayback.js';
import { createSharedPlaybackReplication } from '../SharedPlaybackReplication.js';

const IMAGE_EXTENSIONS = new Set([
    'apng', 'avif', 'bmp', 'gif', 'jpeg', 'jpg', 'png', 'svg', 'webp'
]);
const VIDEO_EXTENSIONS = new Set(['m4v', 'mov', 'mp4', 'ogv', 'webm']);
const ANIMATED_IMAGE_EXTENSIONS = new Set(['apng', 'gif']);
const ANIMATED_IMAGE_MIMES = new Set(['image/apng', 'image/gif']);
const HDR_IMAGE_EXTENSIONS = new Set(['exr', 'hdr']);
const HDR_IMAGE_MIMES = new Set(['image/vnd.radiance', 'image/x-exr', 'image/x-hdr']);
const EXR_MIMES = new Set(['image/x-exr']);

function resolveAnimatedSkyboxFrame(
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

function extension(name) {
    return String(name || '').toLowerCase().match(/\.([a-z0-9]+)(?:[?#].*)?$/)?.[1] || '';
}

export function classifySpaceSkyboxAsset(asset = {}) {
    if (!asset || typeof asset !== 'object') return null;
    const mime = String(asset.mimeType || '').toLowerCase();
    const ext = extension(asset.name);
    if (mime.startsWith('video/') || VIDEO_EXTENSIONS.has(ext)) return 'video';
    if (ANIMATED_IMAGE_MIMES.has(mime) || ANIMATED_IMAGE_EXTENSIONS.has(ext)) {
        return 'animated-image';
    }
    if (HDR_IMAGE_MIMES.has(mime) || HDR_IMAGE_EXTENSIONS.has(ext)) return 'hdr-image';
    if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';
    return null;
}

function skyboxAssetSourceKey(asset) {
    if (!asset || typeof asset !== 'object') return 'none';
    return JSON.stringify([
        String(asset.hash || '').toLowerCase(),
        String(asset.mimeType || '').trim().toLowerCase(),
        extension(asset.name),
        classifySpaceSkyboxAsset(asset)
    ]);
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
            reject(new Error('The selected skybox video could not be decoded'));
        };
        const onAbort = () => {
            cleanup();
            reject(new Error('Skybox video loading was cancelled'));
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
            reject(new Error('Timed out while reading skybox video metadata'));
        }, timeoutMs);
    });
}

function errorMessage(error) {
    if (typeof error?.message === 'string' && error.message) return error.message;
    return typeof error === 'string' && error ? error : 'The selected image could not be loaded';
}

export class SpaceSkyboxComponentRuntime {
    constructor(context) {
        this.context = context;
        this.registerReplicationBeforeStart = true;
        this.ownerToken = Symbol('space-skybox-runtime');
        this.loadGeneration = 0;
        this.destroyed = false;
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
        this.animatedImageSharedElapsed = 0;
        this.animatedImageSharedClockTracker = {};
        this.hasReplicatedVisualState = false;
        this.visualReplicationInitialized = false;
        this.needsUpdate = false;
        this.referenceId = null;
        this.pendingReferenceIds = new Set();
        this.pendingObjectUrls = new Set();
        this.pendingVideoLoads = new Map();
        this.lastStatus = { state: 'loading', message: '' };
        this.playback = new SharedMediaPlaybackController(context, {
            enabled: () => {
                const properties = this.context.getComponent?.()?.properties || {};
                return properties.syncPlayback !== false
                    && classifySpaceSkyboxAsset(properties.asset) === 'video';
            },
            getAssetId: () => this.context.getComponent?.()?.properties?.asset?.hash || '',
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
                this._setStatus(
                    'ready',
                    'Synchronized video skybox is waiting for local playback permission'
                );
            },
            onPlaybackError: (error) => {
                if (!this.destroyed) {
                    this._setStatus(
                        'error',
                        `Skybox video is unavailable locally: ${errorMessage(error)}`
                    );
                }
            }
        });
    }

    start() {
        return this._applyConfiguredBackground();
    }

    async update(nextComponent, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* rebuild below */ }
        const before = previous?.properties || {};
        const next = nextComponent?.properties || {};
        const assetChanged = !nextComponent || !previous
            || skyboxAssetSourceKey(before.asset) !== skyboxAssetSourceKey(next.asset);
        if (assetChanged) {
            this.playback.stop();
            this.animatedImageSharedElapsed = 0;
            this.hasReplicatedVisualState = false;
            this.visualReplicationInitialized = false;
            this.animatedImageSharedClockTracker = {};
            const applied = await this._applyConfiguredBackground();
            if (applied && (this.usesSharedPlayback() || this.usesSharedVisualTime())
                && this.context.replication?.isAuthority?.() === true) {
                if (this.video && next.autoplay !== false) await this.playback.play();
                await this.context.replication.publishBaseline(
                    this.captureReplicatedState()
                );
            }
            return applied;
        }

        const properties = next;
        const fallbackColor = properties.fallbackColor || DEFAULT_SCENE_BACKGROUND_COLOR;
        const preservedStatus = this.lastStatus;
        this._applyCurrentBackground(fallbackColor);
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
        if (!properties.asset) {
            this._setStatus('ready', 'Using the fallback background color');
        } else {
            // ComponentRuntimeManager temporarily marks an in-place update as
            // `updating`. Restore the media load/autoplay result instead of
            // hiding a prior decode error or autoplay-policy message.
            this._setStatus(preservedStatus.state, preservedStatus.message);
        }
        return true;
    }

    usesSharedPlayback() {
        return this.playback.usesSharedPlayback();
    }

    usesSharedVisualTime() {
        const properties = this.context.getComponent?.()?.properties || {};
        return properties.syncVisualTime !== false
            && classifySpaceSkyboxAsset(properties.asset) === 'animated-image'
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
        const localAsset = this.context.getComponent?.()?.properties?.asset?.hash || '';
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

    _applyFallback(color) {
        const scene = this._sceneApi();
        if (!scene?.applyBackground) throw new Error('Scene background is unavailable');
        if (!scene.applyBackground(this.ownerToken, { color })) {
            throw new Error('Scene background could not be applied');
        }
    }

    _applyCurrentBackground(color) {
        if (!this.texture) {
            this._applyFallback(color);
            return;
        }
        const scene = this._sceneApi();
        if (!scene?.applyBackground) throw new Error('Scene background is unavailable');
        const live = this.animatedImage || !!this.video;
        if (!scene.applyBackground(this.ownerToken, {
            color,
            texture: this.texture,
            live,
            environment: !live && this._environmentRequested()
        })) {
            throw new Error('Scene background could not be applied');
        }
    }

    _environmentRequested(properties = this.context.getComponent()?.properties || {}) {
        return properties.affectLighting !== false;
    }

    _setStatus(state, message = '') {
        this.lastStatus = { state, message: String(message || '') };
        this.context.setStatus(state, message);
    }

    _configurationStillCurrent(generation, assetSourceKey) {
        if (this.destroyed || generation !== this.loadGeneration) return false;
        const properties = this.context.getComponent()?.properties || {};
        // Fallback and playback settings can update around an in-flight decode
        // without invalidating the resolved media bytes. The queued in-place
        // update reapplies those values after this source finishes loading.
        return skyboxAssetSourceKey(properties.asset) === assetSourceKey;
    }

    _loadTexture(url) {
        return new Promise((resolve, reject) => {
            new THREE.TextureLoader().load(url, resolve, undefined, reject);
        });
    }

    _loadHdrTexture(url, asset = {}) {
        const mime = String(asset.mimeType || '').toLowerCase();
        const Loader = extension(asset.name) === 'exr' || EXR_MIMES.has(mime)
            ? EXRLoader
            : RGBELoader;
        return new Promise((resolve, reject) => {
            new Loader().load(url, resolve, undefined, reject);
        });
    }

    async _loadVideoTexture(url) {
        if (typeof document === 'undefined') {
            throw new Error('Animated video skyboxes require a renderer');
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

    _mountAnimatedImageSource(image) {
        const body = globalThis.document?.body;
        if (!image || !body?.appendChild || image.isConnected) return null;
        try {
            image.setAttribute?.('aria-hidden', 'true');
            image.setAttribute?.(
                'data-grid-animated-skybox',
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
        this.needsUpdate = false;
        this.animatedImage = false;
        this.animatedImageElapsed = 0;
        this.texture = null;
        this.video = null;
        this.sourceUrl = null;
        this.mountedAnimatedImage = null;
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

    async _applyConfiguredBackground() {
        const generation = ++this.loadGeneration;
        this._cancelPendingVideoLoads();
        const properties = this.context.getComponent()?.properties || {};
        const fallbackColor = properties.fallbackColor || DEFAULT_SCENE_BACKGROUND_COLOR;
        const asset = properties.asset || null;
        const assetSourceKey = skyboxAssetSourceKey(asset);
        const assetKind = classifySpaceSkyboxAsset(asset);

        // Detach a previous borrowed texture before disposing it, and show the
        // authored fallback throughout async resolution or after any failure.
        this._applyFallback(fallbackColor);
        this._disposeCurrent();
        if (!asset) {
            this._setStatus('ready', 'Using the fallback background color');
            return true;
        }
        if (!assetKind) {
            this._setStatus(
                'error',
                'Skybox media must be an equirectangular image, HDR/EXR panorama, animated GIF/APNG, or video.'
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
            const resolved = await this.context.resolveAsset(asset, 'asset');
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
            } else if (assetKind === 'hdr-image') {
                texture = await this._loadHdrTexture(objectUrl, asset);
                this._revokeObjectUrl(objectUrl);
                objectUrl = null;
            } else {
                const animationCheck = imageNeedsFrameUpdates(resolved.blob, {
                    mimeType: asset.mimeType,
                    name: asset.name
                }).catch(() => false);
                texture = await this._loadTexture(objectUrl);
                animatedImage = await animationCheck;
                if (!animatedImage) {
                    this._revokeObjectUrl(objectUrl);
                    objectUrl = null;
                } else {
                    const prepared = await this._prepareAnimatedImageTexture(
                        resolved.blob,
                        asset.mimeType,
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

            texture.mapping = THREE.EquirectangularReflectionMapping;
            if (assetKind !== 'hdr-image') {
                // RGBE/EXR decode to linear float data; only LDR media is
                // sRGB-encoded.
                texture.colorSpace = THREE.SRGBColorSpace;
            }
            if (animatedImage) {
                texture.generateMipmaps = false;
                texture.minFilter = THREE.LinearFilter;
                texture.magFilter = THREE.LinearFilter;
                // Older runtimes keep the browser-owned image decoder alive
                // by mounting its source. ImageDecoder-capable runtimes select
                // an authority-stamped frame explicitly instead.
                mountedAnimatedImage = animatedDecoder
                    ? null
                    : this._mountAnimatedImageSource(texture.image);
            }
            texture.needsUpdate = true;
            const live = animatedImage || !!video;
            const applied = this._sceneApi()?.applyBackground?.(
                this.ownerToken,
                {
                    color: fallbackColor,
                    texture,
                    live,
                    environment: !live && this._environmentRequested()
                }
            );
            if (!applied) throw new Error('Scene background could not be applied');

            this.pendingReferenceIds.delete(referenceId);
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
                this.animatedImageUniformFrameDuration =
                    animatedDecoder.frameDuration;
                this.animatedImageRepetitionCount =
                    animatedDecoder.repetitionCount;
                animatedDecoder = null;
            }
            this.needsUpdate = this.animatedImage;
            this.referenceId = referenceId;
            this._setStatus('ready', '');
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
            if (objectUrl) this._revokeObjectUrl(objectUrl);
            mountedAnimatedImage?.remove?.();
            animatedDecoder?.decoder?.close?.();
            this._disposeVideo(video);
            texture?.dispose?.();
            if (referenceId) this._releaseReference(referenceId);
            if (!this._configurationStillCurrent(generation, assetSourceKey)) {
                return false;
            }
            this._setStatus(
                'error',
                `Skybox media failed to load; the fallback color remains active. ${errorMessage(error)}`
            );
            return false;
        }
    }

    updateFrame(deltaTime = 0) {
        if (!this.animatedImage || !this.texture) return;
        const elapsed = Number.isFinite(deltaTime) ? Math.max(0, deltaTime) : 0;
        if (this.animatedImageDecoder) {
            if (this.animatedImageDecodePending) return;
            const sharedElapsed = this._sharedAnimatedImageElapsed(elapsed);
            if (Number.isFinite(sharedElapsed) && this.animatedImageFrameCount > 0) {
                const resolved = resolveAnimatedSkyboxFrame(
                    this.animatedImageFrameCount,
                    this.animatedImageFrameDurations,
                    this.animatedImageUniformFrameDuration
                        || this.animatedImageFrameDuration,
                    sharedElapsed,
                    this.animatedImageRepetitionCount
                );
                this.animatedImageElapsed = resolved.elapsed;
                this.animatedImageCompletedRepetitions =
                    resolved.completedRepetitions;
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
                this.animatedImageCompletedRepetitions =
                    this.animatedImageRepetitionCount;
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
        return this.playback.getEditorState();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.loadGeneration++;
        this._cancelPendingVideoLoads();
        // Reset synchronously before any late texture callback can settle.
        this._sceneApi()?.resetBackground?.(this.ownerToken);
        this._disposeCurrent();
        for (const url of [...this.pendingObjectUrls]) this._revokeObjectUrl(url);
        for (const referenceId of [...this.pendingReferenceIds]) {
            this._releaseReference(referenceId);
        }
        this.playback.destroy();
    }
}

export function createSpaceSkyboxComponentDefinition() {
    const invoke = (command, label) => ({
        displayName: label,
        execute(runtime, args, _context, source) {
            return runtime.requestCommand(command, args, source);
        }
    });
    return {
        type: 'space-skybox',
        version: 1,
        displayName: 'Space Skybox',
        description: 'Sets the sky or background picture around this space.',
        keywords: ['sky', 'background', 'stars', 'panorama', 'clouds'],
        essentials: ['asset', 'fallbackColor', 'affectLighting'],
        category: 'Environment',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: {
            asset: null,
            fallbackColor: DEFAULT_SCENE_BACKGROUND_COLOR,
            affectLighting: true,
            autoplay: true,
            syncPlayback: true,
            syncVisualTime: true,
            loop: true,
            muted: true,
            volume: 1,
            playbackRate: 1
        },
        propertySchema: {
            asset: {
                type: 'asset',
                assetKind: 'skybox-media',
                label: 'Equirectangular image or video',
                description: 'GIF/APNG and video animate; .hdr/.exr panoramas render with full dynamic range. PDFs and six-face cubemaps are not supported.'
            },
            fallbackColor: {
                type: 'color',
                label: 'Fallback color',
                description: 'Shown while the image loads or when it is unavailable.'
            },
            affectLighting: {
                type: 'boolean',
                label: 'Light the scene',
                description: 'Still equirectangular images (including HDR/EXR) also provide reflections and ambient light to PBR materials. Animated GIF/APNG and video backgrounds skip environment lighting.'
            },
            autoplay: {
                type: 'boolean',
                label: 'Autoplay video',
                description: 'Animated images always animate; this setting applies to video skyboxes.'
            },
            syncPlayback: {
                type: 'boolean',
                label: 'Synchronize video',
                description: 'Aligns skybox video transport and position for visitors; playback permission remains local.'
            },
            syncVisualTime: {
                type: 'boolean',
                label: 'Synchronize animation',
                description: 'Aligns explicitly decoded GIF/APNG frames to the space authority phase.'
            },
            loop: { type: 'boolean', label: 'Loop video' },
            muted: {
                type: 'boolean',
                label: 'Mute video',
                description: 'Muted video is more likely to autoplay under browser media policy.'
            },
            volume: { type: 'number', label: 'Video volume', min: 0, max: 1, step: 0.05 },
            playbackRate: {
                type: 'number', label: 'Video speed', min: 0.1, max: 4, step: 0.1
            }
        },
        validate(component) {
            const asset = component?.properties?.asset;
            return !asset || classifySpaceSkyboxAsset(asset)
                ? []
                : [{
                    path: 'properties.asset',
                    message: 'Skybox media must be an image, HDR/EXR panorama, animated GIF/APNG, or video'
                }];
        },
        actions: {
            play: invoke('play', 'Play skybox video'),
            pause: invoke('pause', 'Pause skybox video'),
            stop: invoke('stop', 'Stop skybox video'),
            toggle: invoke('toggle', 'Toggle skybox video'),
            seek: invoke('seek', 'Seek skybox video'),
            replay: invoke('replay', 'Replay skybox video'),
            setPlaybackRate: invoke('set-rate', 'Set skybox video rate'),
            setLoop: invoke('set-loop', 'Set skybox video loop')
        },
        replication: createSharedPlaybackReplication({
            commands: [
                'play', 'pause', 'stop', 'toggle', 'seek', 'replay',
                'set-rate', 'set-loop'
            ],
            snapshotHz: 2,
            validateState: validateSharedMediaPlaybackState
        }),
        runtimeControls: [{
            type: 'time-progress',
            stateKey: 'playback',
            action: 'seek',
            label: 'Playback',
            visibleWhen(properties = {}) {
                return classifySpaceSkyboxAsset(properties.asset) === 'video';
            }
        }],
        createRuntime: (context) => new SpaceSkyboxComponentRuntime(context)
    };
}
