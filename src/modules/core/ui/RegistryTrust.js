// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

// Raw public keys from the registry's independently reviewed SPKI pins.
// Never load keys from the snapshot being verified.
export const KEY_ID = 'grid-zero-registry-2026-01';
const FORMAT = 'grid-module-registry-signature-v1';
export const ED25519 =
    'nGBCmEplqJ0E4OHXr5KQDXHnUmeRo7ync0s/0RlgWM4=';
export const ML_DSA_65 =
    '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' +
    'q5vl6ofYO5s=';

export const REGISTRY_FILES = Object.freeze({
    'index.json': 512 * 1024,
    'history.json': 8 * 1024 * 1024,
    'publishers.json': 1024 * 1024,
    'registry.sig.json': 8192
});

function decode(encoded, size) {
    if (typeof encoded !== 'string' || encoded.length !== Math.ceil(size / 3) * 4) {
        throw new Error('Missing or malformed registry signature');
    }
    const raw = atob(encoded);
    if (raw.length !== size || btoa(raw) !== encoded) throw new Error('Invalid registry signature encoding');
    return Uint8Array.from(raw, char => char.charCodeAt(0));
}

function parse(bytes) {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

// Match the registry's signature-v1 message exactly, including the final LF.
// Hash the original bytes before decoding JSON, even for cached snapshots.
export function verifyRegistry(files) {
    const lines = [];
    for (const [name, limit] of Object.entries(REGISTRY_FILES)) {
        const bytes = files[name];
        if (!(bytes instanceof Uint8Array) || bytes.length > limit) throw new Error('Invalid registry file: ' + name);
        if (name !== 'registry.sig.json') lines.push(name + ' ' + bytesToHex(sha256(bytes)));
    }
    const record = parse(files['registry.sig.json']);
    const revision = record?.revision;
    if (record?.format !== FORMAT || record.keyId !== KEY_ID || Object.keys(record).length !== 5 ||
        !Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid registry signature envelope');
    const message = new TextEncoder().encode([FORMAT, KEY_ID, revision, ...lines, ''].join('\n'));
    if (!ed25519.verify(decode(record.ed25519, 64), message, decode(ED25519, 32), { zip215: false }) ||
        !ml_dsa65.verify(decode(record['ml-dsa-65'], 3309), message, decode(ML_DSA_65, 1952))) {
        throw new Error('Registry signature verification failed');
    }
    return { revision, digest: bytesToHex(sha256(message)), index: parse(files['index.json']) };
}

export function checkRevision(previous, next) {
    if (!previous) return;
    if (!Number.isSafeInteger(previous.revision) || previous.revision > next.revision ||
        (previous.revision === next.revision && previous.digest !== next.digest)) {
        throw new Error('Registry revision is older or conflicts with the verified catalog');
    }
}
