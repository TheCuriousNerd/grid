// Contract shared by the signed/runtime loader, the host-side image store,
// and the build tool. Keep this file dependency-free: it is imported by both
// browser and Node entry points.

export const CORE_IMAGE_FORMAT = 'grid-core-image';
export const CORE_IMAGE_FORMAT_VERSION = 1;
export const CORE_IMAGE_API_VERSION = 1;
export const CORE_IMAGE_DATA_SCHEMA = 1;

// This is also the boot order. A core image is coherent only when it provides
// every definition in this list; partial images are deliberately rejected.
export const CORE_IMAGE_MODULE_IDS = Object.freeze([
    'core.storage',
    'core.crypto',
    'core.console',
    'core.users',
    'core.input',
    'core.scene',
    'core.audio',
    'core.assets',
    'core.ui',
    'core.network',
    'core.chat',
    'core.permissions',
    'core.entities',
    'core.spaces',
    'core.presence',
    'core.webxr',
    'core.files',
    'core.components',
    'core.physics',
    'core.navigation',
    'core.inventory',
    'core.browser',
    'core.desktops',
    'core.voice',
    'core.legacy',
    'core.update',
    'core.feedback'
]);

// Deterministic JSON for image identity and signatures. The accepted manifest
// shape contains JSON values only, so rejecting undefined/non-JSON values is
// preferable to silently signing a different object than the verifier sees.
export function canonicalJson(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
        return JSON.stringify(value);
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new TypeError('Core image values must be finite');
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
    }
    if (value && typeof value === 'object') {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
            throw new TypeError('Core image values must be plain JSON objects');
        }
        const entries = Object.keys(value).sort().map((key) => {
            if (value[key] === undefined) {
                throw new TypeError('Core image values cannot be undefined');
            }
            return `${JSON.stringify(key)}:${canonicalJson(value[key])}`;
        });
        return `{${entries.join(',')}}`;
    }
    throw new TypeError('Core image values must be JSON serializable');
}

export function coreImageIdentityPayload(manifest) {
    const { imageId: _imageId, signature: _signature, ...payload } = manifest || {};
    return payload;
}

export function coreImageSignaturePayload(manifest) {
    const { signature: _signature, ...payload } = manifest || {};
    return payload;
}
