const GENERIC_MIME_TYPES = new Set([
    '',
    'application/binary',
    'application/octet-stream',
    'binary/octet-stream'
]);

export const MODEL_UP_AXES = Object.freeze(['auto', 'y-up', 'z-up']);
const MODEL_UP_AXIS_SET = new Set(MODEL_UP_AXES);
const MODEL_EXTENSIONS = new Set(['glb', 'gltf', 'obj', 'fbx', 'stl', 'ply']);
// glTF is Y-up by specification and Three's FBX loader expects the file's
// authored transforms. These axisless mesh formats are commonly Z-up in the
// CAD/content pipeline used with Grid, so Auto applies the historical -90°
// correction only to them. The Properties override handles exceptions.
const AUTO_Z_UP_MODEL_EXTENSIONS = new Set(['obj', 'stl', 'ply']);
const AUTO_Z_UP_MODEL_MIME_TYPES = new Set(['model/obj', 'model/stl', 'model/ply']);
const AUTO_Y_UP_MODEL_MIME_TYPES = new Set([
    'model/gltf-binary',
    'model/gltf+json',
    'model/fbx'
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
    xml: 'application/xml',
    yaml: 'text/yaml',
    yml: 'text/yaml',

    // 3D
    glb: 'model/gltf-binary',
    gltf: 'model/gltf+json',
    obj: 'model/obj',
    fbx: 'model/fbx',
    stl: 'model/stl',
    ply: 'model/ply',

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

export function is3DModelType(mimeType, filename) {
    const resolved = resolveMimeType(mimeType, filename);
    return resolved.startsWith('model/') || MODEL_EXTENSIONS.has(extensionOf(filename));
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

    if (resolved === 'image/gif' || extension === 'gif') return true;
    if (resolved === 'image/apng' || extension === 'apng') return true;
    if (resolved === 'image/avif-sequence' || extension === 'avifs') return true;
    if (resolved === 'image/webp' || extension === 'webp') return isAnimatedWebP(blob);
    if (resolved === 'image/png' || extension === 'png') return isAnimatedPng(blob);
    if (resolved === 'image/avif' || extension === 'avif') return isAnimatedAvif(blob);
    return false;
}
