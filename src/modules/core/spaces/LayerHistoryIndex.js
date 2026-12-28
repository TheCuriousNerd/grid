import { isHistoryHash, missingHistoryFeatures } from './LayerHistory.js';

export const HISTORY_INDEX_FORMAT = 'grid-history-index';
export const HISTORY_INDEX_VERSION = 1;
export const HISTORY_SEGMENT_FORMAT = 'grid-history-segment';
export const HISTORY_SEGMENT_VERSION = 1;

const SEGMENT_FIELDS = ['format', 'version', 'needs', 'retain', 'signatures'];

const OPEN_SEGMENT_LIMIT = 256;
const MERGE_FACTOR = 8;

// Fields a newer build added that this one has no use for. They are written
// back unchanged, because dropping them would lose that build's data. Not so in
// a segment: segments are merged and rebuilt, so what a field there describes
// would no longer match. One that is not understood makes the history view-only.
export function unknownFields(value, known) {
    if (!value || typeof value !== 'object') return {};
    return Object.fromEntries(Object.entries(value).filter(([key]) => !known.includes(key)));
}

/**
 * The stored documents behind one history store.
 *
 * Blob GC keeps exactly the `hash` fields it finds in stored documents, so
 * every object history reaches has to be listed in one. Listing them in the
 * index meant each new version rewrote the whole list; here the index stays
 * small and the list lives in numbered segments that are mostly left alone:
 *
 *   <name>.json      branches, checkpoints, imports, and which segments count
 *   <name>_s0.json   { retain: [{ hash }], signatures: { versionHash: hex } }
 *
 * New entries go to the last segment until it is full. When enough segments of
 * one size exist they are merged into one of the next size, so there are only
 * ever a few and each entry is rewritten a few times in total.
 *
 * Order of writes: segments, then the index that names them, then blanking of
 * segments it no longer names. A crash in between leaves something listed that
 * need not be, never the reverse. Slots are reused rather than deleted.
 */
export class LayerHistoryIndex {
    constructor(storage, filename) {
        this._storage = storage;
        this._filename = filename;
        this._segments = [];
    }

    // The arrays are replaced on every save, never edited, so sharing them
    // with a replacement manager is safe.
    captureState() {
        return this._segments;
    }

    adoptState(segments) {
        this._segments = Array.isArray(segments) ? segments : [];
    }

    segmentFilename(slot) {
        return this._filename().replace(/\.json$/, `_s${slot}.json`);
    }

    // Throws when a named segment cannot be read: treating it as empty would
    // drop its entries at the next save and let GC delete what they protect.
    async load(document) {
        const slots = Array.isArray(document?.segments) ? document.segments : [];
        const newer = [];
        const segments = await Promise.all(slots.map(async (slot) => {
            if (!Number.isSafeInteger(slot) || slot < 0) throw new Error('Malformed history index');
            const { ok, content } = await this._storage().readFileResult(this.segmentFilename(slot));
            if (!ok || content?.format !== HISTORY_SEGMENT_FORMAT) {
                throw new Error(`History index segment ${slot} could not be read`);
            }
            newer.push(
                ...(content.version === HISTORY_SEGMENT_VERSION ? [] : [String(content.version)]),
                ...missingHistoryFeatures({ needs: content.needs }),
                ...Object.keys(unknownFields(content, SEGMENT_FIELDS))
            );
            return {
                slot,
                retain: (Array.isArray(content.retain) ? content.retain : [])
                    .map((entry) => String(entry?.hash || '').toLowerCase())
                    .filter((hash) => isHistoryHash(hash)),
                signatures: Object.entries(content.signatures || {})
                    .filter(([hash, signature]) => isHistoryHash(hash)
                        && typeof signature === 'string' && /^[0-9a-f]+$/i.test(signature))
                    .map(([hash, signature]) => [hash, signature.toLowerCase()])
            };
        }));
        this._segments = segments;
        return {
            retain: new Set(segments.flatMap((segment) => segment.retain)),
            signatures: new Map(segments.flatMap((segment) => segment.signatures)),
            newer: [...new Set(newer)].map((name) => `segment ${name}`.slice(0, 80))
        };
    }

