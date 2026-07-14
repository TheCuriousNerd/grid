const GENERIC_MIME_TYPES = new Set([
    '',
    'application/binary',
    'application/octet-stream',
    'binary/octet-stream'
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

// Grid's world uses Y-up, while the imported model content users commonly
// bring in is authored Z-up. Start new model entities at the correction they
// previously had to enter manually in Properties; other file types stay flat.
export function getDefaultFileRotation(mimeType, filename) {
    const resolved = resolveMimeType(mimeType, filename);
    return resolved.startsWith('model/')
        ? { x: -Math.PI / 2, y: 0, z: 0 }
        : null;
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
