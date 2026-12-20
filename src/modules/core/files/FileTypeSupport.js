// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Only call on newly imported or cloned folder metadata. Expanded children
// use their own saved flags and must never depend on the viewer's settings.
export function disableImportedChildBobbing(children) {
    for (const child of children) {
        if (!child || typeof child !== 'object') continue;
        if (child.bob === undefined) child.bob = false;
        if (Array.isArray(child.children)) disableImportedChildBobbing(child.children);
    }
}

const GENERIC_MIME_TYPES = new Set([
    '',
    'application/binary',
    'application/octet-stream',
    'binary/octet-stream'
]);

export const MODEL_UP_AXES = Object.freeze(['auto', 'y-up', 'z-up']);
const MODEL_UP_AXIS_SET = new Set(MODEL_UP_AXES);
export const GAUSSIAN_SPLAT_EXTENSIONS = Object.freeze([
    'spz', 'splat', 'ksplat', 'sog', 'rad'
]);
const GAUSSIAN_SPLAT_EXTENSION_SET = new Set(GAUSSIAN_SPLAT_EXTENSIONS);
const GAUSSIAN_SPLAT_MIME_TYPES = new Set([
    'model/vnd.spz',
    'model/spz',
    'application/vnd.spz',
    'application/x-spz',
    'model/vnd.gaussian-splat',
    'model/splat',
    'application/x-splat',
    'model/vnd.ksplat',
    'application/x-ksplat',
    'model/vnd.sog',
    'application/x-sog',
    'model/vnd.rad',
    'application/x-rad'
]);
const MODEL_EXTENSIONS = new Set([
    'glb', 'gltf', 'vrm', 'obj', 'fbx', 'stl', 'ply',
    ...GAUSSIAN_SPLAT_EXTENSIONS
]);
const MODEL_MIME_TYPES = new Set([
    'model/gltf-binary',
    'model/gltf+json',
    'model/vrm',
    'application/vrm',
    'application/x-vrm',
    'model/obj',
    'model/fbx',
    'model/stl',
    'model/ply',
    ...GAUSSIAN_SPLAT_MIME_TYPES
]);
// glTF is Y-up by specification and Three's FBX loader expects the file's
// authored transforms. These axisless mesh formats are commonly Z-up in the
// CAD/content pipeline used with Grid, so Auto applies the historical -90°
// correction only to them. The Properties override handles exceptions.
const AUTO_Z_UP_MODEL_EXTENSIONS = new Set(['obj', 'stl', 'ply']);
const AUTO_Z_UP_MODEL_MIME_TYPES = new Set(['model/obj', 'model/stl', 'model/ply']);
const AUTO_Y_UP_MODEL_MIME_TYPES = new Set([
    'model/gltf-binary',
    'model/gltf+json',
    'model/fbx',
    ...GAUSSIAN_SPLAT_MIME_TYPES
]);

const GIF_LOOP_APPLICATION_IDS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0']);
const GIF_INFINITE_LOOP_EXTENSION = Uint8Array.from([
    0x21, 0xff, 0x0b,
    ...new TextEncoder().encode('NETSCAPE2.0'),
    0x03, 0x01, 0x00, 0x00, 0x00
]);

const MIME_TYPES_BY_EXTENSION = Object.freeze({
    // Documents
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    txt: 'text/plain',
    md: 'text/markdown',
    rtf: 'application/rtf',

    // Browser-native images
    apng: 'image/apng',
    avif: 'image/avif',
    avifs: 'image/avif-sequence',
    bmp: 'image/bmp',
    cur: 'image/x-icon',
    dib: 'image/bmp',
    gif: 'image/gif',
    ico: 'image/x-icon',
    jfif: 'image/jpeg',
    jpe: 'image/jpeg',
    jpeg: 'image/jpeg',
    jpg: 'image/jpeg',
    pjp: 'image/jpeg',
    pjpeg: 'image/jpeg',
    png: 'image/png',
    svg: 'image/svg+xml',
    webp: 'image/webp',

    // Video
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    avi: 'video/x-msvideo',

    // Audio
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    flac: 'audio/flac',

    // Code
    js: 'text/javascript',
    ts: 'text/typescript',
    py: 'text/x-python',
    rs: 'text/x-rust',
    go: 'text/x-go',
    java: 'text/x-java',
    c: 'text/x-c',
    cpp: 'text/x-c++',
    h: 'text/x-c',
    css: 'text/css',
    html: 'text/html',
    json: 'application/json',
    'grid-save': 'application/vnd.grid.world-save+json',
    xml: 'application/xml',
    yaml: 'text/yaml',
    yml: 'text/yaml',

    // 3D
    glb: 'model/gltf-binary',
    gltf: 'model/gltf+json',
    vrm: 'model/gltf-binary',
    obj: 'model/obj',
    fbx: 'model/fbx',
    stl: 'model/stl',
    ply: 'model/ply',
    spz: 'model/vnd.spz',
    splat: 'model/vnd.gaussian-splat',
    ksplat: 'model/vnd.ksplat',
    sog: 'model/vnd.sog',
    rad: 'model/vnd.rad',

    // Archives
    zip: 'application/zip',
    tar: 'application/x-tar',
    gz: 'application/gzip',
    rar: 'application/vnd.rar',

    // Other
    csv: 'text/csv',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
});

