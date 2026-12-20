// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Pure policy for local desktop-capture selections. Electron source objects
// (and especially their OS source ids) stay inside this registry; renderer-
// visible summaries contain only a fresh Grid capability and bounded labels.

export const DESKTOP_SHARING_DESCRIPTOR_VERSION = 1;
export const DESKTOP_SHARING_MAX_GLOBAL = 8;
export const DESKTOP_SHARING_MAX_PER_OWNER = 4;
export const DESKTOP_SHARING_MAX_PICKER_SOURCES = 24;

const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const MODES = new Set(['screen', 'window', 'all']);
const SOURCE_TYPES = new Set(['screen', 'window']);
const MAX_SOURCE_ID_LENGTH = 512;
const MAX_SOURCE_DISPLAY_ID_LENGTH = 256;
const MAX_SOURCE_LABEL_LENGTH = 120;
const MAX_SOURCE_TITLE_FINGERPRINT_LENGTH = 4096;

export function isDesktopSharingOpaqueId(value) {
    return typeof value === 'string' && OPAQUE_ID_RE.test(value);
}

export function desktopSharingDescriptor({ shareId, generation } = {}) {
    if (!isDesktopSharingOpaqueId(shareId)
        || !isDesktopSharingOpaqueId(generation)) {
        return null;
    }
    return {
        version: DESKTOP_SHARING_DESCRIPTOR_VERSION,
        shareId,
        generation
    };
}

export function parseDesktopSharingDescriptor(value) {
    if (!value || typeof value !== 'object'
        || value.version !== DESKTOP_SHARING_DESCRIPTOR_VERSION) {
        return null;
    }
    return desktopSharingDescriptor(value);
}

export function normalizeDesktopSharingMode(value, fallback = null) {
    if (typeof value === 'string' && MODES.has(value)) return value;
    return fallback;
}

export function desktopSharingSourceTypes(mode) {
    const normalized = normalizeDesktopSharingMode(mode);
    if (normalized === 'screen') return ['screen'];
    if (normalized === 'window') return ['window'];
    return normalized === 'all' ? ['screen', 'window'] : [];
}

export function desktopSharingSourceType(source) {
    const id = typeof source?.id === 'string' ? source.id : '';
    if (!id || id.length > MAX_SOURCE_ID_LENGTH || id.includes('\0')) return null;
    if (id.startsWith('screen:')) return 'screen';
    if (id.startsWith('window:')) return 'window';
    return null;
}

export function desktopSharingSourceDisplayId(source) {
    const displayId = source?.display_id;
    if (typeof displayId !== 'string'
        || !displayId
        || displayId.length > MAX_SOURCE_DISPLAY_ID_LENGTH
        || /[\u0000-\u001f\u007f]/.test(displayId)) {
        return null;
    }
    return displayId;
}

function cleanSourceLabel(value, fallback) {
    if (typeof value !== 'string') return fallback;
    const label = value
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_SOURCE_LABEL_LENGTH);
    return label || fallback;
}

function sourceTitleFingerprint(source) {
    const title = source?.name;
    return typeof title === 'string'
        && title.length <= MAX_SOURCE_TITLE_FINGERPRINT_LENGTH
        ? title
        : null;
}

/**
 * Normalize and bound Electron's source list before it reaches native UI.
 * Returned entries are main-process-only because `source` still contains its
 * Electron id. Never serialize these entries; use a registry summary instead.
 */
