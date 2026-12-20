// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { normalizeImageDataUrl } from '../../../core/imageDataUrl.js';

/**
 * Small rendered previews of what a Prefab places.
 *
 * The thumbnail is captured from the live objects the Prefab was made from
 * (or from an instance of it in the world) rather than rebuilt from the
 * stored definition: only a real entity knows what its model, materials and
 * component runtimes actually look like. Capture clones those meshes into a
 * detached scene, so the visible frame is never disturbed and nothing the
 * world owns is mutated or disposed.
 *
 * The encoded image lives in the Prefab record itself, which is why the size
 * budget below is deliberately tight — a library of hundreds of Prefabs is
 * rewritten whole on every change.
 */

export const PREFAB_THUMBNAIL_WIDTH = 128;
export const PREFAB_THUMBNAIL_HEIGHT = 96;
export const PREFAB_THUMBNAIL_MAX_BYTES = 16 * 1024;

// Lossy first, then JPEG: a WebP that Chromium happens to encode with an
// alpha chunk is rejected by the shared validator, and the JPEG rung keeps
// such a capture from being lost entirely.
const THUMBNAIL_MIME_TYPES = ['image/webp', 'image/jpeg'];
const THUMBNAIL_QUALITIES = [0.72, 0.6, 0.48, 0.36];
// Matches the .ginv-preview tile background, so a preview reads as part of
// the card rather than as a pasted-on picture.
const THUMBNAIL_BACKGROUND = '#0f172a';
// A three-quarter view from slightly above: the pose that tells cubes,
// planes and capsules apart at 64 CSS pixels wide.
const THUMBNAIL_VIEW_DIRECTION = Object.freeze({ x: 0.86, y: 0.62, z: 1.15 });
const THUMBNAIL_FOV = 32;
// The GL context is worth keeping across a burst of captures (a batch
// placement, a library backfill) and not worth holding for a session.
const RENDERER_IDLE_DISPOSE_MS = 10_000;
// Attachment trees are already bounded when a Prefab is captured; this is
// only a guard for the preview walk, which runs over live world state.
const MAX_SOURCE_OBJECTS = 256;

let sharedRenderer = null;
let disposeTimer = null;

export function normalizePrefabThumbnail(value) {
    const image = normalizeImageDataUrl(value, {
        maxBytes: PREFAB_THUMBNAIL_MAX_BYTES,
        maxWidth: PREFAB_THUMBNAIL_WIDTH,
        maxHeight: PREFAB_THUMBNAIL_HEIGHT
    });
    if (!image) return null;
    const capturedAt = Number(value?.capturedAt);
    return {
        dataUrl: image.dataUrl,
        mimeType: image.mimeType,
        width: image.width,
        height: image.height,
        capturedAt: Number.isFinite(capturedAt) && capturedAt > 0 ? Math.floor(capturedAt) : 0,
        // A variant borrows its base's picture so its card is not blank on
        // day one. That borrowed image is a placeholder, not this record's
        // own capture, and the first placement of the variant replaces it.
        ...(value?.inherited === true ? { inherited: true } : {})
    };
}

/**
 * Every renderable object a Prefab rooted at `rootEntity` would place: the
 * root plus whatever is attached below it. Attachment children are separate
 * world entities with their own scene-level meshes, so their world transforms
 * are already baked in and the clones need no re-parenting.
 */
export function collectPrefabThumbnailSources(entities) {
    const sources = [];
    for (const entity of Array.isArray(entities) ? entities : [entities]) {
        const mesh = entity?.mesh;
        if (mesh?.isObject3D && mesh.visible !== false) sources.push(mesh);
        if (sources.length >= MAX_SOURCE_OBJECTS) break;
    }
    return sources;
}