function extensionOf(filename = '') {
    const clean = String(filename).split(/[?#]/)[0];
    const dot = clean.lastIndexOf('.');
    return dot >= 0 ? clean.slice(dot + 1).toLowerCase() : '';
}

function cleanMimeType(mimeType = '') {
    return String(mimeType ?? '').split(';', 1)[0].trim().toLowerCase();
}

export function getMimeType(filename) {
    return MIME_TYPES_BY_EXTENSION[extensionOf(filename)] || 'application/octet-stream';
}

// Browsers and operating systems sometimes report a useful file as generic
// binary data. In that case, recover the type from the extension so restored
// manifests and directory children use the same rendering path as fresh drops.
export function resolveMimeType(mimeType, filename) {
    const declared = cleanMimeType(mimeType);
    return GENERIC_MIME_TYPES.has(declared) ? getMimeType(filename) : declared;
}

export function isGifType(mimeType, filename) {
    return resolveMimeType(mimeType, filename) === 'image/gif' || extensionOf(filename) === 'gif';
}

export function isLoopableAnimationType(mimeType, filename) {
    return resolveMimeType(mimeType, filename).startsWith('video/') || isGifType(mimeType, filename);
}

// GIF playback speed is stored as a multiplier. Keep the accepted range
// bounded so synchronized or hand-edited metadata cannot create a runaway
// decoder loop, while still allowing useful slow-motion and fast playback.
export function normalizeAnimationSpeed(value) {
    const speed = Number(value);
    if (!Number.isFinite(speed)) return 1;
    return Math.min(8, Math.max(0.1, speed));
}

export function is3DModelType(mimeType, filename) {
    const extension = extensionOf(filename);
    // VRMA is a glTF-based animation asset rather than a renderable model. A
    // producer may still label it model/gltf-binary, so its extension must win
    // over that otherwise-supported MIME type.
    if (extension === 'vrma') return false;
    const resolved = resolveMimeType(mimeType, filename);
    return MODEL_EXTENSIONS.has(extension) || MODEL_MIME_TYPES.has(resolved);
}

/**
 * Metadata-only Gaussian-splat classification. Gaussian PLY uses the same
 * extension as ordinary mesh/point PLY, so the model loader additionally
 * sniffs that bounded header before selecting a renderer.
 */
export function isGaussianSplatType(mimeType, filename) {
    return GAUSSIAN_SPLAT_EXTENSION_SET.has(extensionOf(filename))
        || GAUSSIAN_SPLAT_MIME_TYPES.has(resolveMimeType(mimeType, filename));
}

/**
 * A 3D authoring project file, as opposed to an interchange format Grid can
 * open.
 *
 * These are the native save formats of modelling applications: serialized
 * internal state whose layout tracks the application's own data structures and
 * changes between releases. There is no loader for them and adding one would
 * mean reimplementing a large part of the application.
 *
 * A project file is still an ordinary file and belongs in a space like any
 * other, so nothing is said when one is added. The guidance appears only where
 * someone tries to use one AS a model — dropping it on a model asset slot, or
 * reaching the parser — because there the alternative is "unsupported format"
 * and a user left to guess.
 */
const SOURCE_MODEL_FORMATS = Object.freeze({
    blend: { app: 'Blender', export: 'File → Export → glTF 2.0 (.glb/.gltf)' },
    blend1: { app: 'Blender', export: 'File → Export → glTF 2.0 (.glb/.gltf)' },
    blend2: { app: 'Blender', export: 'File → Export → glTF 2.0 (.glb/.gltf)' },
    ma: { app: 'Maya', export: 'File → Export All → glTF, or FBX' },
    mb: { app: 'Maya', export: 'File → Export All → glTF, or FBX' },
    max: { app: '3ds Max', export: 'File → Export → glTF (.glb/.gltf)' },
    c4d: { app: 'Cinema 4D', export: 'File → Export → glTF 2.0' },
    skp: { app: 'SketchUp', export: 'File → Export → 3D Model → glTF' },
    spp: { app: 'Substance Painter', export: 'File → Export Mesh, or bake textures and export the mesh from its source app' },
    zpr: { app: 'ZBrush', export: 'Export the tool as FBX or OBJ' }
});

export function isSourceModelType(mimeType, filename) {
    return Object.hasOwn(SOURCE_MODEL_FORMATS, extensionOf(filename));
}

/**
 * What this project file is and how to get something Grid can open out of it.
 * Returns null for anything that is not a known authoring format.
 */
export function describeSourceModelType(mimeType, filename) {
    const extension = extensionOf(filename);
    const format = SOURCE_MODEL_FORMATS[extension];
    if (!format) return null;
    return {
        extension,
        app: format.app,
        exportPath: format.export,
        // GLB keeps geometry, materials and textures in one file, and Grid
        // stores one content-addressed blob per asset — a .gltf with separate
        // .bin and texture files would arrive without its sidecars.
        message: `${filename || `.${extension}`} is a ${format.app} project file, not a 3D model Grid can open. `
            + `In ${format.app}: ${format.export}. Prefer .glb, which keeps geometry, `
            + 'materials and textures in one file.'
    };
}

// New imports opt into model-local normalization. Missing modelUpAxis is
// intentionally distinct from Auto: it identifies legacy entities whose
// saved world rotation may already contain the manual -90° correction.
export function getDefaultModelUpAxis(mimeType, filename) {
    return is3DModelType(mimeType, filename) ? 'auto' : null;
}

export function normalizeModelUpAxis(value) {
    return MODEL_UP_AXIS_SET.has(value) ? value : 'auto';
}

export function resolveModelUpAxis(mimeType, filename, value = 'auto') {
    if (!is3DModelType(mimeType, filename)) return null;
    const requested = normalizeModelUpAxis(value);
    if (requested !== 'auto') return requested;
    const resolvedMimeType = resolveMimeType(mimeType, filename);
    if (AUTO_Z_UP_MODEL_MIME_TYPES.has(resolvedMimeType)) return 'z-up';
    if (AUTO_Y_UP_MODEL_MIME_TYPES.has(resolvedMimeType)) return 'y-up';
    return AUTO_Z_UP_MODEL_EXTENSIONS.has(extensionOf(filename)) ? 'z-up' : 'y-up';
}

function anglesEquivalent(a, b, epsilon = 1e-5) {
    const delta = Math.atan2(Math.sin((a || 0) - (b || 0)), Math.cos((a || 0) - (b || 0)));
    return Math.abs(delta) <= epsilon;
}

// Folder/inventory metadata does not carry a world transform. When moving a
// legacy model into one of those containers, preserve the common manual axis
// correction as explicit metadata instead of losing it on the next spawn.
export function getPortableModelUpAxis(mimeType, filename, modelUpAxis, rotation = null) {
    if (!is3DModelType(mimeType, filename)) return null;
    if (modelUpAxis !== undefined && modelUpAxis !== null) {
        return normalizeModelUpAxis(modelUpAxis);
    }
    if (rotation
        && anglesEquivalent(rotation.y, 0)
        && anglesEquivalent(rotation.z, 0)) {
        if (anglesEquivalent(rotation.x, -Math.PI / 2)) return 'z-up';
        if (anglesEquivalent(rotation.x, 0)) return 'y-up';
    }
    return 'auto';
}

// Return the hidden asset-space transform, never the entity/world transform.
// Undefined/null means legacy data and deliberately receives no correction.
export function getModelOrientationCorrection(mimeType, filename, modelUpAxis) {
    if (modelUpAxis === undefined || modelUpAxis === null) return null;
    const resolved = resolveModelUpAxis(mimeType, filename, modelUpAxis);
    if (!resolved) return null;
    return {
        x: resolved === 'z-up' ? -Math.PI / 2 : 0,
        y: 0,
        z: 0
    };
}

// Keep this usable from core.files and core.ui so hot-reload-surviving file
// entities can receive the current policy even when their prototype is stale.
export function applyModelOrientationToEntity(entity) {
    if (!entity?.modelGroup) return null;
    const correction = getModelOrientationCorrection(
        entity.data?.mimeType,
        entity.data?.name,
        entity.data?.modelUpAxis
    );
    entity.modelGroup.rotation.set(
        correction?.x || 0,
        correction?.y || 0,
        correction?.z || 0
    );
    entity.nameTag?.refreshBounds?.(entity.mesh);
    return correction;
}

function isPngSignature(bytes) {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    return signature.every((byte, index) => bytes[index] === byte);
}

function fourCC(bytes, offset) {
    return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function skipGifSubBlocks(bytes, offset) {
    while (offset < bytes.length) {
        const size = bytes[offset++];
        if (size === 0) return offset;
        if (offset + size > bytes.length) return null;
        offset += size;
    }
    return null;
}

// Locate the GIF block stream and any recognized animation-loop extensions.
// Parsing block boundaries avoids accidentally matching NETSCAPE2.0 inside
// compressed image bytes.
function inspectGifLoopExtensions(bytes, {
    collectFrameDurations = false,
    maximumFrameDurations = 4096
} = {}) {
    if (bytes.length < 13 || fourCC(bytes, 0) !== 'GIF8') return null;

    const packed = bytes[10];
    const globalColorTableSize = (packed & 0x80)
        ? 3 * (2 ** ((packed & 0x07) + 1))
        : 0;
    const dataOffset = 13 + globalColorTableSize;
    if (dataOffset > bytes.length) return null;

    const loopExtensions = [];
    const frameDurations = collectFrameDurations ? [] : null;
    let frameDurationsComplete = true;
    let pendingFrameDuration = null;
    let offset = dataOffset;
    let blockCount = 0;
    while (offset < bytes.length) {
        // A valid 4096-frame timing table plus metadata stays far below this.
        // Refuse a malicious stream of tiny blocks rather than monopolizing
        // the renderer while inspecting a preview.
        if (++blockCount > 65536) return null;
        const marker = bytes[offset];
        if (marker === 0x3b) break; // trailer

        if (marker === 0x21) { // extension
            if (offset + 2 >= bytes.length) return null;
            const label = bytes[offset + 1];
            const firstBlockOffset = offset + 2;
            const firstBlockSize = bytes[firstBlockOffset];
            if (collectFrameDurations && label === 0xf9 && firstBlockSize === 4
                && firstBlockOffset + 5 < bytes.length) {
                const delayCentiseconds = bytes[firstBlockOffset + 2]
                    | (bytes[firstBlockOffset + 3] << 8);
                pendingFrameDuration = Math.max(
                    delayCentiseconds > 0 ? delayCentiseconds / 100 : 0.1,
                    0.02
                );
            }
            if (label === 0xff && firstBlockSize === 11
                && firstBlockOffset + 12 <= bytes.length) {
                const idOffset = firstBlockOffset + 1;
                const id = String.fromCharCode(...bytes.subarray(idOffset, idOffset + 11));
                const loopBlockOffset = idOffset + 11;
                if (GIF_LOOP_APPLICATION_IDS.has(id)
                    && loopBlockOffset + 4 < bytes.length
                    && bytes[loopBlockOffset] >= 3
                    && bytes[loopBlockOffset + 1] === 1) {
                    loopExtensions.push({
                        idOffset,
                        countOffset: loopBlockOffset + 2
                    });
                }
            }

            offset = skipGifSubBlocks(bytes, firstBlockOffset);
            if (offset === null) return null;
            // A Graphic Control Extension applies to the next rendered block.
            // Plain Text is rendered too, so it consumes a pending delay just
            // like an image descriptor would.
            if (label === 0x01) pendingFrameDuration = null;
            continue;
        }

        if (marker === 0x2c) { // image descriptor
            if (collectFrameDurations) {
                if (frameDurations.length < maximumFrameDurations) {
                    frameDurations.push(pendingFrameDuration ?? 0.1);
                } else {
                    frameDurationsComplete = false;
                }
                pendingFrameDuration = null;
            }
            if (offset + 10 > bytes.length) return null;
            const imagePacked = bytes[offset + 9];
            const localColorTableSize = (imagePacked & 0x80)
                ? 3 * (2 ** ((imagePacked & 0x07) + 1))
                : 0;
            const imageDataOffset = offset + 10 + localColorTableSize;
            if (imageDataOffset >= bytes.length) return null;
            offset = skipGifSubBlocks(bytes, imageDataOffset + 1); // skip LZW minimum code size
            if (offset === null) return null;
            continue;
        }

        return null;
    }

    return {
        dataOffset,
        loopExtensions,
        frameDurations,
        frameDurationsComplete
    };
}

/**
 * Read GIF frame delays from the lightweight block stream without decoding
 * thousands of pixel frames up front. null means malformed input or a timing
 * table larger than the caller's bound; callers can retain a uniform-cadence
 * synchronized fallback in that case.
 */
export function readGifFrameDurations(rawBytes, maximumFrames = 4096) {
    const bytes = rawBytes instanceof Uint8Array
        ? rawBytes
        : ArrayBuffer.isView(rawBytes)
            ? new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
            : rawBytes instanceof ArrayBuffer
                ? new Uint8Array(rawBytes)
                : null;
    const maximum = Number.isSafeInteger(maximumFrames) && maximumFrames > 0
        ? maximumFrames
        : 4096;
    if (!bytes) return null;
    const inspected = inspectGifLoopExtensions(bytes, {
        collectFrameDurations: true,
        maximumFrameDurations: maximum
    });
    if (!inspected?.frameDurationsComplete || !inspected.frameDurations?.length) return null;
    return inspected.frameDurations;
}

/**
 * Read APNG fcTL delays without decoding pixel frames. PNG integers are
 * network-order; a zero delay denominator means 100 per the APNG format.
 */
export function readAnimatedPngFrameDurations(rawBytes, maximumFrames = 4096) {
    const bytes = rawBytes instanceof Uint8Array
        ? rawBytes
        : ArrayBuffer.isView(rawBytes)
            ? new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
            : rawBytes instanceof ArrayBuffer
                ? new Uint8Array(rawBytes)
                : null;
    const maximum = Number.isSafeInteger(maximumFrames) && maximumFrames > 0
        ? maximumFrames
        : 4096;
    if (!bytes || bytes.length < 20 || !isPngSignature(bytes)) return null;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const durations = [];
    let expectedFrames = null;
    let offset = 8;
    let chunkCount = 0;
    while (offset + 12 <= bytes.length) {
        if (++chunkCount > 65536) return null;
        const length = view.getUint32(offset);
        const type = fourCC(bytes, offset + 4);
        const dataOffset = offset + 8;
        const next = dataOffset + length + 4;
        if (!Number.isSafeInteger(next) || next <= offset || next > bytes.length) return null;
        if (type === 'acTL') {
            if (length < 8) return null;
            expectedFrames = view.getUint32(dataOffset);
            if (!expectedFrames || expectedFrames > maximum) return null;
        } else if (type === 'fcTL') {
            if (length < 26 || durations.length >= maximum) return null;
            const numerator = view.getUint16(dataOffset + 20);
            const denominator = view.getUint16(dataOffset + 22) || 100;
            durations.push(Math.max(numerator / denominator, 0.02));
        } else if (type === 'IEND') {
            break;
        }
        offset = next;
    }
    if (!expectedFrames || durations.length !== expectedFrames) return null;
    return durations;
}

export function readAnimatedImageFrameDurations(rawBytes, maximumFrames = 4096) {
    return readGifFrameDurations(rawBytes, maximumFrames)
        || readAnimatedPngFrameDurations(rawBytes, maximumFrames);
}

// Browsers do not expose a loop property for HTMLImageElement. Rewrite only
// the GIF application extension so the browser decoder either repeats forever
// or ignores the source file's loop instruction and plays it once.
export async function configureGifLoop(blob, shouldLoop) {
    if (!blob) return blob;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const inspected = inspectGifLoopExtensions(bytes);
    if (!inspected) return blob;

    if (shouldLoop) {
        if (inspected.loopExtensions.length) {
            for (const extension of inspected.loopExtensions) {
                bytes[extension.countOffset] = 0;
                bytes[extension.countOffset + 1] = 0;
            }
            return new Blob([bytes], { type: blob.type || 'image/gif' });
        }

        // Application extensions were added in GIF89a. Upgrade an otherwise
        // valid GIF87a header before inserting the loop block.
        if (bytes[4] === 0x37) bytes[4] = 0x39;
        return new Blob([
            bytes.subarray(0, inspected.dataOffset),
            GIF_INFINITE_LOOP_EXTENSION,
            bytes.subarray(inspected.dataOffset)
        ], { type: blob.type || 'image/gif' });
    }

    if (!inspected.loopExtensions.length) return blob;
    for (const extension of inspected.loopExtensions) {
        // Keep block sizes and offsets intact, but make the application id
        // unknown so native GIF decoders perform their default single pass.
        bytes[extension.idOffset] = 0x58; // X
    }
    return new Blob([bytes], { type: blob.type || 'image/gif' });
}

async function isAnimatedPng(blob) {
    if (blob.size < 20) return false;
    const signature = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
    if (!isPngSignature(signature)) return false;

    let offset = 8;
    // A chunk count cap prevents a malformed file from causing an unbounded
    // series of small Blob reads. Real PNGs reach IDAT in far fewer chunks.
    for (let chunks = 0; chunks < 4096 && offset + 12 <= blob.size; chunks++) {
        const header = new Uint8Array(await blob.slice(offset, offset + 8).arrayBuffer());
        if (header.length < 8) return false;
        const length = new DataView(header.buffer, header.byteOffset, 4).getUint32(0);
        const type = fourCC(header, 4);
        if (type === 'acTL') return true;
        if (type === 'IDAT' || type === 'IEND') return false;

        const next = offset + 12 + length;
        if (!Number.isSafeInteger(next) || next <= offset || next > blob.size) return false;
        offset = next;
    }
    return false;
}

async function isAnimatedWebP(blob) {
    if (blob.size < 21) return false;
    const bytes = new Uint8Array(await blob.slice(0, 21).arrayBuffer());
    return fourCC(bytes, 0) === 'RIFF' &&
        fourCC(bytes, 8) === 'WEBP' &&
        fourCC(bytes, 12) === 'VP8X' &&
        (bytes[20] & 0x02) !== 0;
}

async function isAnimatedAvif(blob) {
    if (blob.size < 16) return false;
    const bytes = new Uint8Array(await blob.slice(0, Math.min(blob.size, 256)).arrayBuffer());
    if (fourCC(bytes, 4) !== 'ftyp') return false;

    const boxSize = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
    const end = Math.min(bytes.length, boxSize || bytes.length);
    // Major brand starts at byte 8; compatible brands start at byte 16.
    if (end >= 12 && fourCC(bytes, 8) === 'avis') return true;
    for (let offset = 16; offset + 4 <= end; offset += 4) {
        if (fourCC(bytes, offset) === 'avis') return true;
    }
    return false;
}

// HTMLImageElement advances animated formats on its own, but Three.js only
// uploads the first decoded frame. These formats therefore need their texture
// marked dirty while visible. GIF is treated as potentially animated because
// determining its frame count would require scanning all compressed frames.
export async function imageNeedsFrameUpdates(blob, { mimeType, name } = {}) {
    if (!blob) return false;

    const declared = cleanMimeType(mimeType);
    const fromManifest = resolveMimeType(declared, name);
    const fromBlob = cleanMimeType(blob.type);
    const resolved = GENERIC_MIME_TYPES.has(fromManifest) && !GENERIC_MIME_TYPES.has(fromBlob)
        ? fromBlob
        : fromManifest;
    const extension = extensionOf(name);

    if (isGifType(resolved, name)) return true;
    if (resolved === 'image/apng' || extension === 'apng') return true;
    if (resolved === 'image/avif-sequence' || extension === 'avifs') return true;
    if (resolved === 'image/webp' || extension === 'webp') return isAnimatedWebP(blob);
    if (resolved === 'image/png' || extension === 'png') return isAnimatedPng(blob);
    if (resolved === 'image/avif' || extension === 'avif') return isAnimatedAvif(blob);
    return false;
}