export function filterDesktopSharingSources(sources, {
    mode = 'all',
    excludeSource = null,
    maxSources = DESKTOP_SHARING_MAX_PICKER_SOURCES,
    requireDisplayId = true
} = {}) {
    const allowed = new Set(desktopSharingSourceTypes(mode));
    if (!allowed.size || !Array.isArray(sources)) return [];
    const limit = Number.isSafeInteger(maxSources)
        ? Math.min(64, Math.max(1, maxSources))
        : DESKTOP_SHARING_MAX_PICKER_SOURCES;
    const seen = new Set();
    const result = [];

    for (const source of sources) {
        const type = desktopSharingSourceType(source);
        if (!type || !allowed.has(type) || seen.has(source.id)) continue;
        const titleFingerprint = sourceTitleFingerprint(source);
        if (titleFingerprint === null) continue;
        const displayId = type === 'screen'
            ? desktopSharingSourceDisplayId(source)
            : null;
        if (type === 'screen' && requireDisplayId !== false && !displayId) continue;
        let excluded = false;
        if (typeof excludeSource === 'function') {
            try {
                excluded = excludeSource(source, { type, mode }) === true;
            } catch {
                // An exclusion hook protects Grid from recursive self-capture.
                // If it cannot classify a source, fail closed for that source.
                excluded = true;
            }
        }
        if (excluded) continue;
        seen.add(source.id);
        result.push({
            source,
            type,
            titleFingerprint,
            ...(displayId ? { displayId } : {}),
            label: cleanSourceLabel(
                source.name,
                type === 'screen' ? 'Unnamed screen' : 'Unnamed window'
            )
        });
        if (result.length >= limit) break;
    }
    return result;
}

function sameDescriptor(left, right) {
    return left?.shareId === right?.shareId
        && left?.generation === right?.generation;
}

function publicSelection(record) {
    if (!record) return null;
    return {
        selectionId: record.selectionId,
        descriptor: { ...record.descriptor },
        shareComputerAudio: record.shareComputerAudio === true,
        ...(record.portal ? { portal: true } : {}),
        mode: record.mode,
        source: {
            type: record.sourceType,
            label: record.label
        }
    };
}

/**
 * A small, process-local capability registry.
 *
 * A selection is usable only by its BrowserWindow owner, that renderer's
 * generation, its exact public share descriptor, and its fresh selection id.
 * Re-selecting rotates the id so stale renderer state cannot arm a new capture.
 */
