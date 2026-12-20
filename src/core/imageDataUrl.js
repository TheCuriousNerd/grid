// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Validation for the small images Grid stores inside its own JSON records
 * (world-save previews, Prefab thumbnails).
 *
 * These are deliberately narrow data URLs rather than arbitrary image URLs:
 * it keeps portable exports self-contained, prevents remote fetches and SVG
 * execution, and gives every record a hard byte budget. The encoded bytes are
 * parsed for their intrinsic size as well, so a record cannot claim to be a
 * thumbnail and decode to something far larger.
 */

export const IMAGE_DATA_URL_MIME_TYPES = Object.freeze(['image/webp', 'image/jpeg']);

const DATA_URL_PATTERN = /^data:(image\/(?:webp|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/;

function base64ByteLength(value) {
    if (!value || value.length % 4 !== 0) return -1;
    const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
    return (value.length / 4) * 3 - padding;
}

function decodeBase64(value) {
    try {
        const binary = atob(value);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    } catch {
        return null;
    }
}

function matchesASCII(bytes, offset, value) {
    if (offset < 0 || offset + value.length > bytes.length) return false;
    for (let i = 0; i < value.length; i++) {
        if (bytes[offset + i] !== value.charCodeAt(i)) return false;
    }
    return true;
}

function readUint16BE(bytes, offset) {
    return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint16LE(bytes, offset) {
    return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint24LE(bytes, offset) {
    return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function readUint32LE(bytes, offset) {
    return (bytes[offset]
        | (bytes[offset + 1] << 8)
        | (bytes[offset + 2] << 16)
        | (bytes[offset + 3] << 24)) >>> 0;
}

function jpegDimensions(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

    let offset = 2;
    while (offset < bytes.length) {
        if (bytes[offset++] !== 0xff) return null;
        while (offset < bytes.length && bytes[offset] === 0xff) offset++;
        if (offset >= bytes.length) return null;

        const marker = bytes[offset++];
        if (marker === 0x00 || marker === 0xd9 || marker === 0xda) return null;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
        if (offset + 2 > bytes.length) return null;

        const segmentLength = readUint16BE(bytes, offset);
        if (segmentLength < 2 || offset + segmentLength > bytes.length) return null;
        const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf
            && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isStartOfFrame) {
            if (segmentLength < 8) return null;
            const height = readUint16BE(bytes, offset + 3);
            const width = readUint16BE(bytes, offset + 5);
            return width > 0 && height > 0 ? { width, height } : null;
        }

        offset += segmentLength;
    }

    return null;
}

function webpDimensions(bytes) {
    if (bytes.length < 20 || !matchesASCII(bytes, 0, 'RIFF')
        || !matchesASCII(bytes, 8, 'WEBP')
        || readUint32LE(bytes, 4) + 8 !== bytes.length) {
        return null;
    }

    let offset = 12;
    let canvas = null;
    let frame = null;
    while (offset + 8 <= bytes.length) {
        const chunkSize = readUint32LE(bytes, offset + 4);
        const dataOffset = offset + 8;
        const dataEnd = dataOffset + chunkSize;
        if (dataEnd > bytes.length) return null;

        if (matchesASCII(bytes, offset, 'VP8X')) {
            if (chunkSize !== 10 || canvas || (bytes[dataOffset] & 0x02) !== 0) return null;
            canvas = {
                width: readUint24LE(bytes, dataOffset + 4) + 1,
                height: readUint24LE(bytes, dataOffset + 7) + 1
            };
        } else if (matchesASCII(bytes, offset, 'VP8 ')) {
            if (chunkSize < 10 || !matchesASCII(bytes, dataOffset + 3, '\u009d\u0001*')) return null;
            const width = readUint16LE(bytes, dataOffset + 6) & 0x3fff;
            const height = readUint16LE(bytes, dataOffset + 8) & 0x3fff;
            if (frame || width < 1 || height < 1) return null;
            frame = { width, height };
        } else if (matchesASCII(bytes, offset, 'VP8L')) {
            if (chunkSize < 5 || bytes[dataOffset] !== 0x2f || frame) return null;
            const bits = readUint32LE(bytes, dataOffset + 1);
            frame = {
                width: (bits & 0x3fff) + 1,
                height: ((bits >>> 14) & 0x3fff) + 1
            };
        }

        offset = dataEnd + (chunkSize & 1);
    }

    if (offset !== bytes.length || !frame) return null;
    if (canvas && (canvas.width !== frame.width || canvas.height !== frame.height)) return null;
    return canvas || frame;
}

export function imageDataUrlDimensions(bytes, mimeType) {
    if (mimeType === 'image/jpeg') return jpegDimensions(bytes);
    if (mimeType === 'image/webp') return webpDimensions(bytes);
    return null;
}

/**
 * Accept `{ dataUrl, width, height }` only when the URL is an inline raster
 * image of an allowed type, fits the caller's byte budget, and decodes to
 * exactly the declared dimensions within the caller's size ceiling.
 *
 * Returns the validated record (with the parsed mime type and byte length)
 * or null. Callers treat null as "there is no usable image", never as an
 * error to surface to the render path.
 */
export function normalizeImageDataUrl(value, {
    maxBytes,
    maxWidth,
    maxHeight,
    mimeTypes = IMAGE_DATA_URL_MIME_TYPES
} = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (!Number.isFinite(maxBytes) || !Number.isFinite(maxWidth) || !Number.isFinite(maxHeight)) {
        return null;
    }
    const allowed = mimeTypes instanceof Set ? mimeTypes : new Set(mimeTypes || []);

    const dataUrl = typeof value.dataUrl === 'string' ? value.dataUrl : '';
    // Bound the string before the regex runs: base64 expands by 4/3, and the
    // padding covers the `data:image/webp;base64,` prefix.
    if (dataUrl.length > Math.ceil(maxBytes * 4 / 3) + 64) return null;
    const match = DATA_URL_PATTERN.exec(dataUrl);
    if (!match || !allowed.has(match[1])) return null;

    const byteLength = base64ByteLength(match[2]);
    const width = Number(value.width);
    const height = Number(value.height);
    if (byteLength < 1 || byteLength > maxBytes
        || !Number.isInteger(width) || width < 1 || width > maxWidth
        || !Number.isInteger(height) || height < 1 || height > maxHeight) {
        return null;
    }

    const bytes = decodeBase64(match[2]);
    const intrinsic = bytes?.length === byteLength
        ? imageDataUrlDimensions(bytes, match[1])
        : null;
    if (!intrinsic || intrinsic.width !== width || intrinsic.height !== height
        || intrinsic.width > maxWidth || intrinsic.height > maxHeight) {
        return null;
    }

    return {
        dataUrl,
        mimeType: match[1],
        width,
        height,
        byteLength
    };
}
