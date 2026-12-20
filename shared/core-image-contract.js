// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Contract shared by the signed/runtime loader, the host-side image store,
// and the build tool. Keep this file dependency-free: it is imported by both
// browser and Node entry points.

export const CORE_IMAGE_FORMAT = 'grid-core-image';
export const CORE_IMAGE_FORMAT_VERSION = 1;
export const CORE_IMAGE_API_VERSION = 1;
export const CORE_IMAGE_DATA_SCHEMA = 1;

function shellParts(shellVersion) {
    if (typeof shellVersion !== 'string') throw new TypeError('Expected a shell version string');
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(shellVersion);
    if (!match || !match.slice(1).every(part => Number.isSafeInteger(Number(part))) ||
        !Number.isSafeInteger(Number(match[2]) + 1)) {
        throw new TypeError('Expected a numeric major.minor.patch shell version');
    }
    return match.slice(1).map(Number);
}

// Older patches are opt-in per build. Never bridge a gap in verification.
// Use only the range syntax already understood by previously shipped shells.
export function defaultCoreImageShellRange(shellVersion, verified = []) {
    const [major, minor, patch] = shellParts(shellVersion);
    if (!Array.isArray(verified)) throw new TypeError('Expected an array of verified shells');
    const older = new Set();
    for (const version of verified) {
        const [a, b, p] = shellParts(version);
        if (a !== major || b !== minor || p >= patch) {
            throw new RangeError('Verified shells must be older patches in the same minor series');
        }
        older.add(p);
    }
    let floor = patch;
    while (older.delete(floor - 1)) floor--;
    const series = major + '.' + minor + '.';
    const clauses = [...older].sort((a, b) => a - b).map(p => series + p);
    clauses.push(`>=${series}${floor} <${major}.${minor + 1}.0`);
    const range = clauses.join(' || ');
    if (range.length > 200) throw new RangeError('Shell range exceeds the 200-character manifest limit');
    return range;
}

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
