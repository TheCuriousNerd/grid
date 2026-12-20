// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isActiveAvatar } from '../presence/AvatarEditing.js';
import * as THREE from 'three';
import { getSpaceUserRestriction } from '../spaces/SpaceUserPolicy.js';
import { getBoneObjectBinding } from '../assets/ModelBoneDisplay.js';
import {
    attachmentPropertiesForLocalMatrix,
    resolveAttachmentWorldMatrix
} from '../components/builtins/ParentAttachmentComponent.js';
import { SelectionBoxHelper } from './SelectionBoxHelper.js';
import { enableTabStripWheelScroll } from './TabStripScroll.js';
import { captureScrollOffsets, focusWithoutScrolling } from './ScrollPreservation.js';
import {
    DEFAULT_SELECTION_HIGHLIGHT_COLOR,
    SELECTION_HIGHLIGHT_COLOR_SETTING,
    selectionColorNumber
} from './SelectionAppearance.js';
import {
    LIST_MARQUEE_CSS,
    ListMarquee,
    isDeselectAllShortcut,
    isSelectAllShortcut,
    isTextEntryTarget,
    resolveListClickSelection
} from './ListSelection.js';
import { emptyObjectHelperData, BASIC_OBJECT_LIBRARY_ITEMS } from './ObjectLibrary.js';
import { renderIconValue, setGridIcon } from './icons/GridIcon.js';

/**
 * ObjectsMenu - a hierarchy-style window (O key) for the current space.
 *
 * The window combines core world objects, optional colocated users, and
 * extension-defined entities in one searchable list. View preferences are
 * local to the user and survive UI reloads; the search query belongs to each
 * window copy so a desktop and placed-in-world hierarchy can be used for
 * different investigations at the same time.
 */
const OBJECTS_MENU_VIEW_KEY = 'objectsMenuView:v1';
const OBJECTS_MENU_ORDER_KEY = 'objectsMenuOrder:v1';
export const OBJECTS_MENU_ENTITY_DRAG_MIME = 'application/x-grid-object-hierarchy';

const PARENT_ATTACHMENT_TYPE = 'parent-attachment';
const PARENT_ATTACHMENT_DEFAULTS = Object.freeze({
    parentObjectId: '',
    parentBone: '',
    localX: 0,
    localY: 0,
    localZ: 0,
    localRotationX: 0,
    localRotationY: 0,
    localRotationZ: 0,
    localScaleX: 1,
    localScaleY: 1,
    localScaleZ: 1,
    localMatrix: null
});

const CORE_OBJECT_TYPES = new Set([
    'core:group',
    'core:stroke',
    'core:cube',
    'core:sphere',
    'core:pyramid',
    'core:cylinder',
    'core:plane',
    'core:capsule',
    'core:torus',
    'core:window'
]);

const FILE_ENTITY_TYPES = new Set(['core:file', 'core:directory']);

// Components that own their own media element. Their runtime publishes the
// same inspector playback state the component editor already polls.
const MEDIA_COMPONENT_KINDS = Object.freeze({
    'media-screen': 'video',
    'audio-source': 'audio'
});

const MEDIA_KIND_LABELS = Object.freeze({
    video: 'Video',
    audio: 'Audio',
    media: 'Media'
});

const NO_MEDIA_STATE = Object.freeze({ media: false, playing: false, kind: null });

// Seconds between playback samples. Playback state lives on live media
// elements and component runtimes rather than on entity data, so it has to be
// polled; the equalizer animation itself is CSS and needs no frame work.
const MEDIA_ACTIVITY_INTERVAL = 0.25;
// Component startup/update failures do not emit a dedicated status event.
// Poll the cheap status summaries at a bounded cadence so issue badges and an
// active Problem Items filter do not stay stale between authored changes.
const ISSUE_STATUS_INTERVAL = 0.5;

const TYPE_ICONS = {
    'core:group': 'grid:move',
    'core:stroke': 'grid:edit',
    'core:cube': 'grid:cube',
    'core:sphere': 'grid:sphere',
    'core:pyramid': 'grid:cone',
    'core:cylinder': 'grid:cylinder',
    'core:plane': 'grid:plane',
    'core:capsule': 'grid:capsule',
    'core:torus': 'grid:torus',
    'core:file': 'grid:file',
    'core:directory': 'grid:folder',
    'core:window': 'grid:window',
    'core:avatar': 'grid:avatar',
    'core:module': 'grid:puzzle'
};

export const DEFAULT_OBJECTS_MENU_VIEW = Object.freeze({
    includeObjects: true,
    includeFiles: true,
    // Retain this persisted key so existing view preferences keep working.
    includePlayers: false,
    includeOtherEntities: true,
    includeBones: true,
    issuesOnly: false,
    showTags: true,
    showMediaActivity: true,
    highlightOnHover: true,
    sortBy: 'name',
    sortDirection: 'asc',
    librarySortBy: 'catalog',
    librarySortDirection: 'asc',
    libraryView: 'grid'
});

const VALID_SORTS = new Set(['manual', 'name', 'type', 'size']);
const VALID_DIRECTIONS = new Set(['asc', 'desc']);
const VALID_LIBRARY_SORTS = new Set(['catalog', 'name', 'type']);
const VALID_LIBRARY_VIEWS = new Set(['grid', 'list']);

function normalizeViewPreferences(value = {}) {
    return {
        includeObjects: typeof value.includeObjects === 'boolean'
            ? value.includeObjects
            : DEFAULT_OBJECTS_MENU_VIEW.includeObjects,
        includeFiles: typeof value.includeFiles === 'boolean'
            ? value.includeFiles
            : DEFAULT_OBJECTS_MENU_VIEW.includeFiles,
        includePlayers: typeof value.includePlayers === 'boolean'
            ? value.includePlayers
            : DEFAULT_OBJECTS_MENU_VIEW.includePlayers,
        includeOtherEntities: typeof value.includeOtherEntities === 'boolean'
            ? value.includeOtherEntities
            : DEFAULT_OBJECTS_MENU_VIEW.includeOtherEntities,
        includeBones: typeof value.includeBones === 'boolean'
            ? value.includeBones : DEFAULT_OBJECTS_MENU_VIEW.includeBones,
        issuesOnly: typeof value.issuesOnly === 'boolean'
            ? value.issuesOnly
            : DEFAULT_OBJECTS_MENU_VIEW.issuesOnly,
        showTags: typeof value.showTags === 'boolean'
            ? value.showTags
            : DEFAULT_OBJECTS_MENU_VIEW.showTags,
        showMediaActivity: typeof value.showMediaActivity === 'boolean'
            ? value.showMediaActivity
            : DEFAULT_OBJECTS_MENU_VIEW.showMediaActivity,
        highlightOnHover: typeof value.highlightOnHover === 'boolean'
            ? value.highlightOnHover
            : DEFAULT_OBJECTS_MENU_VIEW.highlightOnHover,
        sortBy: VALID_SORTS.has(value.sortBy)
            ? value.sortBy
            : DEFAULT_OBJECTS_MENU_VIEW.sortBy,
        sortDirection: VALID_DIRECTIONS.has(value.sortDirection)
            ? value.sortDirection
            : DEFAULT_OBJECTS_MENU_VIEW.sortDirection,
        librarySortBy: VALID_LIBRARY_SORTS.has(value.librarySortBy)
            ? value.librarySortBy
            : DEFAULT_OBJECTS_MENU_VIEW.librarySortBy,
        librarySortDirection: VALID_DIRECTIONS.has(value.librarySortDirection)
            ? value.librarySortDirection
            : DEFAULT_OBJECTS_MENU_VIEW.librarySortDirection,
        libraryView: VALID_LIBRARY_VIEWS.has(value.libraryView)
            ? value.libraryView
            : DEFAULT_OBJECTS_MENU_VIEW.libraryView
    };
}

function cloneSerializable(value, fallback = null) {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch (error) {
        return fallback;
    }
}

function findParentAttachment(entity, { activeOnly = false } = {}) {
    return (entity?.data?.components || []).find((component) =>
        component?.type === PARENT_ATTACHMENT_TYPE
        && (component.version === undefined || component.version === 1)
        && (!activeOnly || component.enabled !== false)
    ) || null;
}

export function getEntityHierarchyParentId(entity) {
    const component = findParentAttachment(entity, { activeOnly: true });
    return String(component?.properties?.parentObjectId || '').trim() || null;
}

// User filtering is a hierarchy scope: a user's attached objects keep their
// place even when their own category is switched off. A matching user name
// also carries its subtree through search; matching one child keeps its user
// and intermediate parents for context. Explicit bone/problem filters remain
// independent, and no registry or API visibility is changed.
export function filterObjectMenuHierarchy(current, preferences, { query = '', annotations = false, hasIssues = () => true } = {}) {
    const byId = new Map(current.map(entity => [String(entity.id), entity])), children = new Map();
    for (const entity of current) {
        const parent = getEntityHierarchyParentId(entity);
        if (!parent || !byId.has(parent)) continue;
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(String(entity.id));
    }
    const subtree = roots => {
        const result = new Set(roots), queue = [...result];
        for (let i = 0; i < queue.length; i++) for (const id of children.get(queue[i]) || []) {
            if (!result.has(id)) { result.add(id); queue.push(id); }
        }
        return result;
    };
    const users = !annotations && preferences.includePlayers
        ? current.filter(entity => entity.type === 'core:avatar') : [];
    const userTree = subtree(users.map(entity => String(entity.id)));
    const matchingUserTree = subtree(users.filter(entity => matchesEntityQuery(entity, query)).map(entity => String(entity.id)));
    const categoryEnabled = category => category === 'player' ? preferences.includePlayers
        : category === 'file' ? preferences.includeFiles : category === 'other' ? preferences.includeOtherEntities : preferences.includeObjects;
    const eligible = current.filter(entity => (annotations ? entity.type === 'core:stroke'
        : categoryEnabled(getEntityCategory(entity)) || userTree.has(String(entity.id)))
        && (preferences.includeBones || !getBoneObjectBinding(entity))
        && (!preferences.issuesOnly || hasIssues(entity)));
    const eligibleIds = new Set(eligible.map(entity => String(entity.id)));
    const matching = new Set(eligible.filter(entity => matchingUserTree.has(String(entity.id)) || matchesEntityQuery(entity, query)).map(entity => String(entity.id)));
    for (const id of [...matching]) {
        if (!userTree.has(id)) continue;
        let parent = getEntityHierarchyParentId(byId.get(id));
        const visited = new Set([id]);
        while (parent && !visited.has(parent) && userTree.has(parent)) {
            visited.add(parent);
            if (eligibleIds.has(parent)) matching.add(parent);
            parent = getEntityHierarchyParentId(byId.get(parent));
        }
    }
    return eligible.filter(entity => matching.has(String(entity.id)));
}

/**
 * Return a deterministic depth-first hierarchy without trusting malformed
 * attachment cycles. Search/filtering can remove a parent; its visible child
 * then becomes a root until that parent is visible again.
 */
export function arrangeObjectMenuHierarchy(entities, { boneOrder = false, manualOrder = [] } = {}) {
    const ordered = [...entities];
    const byId = new Map(ordered.map((entity) => [String(entity.id), entity]));
    const parentById = new Map();

    for (const entity of ordered) {
        const id = String(entity.id);
        const parentId = getEntityHierarchyParentId(entity);
        if (!parentId || parentId === id || !byId.has(parentId)) continue;

        // Suppress this edge if following the authored parent chain reaches
        // the child again. Both halves of a malformed cycle therefore render
        // safely as roots and remain available for repair.
        const visited = new Set([id]);
        let cursor = parentId;
        let cyclic = false;
        while (cursor && byId.has(cursor)) {
            if (visited.has(cursor)) {
                cyclic = true;
                break;
            }
            visited.add(cursor);
            cursor = getEntityHierarchyParentId(byId.get(cursor));
        }
        if (!cyclic) parentById.set(id, parentId);
    }

    const children = new Map();
    for (const entity of ordered) {
        const parentId = parentById.get(String(entity.id));
        if (!parentId) continue;
        if (!children.has(parentId)) children.set(parentId, []);
        children.get(parentId).push(entity);
    }

    // Default/manual view keeps generated bone siblings in source rig order.
    // Reorder only their own slots so props and explicitly ordered rows retain
    // the viewer's choices. Name/type/size views keep their selected sort.
    if (boneOrder) {
        const ranked = new Set(manualOrder.map(String));
        const reorder = siblings => {
            const groups = new Map();
            siblings.forEach((entity, index) => {
                const origin = entity.data?.boneAnchorOrigin, binding = getBoneObjectBinding(entity);
                if (ranked.has(String(entity.id)) || !binding || !Number.isSafeInteger(origin?.order)) return;
                const key = JSON.stringify([binding.modelObjectId, origin.kind]);
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push({ entity, index });
            });
            for (const group of groups.values()) {
                const sorted = [...group].sort((a, b) => a.entity.data.boneAnchorOrigin.order - b.entity.data.boneAnchorOrigin.order);
                group.forEach(({ index }, i) => { siblings[index] = sorted[i].entity; });
            }
        };
        for (const siblings of children.values()) reorder(siblings);
        // A filtered-out model root can leave several bone roots at top level.
        const roots = ordered.filter(entity => !parentById.has(String(entity.id)));
        reorder(roots);
        let index = 0;
        for (let i = 0; i < ordered.length; i++) if (!parentById.has(String(ordered[i].id))) ordered[i] = roots[index++];
    }

    const result = [];
    const rendered = new Set();
    const append = (root, rootDepth) => {
        const stack = [{ entity: root, depth: rootDepth }];
        while (stack.length) {
            const { entity, depth } = stack.pop();
            const id = String(entity.id);
            if (rendered.has(id)) continue;
            rendered.add(id);
            result.push({ entity, depth, parentId: parentById.get(id) || null });
            const nested = children.get(id) || [];
            for (let index = nested.length - 1; index >= 0; index--) {
                stack.push({ entity: nested[index], depth: depth + 1 });
            }
        }
    };
    for (const entity of ordered) {
        if (!parentById.has(String(entity.id))) append(entity, 0);
    }
    for (const entity of ordered) append(entity, 0);
    return result;
}

function snapshotTransform(entity) {
    const read = (source, key, fallback) => {
        const value = Number(source?.[key]);
        return Number.isFinite(value) ? value : fallback;
    };
    return {
        position: {
            x: read(entity?.position, 'x', 0),
            y: read(entity?.position, 'y', 0),
            z: read(entity?.position, 'z', 0)
        },
        rotation: {
            x: read(entity?.rotation, 'x', 0),
            y: read(entity?.rotation, 'y', 0),
            z: read(entity?.rotation, 'z', 0),
            order: entity?.rotation?.order || 'XYZ'
        },
        scale: {
            x: read(entity?.scale, 'x', 1),
            y: read(entity?.scale, 'y', 1),
            z: read(entity?.scale, 'z', 1)
        }
    };
}

function setVector(target, value, defaults) {
    if (!target || !value) return;
    const x = Number.isFinite(Number(value.x)) ? Number(value.x) : defaults.x;
    const y = Number.isFinite(Number(value.y)) ? Number(value.y) : defaults.y;
    const z = Number.isFinite(Number(value.z)) ? Number(value.z) : defaults.z;
    if (typeof target.set === 'function') target.set(x, y, z);
    else Object.assign(target, { x, y, z });
}

function setRotation(target, value) {
    if (!target || !value) return;
    const x = Number.isFinite(Number(value.x)) ? Number(value.x) : 0;
    const y = Number.isFinite(Number(value.y)) ? Number(value.y) : 0;
    const z = Number.isFinite(Number(value.z)) ? Number(value.z) : 0;
    const order = value.order || target.order || 'XYZ';
    if (typeof target.set === 'function') target.set(x, y, z, order);
    else Object.assign(target, { x, y, z, order });
}

function compareText(a, b) {
    return String(a || '').localeCompare(String(b || ''), undefined, {
        sensitivity: 'base',
        numeric: true
    });
}

export function getEntityFileSize(entity) {
    if (entity?.type !== 'core:file') return null;
    const size = entity?.data?.size;
    return typeof size === 'number' && Number.isFinite(size) && size >= 0
        ? size
        : null;
}

export function formatFileSize(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;

    const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
    let value = bytes;
    let unit = -1;
    do {
        value /= 1024;
        unit++;
    } while (value >= 1024 && unit < units.length - 1);

    const rounded = value >= 100 ? Math.round(value) : +value.toFixed(1);
    return `${rounded} ${units[unit]}`;
}

function unquote(value) {
    const text = String(value || '').trim();
    return text.startsWith('"') && text.endsWith('"')
        ? text.slice(1, -1)
        : text;
}

export function getEntityLabel(entity) {
    const typeName = String(entity?.type || 'entity').split(':').pop() || 'entity';
    const libraryLabel = BASIC_OBJECT_LIBRARY_ITEMS.find((item) => item.type === entity?.type)?.label;
    const displayLabel = typeof entity?.data?.displayLabel === 'string'
        ? entity.data.displayLabel.trim().slice(0, 128)
        : '';
    return displayLabel
        || entity?.data?.name
        || entity?.data?.title
        || libraryLabel
        || typeName.charAt(0).toUpperCase() + typeName.slice(1);
}

export function getEntityTags(entity) {
    const rawTags = [];
    const tags = entity?.data?.tags;
    if (Array.isArray(tags)) rawTags.push(...tags);
    else if (typeof tags === 'string') rawTags.push(...tags.split(','));

    const tag = entity?.data?.tag;
    if (Array.isArray(tag)) rawTags.push(...tag);
    else if (typeof tag === 'string') rawTags.push(...tag.split(','));

    const unique = new Map();
    for (const raw of rawTags) {
        if (typeof raw !== 'string') continue;
        const clean = raw.trim();
        if (!clean) continue;
        const key = clean.toLocaleLowerCase();
        if (!unique.has(key)) unique.set(key, clean);
    }
    return [...unique.values()];
}

function fileMediaKind(entity) {
    if (entity?.type !== 'core:file') return null;
    // Deliberately the same raw mimeType test FileEntity.isMediaFile() uses,
    // so the row indicator and the Play/Pause action always agree.
    const mimeType = String(entity?.data?.mimeType || '').toLocaleLowerCase();
    if (mimeType.startsWith('video/')) return 'video';
    if (mimeType.startsWith('audio/')) return 'audio';
    return null;
}