// Name tags are sprites parented to the entity mesh, and a preview shows the
// object rather than its label. Hidden children are skipped for the same
// reason the world skips them.
function previewClone(object) {
    if (!object?.isObject3D || object.visible === false) return null;
    let clone = null;
    try {
        // SkeletonUtils, for the same reason cloneModelAsset uses it: a plain
        // Object3D.clone() leaves a skinned mesh bound to the source skeleton,
        // so a rigged model would preview broken or empty. Geometry, materials
        // and textures stay shared with the live object either way — the
        // preview never disposes them.
        clone = cloneSkeleton(object);
    } catch {
        return null;
    }
    const unwanted = [];
    clone.traverse((child) => {
        if (child !== clone && (child.isSprite === true || child.visible === false)) {
            unwanted.push(child);
        }
    });
    for (const child of unwanted) child.removeFromParent?.();
    return clone;
}

// Fit the box's eight corners rather than its bounding sphere: a sphere pads
// every non-round object by its diagonal, which leaves a cone or a plane
// swimming in a tile that is only 64 pixels wide to begin with.
function frameCamera(camera, box) {
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1e-3);
    const forward = new THREE.Vector3(
        THUMBNAIL_VIEW_DIRECTION.x,
        THUMBNAIL_VIEW_DIRECTION.y,
        THUMBNAIL_VIEW_DIRECTION.z
    ).normalize();
    const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), forward);
    if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
    right.normalize();
    const up = new THREE.Vector3().crossVectors(forward, right).normalize();

    const tanVertical = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
    const tanHorizontal = tanVertical * camera.aspect;
    const corner = new THREE.Vector3();
    let distance = radius * 0.5;
    for (let index = 0; index < 8; index++) {
        corner.set(
            index & 1 ? box.max.x : box.min.x,
            index & 2 ? box.max.y : box.min.y,
            index & 4 ? box.max.z : box.min.z
        ).sub(center);
        // A corner is inside the frustum when its offset from the view axis
        // fits the cone at its own depth, so each one sets a minimum distance.
        const depth = corner.dot(forward);
        distance = Math.max(
            distance,
            Math.abs(corner.dot(right)) / tanHorizontal + depth,
            Math.abs(corner.dot(up)) / tanVertical + depth
        );
    }
    distance *= 1.06;

    camera.position.copy(center).addScaledVector(forward, distance);
    camera.near = Math.max(distance - radius * 1.5, distance * 0.01, 1e-3);
    camera.far = distance + radius * 2;
    camera.updateProjectionMatrix();
    camera.lookAt(center);
    camera.updateMatrixWorld(true);
}

function lightRig() {
    const group = new THREE.Group();
    const key = new THREE.DirectionalLight(0xffffff, 2.1);
    key.position.set(2.4, 3.4, 2.8);
    const fill = new THREE.DirectionalLight(0x93b5ff, 0.75);
    fill.position.set(-2.6, 0.9, -1.8);
    group.add(new THREE.HemisphereLight(0xdfe8ff, 0x1b2436, 1.15), key, fill);
    return group;
}

function acquireRenderer(width, height) {
    if (disposeTimer !== null) {
        clearTimeout(disposeTimer);
        disposeTimer = null;
    }
    if (!sharedRenderer) {
        try {
            // preserveDrawingBuffer: the canvas is never composited, so
            // without it the buffer Chromium hands toBlob() may already be
            // cleared. Tone mapping matches core.scene's renderer so a
            // preview is lit like the world it came from.
            sharedRenderer = new THREE.WebGLRenderer({
                antialias: true,
                alpha: false,
                preserveDrawingBuffer: true
            });
            sharedRenderer.setPixelRatio(1);
            sharedRenderer.toneMapping = THREE.ACESFilmicToneMapping;
            sharedRenderer.toneMappingExposure = 1;
            sharedRenderer.setClearColor(THUMBNAIL_BACKGROUND, 1);
        } catch {
            sharedRenderer = null;
            return null;
        }
    }
    try {
        sharedRenderer.setSize(width, height, false);
    } catch {
        return null;
    }
    return sharedRenderer;
}

function scheduleRendererDispose() {
    if (!sharedRenderer || disposeTimer !== null) return;
    disposeTimer = setTimeout(() => {
        disposeTimer = null;
        disposePrefabThumbnailRenderer();
    }, RENDERER_IDLE_DISPOSE_MS);
}