    async save(document, retain, signatures) {
        const previous = this._segments;
        const { segments, changed } = this._plan(retain, signatures);
        for (const segment of changed) {
            await this._write(this.segmentFilename(segment.slot), this._segmentDocument(segment));
        }
        await this._write(this._filename(), {
            ...document,
            segments: segments.map(({ slot }) => slot)
        });
        this._segments = segments;

        const live = new Set(segments.map(({ slot }) => slot));
        for (const { slot } of previous) {
            if (live.has(slot)) continue;
            try {
                await this._write(this.segmentFilename(slot), this._segmentDocument({}));
            } catch (error) {
                // Until the slot is reused it only keeps unneeded blobs.
                console.warn(`[Spaces] Could not clear history index segment ${slot}:`, error);
            }
        }
    }

    _plan(retain, signatures) {
        const listed = new Set(this._segments.flatMap((segment) => segment.retain));
        const signed = new Map(this._segments.flatMap((segment) => segment.signatures));
        const newHashes = [...retain].filter((hash) => !listed.has(hash));
        const newSignatures = [...signatures].filter(([hash, value]) => signed.get(hash) !== value);
        const shrunk = listed.size + newHashes.length > retain.size
            || signed.size + newSignatures.length > signatures.size;

        // Slots the current index names stay untouched until the new index is
        // stored, so a merge always goes to a slot outside both.
        const taken = new Set(this._segments.map(({ slot }) => slot));
        const freeSlot = () => {
            let slot = 0;
            while (taken.has(slot)) slot++;
            taken.add(slot);
            return slot;
        };

        if (shrunk) {
            const segment = { slot: freeSlot(), retain: [...retain], signatures: [...signatures] };
            const segments = segment.retain.length ? [segment] : [];
            return { segments, changed: segments };
        }

        let segments = [...this._segments];
        const changed = new Set();
        if (newHashes.length || newSignatures.length) {
            const last = segments.at(-1);
            if (last && last.retain.length + newHashes.length <= OPEN_SEGMENT_LIMIT) {
                const grown = {
                    slot: last.slot,
                    retain: [...last.retain, ...newHashes],
                    signatures: [...last.signatures, ...newSignatures]
                };
                segments[segments.length - 1] = grown;
                changed.add(grown);
            } else {
                const added = { slot: freeSlot(), retain: newHashes, signatures: newSignatures };
                segments.push(added);
                changed.add(added);
            }
        }

        const sizeClass = ({ retain: hashes }) => Math.max(0, Math.floor(
            Math.log(hashes.length / OPEN_SEGMENT_LIMIT) / Math.log(MERGE_FACTOR) + 1
        ));
        for (;;) {
            const classes = Map.groupBy
                ? Map.groupBy(segments, sizeClass)
                : segments.reduce((map, segment) => {
                    const key = sizeClass(segment);
                    return map.set(key, [...(map.get(key) || []), segment]);
                }, new Map());
            const full = [...classes.values()].find((group) => group.length >= MERGE_FACTOR);
            if (!full) break;
            const merged = {
                slot: freeSlot(),
                retain: full.flatMap((segment) => segment.retain),
                signatures: full.flatMap((segment) => segment.signatures)
            };
            for (const segment of full) changed.delete(segment);
            changed.add(merged);
            // Large segments first, so the last one is the one being filled.
            segments = [...segments.filter((segment) => !full.includes(segment)), merged]
                .sort((a, b) => b.retain.length - a.retain.length);
        }
        return { segments, changed: [...changed] };
    }

    // `{ hash }` records, because blob GC (on this client and on the server,
    // which unions every persisted document before deleting anything) retains
    // exactly the sha256-shaped `hash` fields it finds in stored JSON.
    _segmentDocument({ retain = [], signatures = [] }) {
        return {
            format: HISTORY_SEGMENT_FORMAT,
            version: HISTORY_SEGMENT_VERSION,
            retain: retain.map((hash) => ({ hash })),
            signatures: Object.fromEntries(signatures)
        };
    }

    async _write(filename, document) {
        const storage = this._storage();
        if (!storage?.saveFile) throw new Error('Layer history storage is unavailable');
        const result = await storage.saveFile(filename, document);
        if (result?.error) throw new Error(result.error);
    }
}