/**
 * Summarize what an entity can play and whether anything is playing right now.
 *
 * `resolveComponentPlayback(componentId, component)` supplies the runtime
 * playback state of one media component. It stays injected so this helper
 * remains a pure function of entity data plus that lookup.
 */
export function describeEntityMedia(entity, resolveComponentPlayback = null) {
    const available = new Set();
    const active = new Set();

    const fileKind = fileMediaKind(entity);
    if (fileKind) {
        available.add(fileKind);
        // The media element is lazy: an untouched file reports "not playing"
        // rather than creating one just to answer the hierarchy.
        if (entity.isMediaPlaying?.() === true) active.add(fileKind);
    }

    for (const component of entity?.data?.components || []) {
        const kind = MEDIA_COMPONENT_KINDS[component?.type];
        if (!kind || component?.enabled === false) continue;
        available.add(kind);
        const playback = resolveComponentPlayback?.(component.id, component) || null;
        if (playback?.available === true
            && playback.paused !== true
            && playback.ended !== true) {
            active.add(kind);
        }
    }

    const playing = active.size > 0;
    const kinds = playing ? active : available;
    return {
        media: available.size > 0,
        playing,
        kind: kinds.size > 1 ? 'media' : [...kinds][0] || null
    };
}

export function mediaActivityLabel({ playing, kind } = {}) {
    return `${MEDIA_KIND_LABELS[kind] || MEDIA_KIND_LABELS.media} is ${playing ? 'playing' : 'not playing'}`;
}

export function getEntityCategory(entity) {
    if (entity?.type === 'core:avatar') return 'player';
    if (FILE_ENTITY_TYPES.has(entity?.type)) return 'file';
    if (CORE_OBJECT_TYPES.has(entity?.type)) return 'object';
    return 'other';
}

