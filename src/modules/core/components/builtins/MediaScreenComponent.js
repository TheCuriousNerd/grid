// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { privacy, webOrigin } from '../../users/Privacy.js';
import { pdfSource } from '../../files/pdfSource.js';
import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';
import { applyMediaElementVolume } from '../../../../core/mediaVolume.js';
import {
    captureBaseVisualMaterials,
    setBaseVisualReplacement
} from './baseVisualReplacement.js';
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
const VIDEO_EXTENSIONS = new Set([
    'm4v', 'mov', 'mp4', 'ogv', 'webm'
]);
export const MEDIA_SCREEN_MAX_TEXTURE_DIMENSION = 2048;

function resolveAnimatedImageFrame(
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
    const completed = Number.isFinite(repetitions)
        && requested >= cycleDuration * (repetitions + 1);
    if (completed) {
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

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

function extension(name) {
    return String(name || '').toLowerCase().match(/\.([a-z0-9]+)(?:[?#].*)?$/)?.[1] || '';
}

export function classifyMediaScreenAsset(asset = {}) {
    const candidate = asset && typeof asset === 'object' ? asset : {};
    const mime = String(candidate.mimeType || '').toLowerCase();
    const ext = extension(candidate.name);
    if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
    if (mime.startsWith('video/') || VIDEO_EXTENSIONS.has(ext)) return 'video';
    if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';
    return null;
}

export function fitMediaScreenTextureSize(
    sourceWidth,
    sourceHeight,
    maxDimension = MEDIA_SCREEN_MAX_TEXTURE_DIMENSION
) {
    const width = Math.max(1, Math.round(finiteNumber(sourceWidth, 1, 1)));
    const height = Math.max(1, Math.round(finiteNumber(sourceHeight, 1, 1)));
    const limit = Math.max(1, Math.round(finiteNumber(
        maxDimension, MEDIA_SCREEN_MAX_TEXTURE_DIMENSION, 1
    )));
    const scale = Math.min(1, limit / Math.max(width, height));
    return {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale))
    };
}

export function normalizeMediaScreenWebUrl(rawUrl) {
    if (typeof document === 'undefined') return null;
    const input = String(rawUrl || '').trim();
    // Do not resolve blank or relative input against Grid's own base URL: a
    // blank Web source would otherwise iframe the app recursively.
    if (!/^https?:\/\//i.test(input)) return null;
    try {
        const url = new URL(input);
        return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
    } catch {
        return null;
    }
}

// A DOM surface can sit behind a punched WebGL canvas only when its outer
// frame is guaranteed to paint every pixel opaquely. Otherwise transparent
// DOM pixels would reveal the page background instead of the 3D scene. Keep
// those authored translucent surfaces on the historical overlay path.
export function mediaScreenWebCompositingMode(properties = {}) {
    const opacity = finiteNumber(properties.opacity, 1, 0, 1);
    const background = splitSerializedColor(properties.backgroundColor, '#05070a');
    return opacity >= 1 && background.alpha >= 1 ? 'opaque-punch' : 'overlay';
}

function waitForMediaMetadata(element, timeoutMs = 8000) {
    if (element.readyState >= 1) return Promise.resolve();
    return new Promise((resolve, reject) => {
        let timer = null;
        const cleanup = () => {
            clearTimeout(timer);
            element.removeEventListener('loadedmetadata', onReady);
            element.removeEventListener('error', onError);
        };
        const onReady = () => { cleanup(); resolve(); };
        const onError = () => {
            cleanup();
            reject(new Error('The selected video could not be decoded'));
        };
        element.addEventListener('loadedmetadata', onReady, { once: true });
        element.addEventListener('error', onError, { once: true });
        timer = setTimeout(() => {
            cleanup();
            reject(new Error('Timed out while reading video metadata'));
        }, timeoutMs);
    });
}

export class MediaScreenComponentRuntime {
    constructor(context) {
        this.context = context;
        this.registerReplicationBeforeStart = true;
        this.object = context.object;
        this.root = null;
        this.backing = null;
        this.contentPlane = null;
        this.contentMaterial = null;
        this.texture = null;
        this.animatedImage = false;
        this.animatedImageSource = null;
        this.animatedImageCanvasContext = null;
        this.mountedAnimatedImage = null;
        this.animatedImageElapsed = 0;
        this.animatedImageDecoder = null;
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
        this.video = null;
        this.sourceUrl = null;
        this.referenceId = null;
        this.pdfTask = null;
        this.pdfDocument = null;
        this.pdfRenderTask = null;
        this.pdfPage = null;
        this.webAnchor = null;
        this.webSurface = null;
        this.webFrame = null;
        this.webConsent = null;
        this.webUrl = null;
        this.iframe = null;
        this.contentMessage = '';
        this.hiddenMaterials = [];
        this.needsUpdate = false;
        // Replication registers before the asset finishes loading, so a GIF
        // cannot opt into legacy needsUpdate scheduling after its decoder is
        // ready. Keep one stable task registered but asleep until animated
        // image bytes are installed; this avoids polling every other source.
        this.animationSchedule = {
            id: 'media-screen-animation',
            phase: 'render-adjacent',
            method: 'updateFrame',
            continuous: true,
            updateRateHz: 60,
            sleeping: true,
            sleepReason: 'non-animated-media',
            cost: { cpuMs: 0.05, gpu: 0.05 }
        };
        this.schedule = [this.animationSchedule];
        this.generation = 0;
        this.destroyed = false;
        this.playback = new SharedMediaPlaybackController(context, {
            enabled: () => {
                const properties = this.context.getComponent?.()?.properties || {};
                return properties.syncPlayback !== false
                    && properties.sourceMode === 'asset'
                    && classifyMediaScreenAsset(properties.asset) === 'video';
            },
            getAssetId: () => this.context.getComponent?.()?.properties?.asset?.hash || '',
            getRate: () => finiteNumber(
                this.context.getComponent?.()?.properties?.playbackRate, 1, 0.1, 4),
            getLoop: () => this.context.getComponent?.()?.properties?.loop === true,
            shouldAutoplay: () => this.context.getComponent?.()?.properties?.autoplay === true,
            peekElement: () => this.video,
            ensureElement: async () => this.video,
            applySettings: (element) => this._applyLocalPlaybackSettings(element),
            onPlaybackBlocked: () => {
                this.contentMessage = 'Synchronized video is waiting for local playback permission';
                this.context.setStatus?.('ready', this.contentMessage);
            },
            onPlaybackError: (error) => {
                if (!this.destroyed) {
                    this.context.setStatus?.(
                        'error',
                        `Video unavailable locally: ${error?.message || String(error)}`
                    );
                }
            }
        });
    }

    async start() {
        if (!this.object?.mesh) throw new Error('This object has no visual root for a media screen');
        if (typeof document === 'undefined') throw new Error('Media screens require a renderer');
        this._createFrame();
        try {
            await this._loadContent(++this.generation);
        } catch (error) {
            if (!this.destroyed) {
                this.context.setStatus?.(
                    'error',
                    `Media unavailable locally: ${error?.message || String(error)}`
                );
            }
            return false;
        }
        return true;
    }

    usesSharedPlayback() {
        return this.playback.usesSharedPlayback();
    }

    onReplicationRegistered(options) {
        return this._onReplicationRegistered(options);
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

    applyReplicatedState(state, context) {
        const playbackApplied = this.playback.applyReplicatedState(state, context);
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

    usesSharedVisualTime() {
        const properties = this.context.getComponent?.()?.properties || {};
        return properties.syncVisualTime !== false
            && properties.sourceMode === 'asset'
            && !!properties.asset
            && classifyMediaScreenAsset(properties.asset) === 'image'
            && usesSharedPlayback(this.context, true);
    }

    async _onReplicationRegistered(options = {}) {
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

    validateReplicatedCommand(name, args) {
        return this.playback.validateReplicatedCommand(name, args);
    }

    executeReplicatedCommand(name, args, source) {
        return this.playback.executeReplicatedCommand(name, args, source);
    }

    requestCommand(name, args = {}, source = null) {
        return this.playback.requestCommand(name, args, source);
    }

    _createFrame() {
        const component = this.context.getComponent();
        const properties = component.properties || {};
        const width = finiteNumber(properties.width, 1.6, 0.05, 1000);
        const height = finiteNumber(properties.height, 0.9, 0.05, 1000);
        const opacity = finiteNumber(properties.opacity, 1, 0, 1);
        const background = splitSerializedColor(properties.backgroundColor, '#05070a');
        const backingOpacity = opacity * background.alpha;
        const root = new THREE.Group();
        root.name = `grid-media-screen:${component.id}`;
        root.userData.componentId = component.id;
        root.userData.materialSurfaceIgnore = true;

        const backing = new THREE.Mesh(
            new THREE.PlaneGeometry(width, height),
            new THREE.MeshBasicMaterial({
                color: background.rgb,
                side: properties.doubleSided === true ? THREE.DoubleSide : THREE.FrontSide,
                transparent: backingOpacity < 1,
                opacity: backingOpacity,
                depthTest: true,
                depthWrite: backingOpacity >= 1
            })
        );
        backing.visible = properties.showBezel !== false
            && properties.enableTransparency !== true;
        backing.userData.entityId = this.object.id;
        backing.userData.componentId = component.id;
        root.add(backing);

        this.hiddenMaterials = captureBaseVisualMaterials(this.object.mesh);
        this.object.mesh.add(root);
        this.root = root;
        this.backing = backing;
        this._applyTransform(component);
        this.object.nameTag?.refreshBounds?.(this.object.mesh);
    }

    async _loadContent(generation) {
        const component = this.context.getComponent();
        const properties = component.properties || {};
        if (properties.sourceMode === 'url') {
            const url = normalizeMediaScreenWebUrl(properties.url);
            if (!url) {
                this.context.setStatus('ready', 'Enter an http:// or https:// web address');
                return;
            }
            this._createWebSurface(url, generation);
            this.context.setStatus('ready', 'Choose Load website on the screen to contact this origin');
            return;
        }

        const asset = properties.asset;
        if (!asset) {
            this.context.setStatus('ready', 'Choose an image, video, or PDF asset');
            return;
        }
        const kind = classifyMediaScreenAsset(asset);
        if (!kind) throw new Error('Media Screen supports image, video, and PDF assets');
        const { blob, referenceId } = await this.context.resolveAsset(asset, 'asset');
        if (!this._isCurrent(generation)) {
            this.context.releaseAsset(referenceId);
            return;
        }
        this.referenceId = referenceId;
        this.sourceUrl = URL.createObjectURL(blob);
        this.contentMessage = '';
        if (kind === 'image') {
            const animated = await imageNeedsFrameUpdates(blob, {
                mimeType: asset.mimeType,
                name: asset.name
            }).catch(() => false);
            if (!this._isCurrent(generation)) return;
            await this._loadImage(this.sourceUrl, generation, {
                animated,
                blob,
                mimeType: asset.mimeType
            });
        }
        else if (kind === 'video') await this._loadVideo(this.sourceUrl, generation);
        else await this._loadPdf(blob, generation);
        if (this._isCurrent(generation)) this.context.setStatus('ready', this.contentMessage);
    }

    _isCurrent(generation) {
        return !this.destroyed && generation === this.generation && !!this.root;
    }

    _webSurfaceShouldBeInteractive(properties = this.context.getComponent()?.properties || {}) {
        if (this.context.isHostActive?.() === false) return false;
        // The local activation gate remains usable regardless of the authored
        // website-interaction toggle. Once the iframe exists, that toggle owns
        // whether the embedded page can accept input.
        return this.iframe ? properties.interactive !== false : true;
    }

    async _loadImage(url, generation, {
        animated = false,
        blob = null,
        mimeType = ''
    } = {}) {
        const sourceTexture = await new THREE.TextureLoader().loadAsync(url);
        if (!this._isCurrent(generation)) {
            sourceTexture.dispose();
            return;
        }
        const image = sourceTexture.image || {};
        const sourceWidth = finiteNumber(image.naturalWidth || image.width, 1, 1);
        const sourceHeight = finiteNumber(image.naturalHeight || image.height, 1, 1);
        const fitted = fitMediaScreenTextureSize(sourceWidth, sourceHeight);
        let texture = sourceTexture;
        let canvasContext = null;
        // Animated HTML image sources can expose frame-sized decode surfaces
        // to WebGL. Updating a Texture created directly from that <img> then
        // makes ANGLE reject later uploads when a frame's surface differs from
        // the initially allocated texture, leaving the media screen blank.
        // Keep animated uploads on a fixed-size canvas even when the source is
        // already within the texture cap; updateFrame() copies each decoded
        // frame into these stable dimensions before marking it dirty.
        const needsCanvas = animated
            || fitted.width !== Math.round(sourceWidth)
            || fitted.height !== Math.round(sourceHeight);
        if (needsCanvas) {
            const canvas = document.createElement('canvas');
            canvas.width = fitted.width;
            canvas.height = fitted.height;
            const context = canvas.getContext?.('2d');
            if (context) {
                context.imageSmoothingEnabled = true;
                context.imageSmoothingQuality = 'high';
                context.drawImage(image, 0, 0, fitted.width, fitted.height);
                texture = new THREE.CanvasTexture(canvas);
                sourceTexture.dispose();
                if (animated) canvasContext = context;
            } else if (animated) {
                sourceTexture.dispose();
                throw new Error('The animated image could not be prepared for display');
            }
        }
        const usesFrameDecoder = animated && canvasContext
            ? await this._prepareAnimatedImageDecoder(
                blob,
                mimeType,
                canvasContext,
                generation
            )
            : false;
        if (!this._isCurrent(generation)) {
            texture.dispose();
            return;
        }
        texture.colorSpace = THREE.SRGBColorSpace;
        this._installTexture(texture, sourceWidth, sourceHeight);
        if (animated) {
            // Keep every decoded frame inside the bounded canvas texture.
            // ImageDecoder advances it explicitly when available; older
            // runtimes retain a mounted HTML image as the frame source.
            this.animatedImage = true;
            this.animatedImageSource = usesFrameDecoder ? null : image;
            this.animatedImageCanvasContext = canvasContext;
            this.mountedAnimatedImage = usesFrameDecoder
                ? null
                : this._mountAnimatedImageSource(image);
            this.animatedImageElapsed = 0;
            this.needsUpdate = true;
            this._setAnimationScheduling(true);
        }
    }

    _setAnimationScheduling(active) {
        const enabled = active === true;
        this.animationSchedule.sleeping = !enabled;
        this.animationSchedule.sleepReason = enabled ? null : 'non-animated-media';
        if (enabled) this.context.wake?.('animated-image-ready');
        else this.context.sleep?.('non-animated-media');
    }

    async _prepareAnimatedImageDecoder(blob, mimeType, canvasContext, generation) {
        const Decoder = globalThis.ImageDecoder;
        if (!Decoder || !blob?.arrayBuffer || !canvasContext) return false;
        const declaredType = String(mimeType || '').split(';', 1)[0].trim().toLowerCase();
        const blobType = String(blob.type || '').split(';', 1)[0].trim().toLowerCase();
        // Asset manifests often retain the precise image MIME while a
        // transferred Blob is reconstructed as application/octet-stream.
        const type = declaredType.startsWith('image/') ? declaredType : blobType;
        if (!type.startsWith('image/')) return false;

        let decoder = null;
        let frame = null;
        try {
            const data = await blob.arrayBuffer();
            if (!this._isCurrent(generation)) return false;
            const frameDurations = readAnimatedImageFrameDurations(data);
            decoder = new Decoder({ data, type });
            await decoder.tracks.ready;
            if (!this._isCurrent(generation)) return false;
            const track = decoder.tracks.selectedTrack;
            if (!track || track.frameCount <= 1) return false;
            const result = await decoder.decode({ frameIndex: 0 });
            frame = result.image;
            if (!this._isCurrent(generation)) return false;
            const canvas = canvasContext.canvas;
            canvasContext.drawImage(frame, 0, 0, canvas.width, canvas.height);
            this.animatedImageDecoder = decoder;
            this.animatedImageFrameCount = track.frameCount;
            this.animatedImageFrameIndex = 0;
            this.animatedImageFrameDuration = Math.max(
                Number(frame.duration) / 1_000_000 || 0.1,
                0.02
            );
            this.animatedImageFrameDurations = frameDurations?.length === track.frameCount
                ? frameDurations
                : null;
            this.animatedImageUniformFrameDuration = this.animatedImageFrameDuration;
            this.animatedImageRepetitionCount = Number.isFinite(track.repetitionCount)
                ? Math.max(0, track.repetitionCount)
                : Infinity;
            this.animatedImageCompletedRepetitions = 0;
            decoder = null;
            return true;
        } catch {
            // Older runtimes and formats unsupported by ImageDecoder keep the
            // mounted browser-image fallback below.
            return false;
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
                'data-grid-animated-media-screen',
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

    async _loadVideo(url, generation) {
        const properties = this.context.getComponent().properties || {};
        const video = document.createElement('video');
        video.src = url;
        video.preload = 'metadata';
        video.playsInline = true;
        video.crossOrigin = 'anonymous';
        this.video = video;
        this.playback.bindElement(video);
        this._applyPlaybackSettings();
        this.playback.retryPending();
        if (this.playback.desiredStatus === 'playing'
            && this.context.replication?.isAuthority?.() === true) {
            void this.playback.retryLocalPlayback();
        }
        video.load();
        await waitForMediaMetadata(video);
        if (!this._isCurrent(generation)) return;
        const texture = new THREE.VideoTexture(video);
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        this._installTexture(texture, Math.max(1, video.videoWidth), Math.max(1, video.videoHeight));
        if (properties.autoplay === true && !this.usesSharedPlayback()) {
            try {
                await this.playback.play();
            } catch {
                if (this._isCurrent(generation)) {
                    this.contentMessage = 'Autoplay is waiting for a user gesture';
                }
            }
        }
    }

    async _loadPdf(blob, generation) {
        let timeoutId = null;
        const timeout = new Promise((_, reject) => {
            timeoutId = setTimeout(() => {
                reject(new Error('PDF rendering did not start within 12 seconds'));
            }, 12000);
        });
        try {
            await Promise.race([this._loadPdfDocument(blob, generation), timeout]);
        } finally {
            clearTimeout(timeoutId);
        }
    }

    async _loadPdfDocument(blob, generation) {
        // Keep PDF.js off the initial renderer bundle, and use its legacy
        // build for compatibility with older hosted browsers.
        const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
        if (!this._isCurrent(generation)) return;
        if (window.location.protocol === 'file:') {
            if (!globalThis.pdfjsWorker?.WorkerMessageHandler) {
                globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
            }
        } else if (!pdfjs.GlobalWorkerOptions.workerSrc) {
            pdfjs.GlobalWorkerOptions.workerSrc =
                (await import('pdfjs-dist/legacy/build/pdf.worker.mjs?url')).default;
        }
        if (!this._isCurrent(generation)) return;
        const assetBase = import.meta.env.DEV
            ? '/node_modules/pdfjs-dist/'
            : new URL('pdfjs/', document.baseURI).href;
        const input = await pdfSource(blob);
        if (!this._isCurrent(generation)) return;
        const task = pdfjs.getDocument({
            ...input,
            cMapUrl: `${assetBase}cmaps/`,
            cMapPacked: true,
            standardFontDataUrl: `${assetBase}standard_fonts/`,
            wasmUrl: `${assetBase}wasm/`,
            iccUrl: `${assetBase}iccs/`
        });
        this.pdfTask = task;
        const documentHandle = await task.promise;
        if (!this._isCurrent(generation)) {
            await task.destroy?.();
            return;
        }
        this.pdfDocument = documentHandle;
        const requestedPage = Math.round(finiteNumber(
            this.context.getComponent().properties?.pdfPage, 1, 1, documentHandle.numPages
        ));
        const page = await documentHandle.getPage(requestedPage);
        if (!this._isCurrent(generation)) {
            page.cleanup?.();
            return;
        }
        this.pdfPage = page;
        const unscaled = page.getViewport({ scale: 1 });
        const maxDimension = 2048;
        const scale = Math.min(2, maxDimension / Math.max(unscaled.width, unscaled.height));
        const viewport = page.getViewport({ scale: Math.max(0.25, scale) });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        let renderTask = null;
        try {
            renderTask = page.render({ canvasContext: canvas.getContext('2d'), viewport });
            this.pdfRenderTask = renderTask;
            await renderTask.promise;
        } finally {
            if (!renderTask || this.pdfRenderTask === renderTask) this.pdfRenderTask = null;
            page.cleanup?.();
            if (this.pdfPage === page) this.pdfPage = null;
        }
        if (!this._isCurrent(generation)) return;
        const texture = new THREE.CanvasTexture(canvas);
        texture.colorSpace = THREE.SRGBColorSpace;
        this._installTexture(texture, canvas.width, canvas.height);
    }

    _installTexture(texture, sourceWidth, sourceHeight) {
        this.texture?.dispose?.();
        this.contentPlane?.geometry?.dispose?.();
        this.contentMaterial?.dispose?.();
        this.contentPlane?.removeFromParent?.();
        // Media screens do not need a full mip chain: screen-space filtering
        // remains smooth while GPU upload time and texture memory stay bounded.
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        texture.needsUpdate = true;
        const properties = this.context.getComponent().properties || {};
        const opacity = finiteNumber(properties.opacity, 1, 0, 1);
        const transparent = properties.enableTransparency === true || opacity < 1;
        const material = new THREE.MeshBasicMaterial({
            map: texture,
            color: '#ffffff',
            side: properties.doubleSided === true ? THREE.DoubleSide : THREE.FrontSide,
            transparent,
            opacity,
            depthTest: true,
            depthWrite: !transparent
        });
        const plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
        plane.position.z = 0.002;
        plane.userData.entityId = this.object.id;
        plane.userData.componentId = this.context.getComponent().id;
        this.root.add(plane);
        this.texture = texture;
        this.contentMaterial = material;
        this.contentPlane = plane;
        this._layoutContent(sourceWidth / Math.max(1, sourceHeight));
    }

    _layoutContent(sourceAspect = 1) {
        if (!this.contentPlane) return;
        const properties = this.context.getComponent().properties || {};
        const width = finiteNumber(properties.width, 1.6, 0.05, 1000);
        const height = finiteNumber(properties.height, 0.9, 0.05, 1000);
        const frameAspect = width / height;
        const fit = properties.fit || 'contain';
        this.texture.repeat.set(1, 1);
        this.texture.offset.set(0, 0);
        this.texture.center.set(0.5, 0.5);
        if (fit === 'contain') {
            if (sourceAspect > frameAspect) this.contentPlane.scale.set(width, width / sourceAspect, 1);
            else this.contentPlane.scale.set(height * sourceAspect, height, 1);
        } else {
            this.contentPlane.scale.set(width, height, 1);
            if (fit === 'cover') {
                if (sourceAspect > frameAspect) {
                    this.texture.repeat.x = frameAspect / sourceAspect;
                    this.texture.offset.x = (1 - this.texture.repeat.x) / 2;
                } else {
                    this.texture.repeat.y = sourceAspect / frameAspect;
                    this.texture.offset.y = (1 - this.texture.repeat.y) / 2;
                }
            }
        }
        this.texture.needsUpdate = true;
    }

    _createWebSurface(url, generation) {
        if (!this._isCurrent(generation)) return;
        const properties = this.context.getComponent().properties || {};
        const width = finiteNumber(properties.width, 1.6, 0.05, 1000);
        const height = finiteNumber(properties.height, 0.9, 0.05, 1000);
        const background = splitSerializedColor(properties.backgroundColor, '#05070a');
        const pixelWidth = 960;
        const pixelHeight = Math.max(120, Math.round(pixelWidth * height / width));
        const frame = document.createElement('div');
        frame.className = 'grid-media-screen-web';
        frame.style.cssText =
            `width:${pixelWidth}px;height:${pixelHeight}px;overflow:hidden;` +
            `background:${background.serialized};` +
            `opacity:${finiteNumber(properties.opacity, 1, 0, 1)};` +
            'backface-visibility:hidden;display:flex;align-items:center;justify-content:center;';

        // Serialized world data must never trigger an external/LAN request on
        // sight. Every client receives an explicit local activation gate.
        const consent = document.createElement('div');
        consent.style.cssText =
            'box-sizing:border-box;width:100%;padding:48px;color:#eef2ff;' +
            'background:rgba(5,7,10,.94);font:32px/1.35 system-ui,sans-serif;text-align:center;';
        const heading = document.createElement('div');
        heading.textContent = properties.title || 'Media Screen';
        heading.style.cssText = 'font-weight:700;margin-bottom:18px;';
        const origin = document.createElement('div');
        origin.textContent = new URL(url).origin;
        origin.style.cssText = 'font:24px/1.35 ui-monospace,monospace;color:#a5b4fc;margin-bottom:30px;';
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Load website';
        button.style.cssText =
            'padding:16px 28px;border:1px solid #818cf8;border-radius:10px;' +
            'background:#312e81;color:#fff;font:600 28px system-ui,sans-serif;cursor:pointer;';
        button.addEventListener('click', (event) => {
            event.preventDefault?.();
            event.stopPropagation?.();
            const policy = privacy(this.context.grid);
            if (!policy) {
                if (this._isCurrent(generation)) this._activateWebSurface(url);
                return;
            }
            policy.screens.set(this, webOrigin(url));
            void policy.allowScreen(this, url).then(allowed => {
                if (!this._isCurrent(generation)) return;
                if (allowed) this._activateWebSurface(url);
                else this.context.setStatus('ready', 'Website blocked. Review Privacy & Permissions in Cyberdeck.');
            });
        });
        consent.append(heading, origin, button);
        frame.appendChild(consent);

        const anchor = new THREE.Object3D();
        anchor.name = `grid-media-web-anchor:${this.context.getComponent().id}`;
        anchor.position.z = 0.004;
        anchor.scale.set(width / pixelWidth, height / pixelHeight, width / pixelWidth);
        this.root.add(anchor);
        const ui = this.context.grid.modules.get('core.ui');
        if (!ui?.api?.createWorldSurface) {
            frame.remove();
            throw new Error('The managed CSS3D surface layer is unavailable');
        }
        this.webAnchor = anchor;
        this.webFrame = frame;
        this.webConsent = consent;
        this.webUrl = url;
        privacy(this.context.grid)?.screens.set(this, webOrigin(url));
        // Scene occlusion and depth ordering come from the surface's punch
        // mesh in the shared behind-canvas underlay — no per-frame CPU work
        // is needed here.
        this.webSurface = ui.api.createWorldSurface({
            element: frame,
            anchor,
            interactive: this._webSurfaceShouldBeInteractive(properties),
            doubleSided: properties.doubleSided === true,
            compositingMode: mediaScreenWebCompositingMode(properties)
        });
    }

    updateFrame(deltaTime = 0) {
        if (this.destroyed) return;
        if (this.animatedImage && this.texture) {
            const elapsed = Math.max(0, Number(deltaTime) || 0);
            if (this.animatedImageDecoder) {
                if (this.animatedImageDecodePending) return;
                const sharedElapsed = this._sharedAnimatedImageElapsed(elapsed);
                if (Number.isFinite(sharedElapsed) && this.animatedImageFrameCount > 0) {
                    const resolved = resolveAnimatedImageFrame(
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
                if (this.animatedImageElapsed >= this.animatedImageFrameDuration) {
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
                        const lastFrame = this.animatedImageFrameCount - 1;
                        if (lastFrame !== this.animatedImageFrameIndex) {
                            void this._decodeAnimatedImageFrame(lastFrame);
                        }
                        return;
                    }

                    const absoluteFrame = this.animatedImageFrameIndex + framesToAdvance;
                    const completedRepetitions = Math.floor(
                        absoluteFrame / this.animatedImageFrameCount
                    );
                    this.animatedImageCompletedRepetitions += completedRepetitions;
                    const nextFrame = absoluteFrame % this.animatedImageFrameCount;
                    void this._decodeAnimatedImageFrame(nextFrame);
                }
            } else {
                // ImageDecoder is available in supported Electron builds and
                // lets us select a clock-derived frame. The mounted <img>
                // compatibility path cannot seek browser-owned animation, so
                // it retains its historical local decoder cadence.
                this.animatedImageElapsed += elapsed;
                if (elapsed > 0 && this.animatedImageElapsed < 1 / 30) return;
                this.animatedImageElapsed %= 1 / 30;
                if (this.animatedImageCanvasContext && this.animatedImageSource) {
                    const canvas = this.animatedImageCanvasContext.canvas;
                    try {
                        this.animatedImageCanvasContext.drawImage(
                            this.animatedImageSource, 0, 0, canvas.width, canvas.height
                        );
                    } catch {
                        return; // source disappeared while this runtime was being replaced
                    }
                }
                this.texture.needsUpdate = true;
            }
        }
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
            // Closing or hot-reloading the component can reject an in-flight decode.
        } finally {
            frame?.close?.();
            if (decoder === this.animatedImageDecoder) {
                this.animatedImageDecodePending = false;
            }
        }
    }

    revokeWebsite() {
        if (!this.iframe) return;
        this.iframe.remove();
        this.iframe = null;
        this.webFrame?.appendChild(this.webConsent);
        this.context.setStatus('ready', 'Choose Load website to reconnect');
    }

    _activateWebSurface(url = this.webUrl) {
        if (!this.webFrame || !url || this.iframe || this.destroyed
            || this.context.isHostActive?.() === false) return false;
        const properties = this.context.getComponent()?.properties || {};
        const iframe = document.createElement('iframe');
        iframe.title = properties.title || 'Media Screen';
        iframe.referrerPolicy = 'no-referrer';
        iframe.loading = 'eager';
        iframe.style.cssText = 'display:block;width:100%;height:100%;border:0;background:#fff;';
        iframe.setAttribute('sandbox', properties.allowScripts === true ? 'allow-scripts' : '');
        // Chromium's credentialless iframe keeps ambient cookies/storage out
        // of an embedded origin in addition to the no-same-origin sandbox.
        iframe.setAttribute('credentialless', '');
        this.webConsent?.remove?.();
        this.webFrame.appendChild(iframe);
        this.iframe = iframe;
        this.webSurface?.setInteractive?.(
            this._webSurfaceShouldBeInteractive(properties)
        );
        // Assign last: this is the point where local consent causes network IO.
        iframe.src = url;
        this.context.setStatus('ready', 'Some sites prevent embedding with browser security headers');
        return true;
    }

    _applyTransform(component = this.context.getComponent()) {
        if (!this.root) return;
        const properties = component?.properties || {};
        this.root.position.set(
            finiteNumber(properties.offsetX, 0, -10000, 10000),
            finiteNumber(properties.offsetY, 0, -10000, 10000),
            finiteNumber(properties.offsetZ, 0.51, -10000, 10000)
        );
        this.root.rotation.set(
            THREE.MathUtils.degToRad(finiteNumber(properties.rotationX, 0, -360, 360)),
            THREE.MathUtils.degToRad(finiteNumber(properties.rotationY, 0, -360, 360)),
            THREE.MathUtils.degToRad(finiteNumber(properties.rotationZ, 0, -360, 360))
        );
        const opacity = finiteNumber(properties.opacity, 1, 0, 1);
        const background = splitSerializedColor(properties.backgroundColor, '#05070a');
        const backingOpacity = opacity * background.alpha;
        if (this.backing?.material) {
            // The authored background is the screen bezel. Alpha-aware media
            // must not retain a full backing plane behind transparent pixels.
            this.backing.visible = properties.showBezel !== false
                && properties.enableTransparency !== true;
            this.backing.material.color.set(background.rgb);
            this.backing.material.side = properties.doubleSided === true
                ? THREE.DoubleSide : THREE.FrontSide;
            this.backing.material.opacity = backingOpacity;
            this.backing.material.transparent = backingOpacity < 1;
            this.backing.material.depthWrite = backingOpacity >= 1;
            this.backing.material.needsUpdate = true;
        }
        if (this.contentMaterial) {
            const transparent = properties.enableTransparency === true || opacity < 1;
            this.contentMaterial.opacity = opacity;
            this.contentMaterial.transparent = transparent;
            this.contentMaterial.depthWrite = !transparent;
            this.contentMaterial.side = properties.doubleSided === true
                ? THREE.DoubleSide : THREE.FrontSide;
            this.contentMaterial.needsUpdate = true;
        }
        if (this.webSurface?.element) {
            this.webSurface.element.style.background = background.serialized;
            this.webSurface.element.style.opacity = String(opacity);
        }
        this.webSurface?.setCompositingMode?.(
            mediaScreenWebCompositingMode(properties)
        );
        this.webSurface?.setDoubleSided?.(properties.doubleSided === true);
        this.webSurface?.setInteractive?.(
            this._webSurfaceShouldBeInteractive(properties)
        );
        if (this.iframe) this.iframe.title = properties.title || 'Media Screen';
        const consentHeading = this.webConsent?.firstElementChild;
        if (consentHeading) consentHeading.textContent = properties.title || 'Media Screen';
        setBaseVisualReplacement(this.hiddenMaterials, properties.replaceBaseVisual === true);
    }

    setHostActive(active) {
        const properties = this.context.getComponent()?.properties || {};
        const interactive = active !== false
            && (this.iframe ? properties.interactive !== false : true);
        const changed = this.webSurface?.setInteractive?.(interactive) || false;
        if (this.video) {
            // Media Screens remain visually live in overlays, but audio belongs
            // to the active layer just like dedicated audio components.
            this.video.muted = active === true
                ? properties.muted !== false
                : true;
        }
        return changed;
    }

    _applyPlaybackSettings(
        component = this.context.getComponent?.(),
        { publish = false } = {}
    ) {
        // Rate and loop are logical authority state even when this peer has no
        // bytes/element yet. Re-anchor and publish them before the local media
        // guard so ready followers do not retain stale transport settings.
        this.playback.syncAuthoredSettings({ publish });
        if (!this.video) return;
        this._applyLocalPlaybackSettings(this.video, component);
    }

    _applyLocalPlaybackSettings(
        element = this.video,
        component = this.context.getComponent?.()
    ) {
        if (!element) return;
        const properties = component?.properties || {};
        element.muted = this.context.isHostActive?.() === false
            ? true
            : properties.muted !== false;
        // The space authors this level; the device's own Sound setting scales it.
        applyMediaElementVolume(element, finiteNumber(properties.volume, 1, 0, 1));
    }

    play(args = {}, source = null) {
        return this.requestCommand('play', args, source);
    }

    seek(value, source = null) {
        return this.requestCommand('seek', value, source);
    }

    getEditorState() {
        return this.playback.getEditorState();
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

    replay(args = {}, source = null) {
        return this.requestCommand('replay', args, source);
    }

    setPlaybackRate(args = {}, source = null) {
        return this.requestCommand('set-rate', args, source);
    }

    setLoop(args = {}, source = null) {
        return this.requestCommand('set-loop', args, source);
    }

    reload() {
        if (this.iframe) {
            try { this.iframe.contentWindow?.location?.reload?.(); } catch {
                const src = this.iframe.src;
                this.iframe.src = 'about:blank';
                this.iframe.src = src;
            }
            return true;
        }
        const asset = this.context.getComponent().properties?.asset;
        if (!asset) return false;
        return this._rebuild();
    }

    async _rebuild() {
        await this._reset();
        if (!this.destroyed) await this.start();
        return !this.destroyed;
    }

    async update(nextComponent, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* rebuild below */ }
        const before = previous?.properties || {};
        const next = nextComponent?.properties || {};
        const rebuildKeys = [
            'sourceMode', 'url', 'pdfPage', 'width', 'height', 'fit', 'allowScripts'
        ];
        const assetChanged = before.asset?.hash !== next.asset?.hash;
        const needsRebuild = assetChanged ||
            rebuildKeys.some((key) => before[key] !== next[key]);
        if (needsRebuild) {
            if (assetChanged) {
                this.animatedImageSharedElapsed = 0;
                this.hasReplicatedVisualState = false;
                this.visualReplicationInitialized = false;
                this.animatedImageSharedClockTracker = {};
            }
            if (assetChanged) this.playback.stop();
            await this._rebuild();
            if (assetChanged && (this.usesSharedPlayback() || this.usesSharedVisualTime())
                && this.context.replication?.isAuthority?.() === true) {
                if (next.autoplay === true && this.video) {
                    await this.playback.play();
                }
                await this.context.replication.publishBaseline(
                    this.captureReplicatedState());
            }
            return;
        }
        this._applyTransform(nextComponent);
        const settingsChanged = before.loop !== next.loop
            || before.playbackRate !== next.playbackRate;
        this._applyPlaybackSettings(nextComponent, { publish: settingsChanged });
        if (next.autoplay === true && before.autoplay !== true && this.video?.paused
            && (!this.usesSharedPlayback()
                || this.context.replication?.isAuthority?.() === true)) {
            try {
                await this.playback.play();
                if (this.usesSharedPlayback()) {
                    await this.context.replication.publishBaseline(
                        this.captureReplicatedState());
                }
            } catch { /* a gesture may still be required */ }
        }
    }

    async _reset() {
        privacy(this.context.grid)?.screens.delete(this);
        this.generation++;
        this.webSurface?.destroy?.();
        this.webSurface = null;
        this.needsUpdate = false;
        this._setAnimationScheduling(false);
        this.webFrame = null;
        this.webConsent = null;
        this.webUrl = null;
        this.iframe = null;
        this.webAnchor?.removeFromParent?.();
        this.webAnchor = null;
        this.mountedAnimatedImage?.remove?.();
        this.mountedAnimatedImage = null;
        this.animatedImageDecoder?.close?.();
        this.animatedImageDecoder = null;
        this.animatedImageDecodePending = false;
        this.animatedImageFrameCount = 0;
        this.animatedImageFrameIndex = 0;
        this.animatedImageFrameDuration = 0;
        this.animatedImageFrameDurations = null;
        this.animatedImageUniformFrameDuration = 0;
        this.animatedImageRepetitionCount = Infinity;
        this.animatedImageCompletedRepetitions = 0;
        this.animatedImageSharedClockTracker = {};
        this.animatedImage = false;
        this.animatedImageSource = null;
        this.animatedImageCanvasContext = null;
        this.animatedImageElapsed = 0;
        if (this.video) {
            this.playback.unbindElement(this.video);
            try { this.video.pause(); } catch { /* already stopped */ }
            this.video.removeAttribute('src');
            try { this.video.load(); } catch { /* already detached */ }
            this.video = null;
        }
        this.texture?.dispose?.();
        this.texture = null;
        this.contentPlane?.geometry?.dispose?.();
        this.contentPlane?.removeFromParent?.();
        this.contentPlane = null;
        this.contentMaterial?.dispose?.();
        this.contentMaterial = null;
        try { this.pdfRenderTask?.cancel?.(); } catch { /* render already settled */ }
        this.pdfRenderTask = null;
        try { this.pdfPage?.cleanup?.(); } catch { /* page already cleaned */ }
        this.pdfPage = null;
        if (this.pdfTask) {
            try { await this.pdfTask.destroy?.(); } catch { /* renderer may have completed */ }
        }
        this.pdfTask = null;
        this.pdfDocument = null;
        this.contentMessage = '';
        if (this.sourceUrl) URL.revokeObjectURL(this.sourceUrl);
        this.sourceUrl = null;
        if (this.referenceId) this.context.releaseAsset(this.referenceId);
        this.referenceId = null;
        this.backing?.geometry?.dispose?.();
        this.backing?.material?.dispose?.();
        this.backing = null;
        setBaseVisualReplacement(this.hiddenMaterials, false);
        this.hiddenMaterials.length = 0;
        this.root?.removeFromParent?.();
        this.root = null;
        this.object?.nameTag?.refreshBounds?.(this.object.mesh);
    }

    async destroy() {
        this.destroyed = true;
        await this._reset();
        this.playback.destroy();
    }
}

export function createMediaScreenComponentDefinition() {
    const invoke = (command, label) => ({
        displayName: label,
        execute(runtime, args, _context, source) {
            return runtime.requestCommand(command, args, source);
        }
    });
    return {
        type: 'media-screen',
        version: 1,
        displayName: 'Media Screen',
        description: 'Shows a picture, video, PDF, or web page on this object.',
        keywords: ['video', 'picture', 'image', 'photo', 'tv', 'screen', 'gif', 'web', 'pdf'],
        essentials: ['sourceMode', 'asset', 'url', 'width', 'height', 'fit', 'pdfPage', 'autoplay', 'loop',
            'muted', 'volume'],
        category: 'Media',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: true,
        defaultProperties: {
            sourceMode: 'asset',
            asset: null,
            url: '',
            title: 'Media Screen',
            width: 1.6,
            height: 0.9,
            fit: 'contain',
            backgroundColor: '#05070a',
            opacity: 1,
            showBezel: true,
            enableTransparency: false,
            doubleSided: false,
            replaceBaseVisual: false,
            offsetX: 0,
            offsetY: 0,
            offsetZ: 0.51,
            rotationX: 0,
            rotationY: 0,
            rotationZ: 0,
            pdfPage: 1,
            autoplay: false,
            syncPlayback: true,
            syncVisualTime: true,
            loop: false,
            muted: true,
            volume: 1,
            playbackRate: 1,
            interactive: true,
            allowScripts: false
        },
        propertySchema: {
            sourceMode: {
                type: 'enum', label: 'Source',
                options: [
                    { value: 'asset', label: 'File asset' },
                    { value: 'url', label: 'Web address' }
                ]
            },
            asset: {
                type: 'asset', assetKind: 'media-screen', label: 'Image, animated GIF, video, or PDF',
                visibleWhen: { property: 'sourceMode', equals: 'asset' }
            },
            url: {
                type: 'string', label: 'Web address', placeholder: 'https://example.com',
                visibleWhen: { property: 'sourceMode', equals: 'url' },
                description: 'Sites may refuse embedding through their own browser security policy.'
            },
            title: {
                type: 'string', label: 'Accessible title',
                visibleWhen: { property: 'sourceMode', equals: 'url' }
            },
            width: { type: 'number', label: 'Width', min: 0.05, max: 1000, step: 0.05 },
            height: { type: 'number', label: 'Height', min: 0.05, max: 1000, step: 0.05 },
            fit: {
                type: 'enum', label: 'Content fit',
                options: [
                    { value: 'contain', label: 'Contain' },
                    { value: 'cover', label: 'Cover' },
                    { value: 'stretch', label: 'Stretch' }
                ],
                visibleWhen: { property: 'sourceMode', equals: 'asset' }
            },
            backgroundColor: { type: 'color', label: 'Background color' },
            opacity: { type: 'number', label: 'Opacity', min: 0, max: 1, step: 0.05 },
            showBezel: {
                type: 'boolean', label: 'Show bezel',
                visibleWhen: { property: 'sourceMode', equals: 'asset' },
                description: 'Show the background frame behind and around the media.'
            },
            enableTransparency: {
                type: 'boolean', label: 'Enable transparency',
                visibleWhen: { property: 'sourceMode', equals: 'asset' },
                description: 'Honor image and media alpha. The bezel is hidden so transparent pixels reveal the world.'
            },
            doubleSided: { type: 'boolean', label: 'Double-sided' },
            replaceBaseVisual: {
                type: 'boolean',
                label: 'Replace base visual',
                description: 'Hide the object’s original visual while the media screen is attached.'
            },
            offsetX: { type: 'number', label: 'Local offset X', min: -10000, max: 10000, step: 0.05 },
            offsetY: { type: 'number', label: 'Local offset Y', min: -10000, max: 10000, step: 0.05 },
            offsetZ: { type: 'number', label: 'Local offset Z', min: -10000, max: 10000, step: 0.05 },
            rotationX: { type: 'number', label: 'Local rotation X degrees', min: -360, max: 360, step: 1 },
            rotationY: { type: 'number', label: 'Local rotation Y degrees', min: -360, max: 360, step: 1 },
            rotationZ: { type: 'number', label: 'Local rotation Z degrees', min: -360, max: 360, step: 1 },
            pdfPage: {
                type: 'integer', label: 'PDF page', min: 1, max: 100000,
                visibleWhen: { property: 'sourceMode', equals: 'asset' }
            },
            autoplay: {
                type: 'boolean', label: 'Autoplay video',
                visibleWhen: { property: 'sourceMode', equals: 'asset' }
            },
            syncPlayback: {
                type: 'boolean',
                label: 'Synchronize video',
                visibleWhen: { property: 'sourceMode', equals: 'asset' },
                description: 'Aligns video transport and position for visitors; playback permission remains local.'
            },
            syncVisualTime: {
                type: 'boolean',
                label: 'Synchronize animation',
                visibleWhen: { property: 'sourceMode', equals: 'asset' },
                description: 'Aligns animated image frames to the shared space clock for every visitor.'
            },
            loop: {
                type: 'boolean', label: 'Loop video',
                visibleWhen: { property: 'sourceMode', equals: 'asset' }
            },
            muted: {
                type: 'boolean', label: 'Mute video',
                visibleWhen: { property: 'sourceMode', equals: 'asset' }
            },
            volume: {
                type: 'number', label: 'Video volume', min: 0, max: 1, step: 0.05,
                visibleWhen: { property: 'sourceMode', equals: 'asset' }
            },
            playbackRate: {
                type: 'number', label: 'Video speed', min: 0.1, max: 4, step: 0.1,
                visibleWhen: { property: 'sourceMode', equals: 'asset' }
            },
            interactive: {
                type: 'boolean', label: 'Interactive website',
                visibleWhen: { property: 'sourceMode', equals: 'url' },
                description: 'Turn off temporarily when you need to select or transform the object through the screen.'
            },
            allowScripts: {
                type: 'boolean', label: 'Allow website scripts',
                visibleWhen: { property: 'sourceMode', equals: 'url' },
                description: 'Applies only after this client chooses Load website; same-origin access stays disabled.'
            }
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
            play: invoke('play', 'Play media'),
            pause: invoke('pause', 'Pause media'),
            stop: invoke('stop', 'Stop media'),
            toggle: invoke('toggle', 'Toggle media'),
            seek: invoke('seek', 'Seek media'),
            replay: invoke('replay', 'Replay media'),
            setPlaybackRate: invoke('set-rate', 'Set playback rate'),
            setLoop: invoke('set-loop', 'Set media loop'),
            reload: {
                displayName: 'Reload content',
                execute(runtime) { return runtime.reload(); }
            }
        },
        runtimeControls: [{
            type: 'time-progress',
            stateKey: 'playback',
            action: 'seek',
            label: 'Playback',
            visibleWhen(properties = {}) {
                return properties.sourceMode === 'asset'
                    && classifyMediaScreenAsset(properties.asset) === 'video';
            }
        }],
        createRuntime: (context) => new MediaScreenComponentRuntime(context)
    };
}