export function disposePrefabThumbnailRenderer() {
    if (disposeTimer !== null) {
        clearTimeout(disposeTimer);
        disposeTimer = null;
    }
    if (!sharedRenderer) return;
    const renderer = sharedRenderer;
    sharedRenderer = null;
    try {
        renderer.forceContextLoss?.();
    } catch { /* the context may already be gone */ }
    try {
        renderer.dispose();
    } catch { /* nothing left to release */ }
}

function copyToImageCanvas(source, width, height) {
    const canvas = globalThis.document?.createElement?.('canvas');
    const context = canvas?.getContext?.('2d', { alpha: false });
    if (!context) return null;
    canvas.width = width;
    canvas.height = height;
    context.fillStyle = THUMBNAIL_BACKGROUND;
    context.fillRect(0, 0, width, height);
    context.drawImage(source, 0, 0, width, height);
    return canvas;
}

function encodeCanvas(canvas, mimeType, quality) {
    if (typeof canvas?.toBlob !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
        try {
            canvas.toBlob((blob) => resolve(blob || null), mimeType, quality);
        } catch {
            resolve(null);
        }
    });
}

async function blobToDataUrl(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return `data:${blob.type};base64,${btoa(binary)}`;
}

async function encodeThumbnail(canvas, { width, height, capturedAt }) {
    for (const mimeType of THUMBNAIL_MIME_TYPES) {
        for (const quality of THUMBNAIL_QUALITIES) {
            const blob = await encodeCanvas(canvas, mimeType, quality);
            if (!blob || blob.type !== mimeType || blob.size > PREFAB_THUMBNAIL_MAX_BYTES) {
                continue;
            }
            const thumbnail = normalizePrefabThumbnail({
                dataUrl: await blobToDataUrl(blob),
                width,
                height,
                capturedAt
            });
            if (thumbnail) return thumbnail;
        }
    }
    return null;
}

/**
 * Render the given world objects into a bounded thumbnail.
 *
 * Best effort by design: a missing WebGL context, an object with no visible
 * geometry yet (a model still loading), or an image that will not compress
 * into the budget all return null, and every caller treats that as "no
 * preview this time" rather than as a failure worth reporting.
 */
export async function capturePrefabThumbnail(sources, {
    width = PREFAB_THUMBNAIL_WIDTH,
    height = PREFAB_THUMBNAIL_HEIGHT,
    capturedAt = Date.now()
} = {}) {
    const clones = (Array.isArray(sources) ? sources : [sources])
        .slice(0, MAX_SOURCE_OBJECTS)
        .map(previewClone)
        .filter(Boolean);
    if (!clones.length) return null;

    const scene = new THREE.Scene();
    for (const clone of clones) scene.add(clone);
    scene.updateMatrixWorld(true);

    const box = new THREE.Box3();
    for (const clone of clones) box.expandByObject(clone);
    if (box.isEmpty() || !Number.isFinite(box.min.x + box.min.y + box.min.z)
        || !Number.isFinite(box.max.x + box.max.y + box.max.z)) {
        return null;
    }

    scene.add(lightRig());
    const camera = new THREE.PerspectiveCamera(THUMBNAIL_FOV, width / height);
    frameCamera(camera, box);

    const renderer = acquireRenderer(width, height);
    if (!renderer) return null;
    try {
        renderer.render(scene, camera);
        // Copy the pixels out synchronously. Encoding is asynchronous, and the
        // GL canvas belongs to a renderer that an idle timer or a module
        // unload may retire while toBlob() is still running.
        const output = copyToImageCanvas(renderer.domElement, width, height);
        if (!output) return null;
        return await encodeThumbnail(output, { width, height, capturedAt });
    } catch (error) {
        console.warn('[Prefabs] Thumbnail capture failed:', error);
        return null;
    } finally {
        // The clones share geometry and materials with the live world, so
        // nothing here may be disposed; dropping the scene is enough.
        scene.clear();
        scheduleRendererDispose();
    }
}