export function matchesEntityQuery(entity, query, label = getEntityLabel(entity)) {
    const normalized = String(query || '').trim().toLocaleLowerCase();
    if (!normalized) return true;

    // Supports quoted scoped values such as tag:"level design" as well as
    // lightweight game-engine filters: tag:interactive, type:file, #favorite.
    const tokens = normalized.match(/[^\s"]+:"[^"]*"|"[^"]*"|\S+/g) || [];
    const type = String(entity?.type || '').toLocaleLowerCase();
    const shortType = type.split(':').pop() || type;
    const id = String(entity?.id || '').toLocaleLowerCase();
    const owner = String(entity?.data?.owner || '').toLocaleLowerCase();
    const displayLabel = typeof entity?.data?.displayLabel === 'string'
        ? entity.data.displayLabel.trim().slice(0, 128).toLocaleLowerCase()
        : '';
    const fileName = String(entity?.data?.name || entity?.data?.fileName || '')
        .toLocaleLowerCase();
    const mimeType = String(entity?.data?.mimeType || entity?.data?.type || '')
        .toLocaleLowerCase();
    const extension = fileName.includes('.') ? fileName.split('.').pop() : '';
    const isFile = FILE_ENTITY_TYPES.has(entity?.type);
    const tags = getEntityTags(entity).map((tag) => tag.toLocaleLowerCase());
    const searchable = [
        label, displayLabel, type, shortType, id, owner, fileName, mimeType, extension, ...tags
    ]
        .join(' ')
        .toLocaleLowerCase();

    return tokens.every((rawToken) => {
        if (rawToken.startsWith('#')) {
            const value = unquote(rawToken.slice(1));
            return value ? tags.some((tag) => tag.includes(value)) : tags.length > 0;
        }

        const separator = rawToken.indexOf(':');
        if (separator > 0) {
            const scope = rawToken.slice(0, separator);
            const value = unquote(rawToken.slice(separator + 1));
            if (scope === 'tag') {
                return value ? tags.some((tag) => tag.includes(value)) : tags.length > 0;
            }
            if (scope === 'type') {
                return value ? type.includes(value) || shortType.includes(value) : !!type;
            }
            if (scope === 'file') {
                return isFile && (!value || [fileName, mimeType, extension]
                    .some((candidate) => candidate.includes(value)));
            }
            if (scope === 'mime') return isFile && (!value || mimeType.includes(value));
            if (scope === 'ext') return isFile && (!value || extension.includes(value));
            if (scope === 'id') return value ? id.includes(value) : !!id;
            if (scope === 'owner') return value ? owner.includes(value) : !!owner;
            if (scope === 'label') {
                return value ? displayLabel.includes(value) : !!displayLabel;
            }
        }

        const value = unquote(rawToken);
        return !value || searchable.includes(value);
    });
}

export function sortObjectMenuEntities(entities, preferences, labelFor = getEntityLabel) {
    const direction = preferences?.sortDirection === 'desc' ? -1 : 1;
    const sortBy = VALID_SORTS.has(preferences?.sortBy) ? preferences.sortBy : 'name';
    const manualOrder = Array.isArray(preferences?.manualOrder)
        ? preferences.manualOrder.map(String)
        : [];
    const manualRanks = new Map(manualOrder.map((id, index) => [id, index]));

    return [...entities].sort((a, b) => {
        const labelA = labelFor(a);
        const labelB = labelFor(b);
        const typeA = String(a?.type || '');
        const typeB = String(b?.type || '');

        if (sortBy === 'manual') {
            const rankA = manualRanks.get(String(a?.id));
            const rankB = manualRanks.get(String(b?.id));
            const rankedA = rankA !== undefined;
            const rankedB = rankB !== undefined;
            if (rankedA !== rankedB) return rankedA ? -1 : 1;
            if (rankedA && rankA !== rankB) return rankA - rankB;

            let result = compareText(labelA, labelB);
            if (result === 0) result = compareText(typeA, typeB);
            if (result === 0) result = compareText(a?.id, b?.id);
            return result;
        }

        if (sortBy === 'size') {
            const sizeA = getEntityFileSize(a);
            const sizeB = getEntityFileSize(b);
            const hasSizeA = sizeA !== null;
            const hasSizeB = sizeB !== null;

            // Unknown sizes and non-file entities stay after sized files in
            // either direction, so descending does not surface unrelated
            // objects above the largest files.
            if (hasSizeA !== hasSizeB) return hasSizeA ? -1 : 1;
            if (hasSizeA && sizeA !== sizeB) return (sizeA - sizeB) * direction;

            let result = compareText(labelA, labelB);
            if (result === 0) result = compareText(typeA, typeB);
            if (result === 0) result = compareText(a?.id, b?.id);
            return result * direction;
        }

        let result = sortBy === 'type'
            ? compareText(typeA, typeB)
            : compareText(labelA, labelB);
        if (result === 0) {
            result = sortBy === 'type'
                ? compareText(labelA, labelB)
                : compareText(typeA, typeB);
        }
        if (result === 0) result = compareText(a?.id, b?.id);
        return result * direction;
    });
}

export function sortObjectLibraryItems(items, {
    sortBy = DEFAULT_OBJECTS_MENU_VIEW.librarySortBy,
    sortDirection = DEFAULT_OBJECTS_MENU_VIEW.librarySortDirection
} = {}) {
    const source = [...(items || [])];
    if (sortBy === 'catalog') return source;
    const direction = sortDirection === 'desc' ? -1 : 1;
    return source.sort((left, right) => {
        let result = sortBy === 'type'
            ? compareText(left?.type, right?.type)
            : compareText(left?.label, right?.label);
        if (result === 0) result = compareText(left?.label, right?.label);
        if (result === 0) result = compareText(left?.type, right?.type);
        return result * direction;
    });
}

/**
 * Describe recoverable entity problems without turning intentional states
 * such as hidden objects, disabled components, or in-progress transfers into
 * false alarms.
 */
export function describeEntityIssues(entity, {
    getEntity = null,
    getComponentStatus = null
} = {}) {
    if (!entity || entity.data?.listOnly) return [];
    const issues = [];
    const add = (message) => {
        const clean = String(message || '').trim().slice(0, 240);
        if (clean && !issues.includes(clean)) issues.push(clean);
    };

    if (!entity.mesh) add('Object is not rendering');

    const parentId = getEntityHierarchyParentId(entity);
    if (parentId && typeof getEntity === 'function' && !getEntity(parentId)) {
        add(`Parent object '${parentId}' is missing`);
    }

    if (entity.type === 'core:file') {
        const state = String(entity.data?.state || '').toLowerCase();
        if (state === 'remote') add('File content is not available locally');
        else if (state === 'unavailable') add('File content is unavailable');
        else if (state === 'failed') add('File transfer failed');
    }

    for (const key of ['renderError', 'loadError']) {
        if (entity.data?.[key]) add(entity.data[key]);
    }

    if (typeof getComponentStatus === 'function') {
        for (const component of entity.data?.components || []) {
            if (!component || component.enabled === false) continue;
            let status = null;
            try {
                status = getComponentStatus(component);
            } catch (error) {
                add(error?.message || 'Component status is unavailable');
                continue;
            }
            if (!status) continue;
            const state = String(status.state || '').toLowerCase();
            if (!['error', 'unknown', 'unsupported', 'missing', 'blocked'].includes(state)
                && !status.error) continue;
            add(status.message || status.error ||
                `Component '${component.type || component.id || 'unknown'}' has an issue`);
        }
    }
    return issues;
}

export class ObjectsMenu {
    constructor(grid, windowManager) {
        this.grid = grid;
        this.windowManager = windowManager;
        this.preferences = { ...DEFAULT_OBJECTS_MENU_VIEW };
        this.manualOrder = [];
        this._refreshTimer = null;
        this._mediaElapsed = 0;
        this._issueElapsed = 0;
        this._presenceApi = null;
        this._filesApi = null;
        this._localSelection = new Map();
        this._hoverHighlight = null;
        this._draggedEntityIds = [];
        this._listMarquee = null;
        this._rootSerial = 0;
    }

    init() {
        this._injectStyles();

        const storage = this.grid.modules.get('core.storage');
        this.preferences = normalizeViewPreferences(
            storage?.api?.get?.(OBJECTS_MENU_VIEW_KEY, DEFAULT_OBJECTS_MENU_VIEW)
        );
        const savedOrder = storage?.api?.get?.(OBJECTS_MENU_ORDER_KEY, []);
        this.manualOrder = Array.isArray(savedOrder)
            ? [...new Set(savedOrder.map(String).filter(Boolean))]
            : [];

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('KeyO', 'toggleObjectsMenu');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleObjectsMenu', this._toggleHandler);
        }

        this._disposeKind = this.windowManager?.registerKind?.(
            'objects-menu', () => this._buildOptions());

        // Every copy is refreshed from live entity state. Each root keeps its
        // own query, so rebuilding rows never destroys search focus or text.
        this._refreshHandler = () => this._scheduleRefresh();
        this.grid.modules.on('entity:spawned', this._refreshHandler);
        this.grid.modules.on('entity:removed', this._refreshHandler);
        this.grid.modules.on('entity:changed', this._refreshHandler);
        this.grid.modules.on('component:changed', this._refreshHandler);
        this.grid.modules.on('component:definitions-changed', this._refreshHandler);
        this.grid.modules.on('space:loaded', this._refreshHandler);
        this.grid.modules.on('layer:changed', this._refreshHandler);
        this.grid.modules.on('context:changed', this._refreshHandler);
        this.grid.modules.on('space:components-changed', this._refreshHandler);
        this.grid.modules.on('permissions:changed', this._refreshHandler);
        this.grid.modules.on('module:loaded', ({ id }) => {
            if (id === 'core.presence') {
                this._bindPresence();
                this._scheduleRefresh();
            } else if (id === 'core.files') {
                this._bindFiles();
                this._scheduleRefresh();
            }
        });
        this.grid.modules.on('module:before-unload', ({ id }) => {
            if (id === 'core.presence') this._unbindPresence();
            else if (id === 'core.files') this._unbindFiles();
        });
        this.grid.modules.on('settings:changed', ({ key, value } = {}) => {
            if (key !== SELECTION_HIGHLIGHT_COLOR_SETTING || !this._hoverHighlight) return;
            this._hoverHighlight.helper?.material?.color?.set?.(
                selectionColorNumber(value, DEFAULT_SELECTION_HIGHLIGHT_COLOR)
            );
        });
        this._bindPresence();
        this._bindFiles();
    }

    _injectStyles() {
        if (document.getElementById('objects-menu-styles')) return;
        const style = document.createElement('style');
        style.id = 'objects-menu-styles';
        style.textContent = `
            .objects-menu-root {
                display: flex;
                flex-direction: column;
                gap: 8px;
                height: 100%;
                min-height: 0;
                color: #e7e7ee;
                font-size: 12px;
            }
            .objects-menu-tabs {
                display: flex;
                align-items: center;
                gap: 2px;
                padding: 5px 10px 0;
                border-bottom: 1px solid #3a3a4a;
                flex: 0 0 auto;
                overflow-x: auto;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
            }
            .objects-menu-tabs::-webkit-scrollbar { height: 4px; }
            .objects-menu-tabs::-webkit-scrollbar-thumb { background: #555; border-radius: 2px; }
            .objects-menu-tab {
                appearance: none;
                background: transparent;
                color: #888;
                border: 0;
                flex: 0 0 auto;
                white-space: nowrap;
                border-bottom: 2px solid transparent;
                font: inherit;
                padding: 5px 9px 6px;
                cursor: pointer;
            }
            .objects-menu-tab:hover { color: #ddd; }
            .objects-menu-tab[aria-selected="true"] {
                color: #fff;
                border-bottom-color: #6366f1;
            }
            .objects-menu-tab:focus-visible {
                outline: 2px solid rgba(68,170,255,0.72);
                outline-offset: 1px;
            }
            .objects-menu-panel {
                display: flex;
                flex: 1 1 auto;
                flex-direction: column;
                gap: 8px;
                min-height: 0;
            }
            .objects-menu-panel[hidden] { display: none; }
            .objects-menu-library {
                overflow-y: auto;
                padding: 2px 12px 10px;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
            }
            .objects-menu-library-toolbar {
                display: flex;
                align-items: center;
                gap: 6px;
                min-height: 32px;
            }
            .objects-menu-library-heading {
                flex: 1 1 auto;
                min-width: 0;
                margin: 0 2px;
                color: #d9d9e2;
                font: 650 12px system-ui, sans-serif;
            }
            .objects-menu-library-control {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 5px;
                height: 30px;
                box-sizing: border-box;
                padding: 0 8px;
                border: 1px solid rgba(255,255,255,0.13);
                border-radius: 6px;
                background: rgba(255,255,255,0.045);
                color: #b9b9c5;
                cursor: pointer;
                font: 600 10px system-ui, sans-serif;
            }
            .objects-menu-library-control:hover,
            .objects-menu-library-control.active {
                color: #fff;
                border-color: rgba(68,170,255,0.58);
                background: rgba(68,170,255,0.13);
            }
            .objects-menu-library-control svg { width: 13px; height: 13px; }
            .objects-menu-library-view-button {
                width: 30px;
                flex: 0 0 30px;
                padding: 0;
            }
            .objects-menu-library-detail {
                margin: 0 2px 11px;
                color: #858594;
                font: 10px/1.45 system-ui, sans-serif;
            }
            .objects-menu-library-grid {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: 7px;
            }
            .objects-menu-library-grid[data-view="list"] {
                grid-template-columns: minmax(0, 1fr);
                gap: 5px;
            }
            .objects-menu-library-grid[data-view="list"] .objects-menu-library-item {
                min-height: 48px;
                padding: 6px 8px;
            }
            .objects-menu-library-grid[data-view="list"] .objects-menu-library-icon {
                width: 30px;
                height: 30px;
            }
            .objects-menu-library-item {
                display: grid;
                grid-template-columns: 34px minmax(0, 1fr) 16px;
                align-items: center;
                gap: 8px;
                min-height: 58px;
                box-sizing: border-box;
                padding: 8px;
                border: 1px solid rgba(255,255,255,0.1);
                border-radius: 8px;
                background: rgba(255,255,255,0.035);
                color: #e4e4ea;
                cursor: pointer;
                text-align: left;
            }
            .objects-menu-library-item:hover:not(:disabled),
            .objects-menu-library-item:focus-visible {
                border-color: rgba(68,170,255,0.52);
                background: rgba(68,170,255,0.11);
            }
            .objects-menu-library-item:focus-visible {
                outline: 2px solid rgba(68,170,255,0.62);
                outline-offset: 1px;
            }
            .objects-menu-library-item:disabled {
                cursor: not-allowed;
                opacity: 0.45;
            }
            .objects-menu-library-item.busy { cursor: progress; }
            .objects-menu-library-icon {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 34px;
                height: 34px;
                border-radius: 7px;
                background: rgba(0,0,0,0.26);
                font-size: 18px;
            }
            .objects-menu-library-copy {
                min-width: 0;
            }
            .objects-menu-library-name {
                display: block;
                overflow: hidden;
                color: #efeff4;
                font: 650 11px system-ui, sans-serif;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .objects-menu-library-description {
                display: block;
                overflow: hidden;
                margin-top: 3px;
                color: #838391;
                font: 9px system-ui, sans-serif;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .objects-menu-library-add {
                color: #70bdff;
                font: 500 18px/1 system-ui, sans-serif;
                text-align: center;
            }
            .objects-menu-library-permission {
                margin: 11px 2px 0;
                padding: 8px 9px;
                border: 1px solid rgba(255,190,92,0.25);
                border-radius: 6px;
                background: rgba(255,190,92,0.08);
                color: #d7b778;
                font: 10px/1.4 system-ui, sans-serif;
            }
            .objects-menu-library-permission[hidden] { display: none; }
            .objects-menu-toolbar {
                display: flex;
                align-items: center;
                gap: 7px;
                flex: 0 0 auto;
                padding: 0 12px;
            }
            .objects-menu-search-wrap {
                display: flex;
                align-items: center;
                flex: 1;
                min-width: 0;
                height: 32px;
                border: 1px solid rgba(255,255,255,0.13);
                border-radius: 6px;
                background: rgba(0,0,0,0.24);
                transition: border-color 120ms ease, box-shadow 120ms ease;
            }
            .objects-menu-search-wrap:focus-within {
                border-color: rgba(68,170,255,0.75);
                box-shadow: 0 0 0 2px rgba(68,170,255,0.13);
            }
            .objects-menu-search-icon {
                flex: 0 0 auto;
                width: 14px;
                height: 14px;
                margin-left: 9px;
                color: #858594;
            }
            .objects-menu-search-icon svg { display: block; width: 14px; height: 14px; }
            .objects-menu-search {
                width: 100%;
                min-width: 0;
                height: 100%;
                box-sizing: border-box;
                border: 0;
                outline: 0;
                padding: 0 9px 0 7px;
                background: transparent;
                color: #f3f3f7;
                font: 12px system-ui, sans-serif;
            }
            .objects-menu-search::placeholder { color: #747481; }
            .objects-menu-search::-webkit-search-cancel-button { cursor: pointer; }
            .objects-menu-view-button {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 6px;
                height: 32px;
                box-sizing: border-box;
                padding: 0 9px;
                border: 1px solid rgba(255,255,255,0.13);
                border-radius: 6px;
                background: rgba(255,255,255,0.045);
                color: #b9b9c5;
                cursor: pointer;
                font: 600 11px system-ui, sans-serif;
            }
            .objects-menu-view-button:hover,
            .objects-menu-view-button.active {
                color: #fff;
                border-color: rgba(68,170,255,0.58);
                background: rgba(68,170,255,0.13);
            }
            .objects-menu-sort-direction-button {
                width: 32px;
                padding: 0;
                font-size: 16px;
            }
            .objects-menu-sort-direction-button:disabled {
                color: #626270;
                border-color: rgba(255,255,255,0.08);
                background: rgba(255,255,255,0.025);
                cursor: default;
            }
            .objects-menu-view-button svg { width: 14px; height: 14px; }
            .objects-menu-components-button {
                width: 32px;
                flex: 0 0 32px;
                padding: 0;
            }
            .objects-menu-components-button:disabled {
                color: #626270;
                border-color: rgba(255,255,255,0.08);
                background: rgba(255,255,255,0.025);
                cursor: default;
            }
            .objects-menu-summary {
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 8px;
                min-height: 16px;
                padding: 0 12px;
                color: #858594;
                font: 10px system-ui, sans-serif;
                letter-spacing: 0.02em;
            }
            .objects-menu-summary-count { color: #a9a9b6; }
            .objects-menu-summary-scope {
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                text-align: right;
            }
            .objects-menu-list {
                flex: 1 1 auto;
                min-height: 100px;
                overflow-y: auto;
                position: relative;
                /* Keep empty lanes beside rows for starting marquee selection. */
                padding: 1px 16px 10px;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
                outline: 0;
                user-select: none;
            }
            /* The list is a tab stop only so Select All has a home; a ring
               around the whole panel would read as a focused control. */
            .objects-menu-list:focus-visible {
                outline: 1px solid rgba(68,170,255,0.45);
                outline-offset: -2px;
            }
            .objects-menu-list::-webkit-scrollbar { width: 8px; }
            .objects-menu-list::-webkit-scrollbar-track { background: transparent; }
            .objects-menu-list::-webkit-scrollbar-thumb {
                background: #4a4a58;
                border-radius: 4px;
                border: 2px solid transparent;
                background-clip: padding-box;
            }
            .objects-menu-list::-webkit-scrollbar-thumb:hover {
                background: #66667a;
                background-clip: padding-box;
            }
            .objects-menu-row {
                display: grid;
                grid-template-columns: 16px 20px 20px 22px minmax(0, 1fr) auto 22px;
                align-items: center;
                gap: 5px;
                min-height: 43px;
                box-sizing: border-box;
                margin-bottom: 2px;
                padding: 5px 5px 5px 7px;
                border: 1px solid transparent;
                border-radius: 6px;
                outline: 0;
            }
            .objects-menu-row:hover,
            .objects-menu-row:focus-visible {
                border-color: rgba(68,170,255,0.2);
                background: rgba(68,170,255,0.1);
            }
            .objects-menu-row:focus-visible {
                box-shadow: inset 2px 0 0 #44aaff;
            }
            .objects-menu-row.selected {
                border-color: var(--grid-selection-highlight-color-58, rgba(68,170,255,0.58));
                background: var(--grid-selection-highlight-color-18, rgba(68,170,255,0.18));
                box-shadow: inset 2px 0 0 var(--grid-selection-highlight-color, #44aaff);
            }
            /* Playing rows keep their own accent after selection and focus so
               a selected or keyboard-focused row never loses its indicator. */
            .objects-menu-row.media-playing:not(.selected):not(:hover) {
                border-color: rgba(52,211,153,0.32);
                background: rgba(16,185,129,0.08);
            }
            .objects-menu-row.media-playing:not(.selected):not(:focus-visible) {
                box-shadow: inset 2px 0 0 rgba(52,211,153,0.8);
            }
            .objects-menu-row.media-playing .objects-menu-row-icon {
                background: rgba(16,185,129,0.16);
                box-shadow: 0 0 0 1px rgba(52,211,153,0.55);
            }
            .objects-menu-media {
                display: inline-flex;
                align-items: flex-end;
                flex: 0 0 auto;
                gap: 2px;
                height: 11px;
                box-sizing: border-box;
                padding: 0 3px 1px;
                border-radius: 3px;
                background: rgba(255,255,255,0.06);
                opacity: 0.45;
            }
            .objects-menu-media-bar {
                width: 2px;
                height: 4px;
                border-radius: 1px;
                background: #9494a1;
            }
            .objects-menu-media[data-playing="true"] {
                background: rgba(16,185,129,0.18);
                opacity: 1;
            }
            .objects-menu-media[data-playing="true"] .objects-menu-media-bar {
                background: #34d399;
                animation: objects-menu-media-pulse 900ms ease-in-out infinite;
            }
            .objects-menu-media[data-playing="true"] .objects-menu-media-bar:nth-child(2) {
                animation-delay: 150ms;
            }
            .objects-menu-media[data-playing="true"] .objects-menu-media-bar:nth-child(3) {
                animation-delay: 300ms;
            }
            .objects-menu-issue-badge {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                flex: 0 0 auto;
                min-width: 14px;
                height: 14px;
                box-sizing: border-box;
                padding: 0 3px;
                border: 1px solid rgba(251,191,36,0.42);
                border-radius: 4px;
                background: rgba(251,191,36,0.12);
                color: #fbbf24;
                font: 700 9px/1 system-ui, sans-serif;
            }
            .objects-menu-row.has-issues:not(.selected):not(:hover) {
                border-color: rgba(251,191,36,0.25);
                background: rgba(251,191,36,0.055);
            }
            @keyframes objects-menu-media-pulse {
                0%, 100% { height: 4px; }
                50% { height: 10px; }
            }
            @media (prefers-reduced-motion: reduce) {
                .objects-menu-media[data-playing="true"] .objects-menu-media-bar {
                    height: 7px;
                    animation: none;
                }
            }
            .objects-menu-row[data-depth]:not([data-depth="0"])::before {
                content: '';
                position: absolute;
                left: calc(var(--objects-tree-indent) - 4px);
                top: calc(50% - 14px);
                width: 4px;
                height: 14px;
                border-left: 1px solid rgba(148,163,184,0.3);
                border-bottom: 1px solid rgba(148,163,184,0.3);
                border-radius: 0 0 0 3px;
                pointer-events: none;
            }
            .objects-menu-row { position: relative; }
            .objects-menu-row.drag-source { opacity: 0.55; }
            .objects-menu-row.drag-target {
                border-color: #00e676;
                background: rgba(0,230,118,0.14);
                box-shadow: inset 0 0 0 1px rgba(0,230,118,0.3);
            }
            .objects-menu-row.drag-target-before {
                box-shadow: inset 0 3px 0 #818cf8;
            }
            .objects-menu-row.drag-target-after {
                box-shadow: inset 0 -3px 0 #818cf8;
            }
            .objects-menu-list.drag-root-target {
                outline: 1px dashed rgba(0,230,118,0.75);
                outline-offset: -3px;
                background: rgba(0,230,118,0.045);
            }
            .objects-menu-marquee { ${LIST_MARQUEE_CSS} }
            .objects-menu-row-lock,
            .objects-menu-row-lock-spacer,
            .objects-menu-row-visibility,
            .objects-menu-row-visibility-spacer {
                width: 20px;
                height: 22px;
                box-sizing: border-box;
            }
            .objects-menu-row-lock,
            .objects-menu-row-visibility {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                padding: 0;
                border: 1px solid transparent;
                border-radius: 4px;
                background: transparent;
                color: #737381;
                cursor: pointer;
                opacity: 0.48;
                transition: opacity 100ms ease, color 100ms ease,
                    background 100ms ease, border-color 100ms ease;
            }
            .objects-menu-row-lock svg,
            .objects-menu-row-visibility svg {
                width: 13px;
                height: 13px;
                pointer-events: none;
            }
            .objects-menu-row:hover .objects-menu-row-lock,
            .objects-menu-row:hover .objects-menu-row-visibility,
            .objects-menu-row-lock:focus-visible,
            .objects-menu-row-visibility:focus-visible { opacity: 0.92; }
            .objects-menu-row-lock:hover,
            .objects-menu-row-lock:focus-visible,
            .objects-menu-row-visibility:hover,
            .objects-menu-row-visibility:focus-visible {
                border-color: rgba(255,255,255,0.14);
                background: rgba(255,255,255,0.08);
                color: #f2f2f7;
                outline: 0;
            }
            .objects-menu-row-lock[aria-pressed="true"] {
                border-color: rgba(251,191,36,0.25);
                background: rgba(251,191,36,0.1);
                color: #f8cf6a;
                opacity: 1;
            }
            /* Hidden objects stay legible in the list, so the crossed-out eye is
               the only signal that they are not in the world right now. */
            .objects-menu-row-visibility[aria-pressed="true"] {
                border-color: rgba(96,165,250,0.28);
                background: rgba(59,130,246,0.14);
                color: #bfdbfe;
                opacity: 1;
            }
            .objects-menu-row-lock:disabled,
            .objects-menu-row-visibility:disabled {
                cursor: not-allowed;
                opacity: 0.28;
            }
            .objects-menu-row-expander,
            .objects-menu-row-expander-spacer {
                width: 16px;
                height: 22px;
                box-sizing: border-box;
            }
            .objects-menu-row-expander {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                padding: 0;
                border: 1px solid transparent;
                border-radius: 4px;
                background: transparent;
                color: #858594;
                cursor: pointer;
                opacity: 0.72;
                transition: opacity 100ms ease, color 100ms ease,
                    background 100ms ease, border-color 100ms ease;
            }
            .objects-menu-row-expander svg {
                width: 10px;
                height: 10px;
                pointer-events: none;
                transition: transform 120ms ease;
            }
            .objects-menu-row-expander[aria-expanded="false"] svg {
                transform: rotate(-90deg);
            }
            .objects-menu-row:hover .objects-menu-row-expander,
            .objects-menu-row-expander:focus-visible { opacity: 1; }
            .objects-menu-row-expander:hover,
            .objects-menu-row-expander:focus-visible {
                border-color: rgba(255,255,255,0.14);
                background: rgba(255,255,255,0.08);
                color: #f2f2f7;
                outline: 0;
            }
            .objects-menu-row-icon {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 20px;
                height: 20px;
                border-radius: 5px;
                background: rgba(255,255,255,0.055);
                font-size: 12px;
            }
            .objects-menu-row-main { min-width: 0; }
            .objects-menu-row-name {
                overflow: hidden;
                color: #eeeeF3;
                font-size: 12px;
                line-height: 16px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .objects-menu-row-meta {
                display: flex;
                align-items: center;
                gap: 5px;
                min-width: 0;
                min-height: 15px;
                overflow: hidden;
                color: #747481;
                font-size: 9px;
                line-height: 13px;
                white-space: nowrap;
            }
            .objects-menu-type {
                flex: 0 1 auto;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .objects-menu-file-size {
                flex: 0 0 auto;
                color: #9494a1;
                font-variant-numeric: tabular-nums;
            }
            .objects-menu-player-badge {
                flex: 0 0 auto;
                padding: 0 4px;
                border-radius: 3px;
                background: rgba(99,102,241,0.2);
                color: #aeb0ff;
                font-size: 8px;
                font-weight: 700;
                letter-spacing: 0.05em;
            }
            .objects-menu-tag {
                flex: 0 0 auto;
                max-width: 88px;
                overflow: hidden;
                padding: 0 4px;
                border: 0;
                border-radius: 3px;
                background: rgba(68,170,255,0.12);
                color: #8bcaff;
                cursor: pointer;
                font: 9px/13px system-ui, sans-serif;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .objects-menu-tag:hover { background: rgba(68,170,255,0.24); color: #cce9ff; }
            .objects-menu-position {
                color: #6f6f7b;
                font: 9px/12px ui-monospace, SFMono-Regular, Menlo, monospace;
                text-align: right;
                white-space: nowrap;
            }
            .objects-menu-row-action {
                width: 22px;
                height: 24px;
                padding: 0;
                border: 0;
                border-radius: 4px;
                background: transparent;
                color: #777785;
                cursor: pointer;
                font-size: 16px;
                line-height: 20px;
                opacity: 0.35;
            }
            .objects-menu-row:hover .objects-menu-row-action,
            .objects-menu-row:focus-within .objects-menu-row-action { opacity: 1; }
            .objects-menu-row-action:hover { background: rgba(255,255,255,0.08); color: #fff; }
            .objects-menu-empty {
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                min-height: 130px;
                padding: 20px;
                color: #858594;
                text-align: center;
            }
            .objects-menu-empty-icon { margin-bottom: 8px; font-size: 22px; opacity: 0.65; }
            .objects-menu-empty-title { color: #babac5; font-size: 12px; }
            .objects-menu-empty-detail { margin-top: 4px; font-size: 10px; line-height: 1.45; }
        `;
        document.head.appendChild(style);
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleObjectsMenu', this._toggleHandler);
            this._toggleHandler = null;
        }
        if (this._refreshTimer !== null) {
            clearTimeout(this._refreshTimer);
            this._refreshTimer = null;
        }
        this._clearHoverHighlight();
        this._listMarquee?.destroy();
        this._listMarquee = null;
        this._clearDragClasses();
        this._localSelection.clear();
        this._unbindPresence();
        this._unbindFiles();
        this._disposeKind?.();
        this._disposeKind = null;
        this._refreshHandler = null;
        document.getElementById('objects-menu-styles')?.remove();
    }

    toggle() {
        // O toggles the desktop copy only. A placed copy has an entityId and
        // remains in the world until explicitly retracted.
        const desktopWin = [...this.windowManager.windows].find(
            (win) => win.kind === 'objects-menu' && !win.entityId
        );
        if (desktopWin) {
            if (desktopWin.minimized) desktopWin.activate();
            else desktopWin.close();
            return;
        }

        this.windowManager.create({
            ...this._buildOptions(),
            x: window.innerWidth - 430,
            y: 70,
            kind: 'objects-menu',
            params: {}
        });
    }

    _buildOptions() {
        const root = document.createElement('div');
        root.className = 'objects-menu-root';
        root._objectsMenuState = {
            query: '',
            selectionAnchorId: null,
            collapsedEntityIds: new Set(),
            activeTab: 'objects'
        };

        const rootId = `objects-menu-${++this._rootSerial}`;
        const tabs = document.createElement('div');
        tabs.className = 'objects-menu-tabs';
        enableTabStripWheelScroll(tabs);
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', 'Objects window sections');

        const objectsTab = document.createElement('button');
        objectsTab.className = 'objects-menu-tab';
        objectsTab.type = 'button';
        objectsTab.dataset.tab = 'objects';
        objectsTab.textContent = 'Objects';
        objectsTab.id = `${rootId}-objects-tab`;
        objectsTab.setAttribute('role', 'tab');
        objectsTab.setAttribute('aria-controls', `${rootId}-objects-panel`);

        const libraryTab = document.createElement('button');
        libraryTab.className = 'objects-menu-tab';
        libraryTab.type = 'button';
        libraryTab.dataset.tab = 'library';
        libraryTab.textContent = 'Library';
        libraryTab.id = `${rootId}-library-tab`;
        libraryTab.setAttribute('role', 'tab');
        libraryTab.setAttribute('aria-controls', `${rootId}-library-panel`);

        const annotationsTab = document.createElement('button');
        annotationsTab.className = 'objects-menu-tab';
        annotationsTab.type = 'button';
        annotationsTab.dataset.tab = 'annotations';
        annotationsTab.textContent = 'Annotations';
        annotationsTab.id = `${rootId}-annotations-tab`;
        annotationsTab.setAttribute('role', 'tab');
        annotationsTab.setAttribute('aria-controls', `${rootId}-objects-panel`);

        const selectTab = (tab, focus = false) => this._setActiveTab(root, tab, { focus });
        objectsTab.addEventListener('click', () => selectTab('objects'));
        libraryTab.addEventListener('click', () => selectTab('library'));
        annotationsTab.addEventListener('click', () => selectTab('annotations'));
        const sectionTabs = [objectsTab, libraryTab, annotationsTab];
        for (const tab of sectionTabs) {
            tab.addEventListener('keydown', (event) => {
                let next = null;
                const index = sectionTabs.indexOf(tab);
                if (event.key === 'Home') next = 'objects';
                if (event.key === 'End') next = 'annotations';
                if (event.key === 'ArrowLeft') next = sectionTabs[(index + sectionTabs.length - 1) % sectionTabs.length].dataset.tab;
                if (event.key === 'ArrowRight') next = sectionTabs[(index + 1) % sectionTabs.length].dataset.tab;
                if (!next) return;
                event.preventDefault();
                selectTab(next, true);
            });
        }
        tabs.append(...sectionTabs);

        const objectsPanel = document.createElement('div');
        objectsPanel.className = 'objects-menu-panel objects-menu-objects-panel';
        objectsPanel.dataset.tab = 'objects';
        objectsPanel.id = `${rootId}-objects-panel`;
        objectsPanel.setAttribute('role', 'tabpanel');
        objectsPanel.setAttribute('aria-labelledby', objectsTab.id);

        const toolbar = document.createElement('div');
        toolbar.className = 'objects-menu-toolbar';

        const searchWrap = document.createElement('div');
        searchWrap.className = 'objects-menu-search-wrap';

        const searchIcon = document.createElement('span');
        searchIcon.className = 'objects-menu-search-icon';
        searchIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>';

        const search = document.createElement('input');
        search.className = 'objects-menu-search';
        search.type = 'search';
        search.placeholder = 'Search objects and files…';
        search.setAttribute('aria-label', 'Search objects, files, users, entity types, ids, or tags');
        search.title = 'Search names, types, ids, owners, tags, and files. Try file:pdf, mime:image, ext:glb, tag:favorite, or #interactive.';
        search.addEventListener('input', () => {
            root._objectsMenuState.query = search.value;
            this._renderRoot(root);
        });
        search.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape' || !search.value) return;
            event.preventDefault();
            event.stopPropagation();
            search.value = '';
            root._objectsMenuState.query = '';
            this._renderRoot(root);
        });
        searchWrap.append(searchIcon, search);

        const viewButton = document.createElement('button');
        viewButton.className = 'objects-menu-view-button';
        viewButton.type = 'button';
        viewButton.title = 'Choose what is listed and how it is sorted';
        viewButton.setAttribute('aria-label', 'Object list view and sort options');
        viewButton.innerHTML =
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
            '<path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h6M14 18h6"/>' +
            '<circle cx="16" cy="6" r="2"/><circle cx="8" cy="12" r="2"/><circle cx="12" cy="18" r="2"/></svg>' +
            '<span>View</span>';
        viewButton.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this._showViewMenu(viewButton);
        });

        const sortDirectionButton = document.createElement('button');
        sortDirectionButton.className =
            'objects-menu-view-button objects-menu-sort-direction-button';
        sortDirectionButton.type = 'button';
        sortDirectionButton.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (this.preferences.sortBy === 'manual') return;
            this._updatePreferences({
                sortDirection: this.preferences.sortDirection === 'asc' ? 'desc' : 'asc'
            });
        });

        const componentsButton = document.createElement('button');
        componentsButton.className =
            'objects-menu-view-button objects-menu-components-button';
        componentsButton.type = 'button';
        componentsButton.disabled = false;
        componentsButton.title = 'Open the Component List';
        componentsButton.setAttribute('aria-label', 'Open Component List');
        componentsButton.innerHTML =
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M8 4h8l4 4v8l-4 4H8l-4-4V8z"/>' +
            '<path d="M9 9h6M9 12h6M9 15h4"/></svg>';
        componentsButton.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const opened = this.grid.modules.get('core.components')?.api?.openComponentList?.();
            if (!opened) this._notify('The Component List is temporarily unavailable');
        });

        toolbar.append(searchWrap, viewButton, sortDirectionButton, componentsButton);

        const summary = document.createElement('div');
        summary.className = 'objects-menu-summary';
        const count = document.createElement('span');
        count.className = 'objects-menu-summary-count';
        const scope = document.createElement('span');
        scope.className = 'objects-menu-summary-scope';
        summary.append(count, scope);

        const list = document.createElement('div');
        list.className = 'objects-menu-list';
        list.setAttribute('role', 'tree');
        list.setAttribute('aria-label', 'Objects and users in the current space');
        list.setAttribute('aria-multiselectable', 'true');
        // The list itself is the tab stop so Ctrl/Cmd+A has somewhere to land
        // before any individual row has been focused.
        list.tabIndex = 0;
        list.title = 'Click to select, Shift or Ctrl/Cmd click to extend, Ctrl/Cmd+A for all. '
            + 'Drag from an unselected row or empty space to box-select. '
            + 'Drag selected rows to parent or reorder. Drop selected objects here to unparent them.';
        list.addEventListener('dragover', (event) => {
            if (event.target?.closest?.('.objects-menu-row')) return;
            const entityIds = this._readDraggedEntityIds(event.dataTransfer);
            if (!entityIds.length) return;
            this._clearDropTargets();
            list.classList.remove('drag-root-target');
            const insertion = this._listInsertionAtY(list, event.clientY);
            if (insertion && !this._canInsertEntityIds(entityIds, insertion.targetId)) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
            if (insertion) insertion.row.classList.add(`drag-target-${insertion.after ? 'after' : 'before'}`);
            else list.classList.add('drag-root-target');
        });
        list.addEventListener('dragleave', (event) => {
            if (event.relatedTarget && list.contains(event.relatedTarget)) return;
            list.classList.remove('drag-root-target');
            this._clearDropTargets();
        });
        list.addEventListener('drop', (event) => {
            if (event.target?.closest?.('.objects-menu-row')) return;
            const entityIds = this._readDraggedEntityIds(event.dataTransfer);
            if (!entityIds.length) return;
            event.preventDefault();
            event.stopPropagation();
            list.classList.remove('drag-root-target');
            const insertion = this._listInsertionAtY(list, event.clientY);
            const parentId = insertion
                ? getEntityHierarchyParentId(this._getEntity(insertion.targetId)) || null : null;
            this._queueHierarchyDrop(entityIds, parentId, insertion);
        });
        list.addEventListener('pointerdown', (event) => {
            // A completed box drag may produce a click; only the next press
            // should restore ordinary row-click selection.
            root._objectsMenuState.suppressSelectionClick = false;
            // Touch pans belong to the scrolling list, including empty space.
            // Starting a marquee here would compete with native scrolling.
            if (event.pointerType === 'touch') return;
            if (event.button !== 0 || event.target?.closest?.('button, input, select, textarea')) return;
            const row = event.target?.closest?.('.objects-menu-row');
            if (row && this._selectionMap().has(String(row.dataset.entityId))) return;
            list.focus?.();
            this._startMarquee(event, list, { clearOnClick: !row });
        });
        list.addEventListener('contextmenu', (event) => {
            if (event.target?.closest?.('.objects-menu-row')) return;
            event.preventDefault();
            event.stopPropagation();
            this._showListMenu(event, root);
        });

        const annotationTools = document.createElement('div');
        annotationTools.dataset.annotationTools = '';
        annotationTools.style.cssText = 'padding:0 12px;';
        const pointerTools = document.createElement('button');
        pointerTools.className = 'objects-menu-library-control';
        pointerTools.type = 'button';
        pointerTools.textContent = 'Pointer Tools';
        pointerTools.addEventListener('click', () => this.grid.modules.get('core.ui')?.api?.openPointerTools?.());
        const annotationHint = document.createElement('p');
        annotationHint.textContent = 'Drawings are saved world objects. Assign Draw to a mouse button in Pointer Tools, then draw in the world.';
        annotationHint.style.cssText = 'font:11px/1.5 system-ui;color:#aaa;margin:8px 0;';
        annotationTools.append(pointerTools, annotationHint);
        objectsPanel.append(annotationTools, toolbar, summary, list);
        const libraryPanel = this._buildLibraryPanel(root);
        libraryPanel.dataset.tab = 'library';
        libraryPanel.id = `${rootId}-library-panel`;
        libraryPanel.setAttribute('role', 'tabpanel');
        libraryPanel.setAttribute('aria-labelledby', libraryTab.id);
        root.append(tabs, objectsPanel, libraryPanel);
        // Form controls, rows, and tag/action buttons own their keystrokes.
        // Do not let O/WASD/Space bubble into InputController while this
        // hierarchy has keyboard focus.
        root.addEventListener('keydown', (event) => {
            event.stopPropagation();
            if (objectsPanel.contains(event.target)) {
                this._handleListShortcut(event, root);
            }
        });
        root.addEventListener('keyup', (event) => event.stopPropagation());
        this._setActiveTab(root, 'objects');
        this._renderRoot(root);

        return {
            title: 'Objects',
            content: root,
            contentPadding: false,
            width: 390,
            height: 460,
            minWidth: 320,
            minHeight: 240
        };
    }

    _setActiveTab(root, tab, { focus = false } = {}) {
        if (!root?._objectsMenuState) return false;
        const activeTab = ['library', 'annotations'].includes(tab) ? tab : 'objects';
        root._objectsMenuState.activeTab = activeTab;
        for (const button of root.querySelectorAll('.objects-menu-tab')) {
            const active = button.dataset.tab === activeTab;
            button.setAttribute('aria-selected', String(active));
            button.tabIndex = active ? 0 : -1;
            if (active && focus) button.focus?.();
        }
        for (const panel of root.querySelectorAll('.objects-menu-panel')) {
            const active = panel.dataset.tab === activeTab
                || (activeTab === 'annotations' && panel.dataset.tab === 'objects');
            if (panel.dataset.tab === 'objects') {
                panel.setAttribute('aria-labelledby', [...root.querySelectorAll('.objects-menu-tab')].find((button) => button.dataset.tab === (activeTab === 'annotations' ? 'annotations' : 'objects'))?.id || '');
            }
            panel.hidden = !active;
            panel.setAttribute('aria-hidden', String(!active));
        }
        const annotationTools = root.querySelector('[data-annotation-tools]');
        if (annotationTools) annotationTools.hidden = activeTab !== 'annotations';
        if (activeTab === 'library') this._refreshLibraryState(root);
        else this._renderRoot(root);
        return true;
    }

    _buildLibraryPanel(root) {
        const panel = document.createElement('div');
        panel.className = 'objects-menu-panel objects-menu-library';

        const toolbar = document.createElement('div');
        toolbar.className = 'objects-menu-library-toolbar';

        const heading = document.createElement('div');
        heading.className = 'objects-menu-library-heading';
        heading.textContent = 'Basic objects';

        const sort = document.createElement('button');
        sort.className = 'objects-menu-library-control objects-menu-library-sort-button';
        sort.type = 'button';
        sort.innerHTML =
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
            'stroke-linecap="round" aria-hidden="true"><path d="M7 5h10M9 12h6M11 19h2"/></svg>' +
            '<span>Sort</span>';
        sort.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this._showLibrarySortMenu(sort);
        });

        const view = document.createElement('button');
        view.className = 'objects-menu-library-control objects-menu-library-view-button';
        view.type = 'button';
        view.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this._updatePreferences({
                libraryView: this.preferences.libraryView === 'grid' ? 'list' : 'grid'
            });
        });
        toolbar.append(heading, sort, view);

        const detail = document.createElement('div');
        detail.className = 'objects-menu-library-detail';
        detail.textContent = 'Choose an item to place it three metres in front of you.';

        const grid = document.createElement('div');
        grid.className = 'objects-menu-library-grid';
        const permission = document.createElement('div');
        permission.className = 'objects-menu-library-permission';
        permission.textContent = 'You do not have permission to add objects to this space.';
        panel.append(toolbar, detail, grid, permission);
        this._renderLibraryItems(root, grid);
        return panel;
    }

    _renderLibraryItems(root, grid = root?.querySelector?.('.objects-menu-library-grid')) {
        if (!grid) return;
        const signature = [
            this.preferences.librarySortBy,
            this.preferences.librarySortDirection,
            this.preferences.libraryView
        ].join(':');
        if (grid.dataset.librarySignature === signature) return;

        grid.dataset.librarySignature = signature;
        grid.dataset.view = this.preferences.libraryView;
        grid.replaceChildren();
        const items = sortObjectLibraryItems(BASIC_OBJECT_LIBRARY_ITEMS, {
            sortBy: this.preferences.librarySortBy,
            sortDirection: this.preferences.librarySortDirection
        });
        for (const item of items) {
            const button = document.createElement('button');
            button.className = 'objects-menu-library-item';
            button.type = 'button';
            button.dataset.objectType = item.type;
            button.title = `Add ${item.label} to the current space`;
            button.setAttribute('aria-label', `Add ${item.label}`);

            const icon = document.createElement('span');
            icon.className = 'objects-menu-library-icon';
            renderIconValue(icon, item.icon, { size: 24 });
            icon.setAttribute('aria-hidden', 'true');

            const copy = document.createElement('span');
            copy.className = 'objects-menu-library-copy';
            const name = document.createElement('span');
            name.className = 'objects-menu-library-name';
            name.textContent = item.label;
            const description = document.createElement('span');
            description.className = 'objects-menu-library-description';
            description.textContent = item.description;
            copy.append(name, description);

            const add = document.createElement('span');
            add.className = 'objects-menu-library-add';
            setGridIcon(add, 'plus', { size: 16 });
            add.setAttribute('aria-hidden', 'true');
            button.append(icon, copy, add);
            button.addEventListener('click', () => {
                void this._spawnLibraryItem(item, button, root);
            });
            grid.appendChild(button);
        }
    }

    _refreshLibraryState(root) {
        this._renderLibraryItems(root);
        const canSpawn = this._canSpawnInActiveLayer();
        for (const item of root.querySelectorAll('.objects-menu-library-item')) {
            if (!item.classList.contains('busy')) item.disabled = !canSpawn;
        }
        const permission = root.querySelector('.objects-menu-library-permission');
        if (permission) permission.hidden = canSpawn;
        const sort = root.querySelector('.objects-menu-library-sort-button');
        if (sort) {
            const sortLabel = this.preferences.librarySortBy === 'catalog'
                ? 'default order'
                : `${this.preferences.librarySortBy} ${this.preferences.librarySortDirection === 'asc' ? 'ascending' : 'descending'}`;
            sort.title = `Library sort: ${sortLabel}`;
            sort.setAttribute('aria-label', sort.title);
            sort.classList.toggle(
                'active',
                this.preferences.librarySortBy !== DEFAULT_OBJECTS_MENU_VIEW.librarySortBy
            );
        }
        const view = root.querySelector('.objects-menu-library-view-button');
        if (view) {
            const gridView = this.preferences.libraryView === 'grid';
            view.title = gridView ? 'Switch to list view' : 'Switch to grid view';
            view.setAttribute('aria-label', view.title);
            view.innerHTML = gridView
                ? '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
                    '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/></svg>'
                : '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
                    '<path d="M4 5h3v3H4zM9 5h11v3H9zM4 10.5h3v3H4zM9 10.5h11v3H9zM4 16h3v3H4zM9 16h11v3H9z"/></svg>';
            view.classList.toggle(
                'active',
                this.preferences.libraryView !== DEFAULT_OBJECTS_MENU_VIEW.libraryView
            );
        }
    }

    _canSpawnInActiveLayer() {
        if (getSpaceUserRestriction(this.grid, 'entity:spawn')) return false;
        const permissions = this.grid.modules.get('core.permissions')?.api;
        if (!permissions?.can) return true;
        const layerId = this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.() ?? 0;
        return permissions.can('entity:spawn', { layerId });
    }

    _librarySpawnPosition() {
        const scene = this.grid.modules.get('core.scene');
        const camera = scene?.api?.getInteractionCamera?.()
            || scene?.renderCamera
            || scene?.camera;
        const cameraPosition = camera?.position;
        const coordinates = [
            Number(cameraPosition?.x),
            Number(cameraPosition?.y),
            Number(cameraPosition?.z)
        ];
        if (!coordinates.every(Number.isFinite)) return { x: 0, y: 1, z: -3 };

        const direction = new THREE.Vector3(0, 0, -1);
        camera.getWorldDirection?.(direction);
        if (![direction.x, direction.y, direction.z].every(Number.isFinite)
            || direction.lengthSq() < 1e-8) {
            direction.set(0, 0, -1);
        } else {
            direction.normalize();
        }
        return {
            x: coordinates[0] + direction.x * 3,
            y: coordinates[1] + direction.y * 3,
            z: coordinates[2] + direction.z * 3
        };
    }

    async _spawnLibraryItem(item, button, root) {
        if (!item?.type || button?.classList.contains('busy')) return null;
        if (!this._canSpawnInActiveLayer()) {
            this._refreshLibraryState(root);
            this._notify('You do not have permission to add objects to this space');
            return null;
        }

        button?.classList.add('busy');
        if (button) button.disabled = true;
        try {
            const entity = await this.grid.modules.get('core.ui')?.api?.spawnEntityFromData?.(
                item.type,
                { ...(item.type === 'core:group' ? emptyObjectHelperData() : {}), position: this._librarySpawnPosition() },
                `add ${item.label.toLowerCase()}`
            );
            if (entity) this._notify(`Added ${item.label}`);
            return entity || null;
        } catch (error) {
            console.warn('[ObjectsMenu] Library spawn failed:', error);
            this._notify(error?.message || `Unable to add ${item.label}`);
            return null;
        } finally {
            button?.classList.remove('busy');
            if (button) button.disabled = !this._canSpawnInActiveLayer();
        }
    }

    _refreshAll() {
        for (const root of document.querySelectorAll('.objects-menu-root')) {
            this._renderRoot(root);
        }
    }

    // Position changes happen continuously during drags, move mode, gizmo
    // transforms, animation, and remote presence updates. Rebuilding the
    // hierarchy at frame rate would throw away focused controls and open-menu
    // focus, so update only the lightweight XYZ readouts in place.
    update(deltaTime = 0) {
        const roots = [...document.querySelectorAll('.objects-menu-root')];
        if (!roots.length) return;

        const current = this._getCurrentEntities();
        const currentById = new Map(current.map((entity) => [String(entity.id), entity]));
        this._hoverHighlight?.helper?.update?.();
        const selection = this._selectionMap();
        const elapsed = Math.max(0, Number(deltaTime) || 0);
        this._mediaElapsed += elapsed;
        this._issueElapsed += elapsed;
        const refreshMedia = this._mediaElapsed >= MEDIA_ACTIVITY_INTERVAL;
        if (refreshMedia) this._mediaElapsed = 0;
        const refreshIssues = this._issueElapsed >= ISSUE_STATUS_INTERVAL;
        if (refreshIssues) this._issueElapsed = 0;
        const issueSignature = refreshIssues
            ? this._issueSignature(current, currentById)
            : null;
        for (const root of roots) {
            if (refreshIssues
                && root._objectsMenuState?.issueSignature !== issueSignature) {
                this._renderRoot(root);
                continue;
            }
            let selectedCount = 0;
            for (const row of root.querySelectorAll('.objects-menu-row')) {
                const entity = currentById.get(String(row.dataset.entityId));
                const position = row.querySelector('.objects-menu-position');
                if (entity && position) this._updatePositionReadout(position, entity);
                if (refreshMedia && entity) this._applyMediaIndicator(row, entity);
                const selected = selection.has(String(row.dataset.entityId));
                if (selected) selectedCount++;
                row.classList.toggle('selected', selected);
                row.setAttribute('aria-selected', String(selected));
            }
            // Selecting in the world updates this list too, so the readout is
            // refreshed from the same pass rather than re-walking the rows.
            this._updateSelectionSummary(root, selectedCount);
        }
    }

    _scheduleRefresh() {
        if (this._refreshTimer !== null) return;
        // Entity spawning is async and core.spaces records layer membership
        // after core.ui sees entity:spawned. Waiting one task lets tracking,
        // remote-delta bookkeeping, and avatar visibility settle first.
        this._refreshTimer = setTimeout(() => {
            this._refreshTimer = null;
            this._refreshAll();
        }, 0);
    }

    _bindPresence() {
        const api = this.grid.modules.get('core.presence')?.api;
        if (!api?.on || api === this._presenceApi) return;
        this._unbindPresence();
        this._presenceApi = api;
        this._presenceHandler ||= () => this._scheduleRefresh();
        // Position-only presence broadcasts arrive at 10 Hz per peer. They do
        // not change hierarchy membership, so avoid rebuilding the DOM for
        // them; activity/status changes cover layer colocation transitions.
        for (const event of ['user-enter', 'user-leave', 'status-change']) {
            api.on(event, this._presenceHandler);
        }
    }

    _unbindPresence() {
        if (!this._presenceApi?.off || !this._presenceHandler) {
            this._presenceApi = null;
            return;
        }
        for (const event of ['user-enter', 'user-leave', 'status-change']) {
            try {
                this._presenceApi.off(event, this._presenceHandler);
            } catch (error) {
                // The foreign module may already be partway through unload.
            }
        }
        this._presenceApi = null;
    }

    _bindFiles() {
        const api = this.grid.modules.get('core.files')?.api;
        if (!api?.on || api === this._filesApi) return;
        this._unbindFiles();
        this._filesApi = api;
        this._filesHandler ||= () => this._scheduleRefresh();
        for (const event of [
            'transfer-started',
            'transfer-complete',
            'transfer-unavailable',
            'transfer-blocked',
            'transfer-failed',
            'transfer-cancelled',
            'missing-file-restored',
            'missing-files-restored',
            'storage-changed'
        ]) {
            api.on(event, this._filesHandler);
        }
    }

    _unbindFiles() {
        if (!this._filesApi?.off || !this._filesHandler) {
            this._filesApi = null;
            return;
        }
        for (const event of [
            'transfer-started',
            'transfer-complete',
            'transfer-unavailable',
            'transfer-blocked',
            'transfer-failed',
            'transfer-cancelled',
            'missing-file-restored',
            'missing-files-restored',
            'storage-changed'
        ]) {
            try {
                this._filesApi.off(event, this._filesHandler);
            } catch (error) {
                // The foreign module may already be partway through unload.
            }
        }
        this._filesApi = null;
    }

    _savePreferences() {
        this.grid.modules.get('core.storage')?.api?.set?.(
            OBJECTS_MENU_VIEW_KEY,
            this.preferences
        );
    }

    _saveManualOrder() {
        this.grid.modules.get('core.storage')?.api?.set?.(
            OBJECTS_MENU_ORDER_KEY,
            this.manualOrder
        );
    }

    _updatePreferences(patch) {
        this.preferences = normalizeViewPreferences({ ...this.preferences, ...patch });
        if (!this.preferences.highlightOnHover) this._clearHoverHighlight();
        this._savePreferences();
        this._refreshAll();
    }

    _isDefaultView() {
        const hierarchyKeys = [
            'includeObjects',
            'includeFiles',
            'includePlayers',
            'includeOtherEntities',
            'includeBones',
            'issuesOnly',
            'showTags',
            'showMediaActivity',
            'highlightOnHover',
            'sortBy',
            'sortDirection'
        ];
        return hierarchyKeys.every(
            (key) => this.preferences[key] === DEFAULT_OBJECTS_MENU_VIEW[key]
        );
    }

    _showLibrarySortMenu(button) {
        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.showContextMenu) return;
        const checked = (value) => value ? 'grid:check' : null;
        const rect = button.getBoundingClientRect();
        const items = [
            { header: 'Sort Library by' },
            ...[
                ['catalog', 'Default order'],
                ['name', 'Name'],
                ['type', 'Type']
            ].map(([value, label]) => ({
                label,
                icon: checked(this.preferences.librarySortBy === value),
                role: 'menuitemradio',
                checked: this.preferences.librarySortBy === value,
                action: () => this._updatePreferences({ librarySortBy: value })
            }))
        ];
        if (this.preferences.librarySortBy !== 'catalog') {
            items.push(
                { separator: true },
                {
                    label: 'Ascending',
                    icon: checked(this.preferences.librarySortDirection === 'asc'),
                    role: 'menuitemradio',
                    checked: this.preferences.librarySortDirection === 'asc',
                    action: () => this._updatePreferences({ librarySortDirection: 'asc' })
                },
                {
                    label: 'Descending',
                    icon: checked(this.preferences.librarySortDirection === 'desc'),
                    role: 'menuitemradio',
                    checked: this.preferences.librarySortDirection === 'desc',
                    action: () => this._updatePreferences({ librarySortDirection: 'desc' })
                }
            );
        }
        ui.api.showContextMenu(
            rect.right,
            rect.bottom + 4,
            items,
            { source: 'objects-library' }
        );
    }

    _showViewMenu(button) {
        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.showContextMenu) return;

        const counts = { object: 0, file: 0, player: 0, other: 0 };
        let issueCount = 0;
        const current = this._getCurrentEntities();
        const currentById = new Map(
            current.map((entity) => [String(entity.id), entity])
        );
        for (const entity of current) {
            counts[getEntityCategory(entity)]++;
            if (this._entityIssues(entity, currentById).length) issueCount++;
        }

        const checked = (value) => value ? 'grid:check' : null;
        const toggle = (key) => () => this._updatePreferences({ [key]: !this.preferences[key] });
        const rect = button.getBoundingClientRect();
        const items = [
            { header: 'Show in hierarchy' },
            {
                label: `Objects (${counts.object})`,
                icon: checked(this.preferences.includeObjects),
                role: 'menuitemcheckbox',
                checked: this.preferences.includeObjects,
                action: toggle('includeObjects')
            },
            {
                label: `Files (${counts.file})`,
                icon: checked(this.preferences.includeFiles),
                role: 'menuitemcheckbox',
                checked: this.preferences.includeFiles,
                action: toggle('includeFiles')
            },
            {
                label: `Users (${counts.player})`,
                icon: checked(this.preferences.includePlayers),
                role: 'menuitemcheckbox',
                checked: this.preferences.includePlayers,
                action: toggle('includePlayers')
            },
            {
                label: `Other entities (${counts.other})`,
                icon: checked(this.preferences.includeOtherEntities),
                role: 'menuitemcheckbox',
                checked: this.preferences.includeOtherEntities,
                action: toggle('includeOtherEntities')
            },
            {
                label: 'Bone objects',
                icon: checked(this.preferences.includeBones),
                role: 'menuitemcheckbox',
                checked: this.preferences.includeBones,
                action: toggle('includeBones')
            },
            {
                label: `Problem Items (${issueCount})`,
                icon: checked(this.preferences.issuesOnly),
                role: 'menuitemcheckbox',
                checked: this.preferences.issuesOnly,
                disabled: issueCount === 0 && !this.preferences.issuesOnly,
                action: toggle('issuesOnly')
            },
            {
                label: 'Show tag chips',
                icon: checked(this.preferences.showTags),
                role: 'menuitemcheckbox',
                checked: this.preferences.showTags,
                action: toggle('showTags')
            },
            {
                label: 'Show media playback',
                icon: checked(this.preferences.showMediaActivity),
                role: 'menuitemcheckbox',
                checked: this.preferences.showMediaActivity,
                action: toggle('showMediaActivity')
            },
            {
                label: 'Highlight hovered objects',
                icon: checked(this.preferences.highlightOnHover),
                role: 'menuitemcheckbox',
                checked: this.preferences.highlightOnHover,
                action: toggle('highlightOnHover')
            },
            { separator: true },
            { header: 'Sort by' },
            {
                label: 'Manual order',
                icon: checked(this.preferences.sortBy === 'manual'),
                role: 'menuitemradio',
                checked: this.preferences.sortBy === 'manual',
                action: () => this._updatePreferences({ sortBy: 'manual' })
            },
            {
                label: 'Name',
                icon: checked(this.preferences.sortBy === 'name'),
                role: 'menuitemradio',
                checked: this.preferences.sortBy === 'name',
                action: () => this._updatePreferences({ sortBy: 'name' })
            },
            {
                label: 'Type',
                icon: checked(this.preferences.sortBy === 'type'),
                role: 'menuitemradio',
                checked: this.preferences.sortBy === 'type',
                action: () => this._updatePreferences({ sortBy: 'type' })
            },
            {
                label: 'File size',
                icon: checked(this.preferences.sortBy === 'size'),
                role: 'menuitemradio',
                checked: this.preferences.sortBy === 'size',
                action: () => this._updatePreferences({ sortBy: 'size' })
            }
        ];

        if (this.preferences.sortBy !== 'manual') {
            items.push(
                { separator: true },
                {
                    label: 'Ascending',
                    icon: checked(this.preferences.sortDirection === 'asc'),
                    role: 'menuitemradio',
                    checked: this.preferences.sortDirection === 'asc',
                    action: () => this._updatePreferences({ sortDirection: 'asc' })
                },
                {
                    label: 'Descending',
                    icon: checked(this.preferences.sortDirection === 'desc'),
                    role: 'menuitemradio',
                    checked: this.preferences.sortDirection === 'desc',
                    action: () => this._updatePreferences({ sortDirection: 'desc' })
                }
            );
        }

        if (!this._isDefaultView()) {
            items.push(
                { separator: true },
                {
                    label: 'Reset view options',
                    icon: 'grid:reset',
                    action: () => this._updatePreferences({
                        includeObjects: DEFAULT_OBJECTS_MENU_VIEW.includeObjects,
                        includeFiles: DEFAULT_OBJECTS_MENU_VIEW.includeFiles,
                        includePlayers: DEFAULT_OBJECTS_MENU_VIEW.includePlayers,
                        includeOtherEntities: DEFAULT_OBJECTS_MENU_VIEW.includeOtherEntities,
                        includeBones: DEFAULT_OBJECTS_MENU_VIEW.includeBones,
                        issuesOnly: DEFAULT_OBJECTS_MENU_VIEW.issuesOnly,
                        showTags: DEFAULT_OBJECTS_MENU_VIEW.showTags,
                        showMediaActivity: DEFAULT_OBJECTS_MENU_VIEW.showMediaActivity,
                        highlightOnHover: DEFAULT_OBJECTS_MENU_VIEW.highlightOnHover,
                        sortBy: DEFAULT_OBJECTS_MENU_VIEW.sortBy,
                        sortDirection: DEFAULT_OBJECTS_MENU_VIEW.sortDirection
                    })
                }
            );
        }

        ui.api.showContextMenu(rect.right, rect.bottom + 4, items, { source: 'objects-menu' });
    }

    _entityIssues(entity, currentById = null) {
        const components = this.grid.modules.get('core.components')?.api;
        return describeEntityIssues(entity, {
            getEntity: (entityId) => currentById instanceof Map
                ? currentById.get(String(entityId)) || null
                : this._getEntity(entityId),
            getComponentStatus: typeof components?.getComponentStatus === 'function'
                ? (component) => components.getComponentStatus(
                    { kind: 'object', id: entity.id },
                    component.id
                )
                : null
        });
    }

    _issueSignature(current, currentById = null, issuesById = null) {
        const records = (current || []).map((entity) => {
            const id = String(entity.id);
            const issues = issuesById?.get(id)
                || this._entityIssues(entity, currentById);
            return [id, issues];
        });
        return JSON.stringify(records);
    }

    _getCurrentEntities() {
        const entities = this.grid.modules.get('core.entities');
        const all = entities?.api?.getAll?.() || [];
        const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        const hasActiveSet = activeIds instanceof Set;

        const current = all.filter((entity) => {
            // Avatars are transient rather than layer-tracked. Presence owns
            // their visibility and only reveals colocated remote users.
            if (entity.type === 'core:avatar') return isActiveAvatar(entity) || entity.mesh?.visible !== false;

            // Expanded-folder children are transient views of a tracked
            // directory. They may still be useful in the hierarchy while
            // visible, even though they are deliberately not persisted alone.
            if (entity.data?.transient) {
                // Authored-hidden folder children still need a recovery path
                // so their Properties window can make them visible again.
                return entity.data.visible === false || entity.mesh?.visible !== false;
            }

            if (hasActiveSet) return activeIds.has(entity.id);
            return entity.mesh?.visible !== false;
        });

        // Presence deliberately spawns avatars only for remote users because
        // the local user occupies the camera. Add a list-only entry so the
        // Users view represents everyone in the current space, including us.
        const localUser = this._getLocalUserEntry();
        const alreadyListed = localUser && current.some((entity) => {
            if (entity.type !== 'core:avatar') return false;
            if (localUser.data.publicKey) {
                return entity.data?.publicKey === localUser.data.publicKey;
            }
            return !!localUser.data.userId && entity.data?.userId === localUser.data.userId;
        });
        if (localUser && !alreadyListed) {
            current.push(localUser);
        }

        return current;
    }

    _getLocalUserEntry() {
        const user = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        if (!user) return null;

        const presence = this.grid.modules.get('core.presence')?.api?.getLocalPresence?.();
        const identity = user.publicKey || user.id || 'local';
        return {
            id: `objects-menu-local-user-${identity}`,
            type: 'core:avatar',
            data: {
                name: user.name || presence?.name || 'You',
                userId: user.id || presence?.userId || null,
                publicKey: user.publicKey || presence?.publicKey || null,
                owner: user.publicKey || presence?.publicKey || null,
                color: presence?.color || user.color || null,
                localUser: true,
                // Not a real entity — no actions menu can target it. The
                // third-person self avatar is localUser but NOT listOnly.
                listOnly: true
            },
            position: presence?.position || { x: 0, y: 0, z: 0 },
            mesh: { visible: true }
        };
    }

    _renderRoot(root) {
        if (!root) return;
        root._objectsMenuState ||= {};
        if (!(root._objectsMenuState.collapsedEntityIds instanceof Set)) {
            root._objectsMenuState.collapsedEntityIds = new Set();
        }
        const list = root.querySelector('.objects-menu-list');
        const count = root.querySelector('.objects-menu-summary-count');
        const scope = root.querySelector('.objects-menu-summary-scope');
        const viewButton = root.querySelector('.objects-menu-view-button');
        const sortDirectionButton = root.querySelector('.objects-menu-sort-direction-button');
        if (!list || !count || !scope) return;
        this._refreshLibraryState(root);

        const activeFocus = this._captureListFocus(list, document.activeElement);
        const contextMenu = this.grid.modules.get('core.ui')?.contextMenu;
        const returnFocus = this._captureListFocus(list, contextMenu?.returnFocus);
        // Every refresh rebuilds the rows, so the list has to be put back where
        // the user left it: emptying it drops the scroll offset, and focus is
        // reattached below to a row that may now be off screen.
        const restoreScroll = captureScrollOffsets(list);
        this._clearHoverHighlight();
        list.innerHTML = '';
        const query = root._objectsMenuState?.query || '';
        const current = this._getCurrentEntities();
        const currentById = new Map(
            current.map((entity) => [String(entity.id), entity])
        );
        const issuesById = new Map(
            current.map((entity) => [
                String(entity.id),
                this._entityIssues(entity, currentById)
            ])
        );
        root._objectsMenuState.issueSignature =
            this._issueSignature(current, currentById, issuesById);
        const filtered = sortObjectMenuEntities(
            filterObjectMenuHierarchy(current, this.preferences, {
                query, annotations: root._objectsMenuState.activeTab === 'annotations',
                hasIssues: entity => issuesById.get(String(entity.id))?.length > 0
            }),
            { ...this.preferences, manualOrder: this.manualOrder }
        );
        root._objectsMenuState.listedEntityIds = new Set(
            filtered.map((entity) => String(entity.id))
        );

        count.dataset.listSummary = `${filtered.length} of ${current.length}`;
        count.textContent = count.dataset.listSummary;
        const visibleKinds = [];
        if (this.preferences.includeObjects) visibleKinds.push('objects');
        if (this.preferences.includeFiles) visibleKinds.push('files');
        if (this.preferences.includePlayers) visibleKinds.push('users');
        if (this.preferences.includeOtherEntities) visibleKinds.push('other');
        const sortLabel = this.preferences.sortBy === 'size'
            ? 'file size'
            : this.preferences.sortBy === 'manual' ? 'manual order' : this.preferences.sortBy;
        const directionLabel = this.preferences.sortBy === 'manual'
            ? ''
            : ` ${this.preferences.sortDirection === 'asc' ? 'ascending' : 'descending'}`;
        const issueLabel = (this.preferences.issuesOnly ? ' · problem items' : '')
            + (!this.preferences.includeBones ? ' · bones hidden from list' : '');
        scope.textContent =
            `${root._objectsMenuState.activeTab === 'annotations' ? 'annotations' : visibleKinds.join(' + ') || 'nothing'} · ${sortLabel}${directionLabel}${issueLabel}`;
        scope.title = scope.textContent;
        viewButton?.classList.toggle('active', !this._isDefaultView());
        if (sortDirectionButton) {
            const ascending = this.preferences.sortDirection === 'asc';
            const manual = this.preferences.sortBy === 'manual';
            setGridIcon(sortDirectionButton, ascending ? 'arrowUp' : 'arrowDown', { size: 17 });
            sortDirectionButton.disabled = manual;
            sortDirectionButton.title = manual
                ? 'Sort direction is unavailable for manual order'
                : ascending
                    ? 'Ascending — click to sort descending'
                    : 'Descending — click to sort ascending';
            sortDirectionButton.setAttribute('aria-label', manual
                ? 'Sort direction unavailable for manual order'
                : `Sort direction: ${ascending ? 'ascending' : 'descending'}`);
            sortDirectionButton.dataset.direction = ascending ? 'asc' : 'desc';
        }

        if (filtered.length === 0) {
            this._renderEmptyState(
                list,
                current.length === 0,
                !!query,
                this.preferences.issuesOnly
            );
            restoreScroll();
            return;
        }

        const hierarchy = arrangeObjectMenuHierarchy(filtered, {
            boneOrder: this.preferences.sortBy === 'manual', manualOrder: this.manualOrder
        });
        const parentIds = new Set(
            hierarchy.map(({ parentId }) => parentId).filter(Boolean)
        );
        const collapsedIds = root._objectsMenuState?.collapsedEntityIds || new Set();
        const hiddenIds = new Set();
        for (const { entity, depth, parentId } of hierarchy) {
            const entityId = String(entity.id);
            if (parentId && (collapsedIds.has(parentId) || hiddenIds.has(parentId))) {
                hiddenIds.add(entityId);
                continue;
            }
            const hasChildren = parentIds.has(entityId);
            list.appendChild(this._buildEntityRow(entity, root, depth, parentId, {
                hasChildren,
                expanded: hasChildren && !collapsedIds.has(entityId),
                issues: issuesById.get(entityId) || []
            }));
        }
        this._updateSelectionSummary(root);
        restoreScroll();
        this._restoreListFocus(list, activeFocus, true);
        if (contextMenu && returnFocus) {
            contextMenu.returnFocus = this._restoreListFocus(list, returnFocus, false);
        }
    }

    _captureListFocus(list, element) {
        if (!element || !list.contains(element)) return null;
        const row = element.closest?.('.objects-menu-row');
        if (!row?.dataset?.entityId) return null;
        if (element.classList?.contains('objects-menu-row-action')) {
            return { entityId: row.dataset.entityId, control: 'action' };
        }
        if (element.classList?.contains('objects-menu-row-visibility')) {
            return { entityId: row.dataset.entityId, control: 'visibility' };
        }
        if (element.classList?.contains('objects-menu-row-lock')) {
            return { entityId: row.dataset.entityId, control: 'movement-lock' };
        }
        if (element.classList?.contains('objects-menu-row-expander')) {
            return { entityId: row.dataset.entityId, control: 'expander' };
        }
        if (element.classList?.contains('objects-menu-tag')) {
            return { entityId: row.dataset.entityId, control: 'tag', tag: element.textContent };
        }
        return { entityId: row.dataset.entityId, control: 'row' };
    }

    _restoreListFocus(list, descriptor, focus) {
        if (!descriptor) return null;
        const row = [...list.querySelectorAll('.objects-menu-row')]
            .find((candidate) => candidate.dataset.entityId === descriptor.entityId);
        if (!row) return null;

        let target = row;
        if (descriptor.control === 'action') {
            target = row.querySelector('.objects-menu-row-action');
        } else if (descriptor.control === 'visibility') {
            target = row.querySelector('.objects-menu-row-visibility');
        } else if (descriptor.control === 'movement-lock') {
            target = row.querySelector('.objects-menu-row-lock');
        } else if (descriptor.control === 'expander') {
            target = row.querySelector('.objects-menu-row-expander');
        } else if (descriptor.control === 'tag') {
            target = [...row.querySelectorAll('.objects-menu-tag')]
                .find((chip) => chip.textContent === descriptor.tag);
        }
        // Reattaching focus after a rebuild is bookkeeping, not navigation, so
        // it must not scroll the row it lands on back into view.
        if (focus) focusWithoutScrolling(target);
        return target || null;
    }

    _renderEmptyState(list, spaceIsEmpty, hasQuery, issuesOnly = false) {
        const annotations = list.closest?.('.objects-menu-root')?._objectsMenuState?.activeTab === 'annotations';
        const empty = document.createElement('div');
        empty.className = 'objects-menu-empty';

        const icon = document.createElement('div');
        icon.className = 'objects-menu-empty-icon';
        setGridIcon(icon, spaceIsEmpty ? 'package' : 'search', { size: 28 });

        const title = document.createElement('div');
        title.className = 'objects-menu-empty-title';
        title.textContent = annotations && !hasQuery ? 'No drawings yet' : spaceIsEmpty ? 'No entities in this space' : 'No matching entities';

        const detail = document.createElement('div');
        detail.className = 'objects-menu-empty-detail';
        detail.textContent = annotations && !hasQuery && !issuesOnly
            ? 'Assign Draw in Pointer Tools, then draw in the world.'
            : spaceIsEmpty
            ? 'Placed objects and nearby users will appear here.'
            : hasQuery
                ? 'Try another name, type, id, or tag.'
                : issuesOnly
                    ? 'No missing, unavailable, or errored items were found.'
                : 'Turn on another category from View.';

        empty.append(icon, title, detail);
        list.appendChild(empty);
    }

    _buildEntityRow(entity, root, depth = 0, parentId = null, {
        hasChildren = false,
        expanded = false,
        issues = []
    } = {}) {
        const row = document.createElement('div');
        row.className = 'objects-menu-row';
        row.dataset.entityId = String(entity.id);
        row.dataset.depth = String(depth);
        if (parentId) row.dataset.parentId = String(parentId);
        const indent = `${7 + Math.max(0, depth) * 12}px`;
        row.style.paddingLeft = indent;
        row.style.setProperty('--objects-tree-indent', indent);
        row.tabIndex = 0;
        row.setAttribute('role', 'treeitem');
        row.setAttribute('aria-level', String(depth + 1));
        const selected = this._selectionMap().has(String(entity.id));
        row.classList.toggle('selected', selected);
        row.setAttribute('aria-selected', String(selected));
        row.classList.toggle('has-issues', issues.length > 0);
        row.setAttribute(
            'aria-label',
            `${getEntityLabel(entity)}, ${entity.type}` +
                (issues.length ? `, ${issues.length} ${issues.length === 1 ? 'issue' : 'issues'}` : '')
        );
        if (hasChildren) row.setAttribute('aria-expanded', String(expanded));
        row.title = 'Right-click or use the menu button for actions';

        const icon = document.createElement('span');
        icon.className = 'objects-menu-row-icon';
        renderIconValue(icon, TYPE_ICONS[entity.type] || 'grid:package', { size: 18 });

        const main = document.createElement('div');
        main.className = 'objects-menu-row-main';

        const name = document.createElement('div');
        name.className = 'objects-menu-row-name';
        name.textContent = getEntityLabel(entity);
        name.title = name.textContent;

        const meta = document.createElement('div');
        meta.className = 'objects-menu-row-meta';
        if (entity.type === 'core:avatar') {
            const playerBadge = document.createElement('span');
            playerBadge.className = 'objects-menu-player-badge';
            playerBadge.textContent = 'USER';
            meta.appendChild(playerBadge);
            if (entity.data?.localUser) {
                const localBadge = document.createElement('span');
                localBadge.className = 'objects-menu-player-badge';
                localBadge.textContent = 'YOU';
                meta.appendChild(localBadge);
            }
        }

        // Media capability comes from entity data, so the badge is created
        // once per row build; only its playing state is polled afterwards.
        const media = this._mediaStateFor(entity);
        if (media.media) meta.appendChild(this._buildMediaBadge());
        if (issues.length) {
            const issue = document.createElement('span');
            issue.className = 'objects-menu-issue-badge';
            issue.textContent = issues.length > 1 ? String(issues.length) : '!';
            issue.title = issues.join('\n');
            issue.setAttribute(
                'aria-label',
                `${issues.length} ${issues.length === 1 ? 'issue' : 'issues'}: ${issues.join('; ')}`
            );
            meta.appendChild(issue);
        }

        const type = document.createElement('span');
        type.className = 'objects-menu-type';
        type.textContent = entity.type.split(':').pop() || entity.type;
        type.title = entity.type;
        meta.appendChild(type);

        const fileSize = getEntityFileSize(entity);
        if (fileSize !== null) {
            const size = document.createElement('span');
            size.className = 'objects-menu-file-size';
            size.textContent = formatFileSize(fileSize);
            size.title = `${fileSize.toLocaleString()} bytes`;
            meta.appendChild(size);
        }

        if (this.preferences.showTags) {
            for (const tag of getEntityTags(entity).slice(0, 3)) {
                const chip = document.createElement('button');
                chip.className = 'objects-menu-tag';
                chip.type = 'button';
                chip.textContent = tag;
                chip.title = `Filter this hierarchy by tag: ${tag}`;
                chip.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const search = root.querySelector('.objects-menu-search');
                    const query = `tag:"${tag}"`;
                    root._objectsMenuState.query = query;
                    if (search) {
                        search.value = query;
                        search.focus();
                    }
                    this._renderRoot(root);
                });
                meta.appendChild(chip);
            }
        }

        main.append(name, meta);

        const pos = document.createElement('span');
        pos.className = 'objects-menu-position';
        this._updatePositionReadout(pos, entity);

        const visibilityToggleable = this._isVisibilityToggleableEntity(entity);
        const visibility = visibilityToggleable
            ? document.createElement('button')
            : document.createElement('span');
        visibility.className = visibilityToggleable
            ? 'objects-menu-row-visibility'
            : 'objects-menu-row-visibility-spacer';
        if (visibilityToggleable) {
            visibility.type = 'button';
            this._updateVisibilityButton(visibility, entity);
            visibility.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const interactions = this._worldInteractions();
                const next = entity.data?.visible === false;
                if (!interactions?._setSharedToggleForEntities?.(
                    [entity.id], 'visible', next)) return;
                this._syncVisibilityButtons(entity);
            });
            visibility.addEventListener('pointerdown', (event) => event.stopPropagation());
            visibility.addEventListener('dragstart', (event) => {
                event.preventDefault();
                event.stopPropagation();
            });
        }

        const movementLockable = this._isMovementLockableEntity(entity);
        const movementLock = movementLockable
            ? document.createElement('button')
            : document.createElement('span');
        movementLock.className = movementLockable
            ? 'objects-menu-row-lock'
            : 'objects-menu-row-lock-spacer';
        if (movementLockable) {
            movementLock.type = 'button';
            this._updateMovementLockButton(movementLock, entity);
            movementLock.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const interactions = this._worldInteractions();
                const next = entity.data?.movementLocked !== true;
                if (!interactions?._setEntityMovementLocked?.(entity, next)) return;
                this._syncMovementLockButtons(entity);
            });
            movementLock.addEventListener('pointerdown', (event) => event.stopPropagation());
            movementLock.addEventListener('dragstart', (event) => {
                event.preventDefault();
                event.stopPropagation();
            });
        }

        const expander = hasChildren
            ? document.createElement('button')
            : document.createElement('span');
        expander.className = hasChildren
            ? 'objects-menu-row-expander'
            : 'objects-menu-row-expander-spacer';
        if (hasChildren) {
            const label = getEntityLabel(entity);
            expander.type = 'button';
            expander.setAttribute('aria-expanded', String(expanded));
            expander.setAttribute(
                'aria-label',
                `${expanded ? 'Collapse' : 'Expand'} children of ${label}`
            );
            expander.title = `${expanded ? 'Collapse' : 'Expand'} children of ${label}`;
            expander.innerHTML =
                '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
                '<path d="M3.5 5.5h9L8 10.5z"/></svg>';
            expander.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const collapsed = root._objectsMenuState.collapsedEntityIds;
                if (collapsed.has(String(entity.id))) collapsed.delete(String(entity.id));
                else collapsed.add(String(entity.id));
                this._renderRoot(root);
            });
            expander.addEventListener('pointerdown', (event) => event.stopPropagation());
            expander.addEventListener('dragstart', (event) => {
                event.preventDefault();
                event.stopPropagation();
            });
        }

        const syntheticLocalUser = !!entity.data?.listOnly && !!entity.data?.localUser;
        const actionable = !entity.data?.listOnly || syntheticLocalUser;
        const selectable = this._isSelectableEntity(entity);
        const hoverable = this._isHoverableEntity(entity);
        const parentable = this._isParentableEntity(entity);
        const canHostChildren = this._canHostHierarchyChildren(entity);
        const action = actionable
            ? document.createElement('button')
            : document.createElement('span');
        action.className = 'objects-menu-row-action';
        if (actionable) {
            action.type = 'button';
            setGridIcon(action, 'more', { size: 17 });
            action.title = `Actions for ${getEntityLabel(entity)}`;
            action.setAttribute('aria-label', action.title);
            action.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const rect = action.getBoundingClientRect();
                this._openEntityMenu(entity, rect.right, rect.bottom + 2);
            });

            row.addEventListener('contextmenu', (event) => {
                event.preventDefault();
                event.stopPropagation();
                if (selectable && !this._selectionMap().has(String(entity.id))) {
                    this._setSelectedEntityIds([entity.id]);
                    root._objectsMenuState.selectionAnchorId = String(entity.id);
                }
                this._openEntityMenu(entity, event.clientX, event.clientY);
            });
            row.addEventListener('keydown', (event) => {
                if (event.target !== row) return;
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                event.stopPropagation();
                const rect = row.getBoundingClientRect();
                this._openEntityMenu(entity, rect.right, rect.top + 8);
            });
        } else {
            row.title = 'This is you';
        }

        if (selectable) {
            row.addEventListener('click', (event) => {
                if (event.target?.closest?.('button')) return;
                if (root._objectsMenuState.suppressSelectionClick) return;
                this._handleRowSelection(entity, row, root, event);
            });
        }
        if (!entity.data?.listOnly) {
            row.addEventListener('dblclick', (event) => {
                if (event.target?.closest?.('button')) return;
                event.preventDefault();
                event.stopPropagation();
                const rect = row.getBoundingClientRect();
                this._worldInteractions()?._showProperties?.(
                    entity,
                    rect.right,
                    rect.top + 8
                );
            });
            row.title = `${row.title}. Double-click to open Properties`;
        }
        if (hoverable) {
            row.addEventListener('pointerenter', () => this._showHoverHighlight(entity));
            row.addEventListener('pointerleave', () => {
                if (this._hoverHighlight?.entityId === String(entity.id)) {
                    this._clearHoverHighlight();
                }
            });
        }

        if (parentable) {
            row.draggable = true;
            row.title = 'Click to select; double-click to open Properties. '
                + 'Drag from an unselected row to box-select. '
                + 'Drag selected rows: drop near a row edge to insert beside it at the same level; drop in its center to parent; '
                + 'drop on empty space to unparent.';
            row.addEventListener('dragstart', (event) => {
                if (this._listMarquee?.active) {
                    event.preventDefault();
                    return;
                }
                const entityIds = this._dragIdsForEntity(entity, root);
                if (!entityIds.length) {
                    event.preventDefault();
                    return;
                }
                this._draggedEntityIds = entityIds;
                row.classList.add('drag-source');
                if (event.dataTransfer) {
                    // Grid Editor reads a copy. Hierarchy targets still negotiate a move.
                    event.dataTransfer.effectAllowed = entity.type === 'core:file' ? 'copyMove' : 'move';
                    event.dataTransfer.setData(
                        OBJECTS_MENU_ENTITY_DRAG_MIME,
                        JSON.stringify(entityIds)
                    );
                    event.dataTransfer.setData('text/plain', entityIds.join(','));
                }
            });
            row.addEventListener('dragend', () => {
                this._draggedEntityIds = [];
                this._clearDragClasses();
            });
        }

        if (canHostChildren) {
            row.addEventListener('dragover', (event) => {
                const entityIds = this._readDraggedEntityIds(event.dataTransfer);
                this._clearDropTargets();
                row.closest?.('.objects-menu-list')?.classList.remove('drag-root-target');
                if (!entityIds.length || entityIds.includes(String(entity.id))) return;
                const reorderPosition = this._rowInsertionPosition(row, event.clientY);
                const canReorder = reorderPosition
                    && this._canInsertEntityIds(entityIds, entity.id);
                if (reorderPosition && !canReorder) return;
                if (!canReorder && !this._canHostHierarchyChildren(entity)) return;
                event.preventDefault();
                event.stopPropagation();
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
                if (canReorder) {
                    row.dataset.dropPosition = reorderPosition;
                    row.classList.add(`drag-target-${reorderPosition}`);
                } else {
                    row.classList.add('drag-target');
                }
            });
            row.addEventListener('dragleave', (event) => {
                if (event.relatedTarget && row.contains(event.relatedTarget)) return;
                row.classList.remove('drag-target', 'drag-target-before', 'drag-target-after');
                delete row.dataset.dropPosition;
            });
            row.addEventListener('drop', (event) => {
                const entityIds = this._readDraggedEntityIds(event.dataTransfer);
                if (!entityIds.length) return;
                event.preventDefault();
                event.stopPropagation();
                const dropPosition = this._rowInsertionPosition(row, event.clientY);
                row.classList.remove('drag-target', 'drag-target-before', 'drag-target-after');
                delete row.dataset.dropPosition;
                if (dropPosition === 'before' || dropPosition === 'after') {
                    this._queueHierarchyDrop(entityIds, getEntityHierarchyParentId(entity) || null,
                        { targetId: entity.id, after: dropPosition === 'after' });
                } else {
                    this._queueHierarchyDrop(entityIds, entity.id);
                }
            });
        }

        row.append(expander, visibility, movementLock, icon, main, pos, action);
        this._applyMediaIndicator(row, entity, media);
        return row;
    }

    _buildMediaBadge() {
        const badge = document.createElement('span');
        badge.className = 'objects-menu-media';
        badge.setAttribute('role', 'img');
        for (let index = 0; index < 3; index++) {
            const bar = document.createElement('i');
            bar.className = 'objects-menu-media-bar';
            badge.appendChild(bar);
        }
        return badge;
    }

    _mediaStateFor(entity) {
        if (!this.preferences.showMediaActivity) return NO_MEDIA_STATE;
        const components = this.grid.modules.get('core.components')?.api;
        const resolve = typeof components?.getComponentRuntimeState === 'function'
            ? (componentId) => {
                try {
                    return components.getComponentRuntimeState(
                        { kind: 'object', id: entity.id },
                        componentId
                    )?.playback || null;
                } catch (error) {
                    // Inspector-style runtime state must never break the list.
                    return null;
                }
            }
            : null;
        return describeEntityMedia(entity, resolve);
    }

    _applyMediaIndicator(row, entity, state = null) {
        const badge = row.querySelector('.objects-menu-media');
        if (!badge) return false;

        const media = state || this._mediaStateFor(entity);
        const playing = String(media.playing === true);
        const label = mediaActivityLabel(media);
        if (badge.dataset.playing !== playing) badge.dataset.playing = playing;
        if (badge.getAttribute('aria-label') !== label) badge.setAttribute('aria-label', label);
        if (badge.title !== label) badge.title = label;
        row.classList.toggle('media-playing', media.playing === true);
        return media.playing === true;
    }

    _worldInteractions() {
        return this.grid.modules.get('core.ui')?.worldInteractions || null;
    }

    // The shared `visible` toggle only applies to entities that have something
    // in the scene to hide, so meshless and list-only rows keep a spacer.
    _isVisibilityToggleableEntity(entity) {
        return !!entity?.id
            && !!entity.data
            && !!entity.mesh
            && entity.type !== 'core:avatar'
            && entity.data.listOnly !== true;
    }

    _canToggleVisibility(entity) {
        if (!this._isVisibilityToggleableEntity(entity)) return false;
        const interactions = this._worldInteractions();
        if (!interactions?._setSharedToggleForEntities) return false;
        return interactions._canLocally
            ? interactions._canLocally(
                'entity:modify', entity.data?.owner, entity.data?.mutationAccess)
            : true;
    }

    _updateVisibilityButton(button, entity) {
        const hidden = entity.data?.visible === false;
        const canToggle = this._canToggleVisibility(entity);
        const name = getEntityLabel(entity);
        const action = hidden ? 'Show' : 'Hide';
        const hiddenValue = String(hidden);
        const ariaLabel = `${action} ${name}`;
        const title = canToggle
            ? `${action} ${name} without removing it from the space`
            : `${name} is ${hidden ? 'hidden' : 'visible'}; you do not have permission to change it`;
        if (button.dataset.hidden !== hiddenValue) {
            button.dataset.hidden = hiddenValue;
            button.setAttribute('aria-pressed', hiddenValue);
            setGridIcon(button, hidden ? 'visibilityOff' : 'visibility', { size: 16 });
        }
        if (button.getAttribute('aria-label') !== ariaLabel) {
            button.setAttribute('aria-label', ariaLabel);
        }
        if (button.title !== title) button.title = title;
        button.disabled = !canToggle;
    }

    _syncVisibilityButtons(entity) {
        for (const row of document.querySelectorAll('.objects-menu-row')) {
            if (String(row.dataset.entityId) !== String(entity.id)) continue;
            const button = row.querySelector('.objects-menu-row-visibility');
            if (button) this._updateVisibilityButton(button, entity);
        }
    }

    _isMovementLockableEntity(entity) {
        return !!entity?.id
            && !!entity.data
            && entity.type !== 'core:avatar'
            && entity.data.listOnly !== true;
    }

    _canToggleMovementLock(entity) {
        if (!this._isMovementLockableEntity(entity)) return false;
        const interactions = this._worldInteractions();
        if (!interactions?._setEntityMovementLocked) return false;
        return interactions._canLocally
            ? interactions._canLocally(
                'entity:modify', entity.data?.owner, entity.data?.mutationAccess)
            : true;
    }

    _updateMovementLockButton(button, entity) {
        const locked = entity.data?.movementLocked === true;
        const canToggle = this._canToggleMovementLock(entity);
        const name = getEntityLabel(entity);
        const action = locked ? 'Unlock' : 'Lock';
        const lockedValue = String(locked);
        const ariaLabel = `${action} drag movement for ${name}`;
        const title = canToggle
            ? `${action} drag movement for ${name}`
            : `${name} is ${locked ? 'locked' : 'unlocked'}; you do not have permission to change it`;
        if (button.dataset.locked !== lockedValue) {
            button.dataset.locked = lockedValue;
            button.setAttribute('aria-pressed', lockedValue);
            setGridIcon(button, locked ? 'lock' : 'lockOpen', { size: 16 });
        }
        if (button.getAttribute('aria-label') !== ariaLabel) {
            button.setAttribute('aria-label', ariaLabel);
        }
        if (button.title !== title) button.title = title;
        button.disabled = !canToggle;
    }

    _syncMovementLockButtons(entity) {
        for (const row of document.querySelectorAll('.objects-menu-row')) {
            if (String(row.dataset.entityId) !== String(entity.id)) continue;
            const button = row.querySelector('.objects-menu-row-lock');
            if (button) this._updateMovementLockButton(button, entity);
        }
    }

    _selectionMap() {
        return this._worldInteractions()?.selection || this._localSelection;
    }

    _getEntity(entityId) {
        const entities = this.grid.modules.get('core.entities')?.api;
        const direct = entities?.get?.(entityId);
        if (direct) return direct;
        return (entities?.getAll?.() || []).find(
            (entity) => String(entity.id) === String(entityId)
        ) || null;
    }

    _isSelectableEntity(entity) {
        if (getSpaceUserRestriction(this.grid, 'entity:select')) return false;
        if (!entity?.id || entity.type === 'core:avatar' || entity.data?.listOnly) return false;
        const interactions = this._worldInteractions();
        return interactions?._canLocally
            ? interactions._canLocally(
                'entity:modify', entity.data?.owner, entity.data?.mutationAccess)
            : true;
    }

    _isHoverableEntity(entity) {
        return !!entity?.id
            && entity.type !== 'core:avatar'
            && entity.data?.listOnly !== true
            && !!entity.mesh;
    }

    _isParentableEntity(entity) {
        return this._isSelectableEntity(entity) && entity.data?.transient !== true;
    }

    _canHostHierarchyChildren(entity) {
        if (isActiveAvatar(entity)) return true;
        return !!entity?.id
            && entity.type !== 'core:avatar'
            && entity.data?.listOnly !== true
            && entity.data?.transient !== true;
    }

    _selectionHighlightNumber() {
        const color = this._worldInteractions()?.selectionHighlightColor
            || DEFAULT_SELECTION_HIGHLIGHT_COLOR;
        return selectionColorNumber(color, DEFAULT_SELECTION_HIGHLIGHT_COLOR);
    }

    _createSelectionHelper(entity, color = this._selectionHighlightNumber(), { interactive = false } = {}) {
        const scene = this.grid.modules.get('core.scene')?.scene;
        if (entity?.mesh?.isObject3D && scene?.add) {
            const helper = new SelectionBoxHelper(entity.mesh, color, {
                entityId: interactive ? entity.id : null
            });
            scene.add(helper);
            return helper;
        }
        // A scene may be between hot-reload instances. Keep the shared
        // selection coherent; the next deliberate selection after scene load
        // will create the ordinary visible outline.
        return {
            update() {},
            removeFromParent() {},
            dispose() {}
        };
    }

    _deselectEntityId(entityId) {
        const id = String(entityId);
        const interactions = this._worldInteractions();
        if (interactions?._deselect) {
            interactions._deselect(id);
            return;
        }
        const entry = this._localSelection.get(id);
        entry?.helper?.removeFromParent?.();
        entry?.helper?.dispose?.();
        this._localSelection.delete(id);
    }

    _setSelectedEntityIds(entityIds) {
        const wanted = new Set();
        for (const rawId of entityIds || []) {
            const entity = this._getEntity(rawId);
            if (this._isSelectableEntity(entity)) wanted.add(String(entity.id));
        }

        const selection = this._selectionMap();
        for (const id of [...selection.keys()].map(String)) {
            if (!wanted.has(id)) this._deselectEntityId(id);
        }
        for (const id of wanted) {
            if (selection.has(id)) continue;
            const entity = this._getEntity(id);
            if (!entity) continue;
            selection.set(id, {
                entity,
                helper: this._createSelectionHelper(entity, this._selectionHighlightNumber(), {
                    interactive: true
                })
            });
        }
        if (this._hoverHighlight && wanted.has(this._hoverHighlight.entityId)) {
            this._clearHoverHighlight();
        }
        this._syncSelectionRows();
    }

    _syncSelectionRows() {
        const selection = this._selectionMap();
        for (const root of document.querySelectorAll('.objects-menu-root')) {
            let selectedCount = 0;
            for (const row of root.querySelectorAll('.objects-menu-row')) {
                const selected = selection.has(String(row.dataset.entityId));
                if (selected) selectedCount++;
                row.classList.toggle('selected', selected);
                row.setAttribute('aria-selected', String(selected));
            }
            this._updateSelectionSummary(root, selectedCount);
        }
    }

    // Selection changes far more often than the list is rebuilt — a marquee
    // updates it per pointer move — so the count is appended to the summary
    // the last render produced. The filtered-id snapshot includes collapsed
    // descendants so a still-active hidden selection never disappears from
    // the summary.
    _updateSelectionSummary(root, selectedCount = null) {
        const count = root?.querySelector?.('.objects-menu-summary-count');
        if (!count) return;
        const base = count.dataset?.listSummary ?? count.textContent ?? '';
        const listedIds = root?._objectsMenuState?.listedEntityIds;
        let selected = selectedCount;
        if (listedIds instanceof Set) {
            selected = this._selectedListedIds(root).length;
        } else if (selected === null) {
            const selection = this._selectionMap();
            selected = [...(root.querySelectorAll?.('.objects-menu-row') || [])]
                .filter((row) => selection.has(String(row.dataset?.entityId))).length
        }
        count.textContent = selected ? `${base} · ${selected} selected` : base;
    }

    _selectedListedIds(root) {
        const selection = this._selectionMap();
        const listedIds = root?._objectsMenuState?.listedEntityIds;
        const candidates = listedIds instanceof Set
            ? [...listedIds]
            : [...(root?.querySelectorAll?.('.objects-menu-row') || [])]
                .map((row) => row.dataset?.entityId)
                .filter(Boolean);
        return candidates.map(String).filter((id) => selection.has(id));
    }

    // Every selectable row currently listed, in display order — the run a
    // Shift click or Select All can reach. Rows the local user may not modify
    // stay out of it, so a range never silently includes something the world
    // would refuse to move.
    _selectableRowIds(root) {
        return [...(root?.querySelectorAll?.('.objects-menu-row') || [])]
            .map((row) => row.dataset?.entityId)
            .filter((id) => id && this._isSelectableEntity(this._getEntity(id)))
            .map(String);
    }

    _handleRowSelection(entity, row, root, event = {}) {
        const { ids, anchorId } = resolveListClickSelection({
            selectedIds: [...this._selectionMap().keys()],
            orderedIds: this._selectableRowIds(root),
            anchorId: root?._objectsMenuState?.selectionAnchorId ?? null,
            targetId: entity.id,
            toggle: !!(event.metaKey || event.ctrlKey),
            range: !!event.shiftKey
        });
        this._setSelectedEntityIds(ids);
        if (root?._objectsMenuState) root._objectsMenuState.selectionAnchorId = anchorId;
    }

    _selectAllRows(root) {
        const ids = this._selectableRowIds(root);
        this._setSelectedEntityIds(ids);
        if (root?._objectsMenuState) {
            root._objectsMenuState.selectionAnchorId = ids[0] ?? null;
        }
        return ids.length;
    }

    _clearRowSelection(root) {
        this._setSelectedEntityIds([]);
        if (root?._objectsMenuState) root._objectsMenuState.selectionAnchorId = null;
    }

    // Ctrl/Cmd+A over the list selects everything the current filter shows,
    // and Ctrl/Cmd+Shift+A clears it. Text fields keep their own select-all.
    _handleListShortcut(event, root) {
        if (isTextEntryTarget(event?.target)) return false;
        if (event?.key === 'Delete' || event?.code === 'Delete') {
            const interactions = this._worldInteractions();
            if (!interactions?._onDeleteSelection || !this._selectionMap().size) return false;
            event.preventDefault?.();
            interactions._onDeleteSelection(event);
            return true;
        }
        if (isDeselectAllShortcut(event)) {
            event.preventDefault?.();
            this._clearRowSelection(root);
            return true;
        }
        if (!isSelectAllShortcut(event)) return false;
        event.preventDefault?.();
        const count = this._selectAllRows(root);
        this._notify(count
            ? `Selected ${count} object${count === 1 ? '' : 's'}`
            : 'Nothing in this list can be selected');
        return true;
    }

    _showHoverHighlight(entity) {
        if (!this.preferences.highlightOnHover || !this._isHoverableEntity(entity)) return;
        const id = String(entity.id);
        if (this._selectionMap().has(id)) {
            this._clearHoverHighlight();
            return;
        }
        if (this._hoverHighlight?.entityId === id) {
            this._hoverHighlight.helper.update?.();
            return;
        }
        this._clearHoverHighlight();
        const helper = this._createSelectionHelper(entity);
        this._hoverHighlight = { entityId: id, helper };
    }

    _clearHoverHighlight() {
        if (!this._hoverHighlight) return;
        this._hoverHighlight.helper?.removeFromParent?.();
        this._hoverHighlight.helper?.dispose?.();
        this._hoverHighlight = null;
    }

    _dragIdsForEntity(entity, root) {
        const id = String(entity.id);
        const selection = this._selectionMap();
        if (!selection.has(id)) {
            this._setSelectedEntityIds([id]);
            if (root?._objectsMenuState) root._objectsMenuState.selectionAnchorId = id;
        }
        return [...this._selectionMap().keys()]
            .map(String)
            .filter((selectedId) => this._isParentableEntity(this._getEntity(selectedId)));
    }

    _readDraggedEntityIds(dataTransfer) {
        if (this._draggedEntityIds.length) return [...this._draggedEntityIds];
        const raw = dataTransfer?.getData?.(OBJECTS_MENU_ENTITY_DRAG_MIME);
        if (!raw) return [];
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.map(String) : [];
        } catch (error) {
            return [];
        }
    }

    _clearDragClasses() {
        for (const row of document.querySelectorAll('.objects-menu-row')) {
            row.classList.remove(
                'drag-source',
                'drag-target',
                'drag-target-before',
                'drag-target-after'
            );
            delete row.dataset.dropPosition;
        }
        for (const list of document.querySelectorAll('.objects-menu-list')) {
            list.classList.remove('drag-root-target');
        }
    }

    _clearDropTargets() {
        for (const row of document.querySelectorAll('.objects-menu-row')) {
            row.classList.remove('drag-target', 'drag-target-before', 'drag-target-after');
            delete row.dataset.dropPosition;
        }
    }

    _canReorderEntityIds(rawEntityIds, rawTargetId) {
        const targetId = String(rawTargetId);
        const target = this._getEntity(targetId);
        if (!target || rawEntityIds.map(String).includes(targetId)) return false;
        const targetParentId = getEntityHierarchyParentId(target) || null;
        const roots = this._selectedHierarchyRoots(
            [...new Set(rawEntityIds.map(String))]
                .filter((id) => this._isParentableEntity(this._getEntity(id)))
        );
        return roots.length > 0 && roots.every((id) =>
            (getEntityHierarchyParentId(this._getEntity(id)) || null) === targetParentId);
    }

    _canInsertEntityIds(rawEntityIds, rawTargetId) {
        const targetId = String(rawTargetId);
        const target = this._getEntity(targetId);
        const currentIds = new Set(this._getCurrentEntities().map(entity => String(entity.id)));
        if (!currentIds.has(targetId) || !this._canHostHierarchyChildren(target)
            || rawEntityIds.map(String).includes(targetId)) return false;
        const parentId = getEntityHierarchyParentId(target) || null;
        if (parentId && (!currentIds.has(parentId)
            || !this._canHostHierarchyChildren(this._getEntity(parentId)))) return false;
        const roots = this._selectedHierarchyRoots([...new Set(rawEntityIds.map(String))]);
        return roots.length > 0 && roots.every(id => currentIds.has(id)
            && this._isParentableEntity(this._getEntity(id))
            && (!parentId || !this._wouldCreateParentCycle(id, parentId)));
    }

    _listInsertionAtY(list, clientY) {
        let nearest = null;
        let distance = 6;
        for (const row of list.querySelectorAll('.objects-menu-row')) {
            const rect = row.getBoundingClientRect();
            for (const after of [false, true]) {
                const delta = Math.abs(clientY - (after ? rect.bottom : rect.top));
                if (delta >= distance) continue;
                distance = delta;
                nearest = { row, targetId: row.dataset.entityId, after };
            }
        }
        return nearest;
    }

    _rowInsertionPosition(row, clientY) {
        const rect = row.getBoundingClientRect();
        const relativeY = (clientY - rect.top) / Math.max(1, rect.height);
        return relativeY <= 0.28 ? 'before' : relativeY >= 0.72 ? 'after' : null;
    }

    _reorderEntityIds(rawEntityIds, rawTargetId, after = false) {
        const targetId = String(rawTargetId);
        if (!this._canReorderEntityIds(rawEntityIds, targetId)) {
            this._notify('Objects can be reordered beside siblings with the same parent');
            return false;
        }

        const roots = this._selectedHierarchyRoots([...new Set(rawEntityIds.map(String))]);
        const moving = new Set(roots);
        const current = sortObjectMenuEntities(
            this._getCurrentEntities(),
            { ...this.preferences, manualOrder: this.manualOrder }
        ).map((entity) => String(entity.id));
        const moved = current.filter((id) => moving.has(id));
        const remaining = current.filter((id) => !moving.has(id));
        const targetIndex = remaining.indexOf(targetId);
        if (!moved.length || targetIndex < 0) return false;
        remaining.splice(targetIndex + (after ? 1 : 0), 0, ...moved);

        this.manualOrder = [...new Set(remaining)];
        this.preferences = normalizeViewPreferences({
            ...this.preferences,
            sortBy: 'manual'
        });
        this._saveManualOrder();
        this._savePreferences();
        this._refreshAll();
        return true;
    }

    // Rows span the list, so the drag box is a vertical band; the shared
    // controller draws it and reports which rows it covers, and this class
    // keeps ownership of what "selected" means for a world entity.
    _marquee() {
        if (!this._listMarquee) {
            this._listMarquee = new ListMarquee({
                axis: 'y',
                className: 'objects-menu-marquee',
                itemSelector: '.objects-menu-row',
                idOf: (row) => row.dataset?.entityId ?? null,
                onSelect: (ids) => {
                    for (const root of document.querySelectorAll('.objects-menu-root')) {
                        if (root._objectsMenuState) root._objectsMenuState.suppressSelectionClick = true;
                    }
                    this._setSelectedEntityIds(ids);
                }
            });
        }
        return this._listMarquee;
    }

    _startMarquee(event, list, { clearOnClick = true } = {}) {
        this._marquee().start(event, list, {
            baseIds: [...this._selectionMap().keys()].map(String),
            clearOnClick
        });
    }

    _updateMarquee(event) {
        this._listMarquee?.update(event);
    }

    _finishMarquee(event, { cancel = false } = {}) {
        this._listMarquee?.finish(event, { cancel });
    }

    _selectedHierarchyRoots(entityIds) {
        const selected = new Set(entityIds.map(String));
        return entityIds.map(String).filter((id) => {
            const visited = new Set([id]);
            let hasSelectedAncestor = false;
            let parentId = getEntityHierarchyParentId(this._getEntity(id));
            while (parentId) {
                // A malformed cycle has no true root. Keep every selected
                // cycle member so dropping at root can remove all bad edges
                // (or dropping on a valid target can flatten and repair it).
                if (visited.has(parentId)) return true;
                if (selected.has(parentId)) hasSelectedAncestor = true;
                visited.add(parentId);
                parentId = getEntityHierarchyParentId(this._getEntity(parentId));
            }
            return !hasSelectedAncestor;
        });
    }

    // The world and Objects list share this menu. Keep the clicked object
    // out of the moving roots and use the same transaction as a row drop.
    hierarchyMenuItems(anchor, selection = []) {
        const items = [];
        const children = selection.filter(entity => entity.id !== anchor.id);
        const attachment = findParentAttachment(anchor, { activeOnly:true });
        const parentId = getEntityHierarchyParentId(anchor);
        if (!children.length && !parentId) return items;

        const run = async (targets, parent) => {
            const interactions = this._worldInteractions();
            const current = new Set(this._getCurrentEntities());
            // A menu can outlive a selection, permission or layer change.
            // Avoid letting the drag path filter this into a partial edit.
            if (!current.has(anchor)
                || targets.some(entity => !current.has(entity) || !this._isParentableEntity(entity))
                || (parent && (selection.length !== this._selectionMap().size
                    || selection.some(entity => this._selectionMap().get(entity.id)?.entity !== entity)))
                || (!parent && (findParentAttachment(anchor, { activeOnly:true })?.id !== attachment?.id
                    || getEntityHierarchyParentId(anchor) !== parentId))) {
                this._notify('The objects or their permissions changed. Open the menu again.');
                return false;
            }
            try {
                return await interactions.history.runMutation(() => {
                    const session = interactions.freeTransform;
                    if (session && (session.targets || [session.entity]).some(entity => targets.includes(entity))) {
                        interactions._endFreeTransform({ cancelActive: true });
                    }
                    return this._handleHierarchyDrop(targets.map(entity => entity.id), parent?.id ?? null);
                });
            } catch (error) {
                this._notify(error?.message || 'Unable to change object parenting');
                return false;
            }
        };

        if (children.length) {
            const roots = this._selectedHierarchyRoots(children.map(entity => entity.id));
            items.push({
                label: 'Parent selection to this object',
                icon: 'grid:link',
                disabled: !this._canHostHierarchyChildren(anchor)
                    || children.some(entity => !this._isParentableEntity(entity))
                    || roots.some(id => this._wouldCreateParentCycle(id, anchor.id))
                    || roots.every(id => getEntityHierarchyParentId(this._getEntity(id)) === anchor.id),
                action: () => run(children, anchor)
            });
        }
        if (parentId) items.push({
            label: children.length ? 'Unparent this object' : 'Unparent',
            icon: 'grid:disconnect',
            disabled: !this._isParentableEntity(anchor),
            action: () => run([anchor], null)
        });
        return items;
    }

    _queueHierarchyDrop(entityIds, parentId, insertion = null) {
        void this._handleHierarchyDrop(entityIds, parentId, insertion).catch((error) => {
            console.warn('[ObjectsMenu] Hierarchy drop failed:', error);
            this._notify(error?.message || 'Unable to change object parenting');
            this._clearDragClasses();
            this._draggedEntityIds = [];
        });
    }

    _wouldCreateParentCycle(childId, parentId) {
        const child = String(childId);
        let cursor = String(parentId || '');
        const visited = new Set();
        while (cursor) {
            if (cursor === child) return true;
            if (visited.has(cursor)) return true;
            visited.add(cursor);
            cursor = getEntityHierarchyParentId(this._getEntity(cursor)) || '';
        }
        return false;
    }

    _captureParentingSnapshot(entity) {
        const components = Array.isArray(entity?.data?.components) ? entity.data.components : [];
        const attachment = findParentAttachment(entity);
        return {
            entityId: String(entity.id),
            transform: snapshotTransform(entity),
            attachment: cloneSerializable(attachment, null),
            attachmentIndex: attachment ? components.indexOf(attachment) : -1
        };
    }

    _snapshotWithParent(entity, parent, before) {
        const entitiesApi = this.grid.modules.get('core.entities')?.api;
        const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        const childWorld = resolveAttachmentWorldMatrix(entity, entitiesApi, { activeIds });
        if (childWorld.error) throw new Error(childWorld.error);
        const parentWorld = resolveAttachmentWorldMatrix(parent, entitiesApi, { activeIds });
        if (parentWorld.error) throw new Error(parentWorld.error);

        const local = parentWorld.matrix.clone().invert().multiply(childWorld.matrix);
        // Parenting snapshots are used verbatim by undo. Never mutate the
        // captured component record when deriving the after state for an
        // already-parented object.
        const attachment = cloneSerializable(before.attachment, null) || {
            type: PARENT_ATTACHMENT_TYPE,
            version: 1,
            enabled: true,
            properties: {}
        };
        const derived = attachmentPropertiesForLocalMatrix(
            parent.id,
            local,
            { ...attachment.properties, parentBone: '', boneModelObjectId: '', boneMode: 'follow', ikPoleObjectId: '' }
        );
        if (derived.error) throw new Error(derived.error);
        attachment.enabled = true;
        attachment.properties = {
            ...PARENT_ATTACHMENT_DEFAULTS,
            ...derived.properties
        };
        return {
            entityId: before.entityId,
            transform: cloneSerializable(before.transform),
            attachment,
            attachmentIndex: before.attachmentIndex
        };
    }

    _snapshotWithoutParent(entity, before) {
        const entitiesApi = this.grid.modules.get('core.entities')?.api;
        const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        // Even an invalid/cyclic attachment returns the authored fallback
        // matrix. That lets dropping it at root repair the broken hierarchy.
        const world = resolveAttachmentWorldMatrix(entity, entitiesApi, { activeIds }).matrix;
        const position = new THREE.Vector3();
        const quaternion = new THREE.Quaternion();
        const scale = new THREE.Vector3();
        world.decompose(position, quaternion, scale);
        const rotation = new THREE.Euler().setFromQuaternion(quaternion, 'XYZ');
        return {
            entityId: before.entityId,
            transform: {
                position: { x: position.x, y: position.y, z: position.z },
                rotation: {
                    x: rotation.x,
                    y: rotation.y,
                    z: rotation.z,
                    order: 'XYZ'
                },
                scale: { x: scale.x, y: scale.y, z: scale.z }
            },
            attachment: null,
            attachmentIndex: -1
        };
    }

    _applyAuthoredTransform(entity, transform) {
        setVector(entity.position, transform?.position, { x: 0, y: 0, z: 0 });
        setRotation(entity.rotation, transform?.rotation);
        setVector(entity.scale, transform?.scale, { x: 1, y: 1, z: 1 });
    }

    _restoreMeshToAuthoredTransform(entity) {
        if (!entity?.mesh) return;
        // Reclaim automatic matrix composition from an attachment that was
        // rendering shear through a manually written matrix.
        if (typeof entity.mesh.matrixAutoUpdate === 'boolean') {
            entity.mesh.matrixAutoUpdate = true;
        }
        if (entity.mesh.position?.copy && entity.position) entity.mesh.position.copy(entity.position);
        if (entity.mesh.rotation?.copy && entity.rotation) entity.mesh.rotation.copy(entity.rotation);
        if (entity.mesh.scale?.copy && entity.scale) entity.mesh.scale.copy(entity.scale);
        entity.mesh.updateMatrix?.();
        entity.mesh.updateMatrixWorld?.(true);
        entity.nameTag?.update?.(entity);
    }

    async _applyParentingSnapshot(snapshot) {
        const entity = this._getEntity(snapshot.entityId);
        const components = this.grid.modules.get('core.components')?.api;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        if (!entity || !components) return false;

        const beforeTransform = snapshotTransform(entity);
        this._applyAuthoredTransform(entity, snapshot.transform);
        let current = findParentAttachment(entity);
        const desired = snapshot.attachment;
        let committedByComponent = false;

        if (!desired) {
            if (current) {
                if (!components.removeComponent(
                    { kind: 'object', id: entity.id }, current.id
                )) return false;
                committedByComponent = true;
                current = null;
            }
            this._restoreMeshToAuthoredTransform(entity);
        } else if (!current) {
            const created = await components.addComponent(
                { kind: 'object', id: entity.id },
                PARENT_ATTACHMENT_TYPE,
                { ...PARENT_ATTACHMENT_DEFAULTS, ...(desired.properties || {}) }
            );
            if (!created) return false;
            committedByComponent = true;
            current = findParentAttachment(entity);
            if (desired.enabled === false && current) {
                if (!await components.setComponentEnabled(
                    { kind: 'object', id: entity.id }, current.id, false
                )) return false;
            }
        } else {
            const desiredProperties = {
                ...PARENT_ATTACHMENT_DEFAULTS,
                ...(desired.properties || {})
            };
            for (const [key, value] of Object.entries(desiredProperties)) {
                if (Object.is(current.properties?.[key], value)) continue;
                const changed = await components.setComponentProperty(
                    { kind: 'object', id: entity.id }, current.id, key, value
                );
                if (!changed) return false;
                committedByComponent = true;
            }
            const enabled = desired.enabled !== false;
            if ((current.enabled !== false) !== enabled) {
                if (!await components.setComponentEnabled(
                    { kind: 'object', id: entity.id }, current.id, enabled
                )) return false;
                committedByComponent = true;
            }
        }

        if (!committedByComponent
            && JSON.stringify(beforeTransform) !== JSON.stringify(snapshot.transform)) {
            spaces?.commitEntityTransform?.(entity.id, { components: true });
            components.reconcileObject?.(entity.id);
        }
        return true;
    }

    _restoreParentingSnapshot(snapshot) {
        const entity = this._getEntity(snapshot.entityId);
        const componentsApi = this.grid.modules.get('core.components')?.api;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        if (!entity?.data || !componentsApi) return false;
        if (!Array.isArray(entity.data.components)) entity.data.components = [];

        this._applyAuthoredTransform(entity, snapshot.transform);
        const current = findParentAttachment(entity);
        if (current) {
            const index = entity.data.components.indexOf(current);
            if (snapshot.attachment) {
                entity.data.components[index] = cloneSerializable(snapshot.attachment, current);
            } else {
                entity.data.components.splice(index, 1);
            }
        } else if (snapshot.attachment) {
            const index = Number.isInteger(snapshot.attachmentIndex)
                ? THREE.MathUtils.clamp(snapshot.attachmentIndex, 0, entity.data.components.length)
                : entity.data.components.length;
            entity.data.components.splice(
                index,
                0,
                cloneSerializable(snapshot.attachment, snapshot.attachment)
            );
        }

        componentsApi.reconcileObject?.(entity.id);
        if (!snapshot.attachment) this._restoreMeshToAuthoredTransform(entity);
        spaces?.commitEntityTransform?.(entity.id, { components: true });
        this.grid.modules.emit?.('component:changed', {
            target: { kind: 'object', id: entity.id }
        });
        return true;
    }

    async _applyParentingSnapshots(snapshots) {
        for (const snapshot of snapshots) {
            if (!this._restoreParentingSnapshot(snapshot)) return false;
        }
        this._refreshAll();
        return true;
    }

    async _handleHierarchyDrop(rawEntityIds, rawParentId, insertion = null) {
        this._clearDragClasses();
        this._draggedEntityIds = [];
        const currentIds = new Set(this._getCurrentEntities().map((entity) => String(entity.id)));
        const requestedIds = [...new Set((rawEntityIds || []).map(String))]
            .filter((id) => currentIds.has(id) && this._isParentableEntity(this._getEntity(id)));
        if (!requestedIds.length) return false;

        const parentId = rawParentId === null || rawParentId === undefined
            ? null
            : String(rawParentId);
        const parent = parentId ? this._getEntity(parentId) : null;
        if (insertion && (!this._canInsertEntityIds(rawEntityIds, insertion.targetId)
            || (getEntityHierarchyParentId(this._getEntity(String(insertion.targetId))) || null) !== parentId)) {
            this._notify('That insertion position is unavailable');
            return false;
        }
        if (parentId && (!currentIds.has(parentId) || !this._canHostHierarchyChildren(parent))) {
            this._notify('That parent object is unavailable');
            return false;
        }
        if (parentId && requestedIds.includes(parentId)) {
            this._notify('An object cannot be parented to itself or its selected group');
            return false;
        }

        // Moving a hierarchy selection behaves like an outliner in a 3D
        // editor: selected descendants travel with their selected ancestor
        // instead of being flattened into siblings.
        const roots = this._selectedHierarchyRoots(requestedIds);
        const entityIds = roots.filter((id) => {
            const entity = this._getEntity(id);
            const currentParentId = getEntityHierarchyParentId(entity);
            if (parentId) return currentParentId !== parentId;
            return !!findParentAttachment(entity);
        });
        if (!entityIds.length && !insertion) return false;

        const orderBefore = insertion ? { manualOrder: [...this.manualOrder], sortBy: this.preferences.sortBy } : null;

        if (parentId) {
            for (const childId of entityIds) {
                if (this._wouldCreateParentCycle(childId, parentId)) {
                    this._notify('That drop would create a parenting cycle');
                    return false;
                }
            }
        }

        const before = entityIds.map((id) => this._captureParentingSnapshot(this._getEntity(id)));
        let after;
        try {
            after = before.map((snapshot) => {
                const entity = this._getEntity(snapshot.entityId);
                return parent
                    ? this._snapshotWithParent(entity, parent, snapshot)
                    : this._snapshotWithoutParent(entity, snapshot);
            });
        } catch (error) {
            this._notify(error?.message || 'Unable to change object parenting');
            return false;
        }

        const applied = [];
        try {
            for (let index = 0; index < after.length; index++) {
                applied.push(index);
                if (!await this._applyParentingSnapshot(after[index])) {
                    throw new Error('The object cannot be modified in this space');
                }
            }
        } catch (error) {
            for (const index of applied.reverse()) {
                try { this._restoreParentingSnapshot(before[index]); } catch (rollbackError) {}
            }
            this._notify(error?.message || 'Unable to change object parenting');
            return false;
        }

        // Capture the API-created component IDs. Undo/redo restores these
        // exact IDs so trigger actions that reference a ParentAttachment do
        // not silently break after an unparent/redo round trip.
        const committedAfter = entityIds.map(
            (id) => this._captureParentingSnapshot(this._getEntity(id))
        );
        if (insertion && !this._reorderEntityIds(roots, insertion.targetId, insertion.after)) {
            await this._applyParentingSnapshots(before);
            return false;
        }
        const orderAfter = insertion ? { manualOrder: [...this.manualOrder], sortBy: this.preferences.sortBy } : null;
        const restore = async (snapshots, order) => {
            if (!await this._applyParentingSnapshots(snapshots)) return false;
            if (order) {
                this.manualOrder = [...order.manualOrder];
                this.preferences = normalizeViewPreferences({ ...this.preferences, sortBy: order.sortBy });
                this._saveManualOrder();
                this._savePreferences();
                this._refreshAll();
            }
            return true;
        };
        const interactions = this._worldInteractions();
        interactions?.history?.push?.({
            label: insertion ? 'insert objects' : parentId
                ? `parent ${entityIds.length === 1 ? 'object' : 'objects'}`
                : `unparent ${entityIds.length === 1 ? 'object' : 'objects'}`,
            undo: () => restore(before, orderBefore),
            redo: () => restore(committedAfter, orderAfter)
        });
        this._refreshAll();
        this._notify(insertion ? `Inserted ${roots.length} object${roots.length === 1 ? '' : 's'}` : parentId
            ? `Parented ${entityIds.length} object${entityIds.length === 1 ? '' : 's'} to ${getEntityLabel(parent)}`
            : `Moved ${entityIds.length} object${entityIds.length === 1 ? '' : 's'} to the hierarchy root`);
        return true;
    }

    _notify(message) {
        this.grid.modules.get('core.ui')?.api?.showNotification?.(message, 2200);
    }

    _updatePositionReadout(element, entity) {
        const values = ['x', 'y', 'z'].map((axis) => {
            const value = Number(entity.position?.[axis]);
            return (Number.isFinite(value) ? value : 0).toFixed(1);
        });
        const text = values.join('  ');
        if (element.textContent !== text) element.textContent = text;
        const title = `Position: ${values.join(', ')}`;
        if (element.title !== title) element.title = title;
    }

    // Right-clicking empty list space. The shortcuts are spelled out here
    // because a drag box and a modifier chord are not discoverable on their
    // own, and a pointer-only user still needs a way to select everything.
    _showListMenu(event, root) {
        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.showContextMenu) return;
        const selectableIds = this._selectableRowIds(root);
        const selectable = selectableIds.length;
        // A collapsed descendant is still part of this filtered list and can
        // remain selected even though it has no rendered row. Keep Deselect
        // All aligned with the summary while Select All stays visible-row-only.
        const selected = this._selectedListedIds(root).length;
        ui.api.showContextMenu(event.clientX, event.clientY, [
            { header: selected ? `${selected} selected` : 'Object list' },
            {
                label: `Select All (${selectable})`,
                icon: 'grid:list',
                disabled: !selectable,
                action: () => this._selectAllRows(root)
            },
            {
                label: 'Deselect All',
                icon: 'grid:grid',
                disabled: !selected,
                action: () => this._clearRowSelection(root)
            }
        ]);
    }

    _openEntityMenu(entity, screenX, screenY) {
        if (entity.data?.listOnly && entity.data?.localUser) {
            this._openLocalUserMenu(entity, screenX, screenY);
            return;
        }
        this.grid.modules.emit('entity:rightclicked', {
            entityId: entity.id,
            screenX,
            screenY,
            source: 'objects-menu'
        });
    }

    _openLocalUserMenu(entity, screenX, screenY) {
        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.showContextMenu) return;

        const userKey = entity.data?.publicKey || entity.data?.userId || entity.data?.owner || null;
        const openProfile = (tab) => {
            const liveUi = this.grid.modules.get('core.ui')?.api;
            liveUi?.showUserProfile?.(userKey, tab);
        };
        ui.api.showContextMenu(screenX, screenY, [
            { header: `${getEntityLabel(entity)} (you)` },
            { separator: true },
            {
                label: 'View Profile',
                icon: 'grid:profile',
                action: () => openProfile()
            },
            {
                label: 'Customize Avatar',
                icon: 'grid:palette',
                action: () => openProfile('avatar')
            }
        ], {
            publicKey: userKey,
            localUser: true,
            source: 'objects-menu'
        });
    }
}
