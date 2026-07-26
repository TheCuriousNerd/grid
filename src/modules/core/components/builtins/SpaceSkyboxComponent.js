import * as THREE from 'three';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { EXRLoader } from 'three/examples/jsm/loaders/EXRLoader.js';
import { applyMediaElementVolume } from '../../../../core/mediaVolume.js';
import { DEFAULT_SCENE_BACKGROUND_COLOR } from '../../scene/index.js';
import { imageNeedsFrameUpdates } from '../../files/FileTypeSupport.js';

const IMAGE_EXTENSIONS = new Set([
    'apng', 'avif', 'bmp', 'gif', 'jpeg', 'jpg', 'png', 'svg', 'webp'
]);
const VIDEO_EXTENSIONS = new Set(['m4v', 'mov', 'mp4', 'ogv', 'webm']);
const ANIMATED_IMAGE_EXTENSIONS = new Set(['apng', 'gif']);
const ANIMATED_IMAGE_MIMES = new Set(['image/apng', 'image/gif']);
const HDR_IMAGE_EXTENSIONS = new Set(['exr', 'hdr']);
const HDR_IMAGE_MIMES = new Set(['image/vnd.radiance', 'image/x-exr', 'image/x-hdr']);
const EXR_MIMES = new Set(['image/x-exr']);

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
        this.ownerToken = Symbol('space-skybox-runtime');
        this.loadGeneration = 0;
        this.destroyed = false;
        this.texture = null;
        this.video = null;
        this.sourceUrl = null;
        this.animatedImage = false;
        this.mountedAnimatedImage = null;
        this.animatedImageElapsed = 0;
        this.needsUpdate = false;
        this.referenceId = null;
        this.pendingReferenceIds = new Set();
        this.pendingObjectUrls = new Set();
        this.pendingVideoLoads = new Map();
        this.lastStatus = { state: 'loading', message: '' };
    }

    start() {
        return this._applyConfiguredBackground();
    }

    update(nextComponent, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* rebuild below */ }
        if (!nextComponent || !previous || skyboxAssetSourceKey(previous.properties?.asset)
            !== skyboxAssetSourceKey(nextComponent.properties?.asset)) {
            return this._applyConfiguredBackground();
        }

        const properties = nextComponent.properties || {};
        const fallbackColor = properties.fallbackColor || DEFAULT_SCENE_BACKGROUND_COLOR;
        const preservedStatus = this.lastStatus;
        this._applyCurrentBackground(fallbackColor);
        this._applyVideoSettings();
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

    _applyVideoSettings(video = this.video) {
        if (!video) return;
        const properties = this.context.getComponent()?.properties || {};
        video.loop = properties.loop !== false;
        video.muted = properties.muted !== false;
        video.defaultMuted = video.muted;
        const volume = Number(properties.volume);
        applyMediaElementVolume(video,
            Number.isFinite(volume) ? THREE.MathUtils.clamp(volume, 0, 1) : 1);
        const rate = Number(properties.playbackRate);
        video.defaultPlaybackRate = Number.isFinite(rate)
            ? THREE.MathUtils.clamp(rate, 0.1, 4)
            : 1;
        video.playbackRate = video.defaultPlaybackRate;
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
        const referenceId = this.referenceId;
        this.needsUpdate = false;
        this.animatedImage = false;
        this.animatedImageElapsed = 0;
        this.texture = null;
        this.video = null;
        this.sourceUrl = null;
        this.mountedAnimatedImage = null;
        mountedAnimatedImage?.remove?.();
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
                }
            }
            if (!this._configurationStillCurrent(generation, assetSourceKey)) {
                this._disposeVideo(video);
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
                // Chromium may pause an animated image decoder while the
                // TextureLoader-created element is detached. Keep that source
                // invisibly mounted for the lifetime of the skybox texture.
                mountedAnimatedImage = this._mountAnimatedImageSource(texture.image);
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
            this.needsUpdate = this.animatedImage;
            this.referenceId = referenceId;
            this._setStatus('ready', '');
            if (video) this._applyVideoSettings(video);
            const currentProperties = this.context.getComponent()?.properties || properties;
            if (video && currentProperties.autoplay !== false) {
                const reportAutoplayDenied = () => {
                    if (this._configurationStillCurrent(generation, assetSourceKey)) {
                        this._setStatus(
                            'ready',
                            'Video skybox autoplay is waiting for a user gesture'
                        );
                    }
                };
                try {
                    Promise.resolve(video.play()).catch(reportAutoplayDenied);
                } catch {
                    reportAutoplayDenied();
                }
            }
            return true;
        } catch (error) {
            if (objectUrl) this._revokeObjectUrl(objectUrl);
            mountedAnimatedImage?.remove?.();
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
        // HTML image elements advance GIF/APNG frames independently of Three.
        // Mark the texture dirty so the renderer uploads the current frame.
        if (!this.animatedImage || !this.texture) return;
        if (Number.isFinite(deltaTime) && deltaTime > 0) {
            this.animatedImageElapsed += deltaTime;
            if (this.animatedImageElapsed < 1 / 30) return;
            this.animatedImageElapsed %= 1 / 30;
        }
        this.texture.needsUpdate = true;
    }

    async play() {
        if (!this.video) return false;
        this._applyVideoSettings();
        await this.video.play();
        return true;
    }

    pause() {
        if (!this.video) return false;
        this.video.pause();
        return true;
    }

    stop() {
        if (!this.video) return false;
        this.video.pause();
        try { this.video.currentTime = 0; } catch { /* metadata may no longer be ready */ }
        return true;
    }

    async toggle() {
        if (!this.video) return false;
        return !this.video.paused && !this.video.ended ? this.pause() : await this.play();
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
    }
}

export function createSpaceSkyboxComponentDefinition() {
    const invoke = (method, label) => ({
        displayName: label,
        execute(runtime) { return runtime[method](); }
    });
    return {
        type: 'space-skybox',
        version: 1,
        displayName: 'Space Skybox',
        description: 'Uses equirectangular image, HDR/EXR panorama, or video media as this space’s background, with a color fallback.',
        category: 'Environment',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: {
            asset: null,
            fallbackColor: DEFAULT_SCENE_BACKGROUND_COLOR,
            affectLighting: true,
            autoplay: true,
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
            toggle: invoke('toggle', 'Toggle skybox video')
        },
        createRuntime: (context) => new SpaceSkyboxComponentRuntime(context)
    };
}