export function createDesktopSharingSelectionRegistry({
    maxGlobal = DESKTOP_SHARING_MAX_GLOBAL,
    maxPerOwner = DESKTOP_SHARING_MAX_PER_OWNER,
    createSelectionId
} = {}) {
    if (typeof createSelectionId !== 'function') {
        throw new TypeError('Desktop sharing selections need an id generator');
    }
    const globalLimit = Number.isSafeInteger(maxGlobal) ? Math.max(1, maxGlobal) : 1;
    const ownerLimit = Number.isSafeInteger(maxPerOwner) ? Math.max(1, maxPerOwner) : 1;
    const selections = new Map();

    const recordsForOwner = (owner) => [...selections.values()]
        .filter((record) => record.owner === owner);

    const findCurrent = (owner, ownerGeneration, descriptor) => {
        for (const record of selections.values()) {
            if (record.owner === owner
                && record.ownerGeneration === ownerGeneration
                && sameDescriptor(record.descriptor, descriptor)) {
                return record;
            }
        }
        return null;
    };

    const drop = (record) => {
        if (!record || selections.get(record.selectionId) !== record) return false;
        selections.delete(record.selectionId);
        return true;
    };

    const mintSelectionId = () => {
        for (let attempt = 0; attempt < 4; attempt++) {
            const selectionId = createSelectionId();
            if (isDesktopSharingOpaqueId(selectionId) && !selections.has(selectionId)) {
                return selectionId;
            }
        }
        return null;
    };

    const exact = ({ owner, ownerGeneration, descriptor, selectionId }) => {
        const parsed = parseDesktopSharingDescriptor(descriptor);
        if (!parsed || !isDesktopSharingOpaqueId(selectionId)) return null;
        const record = selections.get(selectionId);
        if (!record
            || record.owner !== owner
            || record.ownerGeneration !== ownerGeneration
            || !sameDescriptor(record.descriptor, parsed)) {
            return null;
        }
        return record;
    };
    const resolvedSelection = (record) => record
        ? {
            source: record.source,
            sourceType: record.sourceType,
            shareComputerAudio: record.shareComputerAudio === true,
            portal: record.portal === true,
            mode: record.mode,
            label: record.label,
            titleFingerprint: record.titleFingerprint,
            ...(record.displayId ? { displayId: record.displayId } : {})
        }
        : null;

    return {
        get size() {
            return selections.size;
        },

        select({
            owner,
            ownerGeneration,
            descriptor,
            mode,
            source,
            shareComputerAudio = false,
            portal = false,
            sourceType = desktopSharingSourceType(source),
            label = source?.name
        } = {}) {
            const parsed = parseDesktopSharingDescriptor(descriptor);
            const normalizedMode = normalizeDesktopSharingMode(mode);
            const displayId = sourceType === 'screen'
                ? desktopSharingSourceDisplayId(source)
                : null;
            const titleFingerprint = sourceTitleFingerprint(source);
            if (owner === null || owner === undefined
                || !Number.isSafeInteger(ownerGeneration) || ownerGeneration < 0
                || !parsed || !normalizedMode
                || !SOURCE_TYPES.has(sourceType)
                || !source || desktopSharingSourceType(source) !== sourceType
                || titleFingerprint === null
                || (sourceType === 'screen' && !displayId && portal !== true)
                || (portal !== true && normalizedMode !== 'all' && normalizedMode !== sourceType)) {
                return null;
            }

            const previous = findCurrent(owner, ownerGeneration, parsed);
            if (!previous
                && (selections.size >= globalLimit
                    || recordsForOwner(owner).length >= ownerLimit)) {
                return null;
            }
            const selectionId = mintSelectionId();
            if (!selectionId) return null;

            const record = {
                selectionId,
                owner,
                ownerGeneration,
                descriptor: parsed,
                mode: normalizedMode,
                source,
                sourceType,
                shareComputerAudio: shareComputerAudio === true,
                portal: portal === true,
                titleFingerprint,
                displayId,
                label: cleanSourceLabel(
                    label,
                    sourceType === 'screen' ? 'Unnamed screen' : 'Unnamed window'
                )
            };
            if (previous) drop(previous);
            selections.set(selectionId, record);
            return publicSelection(record);
        },

        current({ owner, ownerGeneration, descriptor } = {}) {
            const parsed = parseDesktopSharingDescriptor(descriptor);
            return parsed
                ? publicSelection(findCurrent(owner, ownerGeneration, parsed))
                : null;
        },

        // Main-process-only. The Electron source object returned here must go
        // straight to setDisplayMediaRequestHandler's callback, never IPC.
        resolve(criteria = {}) {
            return resolvedSelection(exact(criteria));
        },

        // Window handles can be recycled after their native window closes.
        // Consume an exact window capability when its one display-media grant
        // is resolved; stable display identities remain reusable until release.
        consumeForCapture(criteria = {}) {
            const record = exact(criteria);
            if (!record) return null;
            const resolved = resolvedSelection(record);
            if (record.sourceType === 'window' || record.portal) drop(record);
            return resolved;
        },

        release(criteria = {}) {
            return drop(exact(criteria));
        },

        releaseOwner(owner) {
            let released = 0;
            for (const record of [...selections.values()]) {
                if (record.owner === owner && drop(record)) released++;
            }
            return released;
        },

        // `currentGeneration` is the generation that remains authorized.
        // Everything from the prior renderer generations is retired.
        releaseGeneration(owner, currentGeneration) {
            let released = 0;
            for (const record of [...selections.values()]) {
                if (record.owner === owner
                    && record.ownerGeneration !== currentGeneration
                    && drop(record)) {
                    released++;
                }
            }
            return released;
        },

        clear() {
            const cleared = selections.size;
            selections.clear();
            return cleared;
        }
    };
}
