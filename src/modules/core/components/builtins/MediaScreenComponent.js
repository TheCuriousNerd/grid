import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';
import {
    captureBaseVisualMaterials,
    setBaseVisualReplacement
} from './baseVisualReplacement.js';
import { imageNeedsFrameUpdates } from '../../files/FileTypeSupport.js';
import { mediaPlaybackState, seekMediaElement } from './mediaPlayback.js';

const IMAGE_EXTENSIONS = new Set([
    'apng', 'avif', 'bmp', 'gif', 'jpeg', 'jpg', 'png', 'svg', 'webp'
]);
const VIDEO_EXTENSIONS = new Set([
    'm4v', 'mov', 'mp4', 'ogv', 'webm'
]);
export const MEDIA_SCREEN_MAX_TEXTURE_DIMENSION = 2048;
const WEB_OCCLUSION_INTERVAL_SECONDS = 0.1;
const WEB_OCCLUSION_EPSILON = 0.001;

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
    const mime = String(asset.mimeType || '').toLowerCase();
    const ext = extension(asset.name);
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
        // Attachment/billboard transforms settle in later runtime phases; the
        // CSS visibility ray must consume their final world matrix.
        this.updatePriority = 120;
        this.occlusionElapsed = WEB_OCCLUSION_INTERVAL_SECONDS;
        this.raycaster = new THREE.Raycaster();
        this.cameraWorldPosition = new THREE.Vector3();
        this.screenWorldPosition = new THREE.Vector3();
        this.screenDirection = new THREE.Vector3();
        this.generation = 0;
        this.destroyed = false;
    }

    async start() {
        if (!this.object?.mesh) throw new Error('This object has no visual root for a media screen');
        if (typeof document === 'undefined') throw new Error('Media screens require a renderer');
        this._createFrame();
        await this._loadContent(++this.generation);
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
            await this._loadImage(this.sourceUrl, generation, { animated });
        }
        else if (kind === 'video') await this._loadVideo(this.sourceUrl, generation);
        else await this._loadPdf(blob, generation);
        if (this._isCurrent(generation)) this.context.setStatus('ready', this.contentMessage);
    }

    _isCurrent(generation) {
        return !this.destroyed && generation === this.generation && !!this.root;
    }

    async _loadImage(url, generation, { animated = false } = {}) {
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
        if (fitted.width !== Math.round(sourceWidth) || fitted.height !== Math.round(sourceHeight)) {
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
            }
        }
        texture.colorSpace = THREE.SRGBColorSpace;
        this._installTexture(texture, sourceWidth, sourceHeight);
        if (animated) {
            // HTMLImageElement advances GIF/APNG frames independently of
            // Three. Keep Chromium's decoder alive and re-upload the current
            // frame from updateFrame(); oversized images redraw into their
            // bounded canvas texture before each upload.
            this.animatedImage = true;
            this.animatedImageSource = image;
            this.animatedImageCanvasContext = canvasContext;
            this.mountedAnimatedImage = this._mountAnimatedImageSource(image);
            this.animatedImageElapsed = 0;
            this.needsUpdate = true;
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
        this._applyPlaybackSettings();
        video.load();
        await waitForMediaMetadata(video);
        if (!this._isCurrent(generation)) return;
        const texture = new THREE.VideoTexture(video);
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        this._installTexture(texture, Math.max(1, video.videoWidth), Math.max(1, video.videoHeight));
        if (properties.autoplay === true) {
            try {
                await video.play();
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
        // build for the Chromium version bundled with Electron 28.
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
        const data = await blob.arrayBuffer();
        if (!this._isCurrent(generation)) return;
        const task = pdfjs.getDocument({
            data,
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
        const material = new THREE.MeshBasicMaterial({
            map: texture,
            color: '#ffffff',
            side: properties.doubleSided === true ? THREE.DoubleSide : THREE.FrontSide,
            transparent: finiteNumber(properties.opacity, 1, 0, 1) < 1,
            opacity: finiteNumber(properties.opacity, 1, 0, 1),
            depthTest: true,
            depthWrite: finiteNumber(properties.opacity, 1, 0, 1) >= 1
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
            if (this._isCurrent(generation)) this._activateWebSurface(url);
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
        this.webSurface = ui.api.createWorldSurface({
            element: frame,
            anchor,
            interactive: true,
            doubleSided: properties.doubleSided === true
        });
        this.needsUpdate = true;
        this.occlusionElapsed = WEB_OCCLUSION_INTERVAL_SECONDS;
        this._syncWebOcclusion();
    }

    updateFrame(deltaTime = 0) {
        if (this.destroyed) return;
        if (this.animatedImage && this.texture) {
            const elapsed = Math.max(0, Number(deltaTime) || 0);
            this.animatedImageElapsed += elapsed;
            if (elapsed <= 0 || this.animatedImageElapsed >= 1 / 30) {
                this.animatedImageElapsed %= 1 / 30;
                if (this.animatedImageCanvasContext && this.animatedImageSource) {
                    const canvas = this.animatedImageCanvasContext.canvas;
                    this.animatedImageCanvasContext.drawImage(
                        this.animatedImageSource, 0, 0, canvas.width, canvas.height
                    );
                }
                this.texture.needsUpdate = true;
            }
        }
        if (!this.webSurface || !this.webFrame) return;
        this.occlusionElapsed += Math.max(0, Number(deltaTime) || 0);
        if (this.occlusionElapsed < WEB_OCCLUSION_INTERVAL_SECONDS) return;
        this.occlusionElapsed = 0;
        this._syncWebOcclusion();
    }

    _syncWebOcclusion() {
        const sceneModule = this.context.grid.modules.get('core.scene');
        const camera = sceneModule?.camera;
        const sceneRoot = sceneModule?.scene;
        if (!this.webAnchor || !this.webFrame || !camera || !sceneRoot) {
            if (this.webFrame?.style) this.webFrame.style.visibility = '';
            return false;
        }

        this.webAnchor.getWorldPosition(this.screenWorldPosition);
        camera.getWorldPosition?.(this.cameraWorldPosition);
        if (!camera.getWorldPosition) this.cameraWorldPosition.copy(camera.position);
        this.screenDirection.subVectors(this.screenWorldPosition, this.cameraWorldPosition);
        const distance = this.screenDirection.length();
        if (!Number.isFinite(distance) || distance <= WEB_OCCLUSION_EPSILON) {
            this.webFrame.style.visibility = '';
            return false;
        }

        this.raycaster.set(this.cameraWorldPosition, this.screenDirection.multiplyScalar(1 / distance));
        this.raycaster.near = camera.near || 0;
        this.raycaster.far = Math.max(0, distance - WEB_OCCLUSION_EPSILON);
        // Sprite.raycast reads raycaster.camera.matrixWorld. Raycaster.set()
        // does not populate camera (setFromCamera does), so name tags and
        // other sprites otherwise crash webpage screens during occlusion.
        this.raycaster.camera = camera;
        if (camera.layers) this.raycaster.layers.mask = camera.layers.mask;

        const entities = this.context.grid.modules.get('core.entities');
        const roots = (entities?.api?.getAll?.() || [])
            .map((entity) => entity?.mesh)
            .filter(Boolean);
        const candidates = roots.length ? roots : sceneRoot.children;
        const occluded = this.raycaster.intersectObjects(candidates, true)
            .some((hit) => this._isOccludingObject(hit.object));
        this.webFrame.style.visibility = occluded ? 'hidden' : '';
        return occluded;
    }

    _isOccludingObject(object) {
        let current = object;
        while (current) {
            if (current === this.root) return false;
            if (current.visible === false) return false;
            current = current.parent;
        }
        const materials = Array.isArray(object?.material) ? object.material : [object?.material];
        return materials.some((material) => material
            && material.visible !== false
            && material.depthTest !== false
            && material.depthWrite !== false
            && material.colorWrite !== false
            && (!material.transparent || Number(material.opacity) > 0.01));
    }

    _activateWebSurface(url = this.webUrl) {
        if (!this.webFrame || !url || this.iframe || this.destroyed) return false;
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
        this.webConsent = null;
        this.webFrame.appendChild(iframe);
        this.iframe = iframe;
        this.webSurface?.setInteractive?.(properties.interactive !== false);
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
            this.backing.material.color.set(background.rgb);
            this.backing.material.side = properties.doubleSided === true
                ? THREE.DoubleSide : THREE.FrontSide;
            this.backing.material.opacity = backingOpacity;
            this.backing.material.transparent = backingOpacity < 1;
            this.backing.material.depthWrite = backingOpacity >= 1;
            this.backing.material.needsUpdate = true;
        }
        if (this.contentMaterial) {
            this.contentMaterial.opacity = opacity;
            this.contentMaterial.transparent = opacity < 1;
            this.contentMaterial.depthWrite = opacity >= 1;
            this.contentMaterial.side = properties.doubleSided === true
                ? THREE.DoubleSide : THREE.FrontSide;
            this.contentMaterial.needsUpdate = true;
        }
        if (this.webSurface?.element) {
            this.webSurface.element.style.background = background.serialized;
            this.webSurface.element.style.opacity = String(opacity);
        }
        this.webSurface?.setDoubleSided?.(properties.doubleSided === true);
        // The local activation gate must stay clickable. Once loaded, the
        // authored interactive toggle controls whether the website takes input.
        this.webSurface?.setInteractive?.(this.iframe ? properties.interactive !== false : true);
        if (this.iframe) this.iframe.title = properties.title || 'Media Screen';
        const consentHeading = this.webConsent?.firstElementChild;
        if (consentHeading) consentHeading.textContent = properties.title || 'Media Screen';
        setBaseVisualReplacement(this.hiddenMaterials, properties.replaceBaseVisual === true);
        this.root.updateMatrixWorld?.(true);
        if (this.webSurface) {
            this.occlusionElapsed = WEB_OCCLUSION_INTERVAL_SECONDS;
            this._syncWebOcclusion();
        }
    }

    _applyPlaybackSettings(component = this.context.getComponent()) {
        if (!this.video) return;
        const properties = component?.properties || {};
        this.video.loop = properties.loop === true;
        this.video.muted = properties.muted !== false;
        this.video.volume = finiteNumber(properties.volume, 1, 0, 1);
        const rate = finiteNumber(properties.playbackRate, 1, 0.1, 4);
        this.video.defaultPlaybackRate = rate;
        this.video.playbackRate = rate;
    }

    async play() {
        if (!this.video) return false;
        this._applyPlaybackSettings();
        await this.video.play();
        return true;
    }

    seek(value) {
        return seekMediaElement(this.video, value);
    }

    getEditorState() {
        return { playback: mediaPlaybackState(this.video) };
    }

    pause() {
        if (!this.video) return false;
        this.video.pause();
        return true;
    }

    stop() {
        if (!this.video) return false;
        this.video.pause();
        try { this.video.currentTime = 0; } catch { /* metadata can still be settling */ }
        return true;
    }

    async toggle() {
        if (!this.video) return false;
        return !this.video.paused && !this.video.ended ? this.pause() : await this.play();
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
        const needsRebuild = before.asset?.hash !== next.asset?.hash ||
            rebuildKeys.some((key) => before[key] !== next[key]);
        if (needsRebuild) {
            await this._rebuild();
            return;
        }
        this._applyTransform(nextComponent);
        this._applyPlaybackSettings(nextComponent);
        if (next.autoplay === true && this.video?.paused) {
            try { await this.video.play(); } catch { /* a gesture may still be required */ }
        }
    }

    async _reset() {
        this.generation++;
        this.webSurface?.destroy?.();
        this.webSurface = null;
        this.needsUpdate = false;
        this.webFrame = null;
        this.webConsent = null;
        this.webUrl = null;
        this.iframe = null;
        this.webAnchor?.removeFromParent?.();
        this.webAnchor = null;
        this.mountedAnimatedImage?.remove?.();
        this.mountedAnimatedImage = null;
        this.animatedImage = false;
        this.animatedImageSource = null;
        this.animatedImageCanvasContext = null;
        this.animatedImageElapsed = 0;
        if (this.video) {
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
    }
}

export function createMediaScreenComponentDefinition() {
    const invoke = (method, label) => ({
        displayName: label,
        execute(runtime, args) { return runtime[method](args); }
    });
    return {
        type: 'media-screen',
        version: 1,
        displayName: 'Media Screen',
        description: 'Places an image, animated GIF, video, PDF page, or managed web surface on an object.',
        category: 'Media',
        targets: ['object'],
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
        actions: {
            play: invoke('play', 'Play media'),
            pause: invoke('pause', 'Pause media'),
            stop: invoke('stop', 'Stop media'),
            toggle: invoke('toggle', 'Toggle media'),
            seek: invoke('seek', 'Seek media'),
            reload: invoke('reload', 'Reload content')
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
