// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Files opened as documents keep Grid's origin. Only passive browser decoders
// may receive their native MIME type; source documents must render as text.
// Keep the media entries aligned with server/server.js's blob-response policy.
const PASSIVE_CONTENT_TYPES = new Set([
    'text/plain',
    'application/pdf',
    'image/apng',
    'image/avif',
    'image/avif-sequence',
    'image/bmp',
    'image/gif',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/x-icon',
    'video/3gpp',
    'video/3gpp2',
    'video/mp4',
    'video/quicktime',
    'video/webm',
    'video/x-m4v',
    'audio/3gpp',
    'audio/3gpp2',
    'audio/aac',
    'audio/aiff',
    'audio/flac',
    'audio/mp4',
    'audio/mpeg',
    'audio/ogg',
    'audio/wav',
    'audio/x-aiff',
    'audio/x-m4a',
    'audio/x-wav'
]);

const SOURCE_CONTENT_TYPES = new Set([
    'application/javascript',
    'application/ecmascript',
    'application/x-javascript',
    'application/x-ecmascript',
    'application/json',
    'application/xml',
    'application/yaml',
    'application/x-yaml',
    'application/toml',
    'application/sql'
]);

export function safeFileOpenContentType(value) {
    const type = typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : '';
    if (PASSIVE_CONTENT_TYPES.has(type)) return type;
    if (/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type)
        && (type.startsWith('text/') || type.endsWith('+xml') || type.endsWith('+json')
            || SOURCE_CONTENT_TYPES.has(type))) {
        return 'text/plain';
    }
    return 'application/octet-stream';
}
