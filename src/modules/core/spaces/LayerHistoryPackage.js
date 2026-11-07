import { canonicalize, isHistoryHash } from './LayerHistory.js';

/**
 * Portable layer-history packages.
 *
 * A package is a range of commits — their commit, tree, and entity objects,
 * their per-commit signatures, and optionally the asset bytes they reference —
 * in one file that can be handed to someone else out of band.
 *
 * Two signatures do two different jobs, and conflating them is the mistake
 * this format is shaped to avoid:
 *
 *   - **Per-commit signatures** prove authorship. Each is the commit author's
 *     signature over that commit's own content hash. A content hash alone
 *     proves only that bytes are intact; anyone can assemble bytes that claim
 *     `authorPublicKey: someone-else`. Import verifies every one of them
 *     against the key the commit itself names, and rejects the package
 *     outright if any fails.
 *   - **The envelope signature** proves delivery: who assembled and sent this
 *     package, over the exact set of commit hashes it carries. It says nothing
 *     about who authored them.
 *
 * Assets are embedded as bytes rather than as a capability. Grid's existing
 * blob upload path verifies bytes against the hash they claim, so an embedded
 * asset cannot lie about what it is; a source-space-bound share capability
 * would not survive being stripped from canonical history anyway. Assets past
 * the byte budget are named but not embedded, and import records them as
 * missing rather than pretending they arrived.
 */

export const LAYER_HISTORY_PACKAGE_FORMAT = 'grid-layer-history';
export const LAYER_HISTORY_PACKAGE_VERSION = 1;
export const LAYER_HISTORY_PACKAGE_EXTENSION = '.grid-history';
export const LAYER_HISTORY_PACKAGE_MIME = 'application/json';

// The envelope is a JSON document a person may email or drop into a chat.
// Both caps are about refusing to read something absurd, not about capability.
export const PACKAGE_MAX_BYTES = 32 * 1024 * 1024;
export const PACKAGE_MAX_ASSET_BYTES = 24 * 1024 * 1024;
export const PACKAGE_MAX_OBJECTS = 20000;

function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function packageFilename(label = 'layer') {
    const safe = String(label || 'layer').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 48)
        || 'layer';
    return `${safe}${LAYER_HISTORY_PACKAGE_EXTENSION}`;
}

/**
 * The bytes an exporter signs: the identity of the history being vouched for,
 * not its contents. Every object in the package is reachable by hash from
 * these commits, so naming them pins the whole payload.
 */
export function packageManifest({
    head,
    commits = [],
    baseCommit = null,
    boundaries = [],
    sourceOwnerPublicKey = null,
    sourceLayerId = null,
    exportedAt = 0,
    label = ''
}) {
    return {
        format: LAYER_HISTORY_PACKAGE_FORMAT,
        version: LAYER_HISTORY_PACKAGE_VERSION,
        head,
        baseCommit,
        commits: [...commits].sort(),
        // Ancestors the range deliberately stops at. A receiver has to be told
        // which parents are absent by design; without that, its retention walk
        // cannot tell an incremental package from a corrupt one.
        boundaries: [...boundaries].sort(),
        sourceOwnerPublicKey,
        sourceLayerId,
        exportedAt,
        label: String(label || '').slice(0, 80)
    };
}

/** Structural validation. Signature checks need crypto and live in the store. */
export function normalizePackage(value) {
    if (!isRecord(value)) return null;
    const manifest = value.manifest;
    if (!isRecord(manifest)) return null;
    if (manifest.format !== LAYER_HISTORY_PACKAGE_FORMAT) return null;
    if (manifest.version !== LAYER_HISTORY_PACKAGE_VERSION) return null;
    if (!isHistoryHash(manifest.head)) return null;
    if (!Array.isArray(manifest.commits) || manifest.commits.length === 0) return null;
    if (!manifest.commits.every((hash) => isHistoryHash(hash))) return null;
    if (!manifest.commits.includes(manifest.head)) return null;
    if (manifest.baseCommit !== null && !isHistoryHash(manifest.baseCommit)) return null;
    const boundaries = Array.isArray(manifest.boundaries) ? manifest.boundaries : [];
    if (!boundaries.every((hash) => isHistoryHash(hash))) return null;

    const objects = {};
    if (!isRecord(value.objects)) return null;
    const entries = Object.entries(value.objects);
    if (entries.length === 0 || entries.length > PACKAGE_MAX_OBJECTS) return null;
    for (const [hash, text] of entries) {
        if (!isHistoryHash(hash) || typeof text !== 'string') return null;
        objects[hash] = text;
    }

    const signatures = {};
    if (value.signatures !== undefined) {
        if (!isRecord(value.signatures)) return null;
        for (const [hash, signature] of Object.entries(value.signatures)) {
            if (!isHistoryHash(hash) || typeof signature !== 'string') return null;
            if (!/^[0-9a-f]+$/i.test(signature)) return null;
            signatures[hash] = signature.toLowerCase();
        }
    }

    const assets = [];
    if (value.assets !== undefined) {
        if (!Array.isArray(value.assets)) return null;
        for (const asset of value.assets) {
            if (!isRecord(asset) || !isHistoryHash(asset.hash)) return null;
            // null is meaningful: the asset is named but its bytes did not fit.
            if (asset.bytes !== undefined && asset.bytes !== null
                && typeof asset.bytes !== 'string') {
                return null;
            }
            assets.push({
                hash: asset.hash,
                bytes: typeof asset.bytes === 'string' ? asset.bytes : null,
                size: Number.isSafeInteger(asset.size) && asset.size >= 0 ? asset.size : null
            });
        }
    }

    const envelope = isRecord(value.envelopeSignature) ? value.envelopeSignature : null;
    if (envelope && (typeof envelope.signature !== 'string' || typeof envelope.signer !== 'string')) {
        return null;
    }

    return {
        manifest: {
            ...manifest,
            commits: [...manifest.commits].sort(),
            boundaries: [...boundaries].sort(),
            label: String(manifest.label || '').slice(0, 80)
        },
        objects,
        signatures,
        assets,
        envelopeSignature: envelope
    };
}

// Whether a manifest describes exactly the commits a caller expected, so an
// importer never has to trust a count printed inside the file it is reading.
export function manifestMatchesCommits(manifest, commits) {
    return canonicalize([...(manifest?.commits || [])].sort())
        === canonicalize([...commits].sort());
}
