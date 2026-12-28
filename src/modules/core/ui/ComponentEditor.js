// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { normalizeAvatarExemptUsers, MAX_AVATAR_EXEMPT_USERS } from '../../../../shared/avatar-role-levels.js';
import { prepareSpaceModuleSources, MAX_SPACE_MODULES } from '../components/SpaceModuleSources.js';
import {
    serializeColor,
    serializedColorToCSS,
    splitSerializedColor
} from '../../../core/color.js';
import {
    CURVE_MAX_KEYS,
    evaluateGradient,
    evaluateSanitizedCurve,
    GRADIENT_MAX_STOPS,
    normalizeVector2,
    normalizeVector3,
    sanitizeCurve,
    sanitizeGradient
} from '../components/PropertyValues.js';
import {
    createComponentClipboardPayload,
    parseComponentClipboardPayload,
    readComponentClipboard,
    storeComponentClipboard
} from '../components/ComponentClipboard.js';
import {
    applyComponentSchemaDefaults,
    normalizeComponentReference,
    normalizeComponentSchema
} from '../components/ComponentSchema.js';
import {
    commonComponentDefinitions,
    searchComponentDefinitions
} from '../components/ComponentSearch.js';
import { validateCreatorGraph } from '../components/CreatorRuntimeABI.js';
import { collectAnimationTargetFields } from './AnimationTargetFields.js';
import { buildTargetPicker, TARGET_PICKER_STYLES } from './TargetPicker.js';
import { getEntityDisplayName } from '../console/CommandUtils.js';
import { listSceneObjects, sceneObjectLabel, listComponentHosts, referenceHostValue } from './SceneTargetOptions.js';
import { describeSourceModelType, is3DModelType } from '../files/FileTypeSupport.js';
import { captureScrollOffsets, focusWithoutScrolling } from './ScrollPreservation.js';
import { renderIconValue, setGridIcon } from './icons/GridIcon.js';
import { enableNumberScrub } from './NumberScrub.js';

const ACTION_TYPES = [
    ['wait', 'Wait'],
    ['play-audio', 'Play the sound'],
    ['pause-audio', 'Pause the sound'],
    ['stop-audio', 'Stop the sound'],
    ['toggle-audio', 'Play or pause the sound'],
    ['enable-component', 'Turn on'],
    ['disable-component', 'Turn off'],
    ['toggle-component', 'Turn on or off'],
    ['set-property', 'Change a setting'],
    ['invoke-component-action', 'Run an action by name'],
    ['emit-message', 'Send a message']
];
// The action people most often want from a component, when it has one.
const USUAL_ACTIONS = ['toggle', 'play', 'start', 'reset'];
const RUN_PREFIX = 'run:';

function usualAction(definition) {
    const names = Object.keys(definition?.actions || {});
    return USUAL_ACTIONS.find((name) => names.includes(name)) || names[0] || '';
}

/** "Light", then "Light 2" for the second one, instead of raw IDs. */
function componentNames(components, definitions) {
    const seen = new Map();
    return new Map(asArray(components).map((component) => {
        const name = definitions.get(component?.type)?.displayName || humanize(component?.type);
        const count = (seen.get(name) || 0) + 1;
        seen.set(name, count);
        return [component?.id, count === 1 ? name : `${name} ${count}`];
    }));
}

export const COMPONENT_DRAG_MIME = 'application/x-grid-component';
export const COMPONENT_TARGET_DRAG_MIME = 'application/x-grid-component-target';
export const COMPONENT_TEMPLATE_DRAG_MIME = 'application/x-grid-component-template';
const INVENTORY_DRAG_MIME = 'application/x-grid-inventory';
const LOCAL_FILE_DRAG_MIME = 'application/x-grid-local-file';

const AUDIO_ACTIONS = new Set(['play-audio', 'pause-audio', 'stop-audio', 'toggle-audio']);
const COMPONENT_ACTIONS = new Set([
    ...AUDIO_ACTIONS,
    'enable-component',
    'disable-component',
    'toggle-component',
    'set-property',
    'invoke-component-action'
]);

function actionEditorValueIsComplete(action) {
    if (!action || typeof action !== 'object' || Array.isArray(action)) return false;
    if (action.type === 'wait') {
        const seconds = Number(action.seconds);
        return Number.isFinite(seconds) && seconds >= 0 && seconds <= 86400;
    }
    if (!ACTION_TYPES.some(([type]) => type === action.type)) return false;
    if (!action.target || typeof action.target !== 'object' || Array.isArray(action.target)) {
        return false;
    }
    if (!['component', 'object'].includes(action.target.kind)) return false;
    if (action.target.objectId === '') return false;
    if (action.type !== 'emit-message' && !action.target.componentId) return false;
    if (action.type === 'set-property') {
        return typeof action.property === 'string' && !!action.property.trim();
    }
    if (action.type === 'invoke-component-action') {
        return typeof action.actionName === 'string' && !!action.actionName.trim()
            && (action.args === undefined || isPlainRecord(action.args));
    }
    if (action.type === 'emit-message') {
        return typeof action.message === 'string' && !!action.message.trim();
    }
    return true;
}

const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'webm']);
const SCRIPT_EXTENSIONS = new Set(['js', 'mjs', 'cjs', 'ts']);
const MEDIA_SCREEN_IMAGE_EXTENSIONS = new Set([
    'apng', 'avif', 'bmp', 'gif', 'jpeg', 'jpg', 'png', 'svg', 'webp'
]);
// Narrows the system file chooser. `_assetMatchesKind` still decides.
const ASSET_KIND_ACCEPT = Object.freeze({
    audio: 'audio/*,.mp3,.wav,.ogg,.oga,.m4a,.aac,.flac,.opus',
    'image/': 'image/*',
    'media-screen': 'image/*,video/*,application/pdf',
    'floor-media': 'image/*,video/*',
    'skybox-media': 'image/*,video/*,.hdr,.exr',
    'creator-script': '.js,.mjs,.cjs'
});
const MEDIA_SCREEN_VIDEO_EXTENSIONS = new Set(['m4v', 'mov', 'mp4', 'ogv', 'webm']);
const SKYBOX_IMAGE_EXTENSIONS = new Set(['hdr', 'exr']);
// HDR/EXR declare ordinary image/* MIME types, so a kind that cannot decode
// them has to name them rather than rely on the prefix test.
const SKYBOX_IMAGE_MIMES = new Set([
    'image/vnd.radiance', 'image/x-exr', 'image/x-hdr'
]);

// Editor-only runtime actions are a local-user authority boundary. Keep the
// control registry and ticket mint private to this module: external modules
// can call the public component API and synthesize DOM events, but they cannot
// produce a ticket backed by a browser-trusted event on the exact control.
const TRUSTED_EDITOR_ACTION_CONTROLS = new WeakMap();
const TRUSTED_EDITOR_ACTION_TICKETS = new WeakMap();
let componentEditorAccessibilitySerial = 0;

function editorTargetKey(target) {
    return target?.kind && target?.id !== undefined
        ? `${target.kind}:${String(target.id)}`
        : null;
}

function registerTrustedEditorActionControl(control, metadata = {}) {
    if (!control || typeof control !== 'object') return false;
    TRUSTED_EDITOR_ACTION_CONTROLS.set(control, Object.freeze({
        componentId: String(metadata.componentId || ''),
        actionName: String(metadata.actionName || ''),
        targetKey: String(metadata.targetKey || ''),
        eventType: String(metadata.eventType || 'click')
    }));
    return true;
}

function claimTrustedEditorAction(control, event) {
    const metadata = TRUSTED_EDITOR_ACTION_CONTROLS.get(control);
    if (!metadata
        || event?.isTrusted !== true
        || event.currentTarget !== control
        || event.type !== metadata.eventType
        || !control.isConnected
        || !control.closest?.('.component-editor')) return null;
    const ticket = Object.freeze({});
    TRUSTED_EDITOR_ACTION_TICKETS.set(ticket, metadata);
    return ticket;
}

/**
 * Consume a one-shot editor-action ticket. Only ComponentEditor can mint one;
 * core.components imports this read/consume half of the capability.
 */
export function consumeTrustedComponentEditorAction(ticket, expected = {}) {
    const metadata = ticket && typeof ticket === 'object'
        ? TRUSTED_EDITOR_ACTION_TICKETS.get(ticket)
        : null;
    if (!metadata) return null;
    TRUSTED_EDITOR_ACTION_TICKETS.delete(ticket);
    if (metadata.componentId !== String(expected.componentId || '')
        || metadata.actionName !== String(expected.actionName || '')) return null;
    return metadata;
}

function humanize(value) {
    return String(value || '')
        .replace(/[-_.:]+/g, ' ')
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/^./, (letter) => letter.toUpperCase());
}

function asArray(value) {
    if (Array.isArray(value)) return value;
    if (value instanceof Map) return [...value.values()];
    return [];
}

function cloneJSON(value, fallback = null) {
    try {
        return value === undefined ? fallback : structuredClone(value);
    } catch {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return fallback;
        }
    }
}

function componentId() {
    return globalThis.crypto?.randomUUID?.() ||
        `action-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function componentDragPayload(dataTransfer, fallbackComponentId = '') {
    const encoded = dataTransfer?.getData?.(COMPONENT_TARGET_DRAG_MIME);
    if (encoded) {
        try {
            const parsed = JSON.parse(encoded);
            const draggedComponentId = typeof parsed?.componentId === 'string'
                ? parsed.componentId.trim()
                : '';
            const targetKind = parsed?.target?.kind;
            const targetId = typeof parsed?.target?.id === 'string'
                ? parsed.target.id.trim()
                : '';
            if (draggedComponentId) {
                return {
                    componentId: draggedComponentId,
                    target: ['object', 'space'].includes(targetKind) && targetId
                        ? { kind: targetKind, id: targetId }
                        : null
                };
            }
        } catch {
            // Fall through to the legacy component-ID-only MIME payload.
        }
    }
    const draggedComponentId = String(fallbackComponentId
        || dataTransfer?.getData?.(COMPONENT_DRAG_MIME)
        || '').trim();
    return draggedComponentId ? { componentId: draggedComponentId, target: null } : null;
}

function sameComponentTarget(first, second) {
    return !!first?.kind && !!second?.kind
        && first.kind === second.kind
        && String(first.id) === String(second.id);
}

/** What Reset returns to: the value a newly added component begins with. */
function resetValue(definition, key, schema) {
    for (const values of [definition?.startProperties, definition?.defaultProperties]) {
        if (Object.prototype.hasOwnProperty.call(values || {}, key)) return values[key];
    }
    return schema?.default;
}

function descriptorEntries(definition) {
    let schema = definition?.propertySchema || {};
    if (schema?.type === 'object' && schema.properties) schema = schema.properties;
    else if (schema?.properties && !Array.isArray(schema)) {
        const looksLikePropertyMap = Object.entries(schema).some(([key, entry]) =>
            key !== 'properties' && entry && typeof entry === 'object' &&
            (entry.type || entry.editor || entry.label));
        if (!looksLikePropertyMap) schema = schema.properties;
    }

    if (Array.isArray(schema)) {
        return schema
            .map((entry) => [entry?.key || entry?.name, entry])
            .filter(([key, entry]) => typeof key === 'string' && key && entry?.editor !== 'hidden');
    }
    if (!schema || typeof schema !== 'object') return [];
    return Object.entries(schema).filter(([, entry]) =>
        entry && typeof entry === 'object' && entry.editor !== 'hidden');
}

function optionEntries(schema = {}) {
    const values = schema.options || schema.enum || [];
    return asArray(values).map((entry) => {
        if (entry && typeof entry === 'object') {
            return [entry.value ?? entry.id ?? entry.key, entry.label || entry.name || humanize(entry.value)];
        }
        return [entry, humanize(entry)];
    });
}

function fieldType(schema = {}, value) {
    if (schema.editor === 'direction3d' || schema.control === 'direction3d') return 'direction3d';
    if (schema.editor === 'range-number' || schema.control === 'range-number') return 'range-number';
    if (schema.editor === 'animation-targets') return 'animation-targets';
    if (schema.editor === 'visual-graph' || schema.control === 'visual-graph') return 'visual-graph';
    if (schema.editor === 'json' || schema.control === 'json') return 'json';
    if (schema.editor === 'runtime-enum' || schema.control === 'runtime-enum') return 'runtime-enum';
    // Lets a plain string property that already stores an object id adopt the
    // picker without changing its serialized shape or its component version.
    if (schema.editor === 'objectRef' || schema.control === 'objectRef') return 'objectRef';
    if (schema.editor === 'bitmask' || schema.control === 'bitmask') return 'bitmask';
    if (schema.editor === 'shader-uniforms') return 'shader-uniforms';
    if (schema.editor === 'behavior-properties') return 'behavior-properties';
    if (schema.editor === 'state-machine') return 'state-machine';
    if (schema.editor === 'user-list') return 'user-list';
    if (schema.editor === 'module-list') return 'module-list';
    if (schema.editor === 'waypoints') return 'waypoints';
    if (schema.type === 'actions' || schema.editor === 'actions' || schema.control === 'actions') return 'actions';
    if (schema.type === 'asset' || schema.format === 'asset' || schema.editor === 'asset' || schema.control === 'asset') return 'asset';
    if (schema.type === 'enum' || schema.enum || schema.options) return 'enum';
    if (schema.type) return schema.type;
    if (typeof value === 'boolean') return 'boolean';
    if (typeof value === 'number') return 'number';
    return 'string';
}

/**
 * A whole-document JSON setting as Grid will store it: keys the document leaves
 * out come from the default one. A save that omits them is compared with the
 * filled-in record afterwards and refused as a conflicting edit, so send it full.
 */
function storedJSONProperty(component, definition, key, value) {
    if (!definition?.propertyTreeSchema) return value;
    return applyComponentSchemaDefaults(definition.propertyTreeSchema, cloneJSON({
        ...(component?.properties || {}), [key]: value
    }, {}))[key];
}

/** Why a whole-document JSON setting cannot be saved, or null when it can. */
function jsonPropertyProblem(component, definition, key, value) {
    if (isPlainRecord(definition?.defaultProperties?.[key]) && !isPlainRecord(value)) {
        return 'Enter a JSON object, starting with { and ending with }.';
    }
    if (typeof definition?.validate !== 'function') return null;
    const path = `properties.${key}`;
    const problemIn = (properties) => {
        try {
            const found = asArray(definition.validate({ ...component, properties })).find((entry) =>
                entry?.path === path || String(entry?.path || '').startsWith(`${path}.`));
            return found ? found.message || 'This value is not valid.' : null;
        } catch (error) {
            return error?.message || 'This value is not valid.';
        }
    };
    const withValue = (next) => ({ ...(component?.properties || {}), [key]: next });
    const typed = problemIn(withValue(value));
    if (typed) return typed;
    // The defaults that fill the gaps can contradict what was typed. Say so
    // here, while the text is still there.
    const saved = problemIn(withValue(storedJSONProperty(component, definition, key, value)));
    return saved ? `${saved}. Anything you leave out keeps its default; write it out to change it.` : null;
}

export function yawPitchFromDirection(x = 0, y = 0, z = 1) {
    const vector = [Number(x), Number(y), Number(z)];
    if (!vector.every(Number.isFinite) || Math.hypot(...vector) < 1e-8) {
        return { yaw: 0, pitch: 0 };
    }
    const length = Math.hypot(...vector);
    return {
        yaw: Math.atan2(vector[0], vector[2]) * 180 / Math.PI,
        pitch: Math.asin(Math.max(-1, Math.min(1, vector[1] / length))) * 180 / Math.PI
    };
}

export function directionFromYawPitch(yaw = 0, pitch = 0) {
    const yawRadians = Number(yaw) * Math.PI / 180;
    const pitchRadians = Number(pitch) * Math.PI / 180;
    const horizontal = Math.cos(pitchRadians);
    return {
        x: Math.sin(yawRadians) * horizontal,
        y: Math.sin(pitchRadians),
        z: Math.cos(yawRadians) * horizontal
    };
}

export function fieldIsVisible(schema = {}, properties = {}) {
    const condition = schema.visibleWhen;
    if (!condition || typeof condition !== 'object') return true;
    // Composite conditions let a field depend on more than one property, such as
    // a shadow setting that only applies when shadows are on *and* the chosen
    // light type can cast them at all.
    if (Array.isArray(condition.allOf)) {
        return condition.allOf.every((entry) => fieldIsVisible({ visibleWhen: entry }, properties));
    }
    if (Array.isArray(condition.anyOf)) {
        return condition.anyOf.some((entry) => fieldIsVisible({ visibleWhen: entry }, properties));
    }
    const current = properties?.[condition.property];
    if (Object.prototype.hasOwnProperty.call(condition, 'equals')) {
        return current === condition.equals;
    }
    if (Array.isArray(condition.oneOf)) return condition.oneOf.includes(current);
    return true;
}

function isPlainRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function valueAtSchemaPath(value, path) {
    const segments = Array.isArray(path)
        ? path
        : String(path || '').split('.').filter(Boolean);
    let cursor = value;
    for (const segment of segments) {
        if (cursor === null || cursor === undefined) return undefined;
        cursor = cursor[segment];
    }
    return cursor;
}

function withValueAtSchemaPath(value, path, nextValue) {
    const segments = Array.isArray(path)
        ? path
        : String(path || '').split('.').filter(Boolean);
    if (!segments.length) return nextValue;
    const result = isPlainRecord(value) ? cloneJSON(value, {}) : {};
    let cursor = result;
    for (let index = 0; index < segments.length - 1; index++) {
        const segment = segments[index];
        cursor[segment] = isPlainRecord(cursor[segment]) ? { ...cursor[segment] } : {};
        cursor = cursor[segment];
    }
    cursor[segments.at(-1)] = nextValue;
    return result;
}

function schemaValueMatches(schema, value) {
    const type = schema?.type;
    if (type === 'optional') return value === null || value === undefined
        || schemaValueMatches(schema.value, value);
    if (type === 'struct' || type === 'map' || type === 'object' || type === 'asset') {
        return isPlainRecord(value);
    }
    if (type === 'list' || type === 'array' || type === 'actions'
        || type === 'curve' || type === 'gradient') return Array.isArray(value);
    if (type === 'string' || type === 'behavior' || type === 'color' || type === 'enum') {
        return typeof value === 'string';
    }
    if (type === 'number' || type === 'integer') return typeof value === 'number';
    if (type === 'boolean') return typeof value === 'boolean';
    if (type === 'reference') {
        return value === null || value === undefined || typeof value === 'string'
            || isPlainRecord(value);
    }
    return true;
}

function runtimeControlIsVisible(descriptor = {}, properties = {}, component = null) {
    if (typeof descriptor.visibleWhen === 'function') {
        try {
            return descriptor.visibleWhen(properties, component) !== false;
        } catch {
            return false;
        }
    }
    return fieldIsVisible(descriptor, properties);
}

function statusMessages(value) {
    if (!value) return [];
    if (typeof value === 'string') return [{ kind: 'info', text: value }];
    const messages = [];
    const add = (kind, item) => {
        if (!item) return;
        const text = typeof item === 'string'
            ? item
            : item.message || item.error || item.reason || String(item);
        if (text) messages.push({ kind, text });
    };
    for (const item of asArray(value.errors)) add('error', item);
    for (const item of asArray(value.warnings)) add('warning', item);
    add('error', value.error);
    add('warning', value.warning);
    if (value.message) {
        const messageKind = value.state === 'error'
            ? 'error'
            : ['unknown', 'unsupported', 'warning', 'blocked'].includes(value.state)
                ? 'warning'
                : 'info';
        add(messageKind, value.message);
    }
    if (value.state && !value.message && !['ready', 'active', 'ok'].includes(value.state)) {
        add(value.state === 'error' ? 'error' : 'info', humanize(value.state));
    }
    return messages;
}

function validationMessages(value) {
    if (value === false) return [{ kind: 'error', text: 'Component configuration is invalid.' }];
    if (Array.isArray(value)) return value.map((item) => ({
        kind: 'error',
        text: typeof item === 'string' ? item : item?.message || String(item)
    }));
    if (!value || value.valid !== false && !value.errors && !value.warnings) return [];
    return statusMessages(value);
}

function fileExtension(name) {
    const match = String(name || '').toLocaleLowerCase().match(/\.([a-z0-9]+)$/);
    return match?.[1] || '';
}

function formatBytes(bytes) {
    const size = Number(bytes);
    if (!Number.isFinite(size) || size < 0) return '';
    if (size < 1024) return `${size} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = size;
    let unit = -1;
    do {
        value /= 1024;
        unit++;
    } while (value >= 1024 && unit < units.length - 1);
    return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

const ASSET_KIND_ICONS = {
    image: 'grid:image',
    video: 'grid:video',
    audio: 'grid:music',
    model: 'grid:model',
    script: 'grid:fileCode',
    document: 'grid:document',
    file: 'grid:package'
};

function assetPreviewKind(file) {
    const mime = String(file?.mimeType || '').toLocaleLowerCase();
    const extension = fileExtension(file?.name);
    if (mime.startsWith('image/') || MEDIA_SCREEN_IMAGE_EXTENSIONS.has(extension)) return 'image';
    if (mime.startsWith('video/') || MEDIA_SCREEN_VIDEO_EXTENSIONS.has(extension)) return 'video';
    if (mime.startsWith('audio/') || AUDIO_EXTENSIONS.has(extension)) return 'audio';
    if (is3DModelType(mime, file?.name)) return 'model';
    if (SCRIPT_EXTENSIONS.has(extension)) return 'script';
    if (mime === 'application/pdf' || extension === 'pdf') return 'document';
    return 'file';
}

export function formatMediaTime(value, { unknown = '--:--' } = {}) {
    if (value === null || value === undefined || value === '') return unknown;
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds < 0) return unknown;
    const totalSeconds = Math.floor(seconds);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const remainder = totalSeconds % 60;
    return hours > 0
        ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
        : `${minutes}:${String(remainder).padStart(2, '0')}`;
}

/**
 * Registry-driven editor shared by object and space inspectors.
 *
 * The editor knows only the public core.components API. Runtime objects never
 * cross that boundary; optional runtime controls receive cloned, transient
 * inspector state (for example playback time) that is never persisted.
 */
function numberReader(control, schema, type) {
    return (final) => {
        if (control.value === '') return undefined;
        const raw = type === 'integer' ? Number.parseInt(control.value, 10) : Number(control.value);
        if (!Number.isFinite(raw)) return undefined;
        let bounded = raw;
        if (Number.isFinite(schema.min)) bounded = Math.max(schema.min, bounded);
        if (Number.isFinite(schema.max)) bounded = Math.min(schema.max, bounded);
        // "1" on the way to "12" may be below the minimum: preview only values
        // that are already allowed, and settle on the nearest one at the end.
        return final || bounded === raw ? bounded : undefined;
    };
}

export class ComponentEditor {
    constructor(grid, {
        target,
        targetKind = target?.kind || 'object',
        readOnly = false,
        intro = null,
        viewState = null,
        api = null,
        showRuntimeControls = true
    } = {}) {
        this.grid = grid;
        this.target = target;
        this.targetKind = targetKind;
        this.readOnly = readOnly;
        this.intro = intro;
        this.apiOverride = api;
        this.showRuntimeControls = showRuntimeControls !== false;
        this.root = null;
        this.expanded = new Set(
            Array.isArray(viewState?.expanded) ? viewState.expanded.map(String) : []
        );
        this.addOpen = viewState?.addOpen === true;
        this.addQuery = typeof viewState?.addQuery === 'string' ? viewState.addQuery : '';
        this._addActiveType = null;
        this.inlineError = null;
        this.mutationError = null;
        this._destroyed = false;
        this._timers = new Set();
        this._assetCache = null;
        this._assetPromise = null;
        this._thumbObjectUrls = new Set();
        this._thumbObservers = new Set();
        this._openGroups = new Map();
        this._detailsOpen = new Set();
        this._confirmationLifetime = new AbortController();
        this._externalActionTargets = new Set();
        this._addedComponentId = null;
        this._actionDrafts = new Map();
        this._gradientSelections = new Map();
        this._curveSelections = new Map();
        this._onComponentChanged = null;
        this._onEntityChanged = null;
        this._onSpaceComponentsChanged = null;
        this._onDefinitionsChanged = null;
        this._externalRenderQueued = false;
        this._statusTimer = null;
        this._draggedComponentId = null;
        this._liveEdits = new Map();
        this._savingEdit = null;
        this._suppressComponentRender = 0;
        this._deferredExternalRender = false;
        this._focusedComponentId = null;
        this._revision = null;
        this._mutationExpectedRevision = null;
        this._accessibilityId = ++componentEditorAccessibilitySerial;
        this._fieldLabelSerial = 0;
    }

    static injectStyles() {
        if (document.getElementById?.('component-editor-styles')) return;
        const style = document.createElement('style');
        style.id = 'component-editor-styles';
        style.textContent = `
            .component-editor { display:flex;flex-direction:column;gap:10px;color:#e5e7eb;font:12px/1.4 Inter,system-ui,sans-serif; }
            .ce-intro { color:#94a3b8;background:rgba(99,102,241,.08);border:1px solid rgba(99,102,241,.2);border-radius:8px;padding:8px 10px; }
            .ce-toolbar { display:flex;align-items:center;justify-content:space-between;gap:8px; }
            .ce-toolbar-actions { display:flex;align-items:center;gap:6px; }
            .ce-summary { color:#94a3b8;font-size:11px; }
            .ce-btn { border:1px solid rgba(255,255,255,.16);border-radius:6px;background:rgba(255,255,255,.08);color:#e5e7eb;padding:5px 9px;font:inherit;cursor:pointer; }
            .ce-btn:hover:not(:disabled) { background:rgba(99,102,241,.24);border-color:rgba(129,140,248,.5); }
            .ce-btn.primary { background:#4f46e5;border-color:#6366f1;color:#fff; }
            .ce-btn.danger { color:#fecaca; }
            .ce-btn:disabled, .ce-field input:disabled, .ce-field select:disabled, .ce-field textarea:disabled { opacity:.45;cursor:not-allowed; }
            .ce-add-panel { padding:9px;border:1px solid rgba(99,102,241,.3);border-radius:9px;background:rgba(15,23,42,.75); }
            .ce-quick-add { position:relative; }
            .ce-quick-results { margin-top:5px;padding:5px;border:1px solid rgba(99,102,241,.3);border-radius:8px;background:rgba(15,23,42,.96);max-height:300px;overflow:auto; }
            .ce-quick-results[hidden] { display:none; }
            .ce-search, .ce-input, .ce-select, .ce-textarea { box-sizing:border-box;width:100%;border:1px solid rgba(255,255,255,.16);border-radius:6px;background:#111827;color:#f8fafc;padding:6px 8px;font:inherit; }
            .ce-textarea { min-height:84px;resize:vertical;line-height:1.35;white-space:pre-wrap; }
            .ce-search:focus, .ce-input:focus, .ce-select:focus, .ce-textarea:focus, .ce-color:focus { outline:2px solid rgba(129,140,248,.55);outline-offset:1px; }
            .ce-category-title { color:#94a3b8;font-size:11px;font-weight:600;margin:8px 8px 3px; }
            .ce-category-title:first-child { margin-top:3px; }
            .ce-definition { display:block;width:100%;padding:6px 8px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer; }
            .ce-definition.active { background:rgba(99,102,241,.28); }
            .ce-definition:disabled { opacity:.5;cursor:not-allowed; }
            .ce-definition-name { display:block;color:#f1f5f9;font-weight:600; }
            .ce-definition-description { display:block;color:#a7b4c8;font-size:11px;margin-top:1px; }
            .ce-card { border:1px solid rgba(255,255,255,.13);border-radius:9px;background:rgba(15,23,42,.72);overflow:hidden; }
            .ce-card.disabled { opacity:.72; }
            .ce-card.unknown { border-color:rgba(245,158,11,.45); }
            .ce-card.dragging { opacity:.45; }
            .ce-card.drop-before { box-shadow:inset 0 3px 0 #818cf8; }
            .ce-card.drop-after { box-shadow:inset 0 -3px 0 #818cf8; }
            .ce-card.copy-drop.drop-before { box-shadow:inset 0 3px 0 #4ade80; }
            .ce-card.copy-drop.drop-after { box-shadow:inset 0 -3px 0 #4ade80; }
            .ce-card-head { display:flex;align-items:center;gap:7px;padding:8px; }
            .ce-drag-handle { width:20px;height:24px;padding:0;border:0;background:transparent;color:#64748b;cursor:grab;font:700 14px/1 system-ui;letter-spacing:-2px; }
            .ce-drag-handle:hover:not(:disabled), .ce-drag-handle:focus-visible { color:#c7d2fe;outline:none; }
            .ce-drag-handle:active { cursor:grabbing; }
            .ce-drag-handle:disabled { opacity:.35;cursor:not-allowed; }
            .ce-expand { width:22px;height:22px;padding:0;border:0;background:transparent;color:#cbd5e1;cursor:pointer;font-size:11px; }
            .ce-card-title { min-width:0;flex:1;cursor:pointer; }
            .ce-card-name { display:block;color:#f8fafc;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis; }
            .ce-more { flex:none;width:26px;height:26px;padding:0;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;background:transparent;color:#94a3b8;cursor:pointer; }
            .ce-more:hover, .ce-more:focus-visible { background:rgba(99,102,241,.24);color:#e0e7ff; }
            .ce-details { margin:0;display:grid;grid-template-columns:auto 1fr;gap:3px 10px;padding:7px 8px;border-radius:6px;background:rgba(2,6,23,.45);font-size:10px; }
            .ce-details dt { color:#64748b; }
            .ce-details dd { margin:0;color:#cbd5e1;overflow-wrap:anywhere;user-select:text; }
            .ce-group.ce-more-settings > summary { color:#94a3b8;font-size:11px;text-transform:none;letter-spacing:0; }
            .ce-switch { display:inline-flex;align-items:center;gap:4px;color:#94a3b8;font-size:10px; }
            .ce-switch input { accent-color:#6366f1; }
            .ce-card-body { border-top:1px solid rgba(255,255,255,.1);padding:9px;display:flex;flex-direction:column;gap:9px; }
            .ce-description { color:#94a3b8;font-size:10px; }
            .ce-message { border-radius:6px;padding:6px 8px;font-size:10px; }
            .ce-message.error { background:rgba(239,68,68,.12);border:1px solid rgba(248,113,113,.3);color:#fecaca; }
            .ce-message.warning { background:rgba(245,158,11,.12);border:1px solid rgba(251,191,36,.3);color:#fde68a; }
            .ce-message.info { background:rgba(59,130,246,.1);border:1px solid rgba(96,165,250,.25);color:#bfdbfe; }
            .ce-curve-keyrow { display:flex;align-items:center;gap:5px;flex-wrap:wrap; }
            .ce-curve-keyrow:empty { display:none; }
            .ce-curve-key-label { color:#94a3b8;font-size:10px;white-space:nowrap; }
            .ce-curve-number { width:64px;flex:none; }
            .ce-curve-presets { width:auto;flex:none;padding:4px 6px;font-size:11px; }
            .ce-visual-graph { display:flex;flex-direction:column;gap:6px;min-width:0; }
            .ce-visual-graph-summary { color:#94a3b8;font-size:11px; }
            .ce-visual-graph-summary.invalid { color:#fde68a; }
            .ce-visual-graph-actions { display:flex;gap:6px;flex-wrap:wrap; }
            .ce-visual-graph-advanced summary { color:#818cf8;font-size:10px;cursor:pointer; }
            .ce-visual-graph-advanced[open] summary { margin-bottom:4px; }
            .ce-field { display:grid;grid-template-columns:minmax(90px,32%) 1fr;gap:4px 8px;align-items:center; }
            .ce-field-heading { display:flex;align-items:center;justify-content:space-between;gap:5px;min-width:0; }
            .ce-field-label { color:#cbd5e1;font-size:11px; }
            .ce-field-reset { border:0;background:transparent;color:#818cf8;padding:1px 2px;font:9px/1.2 inherit;cursor:pointer;opacity:.8; }
            .ce-field-reset:hover { color:#c7d2fe;opacity:1; }
            .ce-field-description { grid-column:2;color:#64748b;font-size:9px;margin-top:-2px; }
            .ce-checkbox { justify-self:start;accent-color:#6366f1; }
            .ce-bitmask { display:flex;flex-direction:column;gap:6px;min-width:0;padding:7px;border:1px solid rgba(129,140,248,.2);border-radius:7px;background:rgba(15,23,42,.55); }
            .ce-bitmask-grid { display:grid;grid-template-columns:repeat(8,1fr);gap:3px; }
            .ce-bitmask-bit { display:flex;flex-direction:column;align-items:center;gap:1px;cursor:pointer;padding:2px 0;border-radius:4px;font-size:8px;color:#94a3b8; }
            .ce-bitmask-bit:hover { background:rgba(129,140,248,.12);color:#c7d2fe; }
            .ce-bitmask-bit input { accent-color:#6366f1;margin:0; }
            .ce-bitmask-foot { display:flex;align-items:center;gap:6px;justify-content:space-between; }
            .ce-bitmask-value { color:#64748b;font-size:9px;font-variant-numeric:tabular-nums; }
            .ce-color { box-sizing:border-box;width:100%;height:32px;border:1px solid rgba(255,255,255,.16);border-radius:6px;background:#111827;padding:3px;cursor:pointer; }
            .ce-color:disabled { opacity:.45;cursor:not-allowed; }
            .ce-color-control { display:grid;grid-template-columns:minmax(56px,.65fr) auto minmax(70px,1fr) 50px;gap:5px;align-items:center;min-width:0; }
            .ce-color-control.no-alpha { grid-template-columns:1fr; }
            .ce-alpha-label { color:#94a3b8;font-size:11px; }
            .ce-alpha-range { width:100%;accent-color:#818cf8; }
            .ce-alpha-number { box-sizing:border-box;width:100%;border:1px solid rgba(255,255,255,.16);border-radius:6px;background:#111827;color:#f8fafc;padding:6px 4px;font:inherit;text-align:right; }
            .ce-range-number { display:grid;grid-template-columns:minmax(100px,1fr) 76px;gap:7px;align-items:center;min-width:0; }
            .ce-range-number input[type="range"] { width:100%;accent-color:#818cf8; }
            .ce-direction-control { display:flex;flex-direction:column;gap:7px;min-width:0;padding:7px;border:1px solid rgba(129,140,248,.2);border-radius:7px;background:rgba(15,23,42,.55); }
            .ce-direction-preview { position:relative;height:76px;border-radius:6px;overflow:hidden;background:radial-gradient(circle at 50% 50%,rgba(99,102,241,.18),rgba(2,6,23,.76));border:1px solid rgba(255,255,255,.08);perspective:180px; }
            .ce-direction-axis { position:absolute;left:50%;top:50%;width:66%;height:1px;transform-origin:50% 50%;opacity:.48; }
            .ce-direction-axis::after { content:attr(data-axis);position:absolute;right:-10px;top:-6px;font:8px/1 ui-monospace,SFMono-Regular,Menlo,monospace; }
            .ce-direction-axis.x { background:linear-gradient(90deg,rgba(248,113,113,.16),rgba(248,113,113,.8));transform:translate(-50%,-50%) rotate(21deg);color:#f87171; }
            .ce-direction-axis.y { background:linear-gradient(90deg,rgba(74,222,128,.16),rgba(74,222,128,.8));transform:translate(-50%,-50%) rotate(-90deg);color:#4ade80; }
            .ce-direction-axis.z { background:linear-gradient(90deg,rgba(96,165,250,.16),rgba(96,165,250,.8));transform:translate(-50%,-50%) rotate(154deg);color:#60a5fa; }
            .ce-direction-origin { position:absolute;left:50%;top:50%;width:6px;height:6px;border:1px solid rgba(255,255,255,.7);border-radius:50%;background:#111827;transform:translate(-50%,-50%);box-shadow:0 0 6px rgba(255,255,255,.28); }
            .ce-direction-arrow { position:absolute;left:50%;top:50%;width:29px;height:3px;border-radius:3px;background:#facc15;transform-origin:0 50%;box-shadow:0 0 7px rgba(250,204,21,.72); }
            .ce-direction-arrow::before { content:"";position:absolute;right:-5px;top:-4px;border-top:5px solid transparent;border-bottom:5px solid transparent;border-left:8px solid #facc15; }
            .ce-direction-readout { position:absolute;right:6px;bottom:4px;color:#94a3b8;font-size:9px;font-variant-numeric:tabular-nums; }
            .ce-direction-sliders { display:grid;grid-template-columns:48px 1fr 42px;gap:5px;align-items:center;color:#94a3b8;font-size:9px; }
            .ce-direction-sliders input[type="range"] { width:100%;accent-color:#818cf8; }
            .ce-direction-vector { display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px; }
            .ce-direction-axis-input { display:grid;grid-template-columns:13px 1fr;align-items:center;gap:3px;color:#64748b;font-size:9px; }
            .ce-direction-vector input { min-width:0;box-sizing:border-box;width:100%;border:1px solid rgba(255,255,255,.13);border-radius:5px;background:#111827;color:#f8fafc;padding:5px;font:inherit; }
            .ce-runtime-controls { display:flex;flex-direction:column;gap:7px;padding-top:2px; }
            .ce-runtime-action { display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:7px 8px;border:1px solid rgba(129,140,248,.2);border-radius:7px;background:rgba(15,23,42,.55); }
            .ce-runtime-action-description { color:#64748b;font-size:9px; }
            .ce-time-progress { display:flex;flex-direction:column;gap:5px;padding:7px 8px;border:1px solid rgba(129,140,248,.2);border-radius:7px;background:rgba(15,23,42,.55); }
            .ce-time-progress-head { display:flex;align-items:center;justify-content:space-between;gap:8px; }
            .ce-time-progress-label { color:#cbd5e1;font-size:11px; }
            .ce-time-progress-time { color:#94a3b8;font:10px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums;white-space:nowrap; }
            .ce-time-progress input[type="range"] { width:100%;margin:0;accent-color:#818cf8;cursor:pointer; }
            .ce-time-progress input[type="range"]:disabled { cursor:not-allowed; }
            .ce-time-progress-state { min-height:12px;color:#64748b;font-size:9px; }
            .ce-asset-control { display:flex;flex-direction:column;gap:6px;min-width:0; }
            .ce-asset-control.drop-ready { outline:2px solid rgba(129,140,248,.75);outline-offset:3px;border-radius:6px; }
            .ce-asset-current { display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0; }
            .ce-asset-name { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e2e8f0; }
            .ce-asset-picker { border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:7px;background:#0b1120;display:flex;flex-direction:column;gap:6px; }
            .ce-asset-list { max-height:190px;overflow:auto;display:flex;flex-direction:column;gap:3px; }
            .ce-asset-row { display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;width:100%;border:0;border-radius:5px;background:transparent;color:#e5e7eb;padding:6px;cursor:pointer;font:inherit; }
            .ce-asset-row:hover:not(:disabled) { background:rgba(99,102,241,.2); }
            .ce-asset-row:disabled { opacity:.5;cursor:not-allowed; }
            .ce-asset-row-main { min-width:0;flex:1; }
            .ce-asset-row-name { overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
            .ce-asset-row-meta { color:#64748b;font-size:9px; }
            .ce-asset-thumb { position:relative;width:34px;height:34px;flex:none;display:inline-flex;align-items:center;justify-content:center;border:1px solid rgba(255,255,255,.1);border-radius:5px;overflow:hidden;background:rgba(148,163,184,.1); }
            .ce-asset-thumb-icon { font-size:14px;line-height:1;opacity:.85; }
            .ce-asset-thumb-media { position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:#020617; }
            .ce-group { border:1px solid rgba(255,255,255,.09);border-radius:7px;background:rgba(2,6,23,.35); }
            .ce-group > summary { list-style:none;display:flex;align-items:center;gap:6px;padding:6px 8px;color:#a5b4fc;font-size:10px;font-weight:650;text-transform:uppercase;letter-spacing:.06em;cursor:pointer;user-select:none; }
            .ce-group > summary::-webkit-details-marker { display:none; }
            .ce-group > summary::before { content:"▶";font-size:8px;color:#64748b;transition:transform .12s ease; }
            .ce-group[open] > summary::before { transform:rotate(90deg); }
            .ce-group-count { color:#64748b;font-weight:400;letter-spacing:0;text-transform:none; }
            .ce-group-modified { width:5px;height:5px;border-radius:50%;background:#818cf8; }
            .ce-group-body { display:flex;flex-direction:column;gap:9px;padding:8px;border-top:1px solid rgba(255,255,255,.08); }
            .ce-vector-control { display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px;min-width:0; }
            .ce-vector-control.axes-2 { grid-template-columns:repeat(2,minmax(0,1fr)); }
            .ce-vector-axis { display:grid;grid-template-columns:13px 1fr;align-items:center;gap:3px;color:#64748b;font-size:9px; }
            .ce-vector-axis input { min-width:0;box-sizing:border-box;width:100%;border:1px solid rgba(255,255,255,.13);border-radius:5px;background:#111827;color:#f8fafc;padding:5px;font:inherit; }
            .ce-vector-axis input:disabled { opacity:.45;cursor:not-allowed; }
            .ce-curve-control { grid-column:1 / -1;display:flex;flex-direction:column;gap:5px;min-width:0; }
            .ce-curve-canvas { display:block;width:100%;height:96px;border:1px solid rgba(255,255,255,.13);border-radius:7px;background:rgba(2,6,23,.66);touch-action:none; }
            .ce-curve-canvas:not(.readonly) { cursor:crosshair; }
            .ce-curve-hint { color:#64748b;font-size:9px; }
            .ce-gradient-control { grid-column:1 / -1;display:flex;flex-direction:column;gap:6px;min-width:0; }
            .ce-gradient-bar { position:relative;height:26px;border:1px solid rgba(255,255,255,.13);border-radius:7px;background-color:#94a3b8;background-image:linear-gradient(45deg,#475569 25%,transparent 25%),linear-gradient(-45deg,#475569 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#475569 75%),linear-gradient(-45deg,transparent 75%,#475569 75%);background-size:12px 12px;background-position:0 0,0 6px,6px -6px,-6px 0; }
            .ce-gradient-fill { position:absolute;inset:0;border-radius:6px; }
            .ce-gradient-stop { position:absolute;top:-4px;bottom:-4px;width:10px;margin-left:-5px;border:1px solid rgba(255,255,255,.75);border-radius:4px;background:#111827;cursor:ew-resize;padding:0; }
            .ce-gradient-stop.selected { border-color:#facc15;box-shadow:0 0 6px rgba(250,204,21,.6); }
            .ce-gradient-stop:disabled { cursor:not-allowed; }
            .ce-gradient-stop-row { display:flex;align-items:center;gap:6px;min-width:0; }
            .ce-gradient-stop-row .ce-color-control { flex:1;min-width:0; }
            .ce-gradient-hint { color:#64748b;font-size:9px; }
            ${TARGET_PICKER_STYLES}
            .ce-ref-control { display:flex;flex-direction:column;gap:5px;min-width:0; }
            .ce-actions { grid-column:1 / -1;display:flex;flex-direction:column;gap:7px; }
            .ce-structured-field { grid-template-columns:1fr;align-items:stretch; }
            .ce-structured-field > .ce-field-heading, .ce-structured-field > .ce-field-description { grid-column:1; }
            .ce-structured-editor { grid-column:1 / -1;display:flex;flex-direction:column;gap:7px;min-width:0; }
            .ce-structured-card { display:flex;flex-direction:column;gap:7px;padding:8px;border:1px solid rgba(129,140,248,.2);border-radius:7px;background:rgba(15,23,42,.5); }
            .ce-structured-head { display:flex;align-items:center;justify-content:space-between;gap:7px;color:#c7d2fe; }
            .ce-structured-head > .ce-input { flex:1; }
            .ce-structured-title { margin:7px 0 0;color:#a5b4fc;font-size:10px;text-transform:uppercase;letter-spacing:.07em; }
            .ce-structured-row { display:grid;grid-template-columns:minmax(80px,1fr) minmax(100px,1.3fr) auto;gap:5px;align-items:center; }
            .ce-condition-row { grid-template-columns:minmax(70px,1fr) minmax(90px,1fr) minmax(70px,1fr) auto; }
            .ce-nested-field { width:100%;box-sizing:border-box; }
            .ce-action { border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:7px;background:rgba(2,6,23,.55);display:flex;flex-direction:column;gap:6px; }
            .ce-action-head { display:flex;align-items:center;gap:6px; }
            .ce-action-head .ce-select { flex:1; }
            .ce-action-grid { display:grid;grid-template-columns:86px 1fr;align-items:start;gap:5px 7px; }
            .ce-actions-sentence { color:#c7d2fe;font-size:11px;line-height:1.45; }
            .ce-action-args { grid-column:1 / -1;color:#94a3b8;font-size:10px; }
            .ce-action-args > summary { cursor:pointer; }
            .ce-action-label { color:#94a3b8;font-size:10px;padding-top:7px; }
            .ce-component-target.drop-ready { outline:2px solid rgba(129,140,248,.75);outline-offset:1px; }
            .component-editor.template-drop-ready { outline:2px solid rgba(74,222,128,.8);outline-offset:4px;border-radius:8px; }
            .ce-empty { color:#64748b;padding:10px;text-align:center;border:1px dashed rgba(255,255,255,.12);border-radius:7px; }
        `;
        document.head.appendChild(style);
    }

    static removeStyles() {
        document.getElementById?.('component-editor-styles')?.remove?.();
    }

    build() {
        ComponentEditor.injectStyles();
        this.root = document.createElement('div');
        this.root.className = 'component-editor';
        this.root.setAttribute('data-grid-file-drop', '');
        if (!this._onComponentChanged) {
            this._onComponentChanged = ({ target } = {}) => {
                if (target?.kind === this.target?.kind && String(target.id) === String(this.target?.id)) {
                    this.mutationError = null;
                    if (this._suppressComponentRender || this._liveEdits.size) {
                        this._deferredExternalRender = true;
                        return;
                    }
                    this.render();
                }
            };
            this.grid.modules.on?.('component:changed', this._onComponentChanged);
        }
        if (this.targetKind === 'object' && !this._onEntityChanged) {
            this._onEntityChanged = ({ id } = {}) => {
                if (String(id) === String(this.target?.id)) this._queueExternalRender();
            };
            this.grid.modules.on?.('entity:changed', this._onEntityChanged);
        }
        if (this.targetKind === 'space' && !this._onSpaceComponentsChanged) {
            this._onSpaceComponentsChanged = ({ layerId } = {}) => {
                if (String(layerId) === String(this.target?.id)) this._queueExternalRender();
            };
            this.grid.modules.on?.('space:components-changed', this._onSpaceComponentsChanged);
        }
        if (!this._onDefinitionsChanged) {
            this._onDefinitionsChanged = () => this._queueExternalRender();
            this.grid.modules.on?.('component:definitions-changed', this._onDefinitionsChanged);
        }
        this.root.addEventListener('dragover', (event) => this._handleTemplateDragOver(event));
        this.root.addEventListener('dragleave', (event) => this._handleTemplateDragLeave(event));
        this.root.addEventListener('drop', (event) => this._handleTemplateDrop(event));
        this.render();
        return this.root;
    }

    _queueExternalRender() {
        if (this._suppressComponentRender || this._liveEdits.size) {
            this._deferredExternalRender = true;
            return;
        }
        if (this._externalRenderQueued || this._destroyed) return;
        this._externalRenderQueued = true;
        queueMicrotask(() => {
            this._externalRenderQueued = false;
            if (!this._destroyed && this.root?.isConnected) this.render();
        });
    }

    destroy() {
        this._destroyed = true;
        this._confirmationLifetime.abort();
        this._setEditorFocus(null);
        this._draggedComponentId = null;
        this._disposeThumbnailObservers();
        for (const url of this._thumbObjectUrls) URL.revokeObjectURL(url);
        this._thumbObjectUrls.clear();
        for (const session of this._liveEdits.values()) {
            if (session.timer) clearTimeout(session.timer);
        }
        this._liveEdits.clear();
        this._actionDrafts.clear();
        for (const timer of this._timers) clearTimeout(timer);
        this._timers.clear();
        this._statusTimer = null;
        if (this._onComponentChanged) {
            this.grid.modules.off?.('component:changed', this._onComponentChanged);
            this._onComponentChanged = null;
        }
        if (this._onEntityChanged) {
            this.grid.modules.off?.('entity:changed', this._onEntityChanged);
            this._onEntityChanged = null;
        }
        if (this._onSpaceComponentsChanged) {
            this.grid.modules.off?.('space:components-changed', this._onSpaceComponentsChanged);
            this._onSpaceComponentsChanged = null;
        }
        if (this._onDefinitionsChanged) {
            this.grid.modules.off?.('component:definitions-changed', this._onDefinitionsChanged);
            this._onDefinitionsChanged = null;
        }
        this.root = null;
    }

    getViewState() {
        return {
            expanded: [...this.expanded],
            addOpen: this.addOpen,
            addQuery: this.addQuery
        };
    }

    _api() {
        return this.apiOverride || this.grid.modules.get('core.components')?.api || null;
    }

    _definitions(targetKind = this.targetKind) {
        try {
            return asArray(this._api()?.listDefinitions?.(targetKind));
        } catch (error) {
            this.inlineError = error?.message || 'Component definitions could not be loaded.';
            return [];
        }
    }

    _components() {
        try {
            const snapshot = this._api()?.getComponentsWithRevision?.(this.target);
            if (snapshot && Array.isArray(snapshot.components)) {
                this._revision = snapshot.revision || null;
                return snapshot.components;
            }
            const components = asArray(this._api()?.getComponents?.(this.target));
            this._revision = this._api()?.getComponentRevision?.(this.target) || null;
            return components;
        } catch (error) {
            this.inlineError = error?.message || 'Components could not be loaded.';
            return [];
        }
    }

    _componentsForTarget(target) {
        if (!target) return [];
        try {
            return asArray(this._api()?.getComponents?.(target));
        } catch {
            return [];
        }
    }

    _runtimeState(component) {
        try {
            return this._api()?.getComponentRuntimeState?.(this.target, component.id) || null;
        } catch {
            return null;
        }
    }

    render() {
        if (!this.root || this._destroyed) return;
        // A rebuild discards any open asset picker along with the rest of the
        // DOM, so every thumbnail observer belongs to elements about to be
        // dropped and must not outlive them.
        this._disposeThumbnailObservers();
        // Every edit — a removed gradient stop, a picked colour, a removed
        // component — rebuilds the whole editor. The editor itself does not
        // scroll; its window body does, so the offset is captured here and put
        // back once the new cards are in place. Without it a rebuild can drop
        // the reader at the top of a long component list mid-edit.
        const restoreScroll = captureScrollOffsets(this.root);
        const restoreFocus = this._captureFocus();
        try {
            this._renderContent();
        } finally {
            restoreFocus();
            restoreScroll();
            this._revealAddedCard();
        }
    }

    /** Bring a card this person just added into view; it may land below the fold. */
    _revealAddedCard() {
        const id = this._addedComponentId;
        this._addedComponentId = null;
        if (!id) return;
        [...(this.root?.querySelectorAll?.('.ce-card') || [])]
            .find((card) => card.dataset.componentId === id)
            ?.scrollIntoView?.({ block: 'nearest' });
    }

    /** Open a component this person just added, and show it once it is drawn. */
    _showAdded(created) {
        if (!created?.id) return;
        this.expanded.add(created.id);
        this._addedComponentId = created.id;
    }

    /**
     * Keep the keyboard where it was through a rebuild. Without this, Tab
     * commits one field and the rebuild drops focus before the next is typed.
     */
    _captureFocus() {
        const active = typeof document === 'undefined' ? null : document.activeElement;
        if (!active || !this.root?.contains?.(active)) return () => {};
        const isSearch = active.classList?.contains?.('ce-quick-search');
        const key = active.closest?.('.ce-field')?.dataset?.propertyKey;
        const componentId = active.closest?.('.ce-card')?.dataset?.componentId;
        if (!isSearch && (!key || !componentId)) return () => {};
        const controls = 'input, select, textarea';
        const fieldOf = () => {
            const card = [...(this.root?.querySelectorAll?.('.ce-card') || [])]
                .find((candidate) => candidate.dataset.componentId === componentId);
            return [...(card?.querySelectorAll?.('.ce-field') || [])]
                .find((candidate) => candidate.dataset.propertyKey === key);
        };
        const find = () => isSearch
            ? [this.root?.querySelector?.('.ce-quick-search')]
            : [...(fieldOf()?.querySelectorAll?.(controls) || [])];
        const index = find().indexOf(active);
        const { selectionStart, selectionEnd } = active;
        return () => {
            const control = find()[index];
            if (!control || control.disabled) return;
            focusWithoutScrolling(control);
            // Number fields expose no caret position; Tab selects them whole.
            if (typeof selectionStart === 'number') control.setSelectionRange?.(selectionStart, selectionEnd);
            else if (control.type === 'number') control.select?.();
        };
    }

    /**
     * Tab fires `change` on the old field before it focuses the next one. Let
     * that finish, or the rebuild removes the field focus was heading for.
     * In between, the browser reports the body as focused, so there is nothing
     * to test for: always give it one turn.
     */
    async _focusSettled() {
        if (typeof document === 'undefined' || !document.activeElement) return;
        await new Promise((resolve) => setTimeout(resolve));
    }

    /** Rebuild now, or when the edit still in progress elsewhere commits. */
    _renderAfterEdit() {
        this._deferredExternalRender = this._liveEdits.size > 0;
        if (!this._deferredExternalRender) this.render();
    }

    _renderContent() {
        const api = this._api();
        if (!api) {
            const unavailable = document.createElement('div');
            unavailable.className = 'ce-message warning';
            unavailable.textContent = 'Components are unavailable while the component module is loading.';
            this.root.replaceChildren(unavailable);
            return;
        }

        this.inlineError = null;
        const definitions = this._definitions();
        const allDefinitions = this._definitions(null);
        const definitionByType = new Map(allDefinitions.map((definition) => [definition.type, definition]));
        const components = this._components();

        const fragment = document.createDocumentFragment();
        if (this.intro) {
            const intro = document.createElement('div');
            intro.className = 'ce-intro';
            intro.textContent = this.intro;
            fragment.appendChild(intro);
        }

        const toolbar = document.createElement('div');
        toolbar.className = 'ce-toolbar';
        const summary = document.createElement('span');
        summary.className = 'ce-summary';
        summary.textContent = `${components.length} component${components.length === 1 ? '' : 's'}`;
        const paste = document.createElement('button');
        paste.className = 'ce-btn';
        paste.type = 'button';
        paste.textContent = 'Paste';
        paste.disabled = this.readOnly;
        paste.title = 'Paste the last copied Grid component';
        paste.setAttribute('aria-label', 'Paste component');
        paste.addEventListener('click', () => {
            void this._mutate(async (expectedRevision) => {
                const payload = await this._readClipboardPayload();
                const created = await this._api().pasteComponent(
                    this.target,
                    payload,
                    expectedRevision ? { expectedRevision } : {}
                );
                this._showAdded(created);
                return created;
            }, 'Component pasted');
        });
        const profiler = document.createElement('button');
        profiler.className = 'ce-btn';
        profiler.type = 'button';
        profiler.textContent = 'Profiler';
        profiler.title = 'Open phase, budget, and per-instance component metrics';
        profiler.addEventListener('click', () => this._api()?.openComponentProfiler?.());
        const componentList = document.createElement('button');
        componentList.className = 'ce-btn';
        componentList.type = 'button';
        componentList.textContent = 'Component List';
        componentList.title = 'Open reusable component defaults to configure and drag into an editor';
        componentList.addEventListener('click', () => this._api()?.openComponentList?.());
        const actions = document.createElement('div');
        actions.className = 'ce-toolbar-actions';
        actions.append(profiler, paste, componentList);
        toolbar.append(summary, actions);
        fragment.appendChild(toolbar);

        const editorError = this.inlineError || this.mutationError;
        if (editorError) fragment.appendChild(this._message('error', editorError));
        fragment.appendChild(this._buildQuickAdd(definitions, components));

        if (!components.length) {
            const empty = document.createElement('div');
            empty.className = 'ce-empty';
            empty.textContent = this.readOnly
                ? 'No components are attached.'
                : `No components yet. Add a capability to this ${this.targetKind}.`;
            fragment.appendChild(empty);
        } else {
            for (const [index, component] of components.entries()) {
                if (!component || typeof component !== 'object' || Array.isArray(component)) {
                    const malformed = document.createElement('section');
                    malformed.className = 'ce-card unknown';
                    const body = document.createElement('div');
                    body.className = 'ce-card-body';
                    body.appendChild(this._message(
                        'warning',
                        `Component record ${index + 1} is malformed. GRID preserved it, but it cannot run or be edited.`
                    ));
                    malformed.appendChild(body);
                    fragment.appendChild(malformed);
                    continue;
                }
                fragment.appendChild(this._buildCard(
                    component, definitionByType.get(component.type), components));
            }
        }
        this.root.replaceChildren(fragment);
    }

    _message(kind, text) {
        const message = document.createElement('div');
        message.className = `ce-message ${kind}`;
        message.textContent = text;
        return message;
    }

    _buildQuickAdd(definitions, components) {
        const listId = `ce-quick-results-${this._accessibilityId}`;
        const panel = document.createElement('div');
        panel.className = 'ce-quick-add';
        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'ce-search ce-quick-search';
        search.placeholder = 'Search and add: fall, glow, sound, door…';
        search.value = this.addQuery;
        search.disabled = this.readOnly;
        search.autocomplete = 'off';
        search.setAttribute('aria-label', `Search components to add to this ${this.targetKind}`);
        search.setAttribute('role', 'combobox');
        search.setAttribute('aria-autocomplete', 'list');
        search.setAttribute('aria-controls', listId);
        search.setAttribute('aria-expanded', 'false');
        search.addEventListener('keydown', (event) => event.stopPropagation());
        panel.appendChild(search);

        const results = document.createElement('div');
        results.className = 'ce-quick-results';
        results.id = listId;
        results.setAttribute('role', 'listbox');
        results.setAttribute('aria-label', 'Components to add');
        results.hidden = true;
        // Pressing a row must not blur the field first: the common list closes
        // on blur and would take the row away before its click arrives.
        results.addEventListener('mousedown', (event) => event.preventDefault());
        panel.appendChild(results);

        let rows = [];
        let open = false;
        const highlight = (type, { reveal = false } = {}) => {
            this._addActiveType = type;
            search.removeAttribute('aria-activedescendant');
            for (const { row, definition } of rows) {
                const active = definition.type === type;
                row.classList.toggle('active', active);
                row.setAttribute('aria-selected', String(active));
                if (!active) continue;
                search.setAttribute('aria-activedescendant', row.id);
                if (reveal) row.scrollIntoView?.({ block: 'nearest' });
            }
        };
        const appendRow = (definition) => {
            const label = definition.displayName || humanize(definition.type);
            const attached = definition.allowMultiple === false && components.some((component) =>
                component?.type === definition.type);
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'ce-definition';
            row.id = `${listId}-${rows.length}`;
            row.tabIndex = -1;
            row.dataset.componentType = definition.type;
            row.disabled = this.readOnly || attached;
            row.setAttribute('role', 'option');
            row.title = attached ? 'Only one of these can be on this object.' : `Add ${label}`;
            const name = document.createElement('span');
            name.className = 'ce-definition-name';
            name.textContent = label;
            const description = document.createElement('span');
            description.className = 'ce-definition-description';
            description.textContent = attached
                ? 'Already added'
                : definition.description || definition.type;
            row.append(name, description);
            row.addEventListener('mouseenter', () => {
                if (!row.disabled) highlight(definition.type);
            });
            row.addEventListener('click', () => {
                // The new card should be what comes into view, not the list.
                search.blur?.();
                void this._mutate(async (expectedRevision) => {
                    const created = await this._api().addComponent(
                        this.target,
                        definition.type,
                        cloneJSON(definition.startProperties, {}) || {},
                        expectedRevision ? { expectedRevision } : {}
                    );
                    this._showAdded(created);
                    this.addQuery = '';
                    return created;
                }, `Added ${label}`);
            });
            rows.push({ row, definition });
            results.appendChild(row);
        };
        const appendTitle = (text) => {
            const title = document.createElement('div');
            title.className = 'ce-category-title';
            title.setAttribute('role', 'presentation');
            title.textContent = text;
            results.appendChild(title);
        };
        const renderResults = () => {
            this.addQuery = search.value;
            rows = [];
            results.replaceChildren();
            const visible = !this.readOnly && (open || !!search.value);
            results.hidden = !visible;
            search.setAttribute('aria-expanded', String(visible));
            search.removeAttribute('aria-activedescendant');
            if (!visible) return;
            if (search.value.trim()) {
                for (const definition of searchComponentDefinitions(definitions, search.value)) {
                    appendRow(definition);
                }
            } else if (search.value) {
                // A space is the long-standing way to browse everything.
                const groups = new Map();
                for (const definition of definitions) {
                    const category = definition.category || 'General';
                    if (!groups.has(category)) groups.set(category, []);
                    groups.get(category).push(definition);
                }
                for (const [category, entries] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
                    appendTitle(category);
                    entries.sort((a, b) => (a.displayName || a.type).localeCompare(b.displayName || b.type));
                    entries.forEach(appendRow);
                }
            } else {
                const common = commonComponentDefinitions(definitions);
                if (common.length) appendTitle('Common');
                (common.length ? common : definitions).forEach(appendRow);
            }
            if (!rows.length) {
                const empty = document.createElement('div');
                empty.className = 'ce-empty';
                empty.textContent = definitions.length
                    ? `Nothing matches “${search.value.trim()}”. Component List shows everything.`
                    : 'No components can be attached here.';
                results.appendChild(empty);
                return;
            }
            const enabled = rows.filter(({ row }) => !row.disabled);
            const kept = enabled.find(({ definition }) => definition.type === this._addActiveType);
            highlight((kept || enabled[0])?.definition.type ?? null);
        };
        search.addEventListener('input', () => {
            open = true;
            this._addActiveType = null;
            renderResults();
        });
        search.addEventListener('focus', () => {
            if (open) return;
            open = true;
            renderResults();
        });
        search.addEventListener('blur', () => {
            open = false;
            if (!search.value) renderResults();
        });
        search.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                const active = rows.find(({ row, definition }) =>
                    !row.disabled && definition.type === this._addActiveType);
                if (!active) return;
                event.preventDefault();
                active.row.click();
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                if (!open) {
                    open = true;
                    renderResults();
                    return;
                }
                const enabled = rows.filter(({ row }) => !row.disabled);
                if (!enabled.length) return;
                const step = event.key === 'ArrowDown' ? 1 : -1;
                const current = enabled.findIndex(({ definition }) =>
                    definition.type === this._addActiveType);
                const next = (current + step + enabled.length) % enabled.length;
                highlight(enabled[next].definition.type, { reveal: true });
            } else if (event.key === 'Escape') {
                search.value = '';
                open = false;
                this._addActiveType = null;
                renderResults();
            }
        });
        renderResults();
        return panel;
    }

    _hasTemplateDrag(dataTransfer) {
        try {
            return Array.from(dataTransfer?.types || []).includes(COMPONENT_TEMPLATE_DRAG_MIME);
        } catch {
            return false;
        }
    }

    _handleTemplateDragOver(event) {
        if (this.readOnly || !this._hasTemplateDrag(event.dataTransfer)) return;
        event.preventDefault();
        const source = componentDragPayload(event.dataTransfer);
        if (event.dataTransfer) {
            event.dataTransfer.dropEffect = sameComponentTarget(source?.target, this.target)
                ? 'move'
                : 'copy';
        }
        this.root?.classList?.add?.('template-drop-ready');
    }

    _handleTemplateDragLeave(event) {
        if (event.relatedTarget && this.root?.contains?.(event.relatedTarget)) return;
        this.root?.classList?.remove?.('template-drop-ready');
    }

    _handleTemplateDrop(event) {
        if (this.readOnly || !this._hasTemplateDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        this.root?.classList?.remove?.('template-drop-ready');

        const source = componentDragPayload(event.dataTransfer);
        if (sameComponentTarget(source?.target, this.target)) {
            const components = this._components();
            const last = components.at(-1);
            if (!source?.componentId || !last?.id || source.componentId === last.id) return;
            void this._mutate(
                (expectedRevision) => this._api().moveComponent(
                    this.target,
                    source.componentId,
                    { afterId: last.id },
                    expectedRevision ? { expectedRevision } : {}
                ),
                'Component order updated'
            );
            return;
        }

        this._pasteTransferredComponent(event.dataTransfer, { source });
    }

    _pasteTransferredComponent(dataTransfer, { index = null, source = null } = {}) {
        if (this.readOnly) return false;

        let payload;
        try {
            payload = parseComponentClipboardPayload(
                dataTransfer?.getData?.(COMPONENT_TEMPLATE_DRAG_MIME)
            );
            const definition = this._definitions(null).find((candidate) =>
                candidate.type === payload.component.type);
            if (!definition) {
                throw new Error(`Component type '${payload.component.type || 'unknown'}' is not installed`);
            }
            if (!definition.targets?.includes?.(this.targetKind)) {
                throw new Error(
                    `${definition.displayName || definition.type} cannot be attached to a ${this.targetKind}`
                );
            }
            if (definition.allowMultiple === false && this._components().some((component) =>
                component?.type === definition.type)) {
                throw new Error(`${definition.displayName || definition.type} can only be attached once`);
            }
        } catch (error) {
            this.mutationError = error?.message || 'That component cannot be added here.';
            this.grid.modules.get('core.ui')?.api?.showNotification?.(this.mutationError, 3000);
            this.render();
            return false;
        }

        const definition = this._definitions(null).find((candidate) =>
            candidate.type === payload.component.type);
        void this._mutate(async (expectedRevision) => {
            const options = {};
            if (expectedRevision) options.expectedRevision = expectedRevision;
            if (Number.isSafeInteger(index)) options.index = index;
            const created = await this._api().pasteComponent(
                this.target,
                payload,
                options
            );
            this._showAdded(created);
            return created;
        }, `${source?.target ? 'Copied' : 'Added'} ${definition?.displayName || humanize(payload.component.type)}`);
        return true;
    }

    _buildCard(component, definition, components) {
        const expanded = this.expanded.has(component.id);
        const versionMismatch = !!definition && component.version !== definition.version;
        const stableId = typeof component.id === 'string' && component.id.length > 0
            && components.filter((candidate) => candidate?.id === component.id).length === 1;
        const canTarget = !this.readOnly && stableId;
        const card = document.createElement('section');
        card.className = `ce-card${component.enabled === false ? ' disabled' : ''}${definition ? '' : ' unknown'}`;
        if (stableId) card.dataset.componentId = component.id;

        const head = document.createElement('div');
        head.className = 'ce-card-head';
        const drag = document.createElement('button');
        drag.className = 'ce-drag-handle';
        drag.type = 'button';
        drag.textContent = '⠿';
        drag.disabled = !canTarget;
        drag.draggable = canTarget;
        drag.title = stableId
            ? 'Drag to reorder here or copy into another object or space. Arrow keys also reorder.'
            : 'This preserved record has no unique stable component ID and cannot be reordered.';
        drag.setAttribute('aria-label', `Drag ${definition?.displayName || humanize(component.type)}`);
        drag.addEventListener('dragstart', (event) => {
            if (!canTarget) return;
            this._draggedComponentId = component.id;
            card.classList.add('dragging');
            if (event.dataTransfer) {
                event.dataTransfer.effectAllowed = 'copyMove';
                event.dataTransfer.setData(COMPONENT_DRAG_MIME, component.id);
                event.dataTransfer.setData(COMPONENT_TARGET_DRAG_MIME, JSON.stringify({
                    componentId: component.id,
                    target: {
                        kind: this.target?.kind,
                        id: String(this.target?.id ?? '')
                    }
                }));
                event.dataTransfer.setData(
                    COMPONENT_TEMPLATE_DRAG_MIME,
                    JSON.stringify(createComponentClipboardPayload(component))
                );
                event.dataTransfer.setData('text/plain', component.id);
            }
        });
        drag.addEventListener('dragend', () => this._clearDragState());
        drag.addEventListener('keydown', (event) => {
            if (!canTarget || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
            const index = components.findIndex((candidate) => candidate?.id === component.id);
            const anchor = event.key === 'ArrowUp' ? components[index - 1] : components[index + 1];
            if (!anchor?.id) return;
            event.preventDefault();
            event.stopPropagation();
            const placement = event.key === 'ArrowUp'
                ? { beforeId: anchor.id }
                : { afterId: anchor.id };
            void this._mutate(
                (expectedRevision) => this._api().moveComponent(
                    this.target,
                    component.id,
                    placement,
                    expectedRevision ? { expectedRevision } : {}
                ),
                `Moved ${definition?.displayName || humanize(component.type)}`,
                { focusComponentId: component.id }
            );
        });
        card.addEventListener('dragover', (event) => {
            const source = componentDragPayload(event.dataTransfer, this._draggedComponentId);
            const sameTarget = sameComponentTarget(source?.target, this.target)
                || (!source?.target && !!this._draggedComponentId);
            const reorder = canTarget && sameTarget && source?.componentId !== component.id;
            const copy = canTarget && !sameTarget && this._hasTemplateDrag(event.dataTransfer);
            if (!reorder && !copy) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.dataTransfer) event.dataTransfer.dropEffect = reorder ? 'move' : 'copy';
            const rect = card.getBoundingClientRect();
            const after = event.clientY >= rect.top + rect.height / 2;
            this._clearDropIndicators();
            card.classList.add(after ? 'drop-after' : 'drop-before');
            card.classList.toggle('copy-drop', copy);
            card.dataset.dropPosition = after ? 'after' : 'before';
        });
        card.addEventListener('dragleave', (event) => {
            if (event.relatedTarget && card.contains(event.relatedTarget)) return;
            card.classList.remove('drop-before', 'drop-after', 'copy-drop');
            delete card.dataset.dropPosition;
        });
        card.addEventListener('drop', (event) => {
            const source = componentDragPayload(event.dataTransfer, this._draggedComponentId);
            const hasTemplate = this._hasTemplateDrag(event.dataTransfer);
            if (!canTarget || (!source?.componentId && !hasTemplate)) return;
            const sameTarget = !!source?.componentId && (
                sameComponentTarget(source.target, this.target)
                || (!source.target && !!this._draggedComponentId)
            );
            if (sameTarget && source.componentId === component.id) {
                event.preventDefault();
                event.stopPropagation();
                this._clearDragState();
                return;
            }
            if (!sameTarget && !hasTemplate) return;
            event.preventDefault();
            event.stopPropagation();
            const after = card.dataset.dropPosition === 'after';
            const anchorIndex = components.findIndex((candidate) => candidate?.id === component.id);
            this._clearDragState();
            if (!sameTarget) {
                this._pasteTransferredComponent(event.dataTransfer, {
                    index: Math.max(0, anchorIndex + (after ? 1 : 0)),
                    source
                });
                return;
            }
            void this._mutate(
                (expectedRevision) => this._api().moveComponent(
                    this.target,
                    source.componentId,
                    after ? { afterId: component.id } : { beforeId: component.id },
                    expectedRevision ? { expectedRevision } : {}
                ),
                'Component order updated'
            );
        });
        const expand = document.createElement('button');
        expand.className = 'ce-expand';
        expand.type = 'button';
        setGridIcon(expand, expanded ? 'chevronDown' : 'chevronRight', { size: 15 });
        expand.setAttribute('aria-label', expanded ? 'Collapse component' : 'Expand component');
        const title = document.createElement('div');
        title.className = 'ce-card-title';
        const name = document.createElement('span');
        name.className = 'ce-card-name';
        name.textContent = definition?.displayName || humanize(component.type) || 'Unknown component';
        title.appendChild(name);
        const toggleExpanded = () => {
            if (expanded) {
                this.expanded.delete(component.id);
                if (this._focusedComponentId === component.id) this._setEditorFocus(null);
            } else {
                this.expanded.add(component.id);
                this._setEditorFocus(component.id);
            }
            this.render();
            // render() replaces the card DOM. Restore keyboard focus to the
            // matching disclosure control so expanding a section does not
            // strand focus on a detached button — without scrolling, since the
            // rebuild already put the panel back where the user left it.
            for (const control of this.root?.querySelectorAll?.('.ce-expand') || []) {
                if (control.parentNode?.parentNode?.dataset?.componentId !== component.id) continue;
                focusWithoutScrolling(control);
                break;
            }
        };
        expand.addEventListener('click', toggleExpanded);
        title.addEventListener('click', toggleExpanded);

        const enabled = document.createElement('label');
        enabled.className = 'ce-switch';
        const enabledBox = document.createElement('input');
        enabledBox.type = 'checkbox';
        enabledBox.checked = component.enabled !== false;
        enabledBox.disabled = !canTarget || !definition || versionMismatch;
        enabledBox.setAttribute('aria-label', `Enable ${name.textContent}`);
        enabledBox.addEventListener('change', () => this._mutate(
            (expectedRevision) => this._api().setComponentEnabled(
                this.target,
                component.id,
                enabledBox.checked,
                expectedRevision ? { expectedRevision } : {}
            ),
            `${name.textContent} ${enabledBox.checked ? 'enabled' : 'disabled'}`));
        const enabledText = document.createElement('span');
        enabledText.textContent = 'On';
        enabled.append(enabledBox, enabledText);

        const more = document.createElement('button');
        more.className = 'ce-more';
        more.type = 'button';
        setGridIcon(more, 'more', { size: 16 });
        more.title = 'Copy, remove, or show details';
        more.setAttribute('aria-label', `More for ${name.textContent}`);
        more.setAttribute('aria-haspopup', 'menu');
        more.addEventListener('click', () => {
            const rect = more.getBoundingClientRect();
            this.grid.modules.get('core.ui')?.api?.showContextMenu?.(
                rect.left,
                rect.bottom + 4,
                this._cardMenuItems(component, { name: name.textContent, stableId, canTarget }),
                { source: 'component-card' }
            );
        });
        head.append(drag, expand, title, enabled, more);
        card.appendChild(head);

        if (!expanded) return card;
        const body = document.createElement('div');
        body.className = 'ce-card-body';
        if (definition?.description) {
            const description = document.createElement('div');
            description.className = 'ce-description';
            description.textContent = definition.description;
            body.appendChild(description);
        }

        if (this._detailsOpen.has(component.id)) body.appendChild(this._buildDetails(component, definition));

        if (!definition) {
            body.appendChild(this._message(
                'warning',
                'This component type is not installed. Its saved configuration is preserved, but it cannot run or be edited here.'
            ));
            card.appendChild(body);
            return card;
        }

        if (!stableId) {
            body.appendChild(this._message(
                'warning',
                'This saved record has no unique stable component ID. GRID preserved it read-only so it can be repaired by a compatible module or migration.'
            ));
            card.appendChild(body);
            return card;
        }

        let validation = null;
        let runtimeStatus = null;
        try { validation = this._api().validateComponent?.(component, this.targetKind); } catch (error) {
            validation = { valid: false, errors: [error?.message || 'Validation failed'] };
        }
        try { runtimeStatus = this._api().getComponentStatus?.(this.target, component.id); } catch (error) {
            runtimeStatus = { error: error?.message || 'Runtime status unavailable' };
        }
        if (['loading', 'updating'].includes(runtimeStatus?.state)) this._scheduleStatusRefresh();
        for (const message of [...validationMessages(validation), ...statusMessages(runtimeStatus)]) {
            body.appendChild(this._message(message.kind, message.text));
        }
        const profile = this._componentProfile(component);
        if (['error', 'disabled'].includes(profile?.status) && !this._detailsOpen.has(component.id)) {
            body.appendChild(this._message('warning', this._profileSummary(profile)));
        }

        if (versionMismatch) {
            body.appendChild(this._message(
                'warning',
                `This editor supports ${definition.displayName || definition.type} v${definition.version}; ` +
                `saved v${component.version ?? '?'} configuration is preserved read-only.`
            ));
            card.appendChild(body);
            return card;
        }

        const visibleProperties = {
            ...(definition.defaultProperties || {}),
            ...(component.properties || {})
        };
        const entries = descriptorEntries(definition).filter(([, schema]) =>
            fieldIsVisible(schema, visibleProperties));
        const runtimeControls = this.showRuntimeControls
            ? asArray(definition.runtimeControls).filter((descriptor) =>
                runtimeControlIsVisible(descriptor, visibleProperties, component))
            : [];
        if (!entries.length && !runtimeControls.length) {
            const empty = document.createElement('div');
            empty.className = 'ce-empty';
            empty.textContent = 'This component has no editable properties.';
            body.appendChild(empty);
        }
        const essentials = new Set(definition.essentials || []);
        const visible = new Map(entries);
        const rest = entries.filter(([key]) => !essentials.has(key));
        // One leftover setting is shorter than a heading that hides it.
        if (!essentials.size || rest.length < 2) {
            this._appendFieldSections(body, component, definition, entries, components);
        } else {
            for (const key of essentials) {
                if (!visible.has(key)) continue;
                body.appendChild(this._buildField(component, definition, key, visible.get(key), components));
            }
        }
        if (runtimeControls.length) {
            const runtime = document.createElement('div');
            runtime.className = 'ce-runtime-controls';
            for (const descriptor of runtimeControls) {
                const control = this._buildRuntimeControl(component, descriptor);
                if (control) runtime.appendChild(control);
            }
            if (runtime.children.length) body.appendChild(runtime);
        }
        if (essentials.size && rest.length >= 2) {
            body.appendChild(this._buildFieldGroup(
                component,
                definition,
                { name: 'More settings', entries: rest },
                components,
                { more: true, open: validation?.valid === false }
            ));
        }
        card.appendChild(body);
        return card;
    }

    _cardMenuItems(component, { name, stableId, canTarget }) {
        const detailsOpen = this._detailsOpen.has(component.id);
        return [
            {
                label: 'Copy',
                icon: 'grid:copy',
                disabled: !stableId,
                action: () => this._copyComponent(component, name)
            },
            {
                label: detailsOpen ? 'Hide details' : 'Show details',
                icon: 'grid:info',
                disabled: !stableId,
                action: () => {
                    if (detailsOpen) this._detailsOpen.delete(component.id);
                    else {
                        this._detailsOpen.add(component.id);
                        this.expanded.add(component.id);
                    }
                    this.render();
                }
            },
            { separator: true },
            {
                label: 'Remove',
                icon: 'grid:delete',
                disabled: !canTarget,
                action: () => void this._confirmRemove(component, name)
            }
        ];
    }

    async _confirmRemove(component, name) {
        const current = () => JSON.stringify(
            this._components().find((candidate) => candidate.id === component.id) || null);
        const asked = current();
        const api = this._api();
        const confirmed = await this.grid.modules.get('core.ui')?.api?.confirm?.({
            title: `Remove ${name}?`,
            message: 'Its settings go with it. You can undo this.',
            confirmLabel: 'Remove',
            signal: this._confirmationLifetime.signal
        });
        // The object can change, be taken over, or have its components module
        // reloaded while the question is open.
        const found = current();
        if (!confirmed || this._destroyed || this.readOnly || found === 'null') return;
        if (found !== asked || this._api() !== api) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `${name} changed while you were deciding, so it was not removed.`, 3000);
            return;
        }
        this.expanded.delete(component.id);
        await this._mutate(
            (expectedRevision) => this._api().removeComponent(
                this.target,
                component.id,
                expectedRevision ? { expectedRevision } : {}
            ),
            `Removed ${name}`
        );
    }

    // Diagnostic-only: a profiler failure must never prevent editing.
    _componentProfile(component) {
        try {
            return this._api().getComponentProfile?.(component.id) || null;
        } catch {
            return null;
        }
    }

    _profileSummary(profile) {
        const ms = (value) => Number(value || 0).toFixed(2);
        return `Scheduler · ${profile.phases?.join(' → ') || 'idle'} · ` +
            `${ms(profile.timing?.lastMs)} ms last / ${ms(profile.timing?.averageMs)} ms avg · ` +
            `${profile.updateCount || 0} runs · ${profile.status || 'ready'}`;
    }

    _buildDetails(component, definition) {
        const list = document.createElement('dl');
        list.className = 'ce-details';
        const add = (term, value) => {
            const dt = document.createElement('dt');
            dt.textContent = term;
            const dd = document.createElement('dd');
            dd.textContent = value;
            list.append(dt, dd);
        };
        add('Type', component.type);
        add('Version', String(component.version ?? definition?.version ?? '?'));
        add('ID', component.id);
        const profile = this._componentProfile(component);
        if (profile) {
            add('Running', this._profileSummary(profile));
            add('In use', [
                `${profile.assetLeases || 0} asset leases`,
                `${profile.particles || 0} particles`,
                `${profile.drawCalls || 0} draw calls`,
                `${profile.events?.queued || 0} queued events`,
                `${profile.network?.messages || 0} network messages`
            ].join(' · '));
        }
        return list;
    }

    // Fields that declare a `group` render inside one collapsible section per
    // group name, in first-appearance order; ungrouped fields keep their flat
    // position between sections.
    _appendFieldSections(parent, component, definition, entries, components) {
        const sections = [];
        const sectionsByName = new Map();
        for (const entry of entries) {
            const groupName = typeof entry[1].group === 'string' && entry[1].group.trim()
                ? entry[1].group.trim()
                : null;
            if (!groupName) {
                sections.push({ name: null, entries: [entry] });
                continue;
            }
            let section = sectionsByName.get(groupName);
            if (!section) {
                section = { name: groupName, entries: [] };
                sectionsByName.set(groupName, section);
                sections.push(section);
            }
            section.entries.push(entry);
        }
        for (const section of sections) {
            if (!section.name) {
                const [[key, schema]] = section.entries;
                parent.appendChild(this._buildField(component, definition, key, schema, components));
            } else {
                parent.appendChild(this._buildFieldGroup(component, definition, section, components));
            }
        }
    }

    _buildFieldGroup(component, definition, section, components, { more = false, open = null } = {}) {
        const stateKey = `${component.id}:${more ? '\0more' : section.name}`;
        const modified = section.entries.some(([key, schema]) => {
            if (!Object.prototype.hasOwnProperty.call(component.properties || {}, key)) return false;
            const ownedKeys = schema.editor === 'direction3d' && Array.isArray(schema.keys)
                ? schema.keys
                : [key];
            return ownedKeys.some((ownedKey) => {
                const fallback = resetValue(definition, ownedKey, schema);
                if (fallback === undefined) return true;
                const saved = (component.properties || {})[ownedKey];
                return saved !== undefined && JSON.stringify(saved) !== JSON.stringify(fallback);
            });
        });
        const group = document.createElement('details');
        group.className = `ce-group${more ? ' ce-more-settings' : ''}`;
        const stored = this._openGroups.get(stateKey);
        group.open = stored ?? open ?? modified;
        const summary = document.createElement('summary');
        const title = document.createElement('span');
        title.textContent = section.name;
        const count = document.createElement('span');
        count.className = 'ce-group-count';
        count.textContent = String(section.entries.length);
        summary.append(title, count);
        if (modified) {
            const dot = document.createElement('span');
            dot.className = 'ce-group-modified';
            dot.title = 'Contains values changed from their defaults';
            summary.appendChild(dot);
        }
        const groupBody = document.createElement('div');
        groupBody.className = 'ce-group-body';
        if (more) this._appendFieldSections(groupBody, component, definition, section.entries, components);
        else {
            for (const [key, schema] of section.entries) {
                groupBody.appendChild(this._buildField(component, definition, key, schema, components));
            }
        }
        group.append(summary, groupBody);
        group.addEventListener('toggle', () => this._openGroups.set(stateKey, group.open));
        return group;
    }

    _clearDropIndicators() {
        for (const card of this.root?.querySelectorAll?.('.ce-card') || []) {
            card.classList.remove('drop-before', 'drop-after', 'copy-drop');
            delete card.dataset.dropPosition;
        }
    }

    _clearDragState() {
        this._draggedComponentId = null;
        for (const card of this.root?.querySelectorAll?.('.ce-card') || []) {
            card.classList.remove('dragging', 'drop-before', 'drop-after', 'copy-drop');
            delete card.dataset.dropPosition;
        }
    }

    _setEditorFocus(componentId, { force = false } = {}) {
        const next = typeof componentId === 'string' && componentId ? componentId : null;
        if (this._focusedComponentId === next && !force) return;
        this._focusedComponentId = next;
        this.grid.modules.emit?.('component:editor-focus', {
            target: cloneJSON(this.target, this.target),
            componentId: next
        });
    }

    _associateFieldLabel(label, control) {
        if (!label || !control) return;
        const unnamed = [];
        const visit = (node) => {
            if (!node || typeof node !== 'object') return;
            if (['INPUT', 'SELECT', 'TEXTAREA'].includes(node.tagName)
                && !node.getAttribute?.('aria-label')
                && !node.getAttribute?.('aria-labelledby')
                && !node.closest?.('label')) {
                unnamed.push(node);
            }
            for (const child of node.children || []) visit(child);
        };
        visit(control);
        if (!unnamed.length) return;
        if (!label.id) {
            label.id = `ce-field-label-${this._accessibilityId}-${++this._fieldLabelSerial}`;
        }
        for (const leaf of unnamed) leaf.setAttribute('aria-labelledby', label.id);
    }

    /**
     * Preview a typed or dragged value as it changes and commit it once. Every
     * preview belongs to one live edit, so the whole gesture is one undo step.
     * `read(final)` returns undefined while the text is not a usable value.
     */
    _bindLiveControl(control, component, key, read) {
        let latest;
        const commit = () => {
            const next = read(true) ?? latest;
            latest = undefined;
            if (next !== undefined) this._previewProperty(component, key, next, { final: true });
        };
        control.addEventListener('input', () => {
            const next = read(false);
            if (next === undefined) return;
            latest = next;
            this._previewProperty(component, key, next);
        });
        control.addEventListener('change', commit);
        // Typing a value back to what it was fires no change event, but the
        // live edit it opened still has to close.
        control.addEventListener('blur', () => { if (latest !== undefined) commit(); });
    }

    _buildField(component, definition, key, schema, components) {
        // A property row can contain several controls (for example a colour
        // picker plus alpha slider/number input). Making the whole row a
        // <label> causes the browser to activate its first control when the
        // user clicks the heading, description, padding, or other blank row
        // space. Range and checkbox controls can therefore change without a
        // deliberate press on the control itself. Keep the row inert and let
        // each actual control own its interaction target.
        const field = document.createElement('div');
        field.className = 'ce-field';
        field.dataset.propertyKey = key;
        field.setAttribute('role', 'group');
        const heading = document.createElement('span');
        heading.className = 'ce-field-heading';
        const label = document.createElement('span');
        label.className = 'ce-field-label';
        label.textContent = schema.label || humanize(key);
        field.setAttribute('aria-label', label.textContent);
        const hasSavedValue = Object.prototype.hasOwnProperty.call(component.properties || {}, key);
        const hasDefinitionDefault = Object.prototype.hasOwnProperty.call(
            definition.defaultProperties || {}, key);
        const value = hasSavedValue
            ? component.properties[key]
            : hasDefinitionDefault ? definition.defaultProperties[key] : schema.default;
        const defaultValue = resetValue(definition, key, schema);
        const visibleProperties = {
            ...(definition.defaultProperties || {}),
            ...(component.properties || {})
        };
        const type = fieldType(normalizeComponentSchema(schema), value);
        const directionKeys = type === 'direction3d'
            && Array.isArray(schema.keys) && schema.keys.length === 3
            ? schema.keys
            : null;
        const directionDefaultAxes = ['x', 'y', 'z'];
        const directionDefaults = directionKeys?.map((ownedKey, index) => {
            if (Object.prototype.hasOwnProperty.call(
                definition.defaultProperties || {}, ownedKey)) {
                return definition.defaultProperties[ownedKey];
            }
            return schema.defaultDirection?.[directionDefaultAxes[index]];
        });
        const compoundDefaultUpdates = directionKeys
            && directionDefaults.every((ownedDefault) => ownedDefault !== undefined)
            ? Object.fromEntries(directionKeys.map((ownedKey, index) => [
                ownedKey,
                directionDefaults[index]
            ]))
            : null;
        const needsReset = compoundDefaultUpdates
            ? Object.entries(compoundDefaultUpdates).some(([ownedKey, ownedDefault]) =>
                JSON.stringify(visibleProperties[ownedKey]) !== JSON.stringify(ownedDefault))
            : defaultValue !== undefined
                && JSON.stringify(value) !== JSON.stringify(defaultValue);
        heading.appendChild(label);
        if (!this.readOnly && needsReset) {
            const reset = document.createElement('button');
            reset.type = 'button';
            reset.className = 'ce-field-reset';
            reset.textContent = 'Reset';
            reset.title = `Reset ${label.textContent} to its default`;
            reset.setAttribute('aria-label', `Reset ${label.textContent} to default`);
            reset.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                if (compoundDefaultUpdates) {
                    this._setProperties(component, cloneJSON(
                        compoundDefaultUpdates,
                        compoundDefaultUpdates
                    ));
                } else {
                    this._setProperty(component, key, cloneJSON(defaultValue, defaultValue));
                }
            });
            heading.appendChild(reset);
        }
        field.appendChild(heading);

        let control;
        if (type === 'module-list') {
            field.classList.add('ce-structured-field');
            control = this._buildModuleListControl(component, key, value);
        } else if (type === 'user-list') {
            field.classList.add('ce-structured-field');
            control = this._buildUserListControl(component, key, value);
        } else if (type === 'asset') {
            control = this._buildAssetControl(component, key, schema, value);
        } else if (type === 'actions') {
            field.classList.add('ce-actions-field');
            control = this._buildActionsControl(component, key, value, components);
        } else if (type === 'state-machine' || type === 'waypoints' || type === 'behavior-properties') {
            field.classList.add('ce-structured-field');
            if (type === 'state-machine') {
                control = this._buildStateMachineControl(component, components);
            } else if (type === 'waypoints') {
                control = this._buildWaypointsControl(component, key, value);
            } else {
                control = this._buildBehaviorPropertiesControl(component, value);
            }
        } else if (['struct', 'list', 'map', 'optional', 'union', 'conditional', 'reference']
            .includes(type)) {
            field.classList.add('ce-structured-field');
            control = this._buildSchemaValueControl(
                value,
                schema,
                (nextValue) => this._setProperty(component, key, nextValue),
                {
                    root: visibleProperties,
                    parent: visibleProperties,
                    path: [key],
                    component
                }
            );
        } else if (type === 'animation-targets') {
            field.classList.add('ce-structured-field');
            control = this._buildAnimationTargetsControl(component, key, value);
        } else if (type === 'visual-graph') {
            field.classList.add('ce-structured-field');
            control = this._buildVisualGraphControl(component, key, value);
        } else if (type === 'json') {
            control = this._buildJSONControl(value, (nextValue) => {
                this._setProperty(component, key,
                    storedJSONProperty(component, definition, key, nextValue));
            }, schema.placeholder, schema.rows, (nextValue) =>
                jsonPropertyProblem(component, definition, key, nextValue));
        } else if (type === 'boolean') {
            control = document.createElement('input');
            control.type = 'checkbox';
            control.className = 'ce-checkbox';
            control.checked = value === true;
            control.disabled = this.readOnly;
            control.addEventListener('change', () => this._setProperty(component, key, control.checked));
        } else if (type === 'color') {
            control = this._buildColorControl(
                value,
                (nextValue) => this._previewProperty(component, key, nextValue, { final: true }),
                (nextValue) => this._previewProperty(component, key, nextValue),
                { alpha: schema.alpha !== false }
            );
        } else if (type === 'range-number') {
            control = this._buildRangeNumberControl(
                value,
                schema,
                (nextValue) => this._previewProperty(component, key, nextValue, { final: true }),
                (nextValue) => this._previewProperty(component, key, nextValue)
            );
        } else if (type === 'direction3d') {
            control = this._buildDirectionControl(component, schema);
        } else if (type === 'number' || type === 'integer') {
            control = document.createElement('input');
            control.type = 'number';
            control.className = 'ce-input';
            control.value = Number.isFinite(Number(value)) ? String(value) : '';
            if (schema.min !== undefined) control.min = String(schema.min);
            if (schema.max !== undefined) control.max = String(schema.max);
            if (schema.step !== undefined) control.step = String(schema.step);
            else if (type === 'integer') control.step = '1';
            control.disabled = this.readOnly;
            this._bindLiveControl(control, component, key, numberReader(control, schema, type));
            enableNumberScrub(control, { integer: type === 'integer' });
        } else if (type === 'enum') {
            control = document.createElement('select');
            control.className = 'ce-select';
            for (const [optionValue, optionLabel] of optionEntries(schema)) {
                const option = document.createElement('option');
                option.value = String(optionValue);
                option.textContent = optionLabel;
                control.appendChild(option);
            }
            control.value = String(value ?? '');
            control.disabled = this.readOnly;
            control.addEventListener('change', () => {
                const option = optionEntries(schema).find(([optionValue]) => String(optionValue) === control.value);
                this._setProperty(component, key, option ? option[0] : control.value);
            });
        } else if (type === 'runtime-enum') {
            control = this._buildRuntimeEnumControl(component, key, schema, value);
        } else if (type === 'behavior') {
            control = document.createElement('select');
            control.className = 'ce-select';
            control.appendChild(new Option('Choose a built-in behavior', ''));
            const behaviors = asArray(this._api()?.listBehaviors?.(this.targetKind));
            for (const behavior of behaviors) {
                control.appendChild(new Option(behavior.displayName || humanize(behavior.type), behavior.type));
            }
            if (value && !behaviors.some((behavior) => behavior.type === value)) {
                control.appendChild(new Option(`${value} (not installed)`, value));
            }
            control.value = value || '';
            control.disabled = this.readOnly;
            control.addEventListener('change', () => {
                const behavior = behaviors.find((candidate) => candidate.type === control.value);
                this._setProperties(component, {
                    [key]: control.value,
                    properties: cloneJSON(behavior?.defaultProperties, {})
                });
            });
        } else if (type === 'vector2' || type === 'vector3') {
            control = this._buildVectorControl(value, schema, type === 'vector3' ? 3 : 2, (nextValue) => {
                this._previewProperty(component, key, nextValue, { final: true });
            }, (nextValue) => this._previewProperty(component, key, nextValue));
        } else if (type === 'curve') {
            control = this._buildCurveControl(value, schema, (nextValue) => {
                this._previewProperty(component, key, nextValue, { final: true });
            }, {
                selectionKey: `${component.id}:${key}`,
                onInput: (nextValue) => this._previewProperty(component, key, nextValue)
            });
        } else if (type === 'gradient') {
            control = this._buildGradientControl(component, key, value, (nextValue) => {
                this._previewProperty(component, key, nextValue, { final: true });
            }, schema);
        } else if (type === 'objectRef') {
            control = this._buildObjectRefControl(value, (nextValue) => {
                this._setProperty(component, key, nextValue);
            }, {
                selfValue: schema.selfValue || null,
                selfLabel: schema.selfLabel,
                emptyValue: schema.type === 'string' || schema.type === 'text' ? '' : null
            });
        } else if (type === 'bitmask') {
            control = this._buildBitmaskControl(value, schema, (nextValue) => {
                this._setProperty(component, key, nextValue);
            });
        } else if (type === 'shader-uniforms') {
            field.classList.add('ce-structured-field');
            control = this._buildShaderUniformsControl(component, key, schema, value);
        } else if (type === 'componentRef') {
            control = this._buildComponentRefControl(value, (nextValue) => {
                this._setProperty(component, key, nextValue);
            }, schema);
        } else if (type === 'object') {
            control = this._message('info', 'This structured property needs a specialized editor. Its saved value is preserved.');
        } else {
            control = schema.multiline || schema.editor === 'textarea'
                ? document.createElement('textarea')
                : document.createElement('input');
            if (control.tagName === 'INPUT') control.type = 'text';
            control.className = control.tagName === 'TEXTAREA' ? 'ce-textarea' : 'ce-input';
            control.value = value ?? '';
            control.placeholder = schema.placeholder || '';
            if (control.tagName === 'TEXTAREA') {
                control.rows = Math.max(2, Math.round(Number(schema.rows) || 4));
                control.wrap = 'soft';
            }
            if (schema.maxLength) control.maxLength = schema.maxLength;
            control.disabled = this.readOnly;
            control.addEventListener('keydown', (event) => event.stopPropagation());
            // Most text is a name, address, or source that means nothing until
            // it is finished, so previewing each keystroke is opt-in.
            if (schema.livePreview === true) {
                this._bindLiveControl(control, component, key, () => control.value);
            } else {
                control.addEventListener('change', () => this._setProperty(component, key, control.value));
            }
        }
        this._associateFieldLabel(label, control);
        field.appendChild(control);
        if (schema.description) {
            const description = document.createElement('span');
            description.className = 'ce-field-description';
            description.textContent = schema.description;
            field.appendChild(description);
        }
        return field;
    }

    _buildBehaviorPropertiesControl(component, value) {
        const container = document.createElement('div');
        container.className = 'ce-structured-editor';
        const behaviorType = String(component.properties?.behaviorType || '');
        const behavior = asArray(this._api()?.listBehaviors?.(this.targetKind))
            .find((candidate) => candidate.type === behaviorType);
        if (!behavior) {
            container.appendChild(this._message(
                'info',
                behaviorType ? 'The selected behavior is not installed.' : 'Choose a behavior to configure it.'
            ));
            return container;
        }
        if (behavior.description) {
            const description = document.createElement('div');
            description.className = 'ce-description';
            description.textContent = behavior.description;
            container.appendChild(description);
        }
        const properties = {
            ...cloneJSON(behavior.defaultProperties, {}),
            ...(value && typeof value === 'object' && !Array.isArray(value) ? value : {})
        };
        const setNested = (key, nextValue) => {
            this._setProperty(component, 'properties', { ...properties, [key]: nextValue });
        };
        for (const [key, schema] of descriptorEntries(behavior)) {
            if (!fieldIsVisible(schema, properties)) continue;
            const row = document.createElement('div');
            row.className = 'ce-field ce-nested-field';
            row.setAttribute('role', 'group');
            const label = document.createElement('span');
            label.className = 'ce-field-label';
            label.textContent = schema.label || humanize(key);
            row.setAttribute('aria-label', label.textContent);
            const nestedValue = properties[key] ?? schema.default;
            const control = this._buildSchemaValueControl(
                nestedValue,
                schema,
                (nextValue) => setNested(key, nextValue)
            );
            this._associateFieldLabel(label, control);
            row.append(label, control);
            if (schema.description) {
                const description = document.createElement('span');
                description.className = 'ce-field-description';
                description.textContent = schema.description;
                row.appendChild(description);
            }
            container.appendChild(row);
        }
        return container;
    }

    _schemaConditionMatches(condition, value, context) {
        if (typeof condition === 'function') {
            try {
                return condition({
                    value,
                    parent: context.parent,
                    root: context.root,
                    path: context.path
                }) === true;
            } catch {
                return false;
            }
        }
        if (!isPlainRecord(condition)) return !!condition;
        let candidate;
        if (condition.property !== undefined) {
            candidate = context.parent?.[condition.property];
        } else if (condition.path !== undefined) {
            candidate = valueAtSchemaPath(
                condition.relative === 'parent' ? context.parent : context.root,
                condition.path
            );
        } else {
            candidate = value;
        }
        if (Object.prototype.hasOwnProperty.call(condition, 'equals')) {
            return Object.is(candidate, condition.equals);
        }
        if (Object.prototype.hasOwnProperty.call(condition, 'notEquals')) {
            return !Object.is(candidate, condition.notEquals);
        }
        if (Array.isArray(condition.oneOf)) return condition.oneOf.includes(candidate);
        if (Object.prototype.hasOwnProperty.call(condition, 'exists')) {
            return (candidate !== undefined && candidate !== null) === !!condition.exists;
        }
        if (Object.prototype.hasOwnProperty.call(condition, 'truthy')) {
            return !!candidate === !!condition.truthy;
        }
        return !!candidate;
    }

    _schemaInitialValue(schema, value = undefined) {
        let result;
        try {
            result = applyComponentSchemaDefaults(schema, value);
        } catch {
            result = cloneJSON(value, value);
        }
        if (schema.type === 'union') {
            const variant = this._schemaUnionVariant(schema, result);
            if (!variant) return result ?? null;
            const seed = schemaValueMatches(variant.schema, result) ? result : undefined;
            let next = this._schemaInitialValue(variant.schema, seed);
            if (schema.discriminator) {
                next = withValueAtSchemaPath(next, schema.discriminator, variant.tag);
            }
            return next;
        }
        if (result !== undefined && result !== null) return result;
        switch (schema.type) {
            case 'struct': return {};
            case 'list': return [];
            case 'map': return {};
            case 'boolean': return false;
            case 'number':
            case 'integer': return 0;
            case 'vector2': return { x: 0, y: 0 };
            case 'vector3': return { x: 0, y: 0, z: 0 };
            case 'enum': return optionEntries(schema)[0]?.[0] ?? '';
            case 'conditional': return this._schemaInitialValue(schema.then);
            case 'reference': return null;
            default: return '';
        }
    }

    _schemaUnionVariant(schema, value) {
        const variants = schema.variants || [];
        if (!variants.length) return null;
        if (typeof schema.select === 'function') {
            try {
                const selected = schema.select(value);
                const match = variants.find((variant, index) =>
                    variant === selected || Object.is(variant.tag, selected) || index === selected);
                if (match) return match;
            } catch {
                // Fall back to the discriminator/value shape below.
            }
        }
        if (schema.discriminator) {
            const tag = valueAtSchemaPath(value, schema.discriminator);
            const match = variants.find((variant) => Object.is(variant.tag, tag));
            if (match) return match;
        }
        return variants.find((variant) => schemaValueMatches(variant.schema, value)) || variants[0];
    }

    _disableSchemaControl(control) {
        const visit = (node) => {
            if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(node?.tagName)) {
                node.disabled = true;
            }
            for (const child of node?.children || []) visit(child);
        };
        visit(control);
        return control;
    }

    _buildReferenceControl(value, schema, onChange, readOnly) {
        if (schema.sourceType === 'objectRef') {
            const control = this._buildObjectRefControl(value, onChange, schema);
            return readOnly ? this._disableSchemaControl(control) : control;
        }
        if (schema.sourceType === 'componentRef') {
            const saved = isPlainRecord(value) ? value : null;
            const control = this._buildComponentRefControl(value, (nextValue) => {
                if (!nextValue) {
                    onChange(null);
                    return;
                }
                const merged = { ...(saved || {}), ...nextValue };
                if (!Object.prototype.hasOwnProperty.call(nextValue, 'objectId')) delete merged.objectId;
                if (!Object.prototype.hasOwnProperty.call(nextValue, 'spaceId')) delete merged.spaceId;
                onChange(merged);
            }, schema);
            return readOnly ? this._disableSchemaControl(control) : control;
        }

        const reference = normalizeComponentReference(value, schema);
        const container = document.createElement('span');
        container.className = 'ce-ref-control ce-canonical-ref';
        const emit = (updates) => {
            if (readOnly) return;
            const next = { ...reference, ...updates, kind: reference.kind };
            if (schema.required === true || schema.required === false) {
                next.required = schema.required === true;
            }
            if (!next.objectId) delete next.objectId;
            if (!next.componentId) delete next.componentId;
            if (!next.spaceId) delete next.spaceId;
            if (next.scope === 'self') {
                delete next.objectId;
                delete next.spaceId;
            }
            const hasTarget = next.kind === 'component'
                ? !!next.componentId
                : next.kind === 'space' ? !!next.spaceId : !!next.objectId;
            next.state = next.scope === 'external'
                ? 'external'
                : (next.scope === 'self' && next.kind !== 'component') || hasTarget
                    ? 'resolved'
                    : 'missing';
            onChange(next);
        };

        const scopes = [...(schema.allowedScopes || ['self', 'space', 'external'])];
        if (!scopes.includes(reference.scope)) scopes.push(reference.scope);
        if (scopes.length > 1) {
            const scope = document.createElement('select');
            scope.className = 'ce-select ce-ref-scope';
            scope.setAttribute('aria-label', 'Reference scope');
            for (const entry of scopes) scope.appendChild(new Option(humanize(entry), entry));
            scope.value = reference.scope;
            scope.disabled = readOnly;
            scope.addEventListener('change', () => emit({ scope: scope.value }));
            container.appendChild(scope);
        }

        if (reference.kind === 'component') {
            const target = this._buildComponentRefControl(reference, (nextValue) => {
                emit({ objectId: null, spaceId: null,
                    ...(nextValue || { componentId: null }) });
            }, { ...schema, canonical: true });
            container.appendChild(target);
        } else if (reference.kind === 'space') {
            const target = document.createElement('input');
            target.type = 'text';
            target.className = 'ce-input';
            target.setAttribute('aria-label', 'Referenced space');
            target.placeholder = reference.scope === 'self' ? 'This space' : 'Space ID';
            target.value = reference.spaceId || '';
            target.disabled = readOnly || reference.scope === 'self';
            target.addEventListener('keydown', (event) => event.stopPropagation());
            target.addEventListener('change', () => emit({ spaceId: target.value.trim() || null }));
            container.appendChild(target);
        } else {
            const target = this._buildObjectRefControl(reference.objectId || null, (objectId) => {
                emit({ objectId });
            });
            if (reference.scope === 'self') this._disableSchemaControl(target);
            container.appendChild(target);
        }
        return readOnly ? this._disableSchemaControl(container) : container;
    }

    _buildSchemaValueControl(value, rawSchema, onChange, rawContext = {}) {
        const schema = normalizeComponentSchema(rawSchema);
        const context = {
            root: rawContext.root ?? value,
            parent: rawContext.parent ?? rawContext.root ?? value,
            path: Array.isArray(rawContext.path) ? rawContext.path : [],
            // Carried so nested runtime-enum fields can read the same live
            // runtime state a top-level runtime-enum field reads.
            component: rawContext.component ?? null
        };
        const readOnly = this.readOnly || rawContext.readOnly === true || schema.readOnly === true;
        const emit = (nextValue) => {
            if (!readOnly) onChange(nextValue);
        };
        let current;
        try {
            current = schema.type === 'conditional'
                ? cloneJSON(value, value)
                : applyComponentSchemaDefaults(schema, value);
        } catch {
            current = cloneJSON(value, value);
        }
        const childContext = (parent, segment, childReadOnly = readOnly) => ({
            root: context.root,
            parent,
            path: [...context.path, segment],
            readOnly: childReadOnly,
            component: context.component
        });

        if (schema.type === 'struct') {
            const record = isPlainRecord(current) ? current : {};
            const container = document.createElement('div');
            container.className = 'ce-structured-editor ce-schema-struct';
            for (const [key, childSchema] of Object.entries(schema.fields || {})) {
                if (!fieldIsVisible(childSchema, record)) continue;
                const row = document.createElement('div');
                row.className = 'ce-field ce-nested-field';
                row.setAttribute('role', 'group');
                const label = document.createElement('span');
                label.className = 'ce-field-label';
                label.textContent = childSchema.label || humanize(key);
                row.setAttribute('aria-label', label.textContent);
                const control = this._buildSchemaValueControl(
                    record[key],
                    childSchema,
                    (nextValue) => emit({ ...record, [key]: nextValue }),
                    childContext(record, key)
                );
                this._associateFieldLabel(label, control);
                row.append(label, control);
                if (childSchema.description) {
                    const description = document.createElement('span');
                    description.className = 'ce-field-description';
                    description.textContent = childSchema.description;
                    row.appendChild(description);
                }
                container.appendChild(row);
            }
            if (!container.children.length) {
                container.appendChild(this._message('info', 'This structure has no editable fields.'));
            }
            return readOnly ? this._disableSchemaControl(container) : container;
        }

        if (schema.type === 'list') {
            const items = Array.isArray(current) ? current : [];
            const container = document.createElement('div');
            container.className = 'ce-structured-editor ce-schema-list';
            const minItems = Math.max(0, Number(schema.minItems) || 0);
            const maxItems = Math.max(minItems, Number(schema.maxItems) || 128);
            items.forEach((item, index) => {
                const card = document.createElement('section');
                card.className = 'ce-structured-card ce-schema-list-item';
                const head = document.createElement('div');
                head.className = 'ce-structured-head';
                const title = document.createElement('strong');
                title.textContent = schema.itemLabel
                    ? `${schema.itemLabel} ${index + 1}`
                    : `Item ${index + 1}`;
                const actions = document.createElement('span');
                actions.className = 'ce-inline-actions';
                const moveUp = document.createElement('button');
                moveUp.type = 'button';
                moveUp.className = 'ce-btn';
                moveUp.textContent = '↑';
                moveUp.title = 'Move item up';
                moveUp.disabled = readOnly || index === 0;
                moveUp.addEventListener('click', () => {
                    if (readOnly || index === 0) return;
                    const next = [...items];
                    [next[index - 1], next[index]] = [next[index], next[index - 1]];
                    emit(next);
                });
                const moveDown = document.createElement('button');
                moveDown.type = 'button';
                moveDown.className = 'ce-btn';
                moveDown.textContent = '↓';
                moveDown.title = 'Move item down';
                moveDown.disabled = readOnly || index >= items.length - 1;
                moveDown.addEventListener('click', () => {
                    if (readOnly || index >= items.length - 1) return;
                    const next = [...items];
                    [next[index], next[index + 1]] = [next[index + 1], next[index]];
                    emit(next);
                });
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'ce-btn danger';
                remove.textContent = 'Remove';
                remove.disabled = readOnly || items.length <= minItems;
                remove.addEventListener('click', () => {
                    if (!readOnly && items.length > minItems) {
                        emit(items.filter((_, candidate) => candidate !== index));
                    }
                });
                actions.append(moveUp, moveDown, remove);
                head.append(title, actions);
                card.append(head, this._buildSchemaValueControl(
                    item,
                    schema.items,
                    (nextValue) => emit(items.map((candidate, candidateIndex) =>
                        candidateIndex === index ? nextValue : candidate)),
                    childContext(items, index)
                ));
                container.appendChild(card);
            });
            // Required object-reference items must be selected before the list is saved.
            // Saving a placeholder first is rejected by the component transaction.
            if (schema.items?.type === 'reference' && schema.items.sourceType === 'objectRef') {
                const addObject = this._buildObjectRefControl(null, (objectId) => {
                    if (!readOnly && objectId && items.length < maxItems) emit([...items, objectId]);
                }, { required: true, label: 'Add object' });
                if (readOnly || items.length >= maxItems) this._disableSchemaControl(addObject);
                container.appendChild(addObject);
                return readOnly ? this._disableSchemaControl(container) : container;
            }
            const add = document.createElement('button');
            add.type = 'button';
            add.className = 'ce-btn';
            add.textContent = schema.addLabel || '+ Add item';
            add.disabled = readOnly || items.length >= maxItems;
            add.addEventListener('click', () => {
                if (!readOnly && items.length < maxItems) {
                    emit([...items, this._schemaInitialValue(schema.items)]);
                }
            });
            container.appendChild(add);
            return readOnly ? this._disableSchemaControl(container) : container;
        }

        if (schema.type === 'map') {
            const entries = isPlainRecord(current) ? current : {};
            const container = document.createElement('div');
            container.className = 'ce-structured-editor ce-schema-map';
            const keys = Object.keys(entries);
            const minProperties = Math.max(0, Number(schema.minProperties) || 0);
            const maxProperties = Math.max(minProperties, Number(schema.maxProperties) || 128);
            for (const key of keys) {
                const card = document.createElement('section');
                card.className = 'ce-structured-card ce-schema-map-entry';
                const head = document.createElement('div');
                head.className = 'ce-structured-head';
                const keyInput = document.createElement('input');
                keyInput.type = 'text';
                keyInput.className = 'ce-input ce-schema-map-key';
                keyInput.setAttribute('aria-label', 'Map entry key');
                keyInput.value = key;
                keyInput.disabled = readOnly;
                keyInput.addEventListener('keydown', (event) => event.stopPropagation());
                keyInput.addEventListener('change', () => {
                    if (readOnly) return;
                    const nextKey = keyInput.value.trim();
                    if (!nextKey || (nextKey !== key
                        && Object.prototype.hasOwnProperty.call(entries, nextKey))) {
                        keyInput.value = key;
                        return;
                    }
                    const renamed = {};
                    for (const [candidateKey, candidateValue] of Object.entries(entries)) {
                        renamed[candidateKey === key ? nextKey : candidateKey] = candidateValue;
                    }
                    emit(renamed);
                });
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'ce-btn danger';
                remove.textContent = 'Remove';
                remove.disabled = readOnly || keys.length <= minProperties;
                remove.addEventListener('click', () => {
                    if (readOnly || keys.length <= minProperties) return;
                    const next = { ...entries };
                    delete next[key];
                    emit(next);
                });
                head.append(keyInput, remove);
                card.append(head, this._buildSchemaValueControl(
                    entries[key],
                    schema.values,
                    (nextValue) => emit({ ...entries, [key]: nextValue }),
                    childContext(entries, key)
                ));
                container.appendChild(card);
            }
            const add = document.createElement('button');
            add.type = 'button';
            add.className = 'ce-btn';
            add.textContent = schema.addLabel || '+ Add entry';
            add.disabled = readOnly || keys.length >= maxProperties;
            add.addEventListener('click', () => {
                if (readOnly || keys.length >= maxProperties) return;
                let index = keys.length + 1;
                let key = schema.defaultKey || 'key';
                while (Object.prototype.hasOwnProperty.call(entries, key)) {
                    key = `${schema.defaultKey || 'key'}${index++}`;
                }
                emit({ ...entries, [key]: this._schemaInitialValue(schema.values) });
            });
            container.appendChild(add);
            return readOnly ? this._disableSchemaControl(container) : container;
        }

        if (schema.type === 'optional') {
            const container = document.createElement('div');
            container.className = 'ce-structured-editor ce-schema-optional';
            const enabled = current !== undefined && current !== null;
            const toggleLabel = document.createElement('label');
            toggleLabel.className = 'ce-inline-toggle';
            const toggle = document.createElement('input');
            toggle.type = 'checkbox';
            toggle.className = 'ce-checkbox';
            toggle.checked = enabled;
            toggle.disabled = readOnly;
            const toggleText = document.createElement('span');
            toggleText.textContent = schema.toggleLabel || 'Set value';
            toggle.addEventListener('change', () => emit(toggle.checked
                ? this._schemaInitialValue(schema.value)
                : null));
            toggleLabel.append(toggle, toggleText);
            container.appendChild(toggleLabel);
            if (enabled) {
                container.appendChild(this._buildSchemaValueControl(
                    current,
                    schema.value,
                    emit,
                    { ...context, readOnly }
                ));
            }
            return readOnly ? this._disableSchemaControl(container) : container;
        }

        if (schema.type === 'union') {
            const container = document.createElement('div');
            container.className = 'ce-structured-editor ce-schema-union';
            const variants = schema.variants || [];
            const active = this._schemaUnionVariant(schema, current);
            const selector = document.createElement('select');
            selector.className = 'ce-select ce-schema-variant';
            selector.setAttribute('aria-label', schema.variantLabel || 'Value type');
            variants.forEach((variant, index) => selector.appendChild(new Option(
                variant.label || humanize(variant.tag), String(index))));
            selector.value = String(Math.max(0, variants.indexOf(active)));
            selector.disabled = readOnly || variants.length < 2;
            selector.addEventListener('change', () => {
                if (readOnly) return;
                const variant = variants[Number(selector.value)];
                if (!variant) return;
                const seed = schemaValueMatches(variant.schema, current) ? current : undefined;
                let next = this._schemaInitialValue(variant.schema, seed);
                if (schema.discriminator) {
                    next = withValueAtSchemaPath(next, schema.discriminator, variant.tag);
                }
                emit(next);
            });
            container.appendChild(selector);
            if (active) {
                container.appendChild(this._buildSchemaValueControl(
                    current,
                    active.schema,
                    (nextValue) => emit(schema.discriminator
                        ? withValueAtSchemaPath(nextValue, schema.discriminator, active.tag)
                        : nextValue),
                    { ...context, readOnly }
                ));
            }
            return readOnly ? this._disableSchemaControl(container) : container;
        }

        if (schema.type === 'conditional') {
            const branch = this._schemaConditionMatches(schema.when, current, context)
                ? schema.then
                : schema.else;
            const container = document.createElement('div');
            container.className = 'ce-structured-editor ce-schema-conditional';
            container.appendChild(this._buildSchemaValueControl(
                current,
                branch,
                emit,
                { ...context, readOnly }
            ));
            return readOnly ? this._disableSchemaControl(container) : container;
        }

        if (schema.type === 'reference') {
            return this._buildReferenceControl(current, schema, emit, readOnly);
        }

        const type = fieldType(schema, current);
        if (type === 'runtime-enum') {
            // Nested lists and structs can offer live runtime choices too, such
            // as picking a model's real material slots instead of typing ids.
            // With no runtime options this falls through to a text input below,
            // which keeps authoring possible before the runtime reports any.
            const options = this._runtimeEnumOptions(context.component, schema);
            if (options.length) {
                const control = document.createElement('select');
                control.className = 'ce-select';
                const currentValue = current === null || current === undefined
                    ? ''
                    : String(current);
                if (!currentValue) control.appendChild(new Option('(none)', ''));
                for (const [optionValue, optionLabel] of options) {
                    control.appendChild(new Option(optionLabel, optionValue));
                }
                if (currentValue && !options.some(([value]) => value === currentValue)) {
                    control.appendChild(new Option(`${currentValue} (not in list)`, currentValue));
                }
                control.value = currentValue;
                control.disabled = readOnly;
                control.addEventListener('change', () => emit(control.value));
                return control;
            }
        }
        if (type === 'boolean') {
            const control = document.createElement('input');
            control.type = 'checkbox';
            control.className = 'ce-checkbox';
            control.checked = current === true;
            control.disabled = readOnly;
            control.addEventListener('change', () => emit(control.checked));
            return control;
        }
        if (type === 'enum') {
            const control = document.createElement('select');
            control.className = 'ce-select';
            for (const [optionValue, optionLabel] of optionEntries(schema)) {
                control.appendChild(new Option(optionLabel, optionValue));
            }
            control.value = String(current ?? '');
            control.disabled = readOnly;
            control.addEventListener('change', () => {
                const selected = optionEntries(schema)
                    .find(([optionValue]) => String(optionValue) === control.value);
                emit(selected ? selected[0] : control.value);
            });
            return control;
        }
        if (type === 'number' || type === 'integer') {
            const control = document.createElement('input');
            control.type = 'number';
            control.className = 'ce-input';
            control.value = Number.isFinite(Number(current)) ? String(current) : '';
            if (schema.min !== undefined) control.min = String(schema.min);
            if (schema.max !== undefined) control.max = String(schema.max);
            control.step = String(schema.step ?? (type === 'integer' ? 1 : 0.1));
            control.disabled = readOnly;
            control.addEventListener('change', () => {
                const next = type === 'integer' ? Number.parseInt(control.value, 10) : Number(control.value);
                if (Number.isFinite(next)) emit(next);
            });
            return enableNumberScrub(control, { integer: type === 'integer' });
        }
        if (type === 'vector2' || type === 'vector3') {
            const control = this._buildVectorControl(
                current, schema, type === 'vector3' ? 3 : 2, emit);
            return readOnly ? this._disableSchemaControl(control) : control;
        }
        if (type === 'objectRef') {
            const control = this._buildObjectRefControl(current, emit, schema);
            return readOnly ? this._disableSchemaControl(control) : control;
        }
        if (type === 'componentRef') {
            const control = this._buildComponentRefControl(current, emit, schema);
            return readOnly ? this._disableSchemaControl(control) : control;
        }
        if (type === 'color') {
            const control = this._buildColorControl(
                current,
                emit,
                null,
                { alpha: schema.alpha !== false }
            );
            return readOnly ? this._disableSchemaControl(control) : control;
        }
        if (type === 'curve') {
            const control = this._buildCurveControl(current, schema, emit);
            return readOnly ? this._disableSchemaControl(control) : control;
        }
        if (type === 'json' || type === 'object' || type === 'asset'
            || (type === 'any' && (Array.isArray(current) || isPlainRecord(current)))) {
            const control = this._buildJSONControl(current, emit, schema.placeholder, schema.rows);
            return readOnly ? this._disableSchemaControl(control) : control;
        }
        const control = schema.multiline || schema.editor === 'textarea'
            ? document.createElement('textarea')
            : document.createElement('input');
        if (control.tagName === 'INPUT') control.type = 'text';
        control.className = control.tagName === 'TEXTAREA' ? 'ce-textarea' : 'ce-input';
        control.value = current ?? '';
        control.placeholder = schema.placeholder || '';
        if (control.tagName === 'TEXTAREA') {
            control.rows = Math.max(2, Math.round(Number(schema.rows) || 4));
        }
        if (schema.maxLength) control.maxLength = schema.maxLength;
        control.disabled = readOnly;
        control.addEventListener('keydown', (event) => event.stopPropagation());
        control.addEventListener('change', () => emit(control.value));
        return control;
    }

    _buildModuleListControl(component, key, value) {
        const container = document.createElement('div');
        container.className = 'ce-structured-editor ce-module-list';
        const selected = Array.isArray(value) ? value : [];
        for (const entry of selected) {
            const row = document.createElement('div');
            row.className = 'ce-structured-head';
            const label = document.createElement('span');
            label.textContent = `${entry.moduleId} · ${entry.artifact?.hash ? 'shared peer-to-peer' : 'URL source'}`;
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'ce-btn';
            remove.textContent = 'Remove';
            remove.setAttribute('aria-label', `Remove required module ${entry.moduleId}`);
            remove.disabled = this.readOnly;
            remove.addEventListener('click', () => this._setProperty(component, key,
                selected.filter((item) => item.moduleId !== entry.moduleId)));
            row.append(label, remove);
            container.appendChild(row);
            const purposeLabel = document.createElement('label');
            purposeLabel.className = 'ce-field-label';
            const purposeText = document.createElement('span');
            purposeText.textContent = 'Purpose shown to visitors';
            const purpose = document.createElement('textarea');
            purpose.className = 'ce-textarea';
            purpose.rows = 3;
            purpose.value = entry.purpose || '';
            purpose.placeholder = 'Explain why this space needs the module and what it does.';
            purpose.setAttribute('aria-label', `Purpose for ${entry.moduleId}`);
            purpose.disabled = this.readOnly;
            purpose.addEventListener('keydown', (event) => event.stopPropagation());
            purpose.addEventListener('change', () => {
                if (this.readOnly || this._destroyed) return;
                this._setProperty(component, key, selected.map((item) => item.moduleId === entry.moduleId
                    ? { ...item, purpose: purpose.value } : item));
            });
            purposeLabel.append(purposeText, purpose);
            container.appendChild(purposeLabel);
        }
        const picker = document.createElement('select');
        picker.className = 'ce-select';
        picker.setAttribute('aria-label', 'Choose installed module to require');
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = 'Choose an installed module…';
        picker.appendChild(placeholder);
        for (const entry of this.grid.modules.getInstalled?.() || []) {
            if (!entry.id?.startsWith('ext.') || selected.some((item) => item.moduleId === entry.id)) continue;
            const option = document.createElement('option');
            option.value = entry.id;
            option.textContent = entry.id;
            picker.appendChild(option);
        }
        picker.disabled = this.readOnly || selected.length >= MAX_SPACE_MODULES;
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'ce-btn';
        add.textContent = 'Add module';
        add.disabled = picker.disabled;
        const status = document.createElement('div');
        status.setAttribute('role', 'status');
        add.addEventListener('click', async () => {
            if (this.readOnly || !picker.value || add.disabled) return;
            add.disabled = true;
            picker.disabled = true;
            status.textContent = 'Preparing shared module source…';
            const context = () => this.grid.modules.get('core.spaces')?.api?.getContext?.();
            const initialContext = JSON.stringify(context());
            const initialValue = JSON.stringify(value);
            const isCurrent = () => !this._destroyed && initialContext === JSON.stringify(context())
                && initialValue === JSON.stringify(this._api()?.getComponents?.(this.target)
                    ?.find((item) => item.id === component.id)?.properties?.[key]);
            try {
                const entries = await prepareSpaceModuleSources(this.grid, picker.value, { isCurrent });
                const next = [...selected, ...entries.filter((entry) => !selected.some((item) => item.moduleId === entry.moduleId))];
                if (next.length > MAX_SPACE_MODULES) throw new Error('A space module list supports up to 16 modules');
                if (isCurrent()) await this._setProperty(component, key, next);
            } catch (error) {
                status.textContent = error.message;
            } finally {
                if (!this._destroyed) { add.disabled = this.readOnly; picker.disabled = this.readOnly; }
            }
        });
        container.append(picker, add, status);
        return container;
    }

    _buildUserListControl(component, key, value) {
        const container = document.createElement('div');
        container.className = 'ce-structured-editor ce-user-list';
        const selected = normalizeAvatarExemptUsers(value);
        const users = this.grid.modules.get('core.users')?.api;
        const identities = new Map();
        const records = [users?.getCurrentUser?.(), ...(users?.getKnownPeers?.() || []),
            ...(this.grid.modules.get('core.network')?.api?.getPeers?.() || []),
            ...(this.grid.modules.get('core.presence')?.api?.getRemotePresences?.() || [])];
        for (const record of records) {
            const publicKey = normalizeAvatarExemptUsers([record?.publicKey])[0];
            if (publicKey) identities.set(publicKey, record.name || identities.get(publicKey) || publicKey.slice(0, 14));
        }
        const labelFor = (publicKey) => `${identities.get(publicKey) || 'Unknown user'} · ${publicKey.slice(0, 14)}…`;
        const update = (next) => this._setProperty(component, key, next);
        if (!selected.length) container.appendChild(this._message('info', 'No specific users exempted.'));
        for (const publicKey of selected) {
            const row = document.createElement('div');
            row.className = 'ce-structured-head';
            const label = document.createElement('span');
            label.textContent = labelFor(publicKey);
            label.title = publicKey;
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'ce-btn';
            remove.textContent = 'Remove';
            remove.setAttribute('aria-label', `Remove exemption for ${labelFor(publicKey)}`);
            remove.disabled = this.readOnly;
            remove.addEventListener('click', () => update(selected.filter((entry) => entry !== publicKey)));
            row.append(label, remove);
            container.appendChild(row);
        }
        const known = document.createElement('select');
        known.className = 'ce-select';
        known.setAttribute('aria-label', 'Choose user to exempt');
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = 'Choose a known or connected user…';
        known.appendChild(placeholder);
        for (const [publicKey] of identities) {
            if (selected.includes(publicKey)) continue;
            const option = document.createElement('option');
            option.value = publicKey;
            option.textContent = labelFor(publicKey);
            known.appendChild(option);
        }
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'ce-input';
        input.placeholder = 'Or paste a public key';
        input.maxLength = 132;
        input.setAttribute('aria-label', 'Exempt user public key');
        input.addEventListener('keydown', (event) => event.stopPropagation());
        known.addEventListener('change', () => { input.value = known.value; });
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'ce-btn';
        add.textContent = 'Add user exemption';
        known.disabled = input.disabled = add.disabled = this.readOnly || selected.length >= MAX_AVATAR_EXEMPT_USERS;
        add.addEventListener('click', () => {
            const publicKey = normalizeAvatarExemptUsers([input.value])[0];
            if (!publicKey) {
                this.grid.modules.get('core.ui')?.api?.showNotification?.('Choose a user or paste their complete public key.');
                return;
            }
            if (!selected.includes(publicKey)) update([...selected, publicKey]);
        });
        container.append(known, input, add);
        return container;
    }

    _buildWaypointsControl(component, key, value) {
        const container = document.createElement('div');
        container.className = 'ce-structured-editor ce-waypoints';
        const waypoints = Array.isArray(value) ? value : [];
        const update = (next) => this._setProperty(component, key, next);
        if (!waypoints.length) {
            container.appendChild(this._message(
                'info',
                'No waypoints yet. The animator uses the single target fields above.'
            ));
        }
        waypoints.forEach((waypoint, index) => {
            const card = document.createElement('section');
            card.className = 'ce-structured-card';
            const head = document.createElement('div');
            head.className = 'ce-structured-head';
            const title = document.createElement('strong');
            title.textContent = `Waypoint ${index + 1}`;
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'ce-btn danger';
            remove.textContent = 'Remove';
            remove.disabled = this.readOnly;
            remove.addEventListener('click', () => update(
                waypoints.filter((_, candidateIndex) => candidateIndex !== index)));
            head.append(title, remove);
            card.appendChild(head);
            const replace = (property, nextValue) => update(waypoints.map((candidate, candidateIndex) =>
                candidateIndex === index ? { ...candidate, [property]: nextValue } : candidate));
            const fields = [
                ['Position', 'position', { type: 'vector3', step: 0.1, min: -100000, max: 100000 }, { x: 0, y: 0, z: 0 }],
                ['Rotation degrees', 'rotation', { type: 'vector3', step: 1, min: -36000, max: 36000 }, { x: 0, y: 0, z: 0 }],
                ['Scale', 'scale', { type: 'vector3', step: 0.05, min: 0.001, max: 10000 }, { x: 1, y: 1, z: 1 }]
            ];
            for (const [labelText, property, schema, fallback] of fields) {
                const row = document.createElement('div');
                row.className = 'ce-field ce-nested-field';
                row.setAttribute('role', 'group');
                row.setAttribute('aria-label', labelText);
                const label = document.createElement('span');
                label.className = 'ce-field-label';
                label.textContent = labelText;
                const control = this._buildVectorControl(
                    waypoint?.[property] || fallback,
                    { ...schema, label: labelText },
                    3,
                    (nextValue) => replace(property, nextValue)
                );
                this._associateFieldLabel(label, control);
                row.append(label, control);
                card.appendChild(row);
            }
            const durationRow = document.createElement('div');
            durationRow.className = 'ce-field ce-nested-field';
            durationRow.setAttribute('role', 'group');
            durationRow.setAttribute('aria-label', 'Duration');
            const durationLabel = document.createElement('span');
            durationLabel.className = 'ce-field-label';
            durationLabel.textContent = 'Duration';
            const duration = this._buildSchemaValueControl(
                waypoint?.duration ?? component.properties?.duration ?? 1,
                { type: 'number', min: 0.01, max: 86400, step: 0.05 },
                (nextValue) => replace('duration', nextValue)
            );
            this._associateFieldLabel(durationLabel, duration);
            durationRow.append(durationLabel, duration);
            card.appendChild(durationRow);
            const easingRow = document.createElement('div');
            easingRow.className = 'ce-field ce-nested-field';
            easingRow.setAttribute('role', 'group');
            easingRow.setAttribute('aria-label', 'Easing');
            const easingLabel = document.createElement('span');
            easingLabel.className = 'ce-field-label';
            easingLabel.textContent = 'Easing';
            const easing = this._buildSchemaValueControl(
                waypoint?.easing ?? component.properties?.easing ?? 'ease-in-out',
                {
                    type: 'enum',
                    options: [
                        { value: 'linear', label: 'Linear' },
                        { value: 'ease-in', label: 'Ease in' },
                        { value: 'ease-out', label: 'Ease out' },
                        { value: 'ease-in-out', label: 'Ease in and out' }
                    ]
                },
                (nextValue) => replace('easing', nextValue)
            );
            this._associateFieldLabel(easingLabel, easing);
            easingRow.append(easingLabel, easing);
            card.appendChild(easingRow);
            container.appendChild(card);
        });
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'ce-btn';
        add.textContent = '+ Add Waypoint';
        add.disabled = this.readOnly || waypoints.length >= 64;
        add.addEventListener('click', () => update([...waypoints, {
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 },
            duration: component.properties?.duration ?? 1,
            easing: component.properties?.easing ?? 'ease-in-out'
        }]));
        container.appendChild(add);
        return container;
    }

    _buildStateMachineControl(component, components) {
        const container = document.createElement('div');
        container.className = 'ce-structured-editor ce-state-machine';
        const properties = component.properties || {};
        const states = Array.isArray(properties.states) ? properties.states : [];
        const variables = properties.variables && typeof properties.variables === 'object'
            && !Array.isArray(properties.variables) ? properties.variables : {};
        const transitions = Array.isArray(properties.transitions) ? properties.transitions : [];
        const stateNames = states.map((state) => String(state?.name || '').trim()).filter(Boolean);
        const commit = (updates) => this._setProperties(component, updates);
        const sectionTitle = (text) => {
            const title = document.createElement('h4');
            title.className = 'ce-structured-title';
            title.textContent = text;
            return title;
        };
        const fieldRow = (labelText, control) => {
            const row = document.createElement('div');
            row.className = 'ce-field ce-nested-field';
            row.setAttribute('role', 'group');
            row.setAttribute('aria-label', labelText);
            const label = document.createElement('span');
            label.className = 'ce-field-label';
            label.textContent = labelText;
            this._associateFieldLabel(label, control);
            row.append(label, control);
            return row;
        };

        const initial = document.createElement('select');
        initial.className = 'ce-select';
        for (const name of stateNames) initial.appendChild(new Option(name, name));
        initial.value = properties.initialState || stateNames[0] || '';
        initial.disabled = this.readOnly || !stateNames.length;
        initial.addEventListener('change', () => commit({ initialState: initial.value }));
        container.appendChild(fieldRow('Initial state', initial));

        container.appendChild(sectionTitle('States'));
        states.forEach((state, index) => {
            const card = document.createElement('section');
            card.className = 'ce-structured-card';
            const head = document.createElement('div');
            head.className = 'ce-structured-head';
            const name = document.createElement('input');
            name.type = 'text';
            name.className = 'ce-input';
            name.value = state?.name || '';
            name.placeholder = `state-${index + 1}`;
            name.disabled = this.readOnly;
            name.addEventListener('keydown', (event) => event.stopPropagation());
            name.addEventListener('change', () => {
                const previous = String(state?.name || '').trim();
                const nextName = name.value.trim();
                if (!nextName) return;
                const nextStates = states.map((candidate, candidateIndex) => candidateIndex === index
                    ? { ...candidate, name: nextName }
                    : candidate);
                const nextTransitions = transitions.map((transition) => ({
                    ...transition,
                    from: Array.isArray(transition.from)
                        ? transition.from.map((from) => from === previous ? nextName : from)
                        : transition.from === previous ? nextName : transition.from,
                    to: transition.to === previous ? nextName : transition.to
                }));
                commit({
                    states: nextStates,
                    transitions: nextTransitions,
                    initialState: properties.initialState === previous ? nextName : properties.initialState
                });
            });
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'ce-btn danger';
            remove.textContent = 'Remove';
            remove.disabled = this.readOnly || states.length <= 1;
            remove.addEventListener('click', () => {
                const removedName = String(state?.name || '').trim();
                const nextStates = states.filter((_, candidateIndex) => candidateIndex !== index);
                const nextNames = new Set(nextStates.map((candidate) => String(candidate?.name || '').trim()));
                commit({
                    states: nextStates,
                    transitions: transitions.filter((transition) =>
                        transition.to !== removedName
                        && (Array.isArray(transition.from)
                            ? transition.from.every((from) => from === '*' || nextNames.has(from))
                            : transition.from === '*' || nextNames.has(transition.from))),
                    initialState: properties.initialState === removedName
                        ? String(nextStates[0]?.name || '')
                        : properties.initialState
                });
            });
            head.append(name, remove);
            card.appendChild(head);
            const onEnter = this._buildActionsControl(
                component,
                'states',
                state?.onEnter || [],
                components,
                (nextActions) => commit({
                    states: states.map((candidate, candidateIndex) => candidateIndex === index
                        ? { ...candidate, onEnter: nextActions }
                        : candidate)
                })
            );
            const onExit = this._buildActionsControl(
                component,
                'states',
                state?.onExit || [],
                components,
                (nextActions) => commit({
                    states: states.map((candidate, candidateIndex) => candidateIndex === index
                        ? { ...candidate, onExit: nextActions }
                        : candidate)
                })
            );
            card.append(fieldRow('On enter', onEnter), fieldRow('On exit', onExit));
            container.appendChild(card);
        });
        const addState = document.createElement('button');
        addState.type = 'button';
        addState.className = 'ce-btn';
        addState.textContent = '+ Add State';
        addState.disabled = this.readOnly;
        addState.addEventListener('click', () => {
            let sequence = states.length + 1;
            let name = `state-${sequence}`;
            while (stateNames.includes(name)) name = `state-${++sequence}`;
            commit({ states: [...states, { name, onEnter: [], onExit: [] }] });
        });
        container.appendChild(addState);

        container.appendChild(sectionTitle('Variables'));
        for (const [name, value] of Object.entries(variables)) {
            const row = document.createElement('div');
            row.className = 'ce-structured-row';
            const nameInput = document.createElement('input');
            nameInput.className = 'ce-input';
            nameInput.value = name;
            nameInput.disabled = this.readOnly;
            const valueInput = document.createElement('input');
            valueInput.className = 'ce-input';
            valueInput.value = JSON.stringify(value);
            valueInput.disabled = this.readOnly;
            for (const input of [nameInput, valueInput]) {
                input.addEventListener('keydown', (event) => event.stopPropagation());
            }
            nameInput.addEventListener('change', () => {
                const nextName = nameInput.value.trim();
                if (!nextName || nextName === name) return;
                const nextVariables = { ...variables };
                delete nextVariables[name];
                nextVariables[nextName] = value;
                const nextTransitions = transitions.map((transition) => ({
                    ...transition,
                    conditions: (transition.conditions || []).map((condition) =>
                        condition.variable === name ? { ...condition, variable: nextName } : condition)
                }));
                commit({ variables: nextVariables, transitions: nextTransitions });
            });
            valueInput.addEventListener('change', () => {
                try {
                    const nextValue = JSON.parse(valueInput.value);
                    valueInput.setCustomValidity?.('');
                    commit({ variables: { ...variables, [name]: nextValue } });
                } catch {
                    valueInput.setCustomValidity?.('Enter a JSON value.');
                    valueInput.reportValidity?.();
                }
            });
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'ce-btn danger';
            remove.textContent = 'Remove';
            remove.disabled = this.readOnly;
            remove.addEventListener('click', () => {
                const nextVariables = { ...variables };
                delete nextVariables[name];
                commit({ variables: nextVariables });
            });
            row.append(nameInput, valueInput, remove);
            container.appendChild(row);
        }
        const addVariable = document.createElement('button');
        addVariable.type = 'button';
        addVariable.className = 'ce-btn';
        addVariable.textContent = '+ Add Variable';
        addVariable.disabled = this.readOnly;
        addVariable.addEventListener('click', () => {
            let sequence = Object.keys(variables).length + 1;
            let name = `variable-${sequence}`;
            while (Object.hasOwn(variables, name)) name = `variable-${++sequence}`;
            commit({ variables: { ...variables, [name]: false } });
        });
        container.appendChild(addVariable);

        container.appendChild(sectionTitle('Transitions'));
        transitions.forEach((transition, index) => {
            const card = document.createElement('section');
            card.className = 'ce-structured-card';
            const head = document.createElement('div');
            head.className = 'ce-structured-head';
            const title = document.createElement('strong');
            title.textContent = `Transition ${index + 1}`;
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'ce-btn danger';
            remove.textContent = 'Remove';
            remove.disabled = this.readOnly;
            remove.addEventListener('click', () => commit({
                transitions: transitions.filter((_, candidateIndex) => candidateIndex !== index)
            }));
            head.append(title, remove);
            card.appendChild(head);
            const replace = (patch) => commit({
                transitions: transitions.map((candidate, candidateIndex) => candidateIndex === index
                    ? { ...candidate, ...patch }
                    : candidate)
            });
            const eventInput = document.createElement('input');
            eventInput.className = 'ce-input';
            eventInput.value = transition?.event || '';
            eventInput.placeholder = 'open';
            eventInput.disabled = this.readOnly;
            eventInput.addEventListener('keydown', (event) => event.stopPropagation());
            eventInput.addEventListener('change', () => replace({ event: eventInput.value.trim() }));
            const from = document.createElement('select');
            from.className = 'ce-select';
            from.appendChild(new Option('Any state', '*'));
            for (const name of stateNames) from.appendChild(new Option(name, name));
            from.value = Array.isArray(transition?.from) ? transition.from[0] || '*' : transition?.from || '*';
            from.disabled = this.readOnly;
            from.addEventListener('change', () => replace({ from: from.value }));
            const to = document.createElement('select');
            to.className = 'ce-select';
            for (const name of stateNames) to.appendChild(new Option(name, name));
            to.value = transition?.to || stateNames[0] || '';
            to.disabled = this.readOnly;
            to.addEventListener('change', () => replace({ to: to.value }));
            card.append(fieldRow('Event', eventInput), fieldRow('From', from), fieldRow('To', to));

            const conditions = Array.isArray(transition?.conditions) ? transition.conditions : [];
            conditions.forEach((condition, conditionIndex) => {
                const row = document.createElement('div');
                row.className = 'ce-structured-row ce-condition-row';
                const variable = document.createElement('select');
                variable.className = 'ce-select';
                for (const name of Object.keys(variables)) variable.appendChild(new Option(name, name));
                variable.value = condition?.variable || '';
                variable.disabled = this.readOnly;
                const operator = document.createElement('select');
                operator.className = 'ce-select';
                for (const [operatorValue, label] of [
                    ['equals', 'Equals'], ['not-equals', 'Does not equal'],
                    ['greater-than', 'Greater than'], ['greater-or-equal', 'At least'],
                    ['less-than', 'Less than'], ['less-or-equal', 'At most'],
                    ['truthy', 'Is truthy'], ['falsy', 'Is falsy']
                ]) operator.appendChild(new Option(label, operatorValue));
                operator.value = condition?.operator || 'equals';
                operator.disabled = this.readOnly;
                const conditionValue = document.createElement('input');
                conditionValue.className = 'ce-input';
                conditionValue.value = JSON.stringify(condition?.value ?? null);
                conditionValue.disabled = this.readOnly || ['truthy', 'falsy'].includes(operator.value);
                const updateCondition = (patch) => replace({
                    conditions: conditions.map((candidate, candidateIndex) => candidateIndex === conditionIndex
                        ? { ...candidate, ...patch }
                        : candidate)
                });
                variable.addEventListener('change', () => updateCondition({ variable: variable.value }));
                operator.addEventListener('change', () => updateCondition({ operator: operator.value }));
                conditionValue.addEventListener('change', () => {
                    try {
                        updateCondition({ value: JSON.parse(conditionValue.value) });
                    } catch {
                        conditionValue.setCustomValidity?.('Enter a JSON value.');
                        conditionValue.reportValidity?.();
                    }
                });
                const removeCondition = document.createElement('button');
                removeCondition.type = 'button';
                removeCondition.className = 'ce-btn danger';
                removeCondition.textContent = 'Remove';
                removeCondition.disabled = this.readOnly;
                removeCondition.addEventListener('click', () => replace({
                    conditions: conditions.filter((_, candidateIndex) => candidateIndex !== conditionIndex)
                }));
                row.append(variable, operator, conditionValue, removeCondition);
                card.appendChild(row);
            });
            const addCondition = document.createElement('button');
            addCondition.type = 'button';
            addCondition.className = 'ce-btn';
            addCondition.textContent = '+ Add Condition';
            addCondition.disabled = this.readOnly || !Object.keys(variables).length;
            addCondition.addEventListener('click', () => replace({
                conditions: [...conditions, {
                    variable: Object.keys(variables)[0] || '',
                    operator: 'equals',
                    value: true
                }]
            }));
            card.appendChild(addCondition);
            card.appendChild(fieldRow('Actions', this._buildActionsControl(
                component,
                'transitions',
                transition?.actions || [],
                components,
                (nextActions) => replace({ actions: nextActions })
            )));
            container.appendChild(card);
        });
        const addTransition = document.createElement('button');
        addTransition.type = 'button';
        addTransition.className = 'ce-btn';
        addTransition.textContent = '+ Add Transition';
        addTransition.disabled = this.readOnly || !stateNames.length;
        addTransition.addEventListener('click', () => commit({
            transitions: [...transitions, {
                event: `event-${transitions.length + 1}`,
                from: '*',
                to: stateNames[0],
                conditions: [],
                actions: []
            }]
        }));
        container.appendChild(addTransition);
        return container;
    }

    _buildColorControl(value, onChange, onInput = null, { alpha = true } = {}) {
        const color = splitSerializedColor(value, '#000000');
        const container = document.createElement('span');
        container.className = `ce-color-control${alpha ? '' : ' no-alpha'}`;
        const picker = document.createElement('input');
        picker.type = 'color';
        picker.className = 'ce-color';
        picker.value = color.rgb;
        picker.disabled = this.readOnly;
        picker.setAttribute('aria-label', 'Color');
        const alphaLabel = document.createElement('span');
        alphaLabel.className = 'ce-alpha-label';
        alphaLabel.textContent = 'α';
        alphaLabel.title = 'Alpha';
        const alphaRange = document.createElement('input');
        alphaRange.type = 'range';
        alphaRange.className = 'ce-alpha-range';
        alphaRange.min = '0';
        alphaRange.max = '100';
        alphaRange.step = '1';
        alphaRange.value = String(Math.round(color.alpha * 100));
        alphaRange.disabled = this.readOnly;
        alphaRange.setAttribute('aria-label', 'Color alpha percent');
        const alphaNumber = document.createElement('input');
        alphaNumber.type = 'number';
        alphaNumber.className = 'ce-alpha-number';
        alphaNumber.min = '0';
        alphaNumber.max = '100';
        alphaNumber.step = '1';
        alphaNumber.value = alphaRange.value;
        alphaNumber.disabled = this.readOnly;
        alphaNumber.setAttribute('aria-label', 'Color alpha percent');
        alphaNumber.title = 'Alpha %';
        const colorValue = () => {
            if (!alpha) return picker.value;
            const percent = Math.min(100, Math.max(0, Number(alphaNumber.value) || 0));
            return serializeColor(picker.value, percent / 100);
        };
        picker.addEventListener('input', () => onInput?.(colorValue()));
        picker.addEventListener('change', () => onChange(colorValue()));
        alphaRange.addEventListener('input', () => {
            alphaNumber.value = alphaRange.value;
            onInput?.(colorValue());
        });
        alphaRange.addEventListener('change', () => {
            alphaNumber.value = alphaRange.value;
            onChange(colorValue());
        });
        alphaNumber.addEventListener('input', () => {
            const numeric = Math.min(100, Math.max(0, Number(alphaNumber.value) || 0));
            alphaRange.value = String(numeric);
            onInput?.(colorValue());
        });
        alphaNumber.addEventListener('change', () => {
            const numeric = Math.min(100, Math.max(0, Number(alphaNumber.value) || 0));
            alphaNumber.value = String(numeric);
            alphaRange.value = String(numeric);
            onChange(colorValue());
        });
        if (alpha) container.append(picker, alphaLabel, alphaRange, alphaNumber);
        else container.appendChild(picker);
        return container;
    }

    _buildRangeNumberControl(value, schema, onChange, onInput = null) {
        const container = document.createElement('span');
        container.className = 'ce-range-number';
        const authoredMin = Number(schema.min ?? 0);
        const authoredMax = Number(schema.max ?? 100);
        const sliderMin = Number(schema.sliderMin ?? authoredMin);
        const sliderMax = Number(schema.sliderMax ?? authoredMax);
        const range = document.createElement('input');
        range.type = 'range';
        range.min = String(Math.max(authoredMin, Math.min(authoredMax, sliderMin)));
        range.max = String(Math.max(Number(range.min), Math.min(authoredMax, sliderMax)));
        range.step = String(schema.step ?? (schema.type === 'integer' ? 1 : 0.1));
        const initial = Number.isFinite(Number(value))
            ? Math.min(authoredMax, Math.max(authoredMin, Number(value)))
            : authoredMin;
        range.value = String(Math.min(Number(range.max), Math.max(Number(range.min), initial)));
        range.disabled = this.readOnly;
        range.setAttribute('aria-label', `${schema.label || 'Value'} slider`);
        const number = document.createElement('input');
        number.type = 'number';
        number.className = 'ce-input';
        number.min = String(authoredMin);
        number.max = String(authoredMax);
        number.step = range.step;
        number.value = String(initial);
        number.disabled = this.readOnly;
        number.setAttribute('aria-label', `${schema.label || 'Value'} number`);
        const normalize = (raw) => {
            const numeric = Number(raw);
            if (!Number.isFinite(numeric)) return null;
            const bounded = Math.min(authoredMax, Math.max(authoredMin, numeric));
            return schema.type === 'integer' ? Math.round(bounded) : bounded;
        };
        const emit = (raw) => {
            const next = normalize(raw);
            if (next === null) return;
            range.value = String(Math.min(Number(range.max), Math.max(Number(range.min), next)));
            number.value = String(next);
            previewed = false;
            onChange(next);
        };
        let previewed = false;
        range.addEventListener('input', () => {
            number.value = range.value;
            const next = normalize(range.value);
            if (next !== null) onInput?.(next);
        });
        range.addEventListener('change', () => emit(range.value));
        number.addEventListener('input', () => {
            const next = normalize(number.value);
            if (next !== null) {
                range.value = String(Math.min(Number(range.max), Math.max(Number(range.min), next)));
                if (onInput && number.value !== '' && next === Number(number.value)) {
                    previewed = true;
                    onInput(next);
                }
            }
        });
        number.addEventListener('change', () => emit(number.value));
        // Typing back to the starting value fires no change event.
        number.addEventListener('blur', () => { if (previewed) emit(number.value); });
        enableNumberScrub(number, { integer: schema.type === 'integer' });
        container.append(range, number);
        return container;
    }

    _buildDirectionControl(component, schema) {
        const keys = Array.isArray(schema.keys) && schema.keys.length === 3
            ? schema.keys
            : ['directionX', 'directionY', 'directionZ'];
        const defaults = schema.defaultDirection || { x: 0, y: 0, z: 1 };
        const fallbackDirection = [defaults.x, defaults.y, defaults.z].map((value, index) => {
            const numeric = Number(value);
            return Number.isFinite(numeric) ? numeric : (index === 2 ? 1 : 0);
        });
        if (Math.hypot(...fallbackDirection) < 1e-8) fallbackDirection.splice(0, 3, 0, 0, 1);
        const read = () => {
            const values = keys.map((key, index) => {
                const fallback = fallbackDirection[index];
                const numeric = Number(component.properties?.[key]);
                return Number.isFinite(numeric) ? numeric : fallback;
            });
            if (Math.hypot(...values) < 1e-8) return [...fallbackDirection];
            return values;
        };
        const container = document.createElement('div');
        container.className = 'ce-direction-control';
        const preview = document.createElement('div');
        preview.className = 'ce-direction-preview';
        const axisX = document.createElement('span');
        axisX.className = 'ce-direction-axis x';
        axisX.setAttribute('data-axis', 'X');
        const axisY = document.createElement('span');
        axisY.className = 'ce-direction-axis y';
        axisY.setAttribute('data-axis', 'Y');
        const axisZ = document.createElement('span');
        axisZ.className = 'ce-direction-axis z';
        axisZ.setAttribute('data-axis', 'Z');
        const origin = document.createElement('span');
        origin.className = 'ce-direction-origin';
        const arrow = document.createElement('span');
        arrow.className = 'ce-direction-arrow';
        const readout = document.createElement('span');
        readout.className = 'ce-direction-readout';
        preview.append(axisX, axisY, axisZ, origin, arrow, readout);

        const sliderGrid = document.createElement('div');
        sliderGrid.className = 'ce-direction-sliders';
        const makeSlider = (labelText, min, max) => {
            const label = document.createElement('span');
            label.textContent = labelText;
            const slider = document.createElement('input');
            slider.type = 'range';
            slider.min = String(min);
            slider.max = String(max);
            slider.step = '1';
            slider.disabled = this.readOnly;
            slider.setAttribute('aria-label', `${labelText} degrees`);
            const valueLabel = document.createElement('span');
            sliderGrid.append(label, slider, valueLabel);
            return { slider, valueLabel };
        };
        const yawControl = makeSlider('Yaw', -180, 180);
        const pitchControl = makeSlider('Pitch', -90, 90);

        const vectorGrid = document.createElement('div');
        vectorGrid.className = 'ce-direction-vector';
        const vectorInputs = ['X', 'Y', 'Z'].map((axis) => {
            const label = document.createElement('span');
            label.className = 'ce-direction-axis-input';
            const text = document.createElement('span');
            text.textContent = axis;
            const input = document.createElement('input');
            input.type = 'number';
            input.min = '-1';
            input.max = '1';
            input.step = '0.01';
            input.disabled = this.readOnly;
            input.setAttribute('aria-label', `Direction ${axis}`);
            label.append(text, input);
            vectorGrid.appendChild(label);
            return input;
        });

        const draw = (direction, { updateSliders = true } = {}) => {
            const [x, y, z] = direction;
            const angles = yawPitchFromDirection(x, y, z);
            if (updateSliders) {
                yawControl.slider.value = String(Math.round(angles.yaw));
                pitchControl.slider.value = String(Math.round(angles.pitch));
            }
            yawControl.valueLabel.textContent = `${Math.round(Number(yawControl.slider.value))}°`;
            pitchControl.valueLabel.textContent = `${Math.round(Number(pitchControl.slider.value))}°`;
            vectorInputs.forEach((input, index) => {
                input.value = Number(direction[index]).toFixed(3).replace(/\.000$/, '');
            });
            // Project the normalized vector onto the same isometric X/Y/Z
            // basis drawn behind it. Unlike a flat yaw arrow, this makes up,
            // down, toward, and away directions visibly distinct.
            const length = Math.hypot(x, y, z) || 1;
            const nx = x / length;
            const ny = y / length;
            const nz = z / length;
            const projectedX = nx * 0.82 - nz * 0.62;
            const projectedY = nx * 0.32 - ny * 0.95 + nz * 0.30;
            const projectionLength = Math.hypot(projectedX, projectedY);
            const angle = Math.atan2(projectedY, projectedX) * 180 / Math.PI;
            const arrowLength = 0.38 + Math.min(1, projectionLength) * 0.82;
            const depth = Math.min(1, Math.max(
                -1,
                nx * 0.38 + ny * 0.18 + nz * 0.38
            ));
            arrow.style.transform = `translateY(-50%) rotate(${angle}deg) scaleX(${arrowLength})`;
            arrow.style.opacity = String(0.62 + (depth + 1) * 0.16);
            readout.textContent = `${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)}`;
        };
        const commit = (direction) => {
            const updates = Object.fromEntries(keys.map((key, index) => [key, direction[index]]));
            this._setProperties(component, updates);
        };
        const fromSliders = ({ commitChange = false } = {}) => {
            const next = directionFromYawPitch(yawControl.slider.value, pitchControl.slider.value);
            const direction = [next.x, next.y, next.z];
            draw(direction, { updateSliders: false });
            if (commitChange) commit(direction);
        };
        for (const control of [yawControl.slider, pitchControl.slider]) {
            control.addEventListener('input', () => fromSliders());
            control.addEventListener('change', () => fromSliders({ commitChange: true }));
        }
        vectorInputs.forEach((input) => input.addEventListener('change', () => {
            const direction = vectorInputs.map((candidate) => Number(candidate.value));
            if (!direction.every(Number.isFinite) || Math.hypot(...direction) < 1e-8) return;
            const length = Math.hypot(...direction);
            const normalized = direction.map((coordinate) => coordinate / length);
            draw(normalized);
            commit(normalized);
        }));
        draw(read());
        container.append(preview, sliderGrid, vectorGrid);
        return container;
    }

    _buildVectorControl(value, schema, axisCount, onChange, onInput = null) {
        const axes = axisCount === 3 ? ['x', 'y', 'z'] : ['x', 'y'];
        const normalized = axisCount === 3
            ? normalizeVector3(value, normalizeVector3(schema.default))
            : normalizeVector2(value, normalizeVector2(schema.default));
        const container = document.createElement('span');
        container.className = `ce-vector-control axes-${axisCount}`;
        const inputs = [];
        const bound = (axis, raw) => {
            let numeric = Number(raw === '' ? NaN : raw);
            if (!Number.isFinite(numeric)) numeric = normalized[axis];
            if (Number.isFinite(Number(schema.min))) numeric = Math.max(Number(schema.min), numeric);
            if (Number.isFinite(Number(schema.max))) numeric = Math.min(Number(schema.max), numeric);
            return numeric;
        };
        const commit = () => {
            const next = {};
            for (const entry of inputs) {
                next[entry.axis] = bound(entry.axis, entry.input.value);
                entry.input.value = String(next[entry.axis]);
            }
            pending = false;
            onChange(next);
        };
        let pending = false;
        const preview = () => {
            if (!onInput) return;
            const next = {};
            for (const entry of inputs) {
                next[entry.axis] = Number(entry.input.value === '' ? NaN : entry.input.value);
                // Half-typed or out-of-range values wait for the commit.
                if (bound(entry.axis, entry.input.value) !== next[entry.axis]) return;
            }
            pending = true;
            onInput(next);
        };
        for (const axis of axes) {
            const wrapper = document.createElement('span');
            wrapper.className = 'ce-vector-axis';
            const text = document.createElement('span');
            text.textContent = axis.toUpperCase();
            const input = document.createElement('input');
            input.type = 'number';
            if (schema.min !== undefined) input.min = String(schema.min);
            if (schema.max !== undefined) input.max = String(schema.max);
            if (schema.step !== undefined) input.step = String(schema.step);
            input.value = String(normalized[axis]);
            input.disabled = this.readOnly;
            input.setAttribute('aria-label', `${schema.label || 'Vector'} ${axis.toUpperCase()}`);
            input.addEventListener('keydown', (event) => event.stopPropagation());
            input.addEventListener('input', preview);
            input.addEventListener('change', commit);
            input.addEventListener('blur', () => { if (pending) commit(); });
            enableNumberScrub(input);
            wrapper.append(text, input);
            container.appendChild(wrapper);
            inputs.push({ axis, input });
        }
        return container;
    }

    _buildCurveControl(value, schema, onChange, { selectionKey = null, onInput = null } = {}) {
        let keys = sanitizeCurve(value);
        let selected = Math.min(
            selectionKey ? this._curveSelections.get(selectionKey) ?? -1 : -1,
            keys.length - 1
        );
        // The registry leaves undeclared bounds unbounded, so the display
        // range must cover the actual key values or valid out-of-range keys
        // would render pinned to an edge and be rewritten into 0..1 by drags.
        const keyValues = keys.map((key) => key.v);
        const schemaMin = Number(schema.minValue);
        const schemaMax = Number(schema.maxValue);
        const minValue = Number.isFinite(schemaMin)
            ? schemaMin
            : Math.min(0, ...keyValues);
        const rawMaxValue = Number.isFinite(schemaMax)
            ? schemaMax
            : Math.max(1, ...keyValues);
        const maxValue = rawMaxValue > minValue ? rawMaxValue : minValue + 1;
        const container = document.createElement('div');
        container.className = 'ce-curve-control';
        const canvas = document.createElement('canvas');
        canvas.className = `ce-curve-canvas${this.readOnly ? ' readonly' : ''}`;
        canvas.width = 280;
        canvas.height = 96;
        canvas.setAttribute('role', 'img');
        canvas.setAttribute('aria-label', `${schema.label || 'Curve'} editor`);
        // Right-click deletes a key here. A finger resting on a key is about to
        // drag it, so touch removes keys with the Remove button instead.
        canvas.setAttribute('data-grid-long-press', 'off');
        const hint = document.createElement('span');
        hint.className = 'ce-curve-hint';
        const defaultHint = this.readOnly
            ? `Values range from ${minValue} to ${maxValue}.`
            : 'Drag keys to edit. Double-click adds a key; right-click removes one.';
        hint.textContent = defaultHint;
        const keyRow = document.createElement('div');
        keyRow.className = 'ce-curve-keyrow';
        container.append(canvas, keyRow, hint);

        const formatNumber = (numeric) => String(Number(Number(numeric).toFixed(3)));
        const rememberSelection = (index) => {
            selected = index;
            if (selectionKey) this._curveSelections.set(selectionKey, index);
        };
        const clampValue = (numeric) => Math.min(maxValue, Math.max(minValue, numeric));
        const commitKeys = (nextKeys, focusKey = null) => {
            const sorted = sanitizeCurve(nextKeys);
            const focusIndex = focusKey
                ? sorted.findIndex((candidate) =>
                    candidate.t === focusKey.t && candidate.v === focusKey.v)
                : -1;
            rememberSelection(focusIndex >= 0
                ? focusIndex
                : Math.min(selected, sorted.length - 1));
            onChange(sorted);
        };
        const buildKeyRow = () => {
            keyRow.replaceChildren();
            if (this.readOnly) return;
            const key = keys[selected] || null;
            const label = document.createElement('span');
            label.className = 'ce-curve-key-label';
            label.textContent = key
                ? `Key ${selected + 1}/${keys.length}`
                : 'No key selected';
            keyRow.appendChild(label);
            if (key) {
                const timeInput = document.createElement('input');
                timeInput.type = 'number';
                timeInput.className = 'ce-input ce-curve-number';
                timeInput.min = '0';
                timeInput.max = '1';
                timeInput.step = '0.01';
                timeInput.title = 'Key time (0..1)';
                timeInput.setAttribute('aria-label', 'Selected key time');
                timeInput.value = formatNumber(key.t);
                timeInput.addEventListener('keydown', (event) => event.stopPropagation());
                timeInput.addEventListener('change', () => {
                    const numeric = Number(timeInput.value);
                    if (!Number.isFinite(numeric)) return;
                    const nextKey = {
                        ...key,
                        t: Math.min(1, Math.max(0, numeric))
                    };
                    commitKeys(keys.map((candidate, index) =>
                        index === selected ? nextKey : candidate), nextKey);
                });
                const valueInput = document.createElement('input');
                valueInput.type = 'number';
                valueInput.className = 'ce-input ce-curve-number';
                valueInput.step = 'any';
                if (Number.isFinite(schemaMin)) valueInput.min = String(schemaMin);
                if (Number.isFinite(schemaMax)) valueInput.max = String(schemaMax);
                valueInput.title = `Key value (${formatBound(minValue)}..${formatBound(maxValue)})`;
                valueInput.setAttribute('aria-label', 'Selected key value');
                valueInput.value = formatNumber(key.v);
                valueInput.addEventListener('keydown', (event) => event.stopPropagation());
                valueInput.addEventListener('change', () => {
                    const numeric = Number(valueInput.value);
                    if (!Number.isFinite(numeric)) return;
                    const nextKey = { ...key, v: clampValue(numeric) };
                    commitKeys(keys.map((candidate, index) =>
                        index === selected ? nextKey : candidate), nextKey);
                });
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'ce-btn danger';
                remove.textContent = 'Remove';
                remove.disabled = keys.length <= 1;
                remove.setAttribute('aria-label', `Remove curve key ${selected + 1}`);
                remove.addEventListener('click', () => {
                    // Filter by the captured index first: rememberSelection
                    // mutates `selected`, and filtering afterwards would
                    // delete the newly selected neighbor instead.
                    const removeIndex = selected;
                    const nextKeys = sanitizeCurve(
                        keys.filter((_, index) => index !== removeIndex));
                    rememberSelection(Math.max(0, removeIndex - 1));
                    onChange(nextKeys);
                });
                keyRow.append(timeInput, valueInput, remove);
            }
            const presets = document.createElement('select');
            presets.className = 'ce-select ce-curve-presets';
            presets.setAttribute('aria-label', 'Curve presets');
            const reference = keys.length ? Math.max(...keys.map((entry) => entry.v)) : 1;
            const high = clampValue(reference > 0 ? reference : 1);
            const low = clampValue(0);
            const presetShapes = [
                ['constant', 'Constant', [{ t: 0, v: high }]],
                ['fade-in', 'Fade in', [{ t: 0, v: low }, { t: 1, v: high }]],
                ['fade-out', 'Fade out', [{ t: 0, v: high }, { t: 1, v: low }]],
                ['pulse', 'Pulse', [{ t: 0, v: low }, { t: 0.5, v: high }, { t: 1, v: low }]]
            ];
            presets.appendChild(new Option('Presets…', ''));
            for (const [id, presetLabel] of presetShapes) {
                presets.appendChild(new Option(presetLabel, id));
            }
            presets.addEventListener('change', () => {
                const preset = presetShapes.find(([id]) => id === presets.value);
                presets.value = '';
                if (!preset) return;
                rememberSelection(0);
                onChange(sanitizeCurve(preset[2]));
            });
            keyRow.appendChild(presets);
        };

        const pad = { left: 26, right: 8, top: 8, bottom: 14 };
        const plotWidth = () => Math.max(1, canvas.width - pad.left - pad.right);
        const plotHeight = () => Math.max(1, canvas.height - pad.top - pad.bottom);
        const toX = (t) => pad.left + t * plotWidth();
        const toY = (v) => {
            const bounded = Math.min(maxValue, Math.max(minValue, v));
            return pad.top + (1 - (bounded - minValue) / (maxValue - minValue)) * plotHeight();
        };
        const fromPoint = (event) => {
            const rect = canvas.getBoundingClientRect();
            const x = (event.clientX - rect.left) * (canvas.width / Math.max(1, rect.width));
            const y = (event.clientY - rect.top) * (canvas.height / Math.max(1, rect.height));
            return {
                x,
                y,
                t: Math.min(1, Math.max(0, (x - pad.left) / plotWidth())),
                v: minValue + Math.min(1, Math.max(0, 1 - (y - pad.top) / plotHeight())) * (maxValue - minValue)
            };
        };
        const keyAt = (x, y) => {
            let best = -1;
            let bestDistance = 100;
            keys.forEach((candidate, index) => {
                const distance = (toX(candidate.t) - x) ** 2 + (toY(candidate.v) - y) ** 2;
                if (distance < bestDistance) {
                    best = index;
                    bestDistance = distance;
                }
            });
            return best;
        };
        const formatBound = (boundValue) => Math.abs(boundValue) >= 100
            ? String(Math.round(boundValue))
            : String(Number(boundValue.toFixed(2)));
        const draw = () => {
            const context = canvas.getContext?.('2d');
            if (!context) return;
            context.clearRect(0, 0, canvas.width, canvas.height);
            context.strokeStyle = 'rgba(148,163,184,.22)';
            context.lineWidth = 1;
            context.strokeRect(pad.left + 0.5, pad.top + 0.5, plotWidth() - 1, plotHeight() - 1);
            context.beginPath();
            context.moveTo(pad.left, pad.top + plotHeight() / 2);
            context.lineTo(pad.left + plotWidth(), pad.top + plotHeight() / 2);
            context.stroke();
            context.fillStyle = '#64748b';
            context.font = '9px ui-monospace,SFMono-Regular,Menlo,monospace';
            context.textAlign = 'right';
            context.fillText(formatBound(maxValue), pad.left - 4, pad.top + 8);
            context.fillText(formatBound(minValue), pad.left - 4, pad.top + plotHeight());
            context.textAlign = 'left';
            context.fillText('0', pad.left, canvas.height - 3);
            context.textAlign = 'right';
            context.fillText('1', pad.left + plotWidth(), canvas.height - 3);
            if (keys.length) {
                context.strokeStyle = '#818cf8';
                context.lineWidth = 1.6;
                context.beginPath();
                // Sanitize once per redraw, not once per sample column: draw()
                // runs on every pointermove during a key drag.
                const sortedKeys = sanitizeCurve(keys);
                const samples = Math.max(24, Math.round(plotWidth() / 3));
                for (let index = 0; index <= samples; index++) {
                    const t = index / samples;
                    const x = toX(t);
                    const y = toY(evaluateSanitizedCurve(sortedKeys, t));
                    if (index === 0) context.moveTo(x, y);
                    else context.lineTo(x, y);
                }
                context.stroke();
            }
            keys.forEach((candidate, index) => {
                const isSelected = index === selected;
                context.beginPath();
                context.arc(toX(candidate.t), toY(candidate.v), isSelected ? 5 : 4, 0, Math.PI * 2);
                context.fillStyle = isSelected ? '#f8fafc' : '#facc15';
                context.fill();
                context.strokeStyle = isSelected ? '#818cf8' : '#0f172a';
                context.lineWidth = isSelected ? 2 : 1;
                context.stroke();
            });
        };

        let dragIndex = -1;
        let dragged = false;
        canvas.addEventListener('pointerdown', (event) => {
            if (this.readOnly || event.button !== 0) return;
            const point = fromPoint(event);
            dragIndex = keyAt(point.x, point.y);
            dragged = false;
            if (dragIndex < 0) return;
            event.preventDefault();
            rememberSelection(dragIndex);
            buildKeyRow();
            draw();
            canvas.setPointerCapture?.(event.pointerId);
        });
        canvas.addEventListener('pointermove', (event) => {
            if (this.readOnly || dragIndex < 0) return;
            const point = fromPoint(event);
            dragged = true;
            keys[dragIndex] = { ...keys[dragIndex], t: point.t, v: point.v };
            hint.textContent = `t ${formatNumber(point.t)} · value ${formatNumber(point.v)}`;
            draw();
            onInput?.(sanitizeCurve(keys));
        });
        canvas.addEventListener('pointerup', (event) => {
            if (this.readOnly || dragIndex < 0) return;
            canvas.releasePointerCapture?.(event.pointerId);
            const moved = keys[dragIndex];
            dragIndex = -1;
            hint.textContent = defaultHint;
            if (!dragged) return;
            keys = sanitizeCurve(keys);
            rememberSelection(keys.findIndex((candidate) =>
                candidate.t === moved.t && candidate.v === moved.v));
            buildKeyRow();
            draw();
            onChange(keys);
        });
        canvas.addEventListener('pointercancel', (event) => {
            if (dragIndex < 0) return;
            canvas.releasePointerCapture?.(event.pointerId);
            const previewed = dragged && !!onInput;
            dragIndex = -1;
            dragged = false;
            hint.textContent = defaultHint;
            keys = sanitizeCurve(value);
            buildKeyRow();
            draw();
            // A live preview may already have applied intermediate keys;
            // committing the restored originals closes that edit session.
            if (previewed) onChange(keys);
        });
        canvas.addEventListener('dblclick', (event) => {
            if (this.readOnly || keys.length >= CURVE_MAX_KEYS) return;
            const point = fromPoint(event);
            if (keyAt(point.x, point.y) >= 0) return;
            const added = { t: point.t, v: point.v };
            keys = sanitizeCurve([...keys, added]);
            rememberSelection(keys.findIndex((candidate) =>
                candidate.t === added.t && candidate.v === added.v));
            buildKeyRow();
            draw();
            onChange(keys);
        });
        canvas.addEventListener('contextmenu', (event) => {
            if (this.readOnly) return;
            const point = fromPoint(event);
            const index = keyAt(point.x, point.y);
            if (index < 0) return;
            event.preventDefault();
            // A curve needs at least one key; removing the last one would
            // leave an invalid value the registry rejects.
            if (keys.length <= 1) return;
            keys = sanitizeCurve(keys.filter((_, candidate) => candidate !== index));
            if (selected >= 0) {
                rememberSelection(index < selected
                    ? selected - 1
                    : Math.min(selected, keys.length - 1));
            }
            buildKeyRow();
            draw();
            onChange(keys);
        });
        buildKeyRow();

        // The canvas backing store can only match the rendered card width
        // once the control is attached; until then the default width keeps
        // coordinate mapping valid through getBoundingClientRect scaling.
        globalThis.requestAnimationFrame?.(() => {
            const width = Math.round(canvas.clientWidth || 0);
            if (canvas.isConnected && width > 40 && canvas.width !== width) canvas.width = width;
            draw();
        });
        draw();
        return container;
    }

    _buildGradientControl(component, key, value, onChange, schema = {}) {
        const colorSpace = schema.colorSpace === 'srgb-linear' ? 'srgb-linear' : 'srgb';
        const selectionKey = `${component.id}:${key}`;
        let stops = sanitizeGradient(value);
        if (!stops.length) stops = [{ t: 0, color: '#ffffff' }];
        let selected = Math.min(
            Math.max(0, this._gradientSelections.get(selectionKey) ?? 0),
            stops.length - 1
        );
        this._gradientSelections.set(selectionKey, selected);

        const container = document.createElement('div');
        container.className = 'ce-gradient-control';
        const bar = document.createElement('div');
        bar.className = 'ce-gradient-bar';
        const fill = document.createElement('div');
        fill.className = 'ce-gradient-fill';
        bar.appendChild(fill);
        const stopRow = document.createElement('div');
        stopRow.className = 'ce-gradient-stop-row';
        const hint = document.createElement('span');
        hint.className = 'ce-gradient-hint';
        hint.textContent = this.readOnly
            ? 'Gradient stops are read-only here.'
            : `Click the bar to add a stop; drag a stop to move it. ${stops.length}/${GRADIENT_MAX_STOPS} stops.`;
        container.append(bar, stopRow, hint);

        const handles = [];
        const refresh = () => {
            fill.style.background = stops.length === 1
                ? serializedColorToCSS(stops[0].color)
                : `linear-gradient(90deg${colorSpace === 'srgb-linear' ? ' in srgb-linear' : ''}, ${stops
                    .map((stop) => `${serializedColorToCSS(stop.color)} ${(stop.t * 100).toFixed(1)}%`)
                    .join(', ')})`;
            handles.forEach((handle, index) => {
                handle.style.left = `${(stops[index].t * 100).toFixed(1)}%`;
                handle.classList.toggle('selected', index === selected);
            });
        };
        const commitStops = (nextStops, selectStop = null) => {
            const sorted = sanitizeGradient(nextStops);
            const nextSelected = selectStop
                ? sorted.findIndex((candidate) =>
                    candidate.t === selectStop.t && candidate.color === selectStop.color)
                : -1;
            this._gradientSelections.set(
                selectionKey,
                nextSelected >= 0 ? nextSelected : Math.min(selected, sorted.length - 1)
            );
            onChange(sorted);
        };
        const buildStopRow = () => {
            stopRow.replaceChildren();
            const stop = stops[selected];
            if (!stop) return;
            const positionInput = document.createElement('input');
            positionInput.type = 'number';
            positionInput.className = 'ce-input ce-curve-number';
            positionInput.min = '0';
            positionInput.max = '100';
            positionInput.step = '1';
            positionInput.title = 'Stop position %';
            positionInput.setAttribute('aria-label', 'Selected gradient stop position percent');
            positionInput.value = String(Math.round(stop.t * 100));
            positionInput.disabled = this.readOnly;
            positionInput.addEventListener('keydown', (event) => event.stopPropagation());
            positionInput.addEventListener('change', () => {
                const numeric = Number(positionInput.value);
                if (!Number.isFinite(numeric)) return;
                const nextStop = { ...stop, t: Math.min(1, Math.max(0, numeric / 100)) };
                commitStops(stops.map((candidate, index) =>
                    index === selected ? nextStop : candidate), nextStop);
            });
            const colorControl = this._buildColorControl(stop.color, (nextColor) => {
                const next = stops.map((candidate, index) => index === selected
                    ? { ...candidate, color: nextColor }
                    : candidate);
                commitStops(next, next[selected]);
            }, (nextColor) => {
                this._previewProperty(component, key, sanitizeGradient(
                    stops.map((candidate, index) => index === selected
                        ? { ...candidate, color: nextColor }
                        : candidate)));
            });
            const remove = document.createElement('button');
            remove.className = 'ce-btn danger';
            remove.type = 'button';
            remove.textContent = 'Remove';
            remove.disabled = this.readOnly || stops.length <= 1;
            remove.setAttribute('aria-label', `Remove gradient stop ${selected + 1}`);
            remove.addEventListener('click', () => {
                if (this.readOnly || stops.length <= 1) return;
                this._gradientSelections.set(selectionKey, Math.max(0, selected - 1));
                onChange(sanitizeGradient(stops.filter((_, index) => index !== selected)));
            });
            stopRow.append(positionInput, colorControl, remove);
        };

        stops.forEach((stop, index) => {
            const handle = document.createElement('button');
            handle.type = 'button';
            handle.className = 'ce-gradient-stop';
            handle.disabled = this.readOnly;
            handle.setAttribute('aria-label', `Gradient stop ${index + 1}`);
            let pointer = null;
            let moved = false;
            handle.addEventListener('pointerdown', (event) => {
                if (this.readOnly || event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                selected = index;
                this._gradientSelections.set(selectionKey, index);
                pointer = event.pointerId;
                moved = false;
                handle.setPointerCapture?.(event.pointerId);
                refresh();
                buildStopRow();
            });
            handle.addEventListener('pointermove', (event) => {
                if (pointer !== event.pointerId) return;
                const rect = bar.getBoundingClientRect();
                const t = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
                moved = true;
                stops[index] = { ...stops[index], t };
                refresh();
                this._previewProperty(component, key, sanitizeGradient(stops));
            });
            handle.addEventListener('pointerup', (event) => {
                if (pointer !== event.pointerId) return;
                handle.releasePointerCapture?.(event.pointerId);
                pointer = null;
                if (!moved) return;
                commitStops(stops, stops[index]);
            });
            handle.addEventListener('pointercancel', (event) => {
                if (pointer !== event.pointerId) return;
                handle.releasePointerCapture?.(event.pointerId);
                pointer = null;
                const previewed = moved;
                moved = false;
                stops = sanitizeGradient(value);
                if (!stops.length) stops = [{ t: 0, color: '#ffffff' }];
                refresh();
                // Close the live-preview session by committing the restored
                // original stops; otherwise external renders stay deferred.
                if (previewed) onChange(stops);
            });
            bar.appendChild(handle);
            handles.push(handle);
        });

        bar.addEventListener('pointerdown', (event) => {
            if (this.readOnly || event.button !== 0) return;
            if (event.target !== bar && event.target !== fill) return;
            if (stops.length >= GRADIENT_MAX_STOPS) return;
            const rect = bar.getBoundingClientRect();
            const t = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
            const stop = { t, color: evaluateGradient(stops, t, colorSpace) };
            commitStops([...stops, stop], stop);
        });

        refresh();
        buildStopRow();
        return container;
    }

    _listSpaceEntities() {
        return listSceneObjects(this.grid);
    }

    _entityOptionLabel(entity) {
        return sceneObjectLabel(entity);
    }

    /** The control a declared shader uniform's value should be edited with. */
    _shaderUniformValueSchema(declaration = {}) {
        const range = {};
        if (Number.isFinite(Number(declaration.min))) range.min = Number(declaration.min);
        if (Number.isFinite(Number(declaration.max))) range.max = Number(declaration.max);
        switch (declaration.type) {
            case 'texture':
                return { type: 'asset', assetKind: declaration.assetKind || 'image/' };
            case 'color': return { type: 'color' };
            case 'boolean': return { type: 'boolean' };
            case 'integer': return { type: 'integer', step: 1, ...range };
            case 'vector2': return { type: 'vector2', step: 0.01 };
            case 'vector3': return { type: 'vector3', step: 0.01 };
            case 'vector4':
                return {
                    type: 'list', minItems: 4, maxItems: 4, itemLabel: 'Component',
                    items: { type: 'number', step: 0.01 }
                };
            default: return { type: 'number', step: 0.01, ...range };
        }
    }

    /**
     * A shader's uniforms are declared by its own asset, so the override field
     * cannot have a fixed schema. This reads the declarations the runtime
     * publishes (falling back to the authored asset before the first compile)
     * and renders one correctly typed control each, instead of asking an author
     * to hand-write a JSON object whose value types must match the GLSL.
     */
    _buildShaderUniformsControl(component, key, schema, value) {
        const container = document.createElement('div');
        container.className = 'ce-structured-editor ce-shader-uniforms';
        const overrides = isPlainRecord(value) ? value : {};
        const declared = asArray(
            this._runtimeState(component)?.[schema.runtimeOptions || 'uniforms']
        ).filter((entry) => entry && typeof entry.name === 'string' && entry.name);

        const emit = (next) => this._setProperty(component, key, next);
        const setUniform = (name, nextValue) => emit({ ...overrides, [name]: nextValue });
        const clearUniform = (name) => {
            const next = { ...overrides };
            delete next[name];
            emit(next);
        };

        if (!declared.length) {
            container.appendChild(this._message(
                'info',
                'This asset declares no uniforms yet. Add them under Shader asset → Uniform declarations.'
            ));
        }

        for (const declaration of declared) {
            const row = document.createElement('div');
            row.className = 'ce-field ce-nested-field';
            row.setAttribute('role', 'group');
            const heading = document.createElement('span');
            heading.className = 'ce-field-heading';
            const label = document.createElement('span');
            label.className = 'ce-field-label';
            label.textContent = declaration.name;
            row.setAttribute('aria-label', label.textContent);
            heading.appendChild(label);

            const overridden = Object.prototype.hasOwnProperty.call(overrides, declaration.name);
            if (overridden) {
                const reset = document.createElement('button');
                reset.type = 'button';
                reset.className = 'ce-field-reset';
                reset.textContent = 'Use default';
                reset.disabled = this.readOnly;
                reset.addEventListener('click', (event) => {
                    event.preventDefault();
                    if (!this.readOnly) clearUniform(declaration.name);
                });
                heading.appendChild(reset);
            }

            const valueSchema = this._shaderUniformValueSchema(declaration);
            const current = overridden ? overrides[declaration.name] : declaration.default;
            const control = this._buildSchemaValueControl(
                current,
                valueSchema,
                (nextValue) => setUniform(declaration.name, nextValue),
                { component, readOnly: this.readOnly }
            );
            this._associateFieldLabel(label, control);
            row.append(heading, control);

            const note = document.createElement('span');
            note.className = 'ce-field-description';
            note.textContent = overridden
                ? `${declaration.type} · overridden on this object`
                : `${declaration.type} · using the asset default`;
            row.appendChild(note);
            container.appendChild(row);
        }

        // A uniform that was renamed or removed still has a saved value. Show it
        // so the author can see and clear it rather than silently carrying it.
        const declaredNames = new Set(declared.map((entry) => entry.name));
        const stale = Object.keys(overrides).filter((name) => !declaredNames.has(name));
        for (const name of stale) {
            const row = document.createElement('div');
            row.className = 'ce-field ce-nested-field';
            const label = document.createElement('span');
            label.className = 'ce-field-label';
            label.textContent = `${name} (not declared)`;
            const drop = document.createElement('button');
            drop.type = 'button';
            drop.className = 'ce-btn danger';
            drop.textContent = 'Remove';
            drop.disabled = this.readOnly;
            drop.addEventListener('click', () => {
                if (!this.readOnly) clearUniform(name);
            });
            row.append(label, drop);
            container.appendChild(row);
        }
        return container;
    }

    /**
     * Three.js layers are bits 0-31 of an integer mask. Authoring that as a
     * decimal number means computing 1 + 8 = 9 to mean "layers 0 and 3", so the
     * control offers the bits directly and keeps the serialized value an integer.
     */
    _buildBitmaskControl(value, schema, onChange) {
        const container = document.createElement('div');
        container.className = 'ce-bitmask';
        const bits = Math.min(32, Math.max(1, Math.round(Number(schema.bits) || 32)));
        const minimum = Number.isFinite(Number(schema.min)) ? Number(schema.min) : 0;
        // Bit 31 makes a signed 32-bit read negative, so compose unsigned and
        // hand back a plain non-negative integer.
        const toMask = (list) => list.reduce((mask, bit) => mask + 2 ** bit, 0);
        const current = () => {
            const numeric = Math.trunc(Number(value));
            return Number.isFinite(numeric) && numeric >= 0 ? numeric : minimum;
        };
        const selected = () => {
            const mask = current();
            return Array.from({ length: bits }, (_, bit) => bit)
                .filter((bit) => Math.floor(mask / 2 ** bit) % 2 === 1);
        };

        const grid = document.createElement('div');
        grid.className = 'ce-bitmask-grid';
        const boxes = [];
        const active = new Set(selected());
        const commit = () => {
            const next = toMask(boxes
                .map((box, bit) => (box.checked ? bit : -1))
                .filter((bit) => bit >= 0));
            // Refuse an empty mask when the schema forbids it rather than
            // silently writing a value the runtime will clamp back.
            if (next < minimum) return;
            onChange(next);
        };
        for (let bit = 0; bit < bits; bit++) {
            const cell = document.createElement('label');
            cell.className = 'ce-bitmask-bit';
            cell.title = `Layer ${bit}`;
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = active.has(bit);
            box.disabled = this.readOnly;
            box.setAttribute('aria-label', `Layer ${bit}`);
            box.addEventListener('change', commit);
            const caption = document.createElement('span');
            caption.textContent = String(bit);
            cell.append(box, caption);
            grid.appendChild(cell);
            boxes.push(box);
        }

        const foot = document.createElement('div');
        foot.className = 'ce-bitmask-foot';
        const readout = document.createElement('span');
        readout.className = 'ce-bitmask-value';
        readout.textContent = `mask ${current()}`;
        const actions = document.createElement('span');
        actions.className = 'ce-inline-actions';
        for (const [text, fill] of [['All', true], ['None', false]]) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'ce-btn';
            button.textContent = text;
            button.disabled = this.readOnly || (!fill && minimum > 0);
            button.addEventListener('click', () => {
                for (const box of boxes) box.checked = fill;
                commit();
            });
            actions.appendChild(button);
        }
        foot.append(readout, actions);
        container.append(grid, foot);
        return container;
    }

    /**
     * `selfValue` keeps a component's own "this object" sentinel selectable.
     * Without it a saved sentinel has no matching entity id and would be shown
     * as a missing reference.
     */
    _buildObjectRefControl(value, onChange, {
        selfValue = null,
        selfLabel = 'This object',
        emptyValue = null, required = false, label = 'Referenced object'
    } = {}) {
        const container = document.createElement('span');
        container.className = 'ce-ref-control';
        const control = buildTargetPicker({
            value: typeof value === 'string' ? value : '',
            label,
            options: () => [
                ...(!required ? [{ value: '', label: '(none)' }] : []),
                ...(selfValue ? [{ value: selfValue, label: selfLabel }] : []),
                ...this._listSpaceEntities().map((entity) => ({
                    value: entity.id, label: this._entityOptionLabel(entity)
                }))
            ],
            disabled: this.readOnly,
            onChange: (objectId) => onChange(objectId || emptyValue)
        });
        const pick = document.createElement('button');
        pick.type = 'button';
        pick.className = 'ce-btn';
        pick.textContent = 'Pick';
        pick.title = 'Click an object in the world';
        pick.disabled = this.readOnly
            || typeof this.grid.modules.get('core.ui')?.api?.pickEntity !== 'function';
        pick.addEventListener('click', async (event) => {
            event.preventDefault();
            const selected = await this.grid.modules.get('core.ui')?.api?.pickEntity?.();
            if (selected && !this._destroyed) onChange(selected);
        });
        container.append(control.root, pick);
        return container;
    }

    _buildAnimationTargetsControl(component, key, value) {
        const container = document.createElement('div');
        container.className = 'ce-structured-editor ce-animation-targets';
        const update = (path, nextValue) => {
            if (this.readOnly) return;
            const next = cloneJSON(value, {});
            let record = next;
            for (const segment of path.slice(0, -1)) {
                if (!record[segment] || typeof record[segment] !== 'object') record[segment] = {};
                record = record[segment];
            }
            record[path.at(-1)] = nextValue;
            this._setProperty(component, key, next);
        };
        const fields = collectAnimationTargetFields(value, { sourceLibrary: key === 'sourceAssets' });
        for (const field of fields) {
            const card = document.createElement('section');
            card.className = 'ce-structured-card';
            const title = document.createElement('strong');
            title.textContent = field.label;
            card.appendChild(title);
            const saved = isPlainRecord(field.value) ? field.value : {};
            let control;
            if (field.kind === 'actions') {
                control = this._buildActionsControl(component,
                    `${key}:${JSON.stringify(field.path)}`, field.value, this._components(),
                    (next) => update(field.path, next));
            } else if (field.kind === 'object') {
                control = this._buildObjectRefControl(saved.objectId || 'self', (objectId) => {
                    if (!objectId) return;
                    update(field.path, { ...saved, kind: 'object', objectId,
                        scope: objectId === 'self' ? 'self' : 'space', state: 'resolved' });
                }, { selfValue: this.targetKind === 'object' ? 'self' : null, required: true });
            } else {
                control = this._buildComponentRefControl(field.kind === 'camera'
                    ? { componentId: field.value } : saved, (next) => {
                    if (!next) return;
                    if (field.kind === 'camera') update(field.path, next.componentId);
                    else update(field.path, { ...saved, kind: 'component',
                        objectId: next.objectId || 'self', componentId: next.componentId,
                        scope: next.objectId ? 'space' : 'self', state: 'resolved' });
                }, { componentTypes: field.kind === 'camera' ? ['camera'] : field.componentTypes,
                    allowSpace: false, required: true });
            }
            card.appendChild(control);
            container.appendChild(card);
        }
        if (!fields.length) container.appendChild(this._message('info',
            'No targets yet. Add tracks or cues in the timeline data below.'));
        const advanced = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Timeline data (JSON)';
        advanced.append(summary, this._buildJSONControl(value,
            (next) => this._setProperty(component, key, next), null, 12));
        container.appendChild(advanced);
        return container;
    }

    _buildComponentRefControl(value, onChange, {
        componentTypes = null, allowSpace = true, canonical = false, required = false,
        allowedScopes = null
    } = {}) {
        const container = document.createElement('span');
        container.className = 'ce-ref-control';
        const reference = isPlainRecord(value) ? value : null;
        const hosts = () => listComponentHosts(this.grid, this.target, { allowSpace })
            .filter((host) => !allowedScopes || allowedScopes.includes(host.value ? 'space' : 'self'));
        const currentHost = referenceHostValue(reference, hosts(), (target) => this._componentsForTarget(target));
        const objectSelect = buildTargetPicker({
            value: currentHost,
            label: 'Reference target object or space',
            options: hosts,
            disabled: this.readOnly,
            onChange: () => componentSelect.setValue(objectSelect.value === currentHost
                ? reference?.componentId || '' : '')
        });
        const selectedTarget = () => hosts().find((host) => host.value === objectSelect.value)?.target
            || (objectSelect.value.startsWith('object:')
                ? { kind: 'object', id: objectSelect.value.slice(7) } : null);
        const componentOptions = () => {
            const definitions = new Map(this._definitions(null)
                .map((definition) => [definition.type, definition]));
            const candidates = this._componentsForTarget(selectedTarget()).filter((candidate) =>
                typeof candidate?.id === 'string' && candidate.id
                && (!componentTypes || componentTypes.includes(candidate.type)));
            return [
                ...(!required ? [{ value: '', label: candidates.length ? '(none)' : 'No compatible components' }] : []),
                ...candidates.map((candidate) => ({
                    value: candidate.id,
                    label: `${definitions.get(candidate.type)?.displayName || humanize(candidate.type)} · ${String(candidate.id).slice(0, 8)}`
                }))
            ];
        };
        const componentSelect = buildTargetPicker({
            value: reference?.componentId || '',
            label: 'Referenced component',
            placeholder: 'Search components…',
            options: componentOptions,
            disabled: this.readOnly,
            allowCustom: (componentId) => {
                const known = this._componentsForTarget(selectedTarget())
                    .find((candidate) => candidate.id === componentId);
                return !known || !componentTypes || componentTypes.includes(known.type);
            },
            onChange: (componentId) => {
                if (!componentId) { if (!required) onChange(null); return; }
                const target = selectedTarget();
                if (!target) return;
                const self = !objectSelect.value;
                onChange({
                    componentId,
                    ...(target.kind === 'object' && !self ? { objectId: target.id } : {}),
                    ...(canonical ? {
                        scope: self ? 'self' : 'space',
                        ...(target.kind === 'space' && !self ? { spaceId: String(target.id) } : {})
                    } : {})
                });
            }
        });
        container.append(objectSelect.root, componentSelect.root);
        return container;
    }

    _scheduleStatusRefresh() {
        if (this._statusTimer || this._destroyed) return;
        const timer = setTimeout(() => {
            this._timers.delete(timer);
            this._statusTimer = null;
            if (this.root?.isConnected && !this._destroyed) this._renderAfterEdit();
        }, 400);
        this._statusTimer = timer;
        this._timers.add(timer);
    }

    _setProperty(component, key, value) {
        void this._mutate(
            (expectedRevision) => this._api().setComponentProperty(
                this.target,
                component.id,
                key,
                value,
                expectedRevision ? { expectedRevision } : {}
            )
        );
    }

    _setProperties(component, updates) {
        void this._mutate(async (expectedRevision) => {
            const options = expectedRevision ? { expectedRevision } : {};
            if (typeof this._api().setComponentProperties === 'function') {
                return await this._api().setComponentProperties(
                    this.target,
                    component.id,
                    updates,
                    options
                );
            }
            const results = await Promise.all(Object.entries(updates).map(([key, value]) =>
                this._api().setComponentProperty(this.target, component.id, key, value)));
            return results.every((result) => result !== false && result !== null);
        });
    }

    _previewProperty(component, key, value, { final = false } = {}) {
        if (this.readOnly || this._destroyed) return;
        const sessionKey = `${component.id}:${key}`;
        let session = this._liveEdits.get(sessionKey);
        // Tabbing on and typing while the last edit is still being saved starts
        // a new edit, which waits for it: until then its revision would be out
        // of date and every write would be refused.
        if (!session || session.closing) {
            const previous = this._savingEdit;
            const next = {
                before: this._components(),
                beforeRevision: this._revision,
                expectedRevision: this._revision,
                latest: value,
                timer: null,
                promise: Promise.resolve(),
                ready: previous?.then(() => {
                    next.before = this._components();
                    next.beforeRevision = this._api()?.getComponentRevision?.(this.target) || this._revision;
                    next.expectedRevision = next.beforeRevision;
                })
            };
            session = next;
            this._liveEdits.set(sessionKey, session);
        }
        session.latest = value;
        // A running timer picks up the latest value when it fires. Restarting
        // it on every event would hold the preview back until the hand stops.
        if (session.timer && !final) return;
        if (session.timer) {
            clearTimeout(session.timer);
            this._timers.delete(session.timer);
            session.timer = null;
        }
        const close = () => {
            if (this._liveEdits.get(sessionKey) === session) this._liveEdits.delete(sessionKey);
        };
        const apply = async (finish) => {
            await session.ready;
            if (this._destroyed) return;
            const nextValue = session.latest;
            this._suppressComponentRender++;
            try {
                session.promise = session.promise.catch(() => {}).then(() => this._api().setComponentProperty(
                    this.target,
                    component.id,
                    key,
                    nextValue,
                    session.expectedRevision ? { expectedRevision: session.expectedRevision } : {}
                ));
                const result = await session.promise;
                if (result === false || result === null) throw new Error('The component change was rejected.');
                session.expectedRevision = this._api().getComponentRevision?.(this.target)
                    || session.expectedRevision;
                if (finish) {
                    const after = this._components();
                    this._registerComponentUndo(
                        session.before,
                        after,
                        `edit ${humanize(key)}`,
                        {
                            beforeRevision: session.beforeRevision,
                            afterRevision: session.expectedRevision
                        }
                    );
                    await this._focusSettled();
                    close();
                    this._renderAfterEdit();
                }
            } catch (error) {
                // A value can be refused part-way through a drag, such as a
                // near distance passing the far one. Only the final value is
                // worth an error, and rebuilding now would end the gesture.
                if (!finish) return;
                this._registerComponentUndo(session.before, this._components(), `edit ${humanize(key)}`, {
                    beforeRevision: session.beforeRevision,
                    afterRevision: this._revision
                });
                close();
                this.mutationError = error?.message || 'The component change could not be applied.';
                this.grid.modules.get('core.ui')?.api?.showNotification?.(this.mutationError, 3000);
                this.render();
            } finally {
                this._suppressComponentRender--;
            }
        };
        if (final) {
            session.closing = true;
            session.finished = apply(true).catch((error) => {
                console.error('[ComponentEditor] Component edit failed:', error);
            }).finally(() => {
                if (this._savingEdit === session.finished) this._savingEdit = null;
            });
            this._savingEdit = session.finished;
            return;
        }
        const timer = setTimeout(() => {
            this._timers.delete(timer);
            session.timer = null;
            void apply(false);
        }, 75);
        session.timer = timer;
        this._timers.add(timer);
    }

    _buildRuntimeControl(component, descriptor = {}) {
        if (descriptor?.type === 'button') {
            return this._buildRuntimeActionButton(component, descriptor);
        }
        if (descriptor?.type === 'time-progress') {
            return this._buildTimeProgressControl(component, descriptor);
        }
        if (descriptor?.type === 'creator-diagnostics') {
            return this._buildCreatorDiagnosticsControl(component, descriptor);
        }
        return null;
    }

    _buildCreatorDiagnosticsControl(component, descriptor = {}) {
        const container = document.createElement('section');
        container.className = 'ce-structured-card ce-creator-diagnostics';
        const title = document.createElement('strong');
        title.textContent = 'Creator runtime inspector';
        const summary = document.createElement('div');
        summary.className = 'ce-runtime-action-description';
        const details = document.createElement('details');
        const detailsSummary = document.createElement('summary');
        detailsSummary.textContent = 'State, logs, and diagnostics';
        const output = document.createElement('pre');
        output.className = 'ce-json-preview';
        details.append(detailsSummary, output);
        container.append(title, summary, details);

        const refresh = () => {
            let editorState = null;
            try {
                editorState = this._api()?.getComponentRuntimeState?.(this.target, component.id);
            } catch {
                editorState = null;
            }
            const runtime = editorState?.[descriptor.stateKey || 'creatorRuntime'];
            if (!runtime) {
                summary.textContent = 'Creator runtime is not active.';
                output.textContent = '';
                return;
            }
            const usage = runtime.usage || {};
            summary.textContent = [
                runtime.state || 'unknown',
                `ABI ${runtime.abiVersion || '?'}`,
                `${usage.events || 0} events`,
                `${usage.commands || 0} commands`,
                `${Number(usage.lastEventMs || 0).toFixed(2)} ms last`,
                `${runtime.grants?.length || 0} grants`
            ].join(' · ');
            output.textContent = JSON.stringify({
                contentHash: runtime.contentHash,
                paused: runtime.paused,
                events: runtime.events,
                usage: runtime.usage,
                storage: runtime.storage,
                diagnostics: runtime.diagnostics,
                logs: runtime.logs
            }, null, 2);
        };
        const schedule = () => {
            if (this._destroyed) return;
            const timer = setTimeout(() => {
                this._timers.delete(timer);
                if (this._destroyed || !container.isConnected) return;
                refresh();
                schedule();
            }, 500);
            this._timers.add(timer);
        };
        refresh();
        schedule();
        return container;
    }

    _buildRuntimeActionButton(component, descriptor = {}) {
        if (typeof descriptor.action !== 'string' || !descriptor.action) return null;
        const container = document.createElement('div');
        container.className = 'ce-runtime-action';
        const button = document.createElement('button');
        button.className = 'ce-btn primary';
        button.type = 'button';
        button.textContent = descriptor.label || humanize(descriptor.action);
        button.disabled = descriptor.requiresWrite === true && this.readOnly;
        registerTrustedEditorActionControl(button, {
            componentId: component.id,
            actionName: descriptor.action,
            targetKey: editorTargetKey(this.target),
            eventType: 'click'
        });
        button.addEventListener('click', (event) => {
            const editorActionTicket = claimTrustedEditorAction(button, event);
            if (!editorActionTicket) return;
            const operation = () => {
                this._setEditorFocus(component.id, { force: true });
                const api = this._api();
                const invoke = api?.invokeEditorComponentAction;
                if (typeof invoke !== 'function') return false;
                return invoke.call(
                    api,
                    component.id,
                    descriptor.action,
                    cloneJSON(descriptor.args, {}),
                    editorActionTicket
                );
            };
            if (descriptor.requiresWrite === true) {
                void this._mutate(operation, descriptor.successMessage || null);
                return;
            }
            void Promise.resolve().then(operation).then((result) => {
                if (result === false || result === null) {
                    throw new Error(descriptor.errorMessage || 'The component action was rejected.');
                }
                if (descriptor.successMessage) {
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(
                        descriptor.successMessage,
                        1800
                    );
                }
            }).catch((error) => {
                const message = error?.message || descriptor.errorMessage ||
                    'The component action could not be applied.';
                this.grid.modules.get('core.ui')?.api?.showNotification?.(message, 3000);
            });
        });
        container.appendChild(button);
        if (descriptor.description) {
            const description = document.createElement('div');
            description.className = 'ce-runtime-action-description';
            description.textContent = descriptor.description;
            container.appendChild(description);
        }
        return container;
    }

    _buildTimeProgressControl(component, descriptor = {}) {
        const container = document.createElement('div');
        container.className = 'ce-time-progress';
        const header = document.createElement('div');
        header.className = 'ce-time-progress-head';
        const label = document.createElement('span');
        label.className = 'ce-time-progress-label';
        label.textContent = descriptor.label || 'Playback';
        const readout = document.createElement('output');
        readout.className = 'ce-time-progress-time';
        readout.textContent = '0:00 / --:--';
        header.append(label, readout);

        const progress = document.createElement('input');
        progress.type = 'range';
        progress.min = '0';
        progress.max = '0';
        progress.step = '0.01';
        progress.value = '0';
        progress.disabled = true;
        progress.setAttribute('aria-label', `${label.textContent} position`);
        progress.setAttribute('aria-valuetext', '0:00 of unknown duration');

        const stateText = document.createElement('div');
        stateText.className = 'ce-time-progress-state';
        stateText.textContent = 'Media is not loaded';
        container.append(header, progress, stateText);

        let scrubbing = false;
        let lastState = null;
        const stateKey = descriptor.stateKey || 'playback';
        const updateReadout = (currentTime, duration) => {
            const current = formatMediaTime(currentTime, { unknown: '0:00' });
            const total = formatMediaTime(duration);
            readout.textContent = `${current} / ${total}`;
            progress.setAttribute(
                'aria-valuetext',
                `${current} of ${total === '--:--' ? 'unknown duration' : total}`
            );
        };
        const refresh = () => {
            let editorState = null;
            try {
                editorState = this._api()?.getComponentRuntimeState?.(
                    this.target,
                    component.id
                );
            } catch {
                editorState = null;
            }
            const playback = editorState?.[stateKey];
            lastState = playback && typeof playback === 'object' ? playback : null;
            const available = lastState?.available === true;
            const currentTime = available && Number.isFinite(Number(lastState.currentTime))
                ? Math.max(0, Number(lastState.currentTime))
                : 0;
            const duration = available
                && lastState.duration !== null
                && lastState.duration !== undefined
                && Number.isFinite(Number(lastState.duration))
                && Number(lastState.duration) >= 0
                ? Number(lastState.duration)
                : null;
            const seekable = duration !== null && duration > 0
                && typeof descriptor.action === 'string' && descriptor.action;
            progress.disabled = !seekable;
            progress.max = seekable ? String(duration) : '0';
            if (!scrubbing) progress.value = seekable
                ? String(Math.min(duration, currentTime))
                : '0';
            if (!scrubbing) updateReadout(currentTime, duration);
            stateText.textContent = !available
                ? 'Media is not loaded'
                : duration === null
                    ? 'Waiting for media duration'
                    : lastState.ended === true
                        ? 'Ended'
                        : lastState.paused === true
                            ? 'Paused'
                            : 'Playing';
        };

        progress.addEventListener('input', () => {
            scrubbing = true;
            updateReadout(Number(progress.value), Number(lastState?.duration));
        });
        registerTrustedEditorActionControl(progress, {
            componentId: component.id,
            actionName: descriptor.action,
            targetKey: editorTargetKey(this.target),
            eventType: 'change'
        });
        progress.addEventListener('change', async (event) => {
            const seconds = Number(progress.value);
            scrubbing = false;
            if (!Number.isFinite(seconds) || !descriptor.action) {
                refresh();
                return;
            }
            const editorActionTicket = claimTrustedEditorAction(progress, event);
            if (!editorActionTicket) {
                refresh();
                return;
            }
            try {
                this._setEditorFocus(component.id, { force: true });
                const api = this._api();
                const invoke = api?.invokeEditorComponentAction;
                if (typeof invoke !== 'function') {
                    throw new Error('Trusted editor runtime actions are unavailable.');
                }
                const result = await invoke.call(
                    api,
                    component.id,
                    descriptor.action,
                    { seconds },
                    editorActionTicket
                );
                if (result === false || result === null) {
                    throw new Error('Playback is not ready to seek.');
                }
            } catch (error) {
                const message = error?.message || 'Playback could not be changed.';
                stateText.textContent = message;
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    message,
                    2200
                );
            }
            refresh();
        });

        const schedule = () => {
            if (this._destroyed) return;
            const timer = setTimeout(() => {
                this._timers.delete(timer);
                if (this._destroyed || !container.isConnected) return;
                refresh();
                schedule();
            }, 250);
            this._timers.add(timer);
        };
        refresh();
        schedule();
        return container;
    }

    /** Live `[value, label]` choices a runtime published through getEditorState. */
    _runtimeEnumOptions(component, schema = {}) {
        if (!component || !schema.runtimeOptions) return [];
        const editorState = this._runtimeState(component);
        const options = [];
        const seen = new Set();
        for (const entry of asArray(editorState?.[schema.runtimeOptions])) {
            const optionValue = entry && typeof entry === 'object'
                ? entry.value ?? entry.id ?? entry.name
                : entry;
            if (typeof optionValue !== 'string' || !optionValue || seen.has(optionValue)) continue;
            seen.add(optionValue);
            options.push([
                optionValue,
                entry && typeof entry === 'object'
                    ? String(entry.label || entry.name || optionValue)
                    : optionValue
            ]);
        }
        return options;
    }

    _buildRuntimeEnumControl(component, key, schema, value) {
        const container = document.createElement('span');
        container.className = 'ce-runtime-enum';
        const current = value === null || value === undefined ? '' : String(value);
        const hasEmptyDefault = (schema.default ?? '') === '';

        const readOptions = () => this._runtimeEnumOptions(component, schema);

        const rebuild = (options) => {
            if (!options.length) {
                const input = document.createElement('input');
                input.type = 'text';
                input.className = 'ce-input';
                input.value = current;
                input.placeholder = schema.placeholder || '';
                input.disabled = this.readOnly;
                input.addEventListener('keydown', (event) => event.stopPropagation());
                input.addEventListener('change', () => this._setProperty(component, key, input.value));
                container.replaceChildren(input);
                return;
            }
            const select = document.createElement('select');
            select.className = 'ce-select';
            if (hasEmptyDefault || !current) select.appendChild(new Option('(default)', ''));
            for (const [optionValue, optionLabel] of options) {
                select.appendChild(new Option(optionLabel, optionValue));
            }
            if (current && !options.some(([optionValue]) => optionValue === current)) {
                select.appendChild(new Option(`${current} (not in list)`, current));
            }
            select.value = current;
            select.disabled = this.readOnly;
            select.addEventListener('change', () => this._setProperty(component, key, select.value));
            container.replaceChildren(select);
        };

        // Repopulate only when the option list itself changes so polling
        // never clobbers an open dropdown or in-progress fallback typing.
        // A focused control also defers the swap to a later poll: replacing
        // the fallback input mid-keystroke would discard uncommitted text.
        let signature = null;
        const refresh = () => {
            if (container.contains(document.activeElement)) return;
            const options = readOptions();
            const nextSignature = options.map(([optionValue]) => optionValue).join('\u0000');
            if (nextSignature === signature) return;
            signature = nextSignature;
            rebuild(options);
        };
        const schedule = () => {
            if (this._destroyed) return;
            const timer = setTimeout(() => {
                this._timers.delete(timer);
                if (this._destroyed || !container.isConnected) return;
                refresh();
                schedule();
            }, 500);
            this._timers.add(timer);
        };
        refresh();
        schedule();
        return container;
    }

    // Lazily loads picker-row previews as they scroll into view so a large
    // asset library never decodes every image or video up front.
    _thumbnailObserver() {
        if (typeof IntersectionObserver !== 'function') return null;
        const loaders = new WeakMap();
        const observer = new IntersectionObserver((observed) => {
            for (const entry of observed) {
                if (!entry.isIntersecting) continue;
                observer.unobserve(entry.target);
                const load = loaders.get(entry.target);
                loaders.delete(entry.target);
                load?.();
            }
        }, { rootMargin: '96px' });
        this._thumbObservers.add(observer);
        return {
            observe: (element, load) => {
                loaders.set(element, load);
                observer.observe(element);
            },
            // Drops every currently observed element (a list rerender is about
            // to replace them) while keeping the observer usable for the next
            // batch of rows.
            clear: () => observer.disconnect(),
            // Fully retires the observer when its picker closes.
            dispose: () => {
                observer.disconnect();
                this._thumbObservers.delete(observer);
            }
        };
    }

    _disposeThumbnailObservers() {
        for (const observer of this._thumbObservers) observer.disconnect?.();
        this._thumbObservers.clear();
    }

    _buildAssetThumbnail(file, { observer = null } = {}) {
        const thumb = document.createElement('span');
        thumb.className = 'ce-asset-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        const kind = assetPreviewKind(file);
        const icon = document.createElement('span');
        icon.className = 'ce-asset-thumb-icon';
        renderIconValue(icon, ASSET_KIND_ICONS[kind] || ASSET_KIND_ICONS.file, { size: 20 });
        thumb.appendChild(icon);
        if ((kind === 'image' || kind === 'video') && file?.hash
            && file.broken !== true && file.available !== false) {
            if (observer) observer.observe(thumb, () => this._loadAssetThumbnail(thumb, file, kind));
            else this._loadAssetThumbnail(thumb, file, kind);
        }
        return thumb;
    }

    _loadAssetThumbnail(thumb, file, kind) {
        if (this._destroyed || !thumb.isConnected) return;
        const files = this.grid.modules.get('core.files')?.api;
        const attach = (url, onError) => {
            let media;
            if (kind === 'video') {
                media = document.createElement('video');
                media.muted = true;
                media.playsInline = true;
                media.preload = 'metadata';
                // The very first frame of many clips is black; a slight seek
                // produces a representative poster without playing anything.
                media.addEventListener('loadedmetadata', () => {
                    const duration = Number(media.duration);
                    if (Number.isFinite(duration) && duration > 0.2) media.currentTime = 0.1;
                }, { once: true });
            } else {
                media = document.createElement('img');
                media.alt = '';
                media.decoding = 'async';
            }
            media.className = 'ce-asset-thumb-media';
            media.addEventListener('error', () => {
                media.remove();
                onError?.();
            }, { once: true });
            media.src = url;
            thumb.appendChild(media);
        };
        // Blob bytes already on the local store serve over HTTP; a freshly
        // added file that has not finished storing falls back to its in-memory
        // Blob. Remote-only assets keep the kind icon — a thumbnail must never
        // trigger a download.
        const fallbackToLocalBlob = () => {
            if (this._destroyed || !thumb.isConnected || !file.fileId) return;
            const blob = files?.getFileBlob?.(file.fileId);
            if (typeof Blob === 'undefined' || !(blob instanceof Blob)) return;
            const url = URL.createObjectURL(blob);
            this._thumbObjectUrls.add(url);
            attach(url, null);
        };
        const direct = files?.getBlobUrl?.(file.hash, {
            mimeType: file.mimeType,
            name: file.name
        }) || null;
        if (direct) attach(direct, fallbackToLocalBlob);
        else fallbackToLocalBlob();
    }

    _buildAssetControl(component, key, schema, value) {
        const container = document.createElement('div');
        container.className = 'ce-asset-control';
        const current = document.createElement('div');
        current.className = 'ce-asset-current';
        const currentThumb = value
            ? this._buildAssetThumbnail(isPlainRecord(value)
                ? value
                : { name: typeof value === 'string' ? value : '' })
            : null;
        const name = document.createElement('span');
        name.className = 'ce-asset-name';
        name.textContent = value?.name || (typeof value === 'string' ? value : 'No file');
        name.title = value?.hash || value?.fileId || name.textContent;
        const actions = document.createElement('span');
        const choose = document.createElement('button');
        choose.className = 'ce-btn';
        choose.type = 'button';
        choose.textContent = value ? 'Replace' : 'Choose';
        choose.disabled = this.readOnly;
        const clear = document.createElement('button');
        clear.className = 'ce-btn';
        clear.type = 'button';
        clear.textContent = 'Clear';
        clear.disabled = this.readOnly || !value;
        clear.addEventListener('click', () => this._setProperty(component, key, null));
        actions.append(choose, clear);
        if (currentThumb) current.appendChild(currentThumb);
        current.append(name, actions);
        container.appendChild(current);
        const acceptsDrop = (event) => {
            const types = [...(event.dataTransfer?.types || [])];
            return types.includes(LOCAL_FILE_DRAG_MIME) || types.includes(INVENTORY_DRAG_MIME)
                || types.includes('Files');
        };
        container.addEventListener('dragover', (event) => {
            if (this.readOnly || !acceptsDrop(event)) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
            container.classList.add('drop-ready');
        });
        container.addEventListener('dragleave', (event) => {
            if (event.relatedTarget && container.contains(event.relatedTarget)) return;
            container.classList.remove('drop-ready');
        });
        container.addEventListener('drop', (event) => {
            if (this.readOnly || !acceptsDrop(event)) return;
            event.preventDefault();
            // Otherwise a file from the desktop also lands in the world.
            event.stopPropagation();
            container.classList.remove('drop-ready');
            void this._dropAsset(component, key, schema, event.dataTransfer);
        });

        let pickerObserver = null;
        choose.addEventListener('click', () => {
            const existing = container.querySelector('.ce-asset-picker');
            if (existing) {
                existing.remove();
                pickerObserver?.dispose();
                pickerObserver = null;
                return;
            }
            // Re-list on every open so a file added since the last look is
            // immediately choosable without reopening the editor.
            this._assetPromise = null;
            this._assetCache = null;
            const picker = document.createElement('div');
            picker.className = 'ce-asset-picker';
            const search = document.createElement('input');
            search.type = 'search';
            search.className = 'ce-search';
            search.placeholder = `Search ${schema.assetKind || 'compatible'} assets`;
            search.addEventListener('keydown', (event) => event.stopPropagation());
            const list = document.createElement('div');
            list.className = 'ce-asset-list';
            list.appendChild(this._message('info', 'Loading assets…'));
            const addFile = document.createElement('button');
            addFile.type = 'button';
            addFile.className = 'ce-btn ce-asset-add';
            addFile.textContent = 'Add a file from this device…';
            addFile.addEventListener('click', () => this._pickDeviceFile(component, key, schema));
            picker.append(search, list, addFile);
            container.appendChild(picker);

            let files = [];
            pickerObserver = this._thumbnailObserver();
            const thumbObserver = pickerObserver;
            const renderFiles = () => {
                // The rows this observer watched are about to be replaced;
                // stop tracking them so a search keystroke cannot accumulate
                // detached elements inside the observer.
                thumbObserver?.clear();
                const query = search.value.trim().toLocaleLowerCase();
                const visible = files.filter((file) => !query || [
                    file.name, file.hash, file.mimeType, ...(file.aliases || [])
                ].some((candidate) => String(candidate || '').toLocaleLowerCase().includes(query)));
                list.replaceChildren();
                if (!visible.length) {
                    const empty = document.createElement('div');
                    empty.className = 'ce-empty';
                    empty.textContent = query
                        ? 'No matching files.'
                        : 'No files of this kind yet.';
                    list.appendChild(empty);
                    return;
                }
                for (const file of visible.slice(0, 150)) {
                    const row = document.createElement('button');
                    row.type = 'button';
                    row.className = 'ce-asset-row';
                    row.disabled = file.broken === true || !file.hash;
                    row.appendChild(this._buildAssetThumbnail(file, { observer: thumbObserver }));
                    const main = document.createElement('span');
                    main.className = 'ce-asset-row-main';
                    const fileName = document.createElement('div');
                    fileName.className = 'ce-asset-row-name';
                    fileName.textContent = file.name;
                    const meta = document.createElement('div');
                    meta.className = 'ce-asset-row-meta';
                    meta.textContent = [file.mimeType, formatBytes(file.size), file.available === false ? 'Remote' : 'Available']
                        .filter(Boolean).join(' · ');
                    main.append(fileName, meta);
                    row.appendChild(main);
                    row.addEventListener('click', () => this._setProperty(component, key, this._assetManifest(file)));
                    list.appendChild(row);
                }
            };
            search.addEventListener('input', renderFiles);
            void this._loadAssets(schema.assetKind).then((loaded) => {
                if (!picker.isConnected || this._destroyed) return;
                files = loaded;
                renderFiles();
            }).catch((error) => {
                if (!picker.isConnected || this._destroyed) return;
                list.replaceChildren(this._message('error', error?.message || 'Assets could not be loaded.'));
            });
        });
        return container;
    }

    _pickDeviceFile(component, key, schema) {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = ASSET_KIND_ACCEPT[schema.assetKind] || '';
        input.addEventListener('change', () => {
            if (input.files?.[0]) void this._useDeviceFile(component, key, schema, input.files[0]);
        });
        input.click();
    }

    // Stores the file without also placing it in the world.
    async _useDeviceFile(component, key, schema, file) {
        try {
            if (!this._assetMatchesKind({ name: file.name, mimeType: file.type }, schema.assetKind)) {
                throw new Error(describeSourceModelType(file.type, file.name)?.message
                    || `${file.name} is not a kind of file that works here.`);
            }
            const stored = await this.grid.modules.get('core.files')?.api?.storeFile?.(file);
            if (!stored?.hash) throw new Error(`${file.name} could not be added.`);
            if (!this._destroyed) this._setProperty(component, key, this._assetManifest(stored));
        } catch (error) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                error?.message || 'That file could not be added.', 3000);
        }
    }

    async _dropAsset(component, key, schema, dataTransfer) {
        const deviceFile = dataTransfer?.files?.[0];
        if (deviceFile) return await this._useDeviceFile(component, key, schema, deviceFile);
        try {
            let file = null;
            const localPayload = dataTransfer?.getData?.(LOCAL_FILE_DRAG_MIME);
            if (localPayload) {
                file = JSON.parse(localPayload)?.file || null;
            } else {
                const inventoryPayload = dataTransfer?.getData?.(INVENTORY_DRAG_MIME);
                const records = inventoryPayload ? JSON.parse(inventoryPayload)?.records : null;
                const [resolved] = Array.isArray(records)
                    ? await this.grid.modules.get('core.inventory')?.api?.readFiles?.(records) || []
                    : [];
                file = resolved?.meta || null;
            }
            if (!file?.hash || !this._assetMatchesKind(file, schema.assetKind)) {
                // A modelling application's project file is the likeliest wrong
                // drop on a model slot, and the user can act on that.
                const source = file?.name
                    ? describeSourceModelType(file.mimeType, file.name)
                    : null;
                throw new Error(
                    source?.message || `Drop a compatible ${schema.assetKind || 'file'} asset here.`);
            }
            this._setProperty(component, key, this._assetManifest(file));
        } catch (error) {
            const message = error?.message || 'That asset could not be dropped here.';
            this.grid.modules.get('core.ui')?.api?.showNotification?.(message, 3000);
        }
    }

    _assetManifest(file) {
        const manifest = {
            ...(file.fileId ? { fileId: file.fileId } : {}),
            hash: file.hash,
            name: file.name,
            mimeType: file.mimeType || 'application/octet-stream',
            size: Number(file.size) || 0,
            ...(file.owner ? { owner: file.owner } : {}),
            ...(file.shareCapability ? { shareCapability: cloneJSON(file.shareCapability) } : {})
        };
        return manifest;
    }

    async _loadAssets(assetKind = null) {
        if (!this._assetPromise) {
            this._assetPromise = (async () => {
                const api = this.grid.modules.get('core.files')?.api;
                if (!api) return [];
                const results = await Promise.allSettled([
                    api.listCurrentSpaceFiles?.() || [],
                    api.listLocalStorageFiles?.() || []
                ]);
                const rows = [];
                for (const result of results) {
                    if (result.status === 'fulfilled') rows.push(...asArray(result.value));
                }
                const byKey = new Map();
                for (const raw of rows) {
                    const fileId = raw.fileId || raw.entityId || raw.id || raw.manifest?.id || null;
                    const live = fileId
                        ? this.grid.modules.get('core.entities')?.api?.get?.(fileId)
                        : null;
                    const source = { ...(raw.manifest || raw.data || raw), ...(live?.data || {}) };
                    const file = {
                        fileId,
                        hash: source.hash || raw.hash || null,
                        name: source.name || raw.name || `Stored file ${(source.hash || '').slice(0, 8)}`,
                        aliases: raw.aliases || [],
                        mimeType: source.mimeType || raw.mimeType || 'application/octet-stream',
                        size: source.size ?? raw.size ?? 0,
                        owner: source.owner || raw.owner || null,
                        shareCapability: source.shareCapability || raw.shareCapability || null,
                        available: raw.available,
                        broken: raw.broken === true
                    };
                    if (!file.hash) continue;
                    const dedupeKey = file.hash || `id:${file.fileId}`;
                    const current = byKey.get(dedupeKey);
                    // Prefer a current-space manifest because it carries the
                    // stable object id, owner and sharing capability. A valid
                    // remote grant must also not be masked by an earlier
                    // same-hash row that has no grant.
                    if (!current || file.fileId && !current.fileId ||
                        file.shareCapability && !current.shareCapability) {
                        byKey.set(dedupeKey, file);
                    }
                }
                this._assetCache = [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
                return this._assetCache;
            })();
        }
        const all = await this._assetPromise;
        return all.filter((file) => this._assetMatchesKind(file, assetKind));
    }

    _assetMatchesKind(file, kind) {
        const normalized = String(kind || '').toLocaleLowerCase();
        if (!normalized || normalized === 'any' || normalized === 'file') return true;
        const mime = String(file.mimeType || '').toLocaleLowerCase();
        const extension = fileExtension(file.name);
        if (normalized === 'model') {
            return is3DModelType(mime, file.name);
        }
        if (normalized === 'audio') {
            return mime.startsWith('audio/') || AUDIO_EXTENSIONS.has(extension);
        }
        if (normalized === 'script') {
            return SCRIPT_EXTENSIONS.has(extension) ||
                ['application/javascript', 'text/javascript', 'application/typescript', 'text/typescript']
                    .includes(mime);
        }
        if (normalized === 'creator-script') {
            return ['js', 'mjs', 'cjs'].includes(extension)
                || ['application/javascript', 'text/javascript'].includes(mime);
        }
        if (normalized === 'media-screen') {
            return mime === 'application/pdf' || extension === 'pdf'
                || mime.startsWith('image/') || MEDIA_SCREEN_IMAGE_EXTENSIONS.has(extension)
                || mime.startsWith('video/') || MEDIA_SCREEN_VIDEO_EXTENSIONS.has(extension);
        }
        if (normalized === 'floor-media') {
            // The floor draws browser-decodable surface media only: no PDF
            // pages, and no HDR/EXR panoramas that only the skybox can decode.
            // This must match classifySpaceGridAsset, or the picker offers a
            // file the runtime then refuses.
            if (SKYBOX_IMAGE_EXTENSIONS.has(extension) || SKYBOX_IMAGE_MIMES.has(mime)) {
                return false;
            }
            return mime.startsWith('image/') || MEDIA_SCREEN_IMAGE_EXTENSIONS.has(extension)
                || mime.startsWith('video/') || MEDIA_SCREEN_VIDEO_EXTENSIONS.has(extension);
        }
        if (normalized === 'skybox-media') {
            return mime.startsWith('image/') || MEDIA_SCREEN_IMAGE_EXTENSIONS.has(extension)
                || SKYBOX_IMAGE_EXTENSIONS.has(extension)
                || mime.startsWith('video/') || MEDIA_SCREEN_VIDEO_EXTENSIONS.has(extension);
        }
        // Mime-prefix kinds accept 'image' and 'image/' alike; extension
        // fallbacks cover store-restored blobs whose mime degraded to
        // application/octet-stream.
        const prefix = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
        if (!prefix) return false;
        return mime.startsWith(`${prefix}/`)
            || (prefix === 'image' && MEDIA_SCREEN_IMAGE_EXTENSIONS.has(extension))
            || (prefix === 'video' && MEDIA_SCREEN_VIDEO_EXTENSIONS.has(extension));
    }

    _buildActionsControl(component, key, value, components, onChange = null) {
        const container = document.createElement('div');
        container.className = 'ce-actions';
        const actions = Array.isArray(value) ? value : [];
        if (!actions.length) {
            const empty = document.createElement('div');
            empty.className = 'ce-empty';
            empty.textContent = 'Nothing happens yet. Add an action.';
            container.appendChild(empty);
        } else {
            const sentence = document.createElement('div');
            sentence.className = 'ce-actions-sentence';
            sentence.textContent = this._describeActions(component, actions, components);
            container.appendChild(sentence);
        }
        actions.forEach((action, index) => {
            container.appendChild(this._buildActionCard(
                component, key, actions, action, index, components, onChange));
        });

        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'ce-btn';
        add.textContent = '+ Add Action';
        add.disabled = this.readOnly;
        add.addEventListener('click', () => {
            const next = [...actions, this._newAction(component, components)];
            if (onChange) onChange(next);
            else this._setProperty(component, key, next);
        });
        container.appendChild(add);
        return container;
    }

    /** Start from something useful already on this object, else a wait. */
    _newAction(owner, components) {
        const definitions = new Map(this._definitions(null).map((entry) => [entry.type, entry]));
        const others = asArray(components).filter((entry) => entry?.id && entry.id !== owner?.id);
        const on = (entry, action) => ({
            id: componentId(),
            ...action,
            target: { kind: 'component', objectId: 'self', componentId: entry.id }
        });
        const audio = others.find((entry) => entry.type === 'audio-source');
        const actor = others.find((entry) => usualAction(definitions.get(entry.type)));
        const visual = others.find((entry) => definitions.get(entry.type)?.category === 'Appearance');
        if (actor && actor !== audio) {
            return on(actor, {
                type: 'invoke-component-action',
                actionName: usualAction(definitions.get(actor.type)),
                args: {}
            });
        }
        if (audio) return on(audio, { type: 'toggle-audio' });
        if (visual) return on(visual, { type: 'toggle-component' });
        return { id: componentId(), type: 'wait', seconds: 1 };
    }

    _entityName(objectId) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(objectId);
        return entity ? getEntityDisplayName(entity) : 'another object';
    }

    /** The whole list in one line, such as "When clicked, turn on Light on Lamp". */
    _describeActions(owner, actions, components) {
        const properties = owner?.properties || {};
        const lead = owner?.type !== 'trigger' ? 'Then' : {
            message: 'When a message arrives',
            enter: 'When you enter',
            stay: 'While you stay',
            exit: 'When you leave'
        }[properties.event] || (properties.activation === 'single-click' ? 'When clicked' : 'When double-clicked');
        const definitions = new Map(this._definitions(null).map((entry) => [entry.type, entry]));
        const parts = actions.map((action) => {
            const verb = ACTION_TYPES.find(([type]) => type === action?.type)?.[1] || humanize(action?.type);
            const lower = verb.charAt(0).toLocaleLowerCase() + verb.slice(1);
            if (action?.type === 'wait') return `wait ${action.seconds} s`;
            const objectId = action?.target?.objectId;
            const elsewhere = !!objectId && objectId !== 'self';
            const place = elsewhere
                ? this._entityName(objectId)
                : this.targetKind === 'space' ? 'this space' : 'this object';
            if (action?.type === 'emit-message') return `send “${action.message}” to ${place}`;
            const listed = elsewhere ? this._componentsForTarget({ kind: 'object', id: objectId }) : asArray(components);
            const target = listed.find((entry) => entry?.id === action?.target?.componentId);
            const name = componentNames(listed, definitions).get(target?.id) || 'a missing component';
            if (AUDIO_ACTIONS.has(action?.type)) return `${lower} on ${place}`;
            if (action?.type === 'invoke-component-action') {
                const label = definitions.get(target?.type)?.actions?.[action.actionName]?.displayName
                    || humanize(action.actionName);
                return `run “${label}” from ${name} on ${place}`;
            }
            if (action?.type === 'set-property') {
                const schema = descriptorEntries(definitions.get(target?.type))
                    .find(([key]) => key === action.property)?.[1];
                return `change “${schema?.label || humanize(action.property)}” of ${name} on ${place}`;
            }
            return `${lower} ${name} on ${place}`;
        });
        return `${lead}, ${parts.join(', then ')}.`;
    }

    _buildActionCard(ownerComponent, propertyKey, actions, action, index, components, onChange = null) {
        const card = document.createElement('div');
        card.className = 'ce-action';
        const persistedAction = action;
        const actionKey = persistedAction.id || `${ownerComponent.id}:${index}`;
        const actionDraftKey = `${ownerComponent.id}:${propertyKey}:${actionKey}`;
        action = this._actionDrafts.get(actionDraftKey) || persistedAction;
        const replaceAction = (patch) => {
            const replacement = { ...action, ...patch };
            const next = actions.map((candidate, candidateIndex) => candidateIndex === index
                ? replacement
                : candidate);
            if (!actionEditorValueIsComplete(replacement)) {
                this._actionDrafts.set(actionDraftKey, replacement);
                this.render();
                return;
            }
            this._actionDrafts.delete(actionDraftKey);
            if (onChange) onChange(next);
            else this._setProperty(ownerComponent, propertyKey, next);
        };
        const replaceTarget = (patch) => replaceAction({
            target: { ...(action.target || {}), ...patch }
        });
        const definitions = new Map(this._definitions(null)
            .map((definition) => [definition.type, definition]));
        const externalObjectId = action.target?.objectId && action.target.objectId !== 'self'
            ? action.target.objectId : null;
        const targetComponents = externalObjectId
            ? this._componentsForTarget({ kind: 'object', id: externalObjectId })
            : this._externalActionTargets.has(actionKey) ? [] : components;
        const compatibleComponent = (candidate, actionType) => {
            if (AUDIO_ACTIONS.has(actionType)) return candidate.type === 'audio-source';
            if (actionType === 'set-property') {
                return descriptorEntries(definitions.get(candidate.type)).some(([, schema]) =>
                    !['actions', 'asset', 'curve', 'gradient', 'vector2', 'vector3', 'componentRef']
                        .includes(fieldType(schema)));
            }
            if (actionType === 'invoke-component-action') {
                return Object.keys(definitions.get(candidate.type)?.actions || {}).length > 0;
            }
            return true;
        };
        const candidatesForType = (actionType) => targetComponents.filter((candidate) =>
            typeof candidate?.id === 'string' && candidate.id
            && compatibleComponent(candidate, actionType));
        const preferredTarget = (actionType) => {
            const candidates = candidatesForType(actionType);
            return candidates.find((candidate) => candidate.id === action.target?.componentId)
                || candidates.find((candidate) => candidate.id !== ownerComponent.id)
                || null;
        };
        // Pointing a trigger at itself lets one click switch it off for good, so
        // that is only ever chosen by hand. With nothing else here to act on,
        // the action is meant for another object: ask which one.
        const awaitingObject = !externalObjectId && this._externalActionTargets.has(actionKey);
        const needsAnotherObject = (actionType) => awaitingObject
            || (this.targetKind === 'object'
                && !externalObjectId
                && COMPONENT_ACTIONS.has(actionType)
                && !preferredTarget(actionType)
                && candidatesForType(actionType).length > 0);
        const patchForType = (actionType) => {
            if (actionType === 'wait') {
                return {
                    type: actionType,
                    seconds: Number.isFinite(Number(action.seconds)) ? Number(action.seconds) : 1,
                    target: undefined
                };
            }
            if (actionType === 'emit-message') {
                return {
                    type: actionType,
                    message: typeof action.message === 'string' && action.message.trim()
                        ? action.message.trim()
                        : 'message',
                    target: {
                        ...(action.target || {}),
                        kind: 'object',
                        objectId: awaitingObject ? '' : action.target?.objectId || 'self',
                        componentId: undefined
                    }
                };
            }
            const targetComponent = preferredTarget(actionType);
            const elsewhere = needsAnotherObject(actionType);
            const patch = {
                type: actionType,
                target: {
                    ...(action.target || {}),
                    kind: 'component',
                    objectId: elsewhere ? '' : action.target?.objectId || 'self',
                    componentId: targetComponent?.id || ''
                }
            };
            const definition = targetComponent ? definitions.get(targetComponent.type) : null;
            if (actionType === 'set-property') {
                const properties = descriptorEntries(definition).filter(([, schema]) =>
                    !['actions', 'asset', 'curve', 'gradient', 'vector2', 'vector3', 'componentRef']
                        .includes(fieldType(schema)));
                patch.property = properties.some(([property]) => property === action.property)
                    ? action.property
                    : properties[0]?.[0] || '';
            } else if (actionType === 'invoke-component-action') {
                const availableActions = Object.keys(definition?.actions || {});
                patch.actionName = availableActions.includes(action.actionName)
                    ? action.actionName
                    : usualAction(definition);
                patch.args = isPlainRecord(action.args) ? action.args : {};
            }
            return patch;
        };

        const head = document.createElement('div');
        head.className = 'ce-action-head';
        const type = document.createElement('select');
        type.className = 'ce-select';
        type.setAttribute('aria-label', 'What to do');
        const names = componentNames(targetComponents, definitions);
        // What each component can do, by name. Sounds keep their own entries.
        let runs = '';
        for (const candidate of targetComponents) {
            const available = Object.entries(definitions.get(candidate?.type)?.actions || {});
            if (!candidate?.id || candidate.type === 'audio-source' || !available.length) continue;
            const group = document.createElement('optgroup');
            group.label = names.get(candidate.id);
            for (const [name, descriptor] of available) {
                const option = document.createElement('option');
                option.value = `${RUN_PREFIX}${candidate.id}:${name}`;
                option.textContent = descriptor?.displayName || humanize(name);
                group.appendChild(option);
                if (action.type === 'invoke-component-action' && action.actionName === name
                    && action.target?.componentId === candidate.id) runs = option.value;
            }
            type.appendChild(group);
        }
        for (const [value, label] of ACTION_TYPES) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            type.appendChild(option);
        }
        if (action.type && !ACTION_TYPES.some(([value]) => value === action.type)) {
            const unknown = document.createElement('option');
            unknown.value = action.type;
            unknown.textContent = `${humanize(action.type)} (unsupported)`;
            type.appendChild(unknown);
        }
        type.value = runs || action.type || 'toggle-audio';
        type.disabled = this.readOnly;
        type.addEventListener('change', () => {
            if (!type.value.startsWith(RUN_PREFIX)) {
                // Waiting has no target, so it also forgets an unanswered one.
                if (type.value === 'wait') this._externalActionTargets.delete(actionKey);
                else if (needsAnotherObject(type.value)) this._externalActionTargets.add(actionKey);
                replaceAction(patchForType(type.value));
                return;
            }
            const chosen = type.value.slice(RUN_PREFIX.length);
            const split = chosen.lastIndexOf(':');
            replaceAction({
                type: 'invoke-component-action',
                target: {
                    kind: 'component',
                    objectId: action.target?.objectId || 'self',
                    componentId: chosen.slice(0, split)
                },
                actionName: chosen.slice(split + 1),
                args: {}
            });
        });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'ce-btn danger';
        remove.textContent = 'Remove';
        remove.disabled = this.readOnly;
        remove.addEventListener('click', () => {
            this._externalActionTargets.delete(actionKey);
            this._actionDrafts.delete(actionDraftKey);
            const next = actions.filter((_, candidateIndex) => candidateIndex !== index);
            if (onChange) onChange(next);
            else this._setProperty(ownerComponent, propertyKey, next);
        });
        head.append(type, remove);
        card.appendChild(head);

        const grid = document.createElement('div');
        grid.className = 'ce-action-grid';
        const addRow = (labelText, control) => {
            const label = document.createElement('span');
            label.className = 'ce-action-label';
            label.textContent = labelText;
            grid.append(label, control);
        };

        if (action.type === 'wait') {
            const seconds = document.createElement('input');
            seconds.className = 'ce-input';
            seconds.type = 'number';
            seconds.min = '0';
            seconds.max = '86400';
            seconds.step = '0.05';
            seconds.value = Number.isFinite(Number(action.seconds)) ? String(action.seconds) : '1';
            seconds.disabled = this.readOnly;
            seconds.addEventListener('change', () => {
                const value = Number(seconds.value);
                if (Number.isFinite(value)) replaceAction({ seconds: value });
            });
            enableNumberScrub(seconds);
            addRow('Seconds', seconds);
            card.appendChild(grid);
            return card;
        }

        const scope = document.createElement('select');
        scope.className = 'ce-select';
        scope.append(
            new Option(this.targetKind === 'space' ? 'This space' : 'This object', 'self'),
            new Option('Another object…', 'object')
        );
        const usesExternalTarget = this._externalActionTargets.has(actionKey) ||
            (!!action.target?.objectId && action.target.objectId !== 'self');
        scope.value = usesExternalTarget ? 'object' : 'self';
        scope.disabled = this.readOnly;
        scope.addEventListener('change', () => {
            if (scope.value === 'self') this._externalActionTargets.delete(actionKey);
            else this._externalActionTargets.add(actionKey);
            replaceTarget({ objectId: scope.value === 'self' ? 'self' : '', componentId: '' });
        });
        addRow('On', scope);

        if (scope.value === 'object') {
            const object = buildTargetPicker({
                value: action.target?.objectId || '',
                label: 'Target object',
                options: () => [
                    { value: '', label: 'Choose an object' },
                    ...this._listSpaceEntities().map((entity) => ({
                        value: entity.id, label: this._entityOptionLabel(entity)
                    }))
                ],
                disabled: this.readOnly,
                allowCustom: true,
                onChange: (objectId) => replaceTarget({ objectId, componentId: '' })
            });
            addRow('Object', object.root);
        }

        const usesComponent = COMPONENT_ACTIONS.has(action.type);
        let targetComponent = null;
        if (usesComponent) {
            const candidates = candidatesForType(action.type);
            const pointAt = (componentId, objectId = null) => {
                const target = {
                    ...(action.target || {}),
                    componentId,
                    ...(objectId ? { objectId } : {})
                };
                const listed = objectId || externalObjectId
                    ? this._componentsForTarget({ kind: 'object', id: objectId || externalObjectId })
                    : components;
                const definition = definitions.get(listed.find((entry) => entry?.id === componentId)?.type);
                const keepsName = action.type !== 'invoke-component-action' || !definition
                    || Object.prototype.hasOwnProperty.call(definition.actions || {}, action.actionName);
                replaceAction({ target, ...(keepsName ? {} : { actionName: usualAction(definition), args: {} }) });
            };
            const picker = buildTargetPicker({
                value: action.target?.componentId || '',
                label: 'Target component',
                placeholder: 'Search components…',
                options: [
                    { value: '', label: candidates.length ? 'Choose a component' : 'No compatible components' },
                    ...candidates.map((candidate) => ({
                        value: candidate.id,
                        label: names.get(candidate.id)
                    }))
                ],
                disabled: this.readOnly,
                allowCustom: (componentId) => {
                    if (scope.value !== 'object') return false;
                    const known = this._componentsForTarget({ kind: 'object', id: externalObjectId })
                        .find((candidate) => candidate.id === componentId);
                    return !known || compatibleComponent(known, action.type);
                },
                onChange: (componentId) => pointAt(componentId)
            });
            const control = picker.root;
            control.classList.add('ce-component-target');
            control.title = 'Search by name, choose a component, or drag one here from any Properties window';
            const compatibleDrop = (payload) => {
                if (!payload) return false;
                if (scope.value === 'self'
                    && (!payload.target || sameComponentTarget(payload.target, this.target))) {
                    return candidates.some((candidate) => candidate.id === payload.componentId);
                }
                if (scope.value === 'self' && payload.target.kind !== 'object') return false;
                const dropTarget = payload.target?.kind === 'object'
                    ? payload.target : { kind: 'object', id: externalObjectId };
                const dropped = this._componentsForTarget(dropTarget)
                    .find((candidate) => candidate.id === payload.componentId);
                // Preserve IDs dropped from a target whose records are not available locally.
                if (!dropped) return true;
                return compatibleComponent(dropped, action.type);
            };
            control.addEventListener('dragover', (event) => {
                const payload = componentDragPayload(event.dataTransfer, this._draggedComponentId);
                if (this.readOnly || !payload) return;
                event.preventDefault();
                event.stopPropagation();
                const compatible = compatibleDrop(payload);
                if (event.dataTransfer) event.dataTransfer.dropEffect = compatible ? 'copy' : 'none';
                control.classList.toggle('drop-ready', compatible);
            });
            control.addEventListener('dragleave', () => control.classList.remove('drop-ready'));
            control.addEventListener('drop', (event) => {
                const payload = componentDragPayload(event.dataTransfer, this._draggedComponentId);
                if (this.readOnly || !payload) return;
                event.preventDefault();
                event.stopPropagation();
                control.classList.remove('drop-ready');
                if (!compatibleDrop(payload)) {
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(
                        'That component is not compatible with this action.', 2200);
                    return;
                }
                // A component from another object brings that object with it.
                const external = payload.target?.kind === 'object'
                    && (scope.value === 'object' || !sameComponentTarget(payload.target, this.target));
                pointAt(payload.componentId, external ? payload.target.id : null);
            });
            addRow('Component', control);
            targetComponent = targetComponents.find((candidate) => candidate.id === picker.value) || null;
        }

        if (action.type === 'set-property') {
            const definition = targetComponent
                ? definitions.get(targetComponent.type)
                : null;
            const properties = descriptorEntries(definition);
            let propertyControl;
            if (definition) {
                propertyControl = document.createElement('select');
                propertyControl.className = 'ce-select';
                propertyControl.appendChild(new Option('Choose a property', ''));
                for (const [key, schema] of properties) {
                    // Structured types have no action-value editor yet: the
                    // text fallback would store a string the registry always
                    // rejects, so keep them out of the dropdown entirely.
                    if (['actions', 'asset', 'curve', 'gradient', 'vector2', 'vector3', 'componentRef']
                        .includes(fieldType(schema))) continue;
                    propertyControl.appendChild(new Option(schema.label || humanize(key), key));
                }
            } else {
                propertyControl = document.createElement('input');
                propertyControl.className = 'ce-input';
                propertyControl.type = 'text';
                propertyControl.placeholder = 'Property name';
            }
            propertyControl.value = action.property || '';
            propertyControl.disabled = this.readOnly;
            propertyControl.addEventListener('change', () => replaceAction({ property: propertyControl.value }));
            addRow('Property', propertyControl);

            const propertySchema = properties.find(([property]) => property === action.property)?.[1] || {};
            const valueControl = this._buildActionValueControl(action.value, propertySchema, (nextValue) => {
                replaceAction({ value: nextValue });
            });
            addRow('Value', valueControl);
        } else if (action.type === 'invoke-component-action') {
            const definition = targetComponent
                ? definitions.get(targetComponent.type)
                : null;
            const availableActions = Object.entries(definition?.actions || {});
            let actionControl;
            if (definition) {
                actionControl = document.createElement('select');
                actionControl.className = 'ce-select';
                actionControl.appendChild(new Option(
                    availableActions.length ? 'Choose an action' : 'No callable actions',
                    ''
                ));
                for (const [name, descriptor] of availableActions) {
                    actionControl.appendChild(new Option(
                        descriptor?.displayName || humanize(name),
                        name
                    ));
                }
                if (action.actionName && !availableActions.some(([name]) => name === action.actionName)) {
                    actionControl.appendChild(new Option(`${action.actionName} (missing)`, action.actionName));
                }
            } else {
                actionControl = document.createElement('input');
                actionControl.className = 'ce-input';
                actionControl.type = 'text';
                actionControl.placeholder = 'Action name';
                actionControl.addEventListener('keydown', (event) => event.stopPropagation());
            }
            actionControl.value = action.actionName || '';
            actionControl.disabled = this.readOnly;
            actionControl.addEventListener('change', () => replaceAction({
                actionName: actionControl.value.trim()
            }));
            // The list at the top already offers a known component's actions.
            if (!runs) addRow('Action', actionControl);

            const args = this._buildJSONControl(action.args || {}, (nextValue) => {
                replaceAction({ args: nextValue });
            }, '{ "state": "open" }');
            args.disabled = this.readOnly;
            const more = document.createElement('details');
            more.className = 'ce-action-args';
            more.open = Object.keys(action.args || {}).length > 0;
            const moreLabel = document.createElement('summary');
            moreLabel.textContent = 'More';
            const argsLabel = document.createElement('div');
            argsLabel.className = 'ce-action-label';
            argsLabel.textContent = 'Arguments (JSON)';
            more.append(moreLabel, argsLabel, args);
            grid.appendChild(more);
        } else if (action.type === 'emit-message') {
            const message = document.createElement('input');
            message.className = 'ce-input';
            message.type = 'text';
            message.placeholder = 'Message name';
            message.value = action.message || '';
            message.disabled = this.readOnly;
            message.addEventListener('keydown', (event) => event.stopPropagation());
            message.addEventListener('change', () => replaceAction({ message: message.value.trim() }));
            addRow('Message', message);
        }
        card.appendChild(grid);
        return card;
    }

    _supportsVisualGraphEditor() {
        return !this.readOnly
            && typeof this._api()?.openVisualGraphEditor === 'function';
    }

    _buildVisualGraphControl(component, key, value) {
        const container = document.createElement('div');
        container.className = 'ce-visual-graph';

        const summary = document.createElement('div');
        summary.className = 'ce-visual-graph-summary';
        if (!value) {
            summary.textContent =
                'No graph yet. The node editor is the easiest way to build one.';
        } else {
            const nodes = Array.isArray(value?.nodes) ? value.nodes : [];
            const events = nodes.filter((node) => node?.type === 'event').length;
            const validation = validateCreatorGraph(value, component.properties?.quotas);
            const state = validation.valid
                ? 'valid'
                : `${validation.errors.length} issue${validation.errors.length === 1 ? '' : 's'}`;
            summary.textContent =
                `${nodes.length} node${nodes.length === 1 ? '' : 's'} · ${events} event${events === 1 ? '' : 's'} · ${state}`;
            if (!validation.valid) summary.classList.add('invalid');
        }
        container.appendChild(summary);

        const actions = document.createElement('div');
        actions.className = 'ce-visual-graph-actions';
        if (this._supportsVisualGraphEditor()) {
            const open = document.createElement('button');
            open.type = 'button';
            open.className = 'ce-btn primary';
            open.textContent = value ? 'Open graph editor' : 'Create graph';
            open.addEventListener('click', () => {
                this._api()?.openVisualGraphEditor?.(this.target, component.id);
            });
            actions.appendChild(open);
        }
        if (value && !this.readOnly) {
            const clear = document.createElement('button');
            clear.type = 'button';
            clear.className = 'ce-btn danger';
            clear.textContent = 'Clear graph';
            clear.addEventListener('click', () => this._setProperty(component, key, null));
            actions.appendChild(clear);
        }
        if (actions.children.length) container.appendChild(actions);

        const advanced = document.createElement('details');
        advanced.className = 'ce-visual-graph-advanced';
        const label = document.createElement('summary');
        label.textContent = 'Edit as JSON';
        advanced.appendChild(label);
        advanced.appendChild(this._buildJSONControl(value, (nextValue) => {
            this._setProperty(component, key, nextValue);
        }, '{ "version": 1, "nodes": [] }'));
        container.appendChild(advanced);
        return container;
    }

    /** `problemWith` can refuse a parsed value; the typed text then stays put. */
    _buildJSONControl(value, onChange, placeholder = '', rows = 4, problemWith = null) {
        const control = document.createElement('textarea');
        control.className = 'ce-textarea';
        control.rows = Math.max(2, Math.round(Number(rows) || 4));
        control.placeholder = placeholder || '{}';
        try {
            control.value = JSON.stringify(value ?? null, null, 2);
        } catch {
            control.value = '';
        }
        control.disabled = this.readOnly;
        control.addEventListener('keydown', (event) => event.stopPropagation());
        control.addEventListener('input', () => control.setCustomValidity?.(''));
        control.addEventListener('change', () => {
            let parsed;
            let problem = null;
            try {
                parsed = JSON.parse(control.value);
                problem = problemWith?.(parsed) || null;
            } catch {
                problem = 'Enter valid JSON.';
            }
            control.setCustomValidity?.(problem || '');
            if (problem) control.reportValidity?.();
            else onChange(parsed);
        });
        return control;
    }

    _buildActionValueControl(value, schema, onChange) {
        const type = fieldType(schema, value);
        let control;
        if (type === 'boolean') {
            control = document.createElement('input');
            control.type = 'checkbox';
            control.className = 'ce-checkbox';
            control.checked = value === true;
            control.addEventListener('change', () => onChange(control.checked));
        } else if (type === 'color') {
            return this._buildColorControl(
                value,
                onChange,
                null,
                { alpha: schema.alpha !== false }
            );
        } else if (type === 'range-number') {
            return this._buildRangeNumberControl(value, schema, onChange);
        } else if (type === 'number' || type === 'integer' || type === 'direction3d') {
            control = document.createElement('input');
            control.type = 'number';
            control.className = 'ce-input';
            control.value = Number.isFinite(Number(value)) ? String(value) : '';
            if (schema.min !== undefined) control.min = schema.min;
            if (schema.max !== undefined) control.max = schema.max;
            if (schema.step !== undefined) control.step = schema.step;
            control.addEventListener('change', () => {
                const next = type === 'integer' ? Number.parseInt(control.value, 10) : Number(control.value);
                if (Number.isFinite(next)) onChange(next);
            });
            enableNumberScrub(control, { integer: type === 'integer' });
        } else if (type === 'enum') {
            control = document.createElement('select');
            control.className = 'ce-select';
            for (const [optionValue, optionLabel] of optionEntries(schema)) {
                control.appendChild(new Option(optionLabel, optionValue));
            }
            control.value = value ?? '';
            control.addEventListener('change', () => {
                const selected = optionEntries(schema).find(([optionValue]) => String(optionValue) === control.value);
                onChange(selected ? selected[0] : control.value);
            });
        } else {
            control = document.createElement('input');
            control.type = 'text';
            control.className = 'ce-input';
            control.value = value ?? '';
            control.addEventListener('keydown', (event) => event.stopPropagation());
            control.addEventListener('change', () => onChange(control.value));
        }
        control.disabled = this.readOnly;
        return control;
    }

    async _mutate(operation, successMessage = null, { focusComponentId = null } = {}) {
        if (this.readOnly || this._destroyed) return;
        const before = this._components();
        const expectedRevision = this._revision;
        this._mutationExpectedRevision = expectedRevision;
        this._suppressComponentRender++;
        try {
            const result = await operation(expectedRevision);
            if (result === false || result === null) throw new Error('The component change was rejected.');
            this.mutationError = null;
            const acceptedAfterRevision = this._api().getComponentRevision?.(this.target) || null;
            this._registerComponentUndo(
                before,
                this._components(),
                String(successMessage || 'edit component').toLocaleLowerCase(),
                {
                    beforeRevision: expectedRevision,
                    afterRevision: acceptedAfterRevision
                }
            );
            if (successMessage) {
                this.grid.modules.get('core.ui')?.api?.showNotification?.(successMessage, 1800);
            }
        } catch (error) {
            console.error('[ComponentEditor] Component change failed:', error);
            this.mutationError = error?.message || 'The component change could not be applied.';
            this.grid.modules.get('core.ui')?.api?.showNotification?.(this.mutationError, 3000);
        } finally {
            this._mutationExpectedRevision = null;
            this._suppressComponentRender--;
        }
        await this._focusSettled();
        this._renderAfterEdit();
        if (focusComponentId) {
            for (const handle of this.root?.querySelectorAll?.('.ce-drag-handle') || []) {
                if (handle.parentNode?.parentNode?.dataset?.componentId !== focusComponentId) continue;
                handle.focus?.();
                break;
            }
        }
    }

    _registerComponentUndo(before, after, label = 'edit component', {
        beforeRevision = null,
        afterRevision = null
    } = {}) {
        if (!Array.isArray(before) || !Array.isArray(after)
            || JSON.stringify(before) === JSON.stringify(after)) return false;
        const componentsApi = typeof this._api === 'function'
            ? this._api()
            : this.apiOverride || this.grid.modules.get('core.components')?.api;
        const ui = this.grid.modules.get('core.ui');
        if (typeof componentsApi?.restoreComponentsSnapshot !== 'function'
            || typeof ui?.api?.registerUndo !== 'function') return false;
        const target = cloneJSON(this.target, this.target);
        const beforeSnapshot = cloneJSON(before, []);
        const afterSnapshot = cloneJSON(after, []);
        let undoExpectedRevision = afterRevision;
        let redoExpectedRevision = null;
        const restore = async (snapshot, expectedRevision) => {
            const currentRevision = componentsApi.getComponentRevision?.(target) || null;
            if (expectedRevision && currentRevision !== expectedRevision) {
                const error = new Error(
                    'The component graph changed after this history entry was recorded.'
                );
                error.code = 'COMPONENT_REVISION_CONFLICT';
                throw error;
            }
            const restored = await componentsApi.restoreComponentsSnapshot(
                target,
                snapshot,
                expectedRevision ? { expectedRevision } : {}
            );
            if (restored === false || restored === null) {
                throw new Error('The component history snapshot was rejected.');
            }
            return componentsApi.getComponentRevision?.(target) || null;
        };
        return ui.api.registerUndo({
            label,
            undo: async () => {
                redoExpectedRevision = await restore(beforeSnapshot, undoExpectedRevision);
                return true;
            },
            redo: async () => {
                undoExpectedRevision = await restore(afterSnapshot, redoExpectedRevision || beforeRevision);
                return true;
            }
        });
    }

    _copyComponent(component, displayName) {
        try {
            const payload = storeComponentClipboard(component);
            const text = JSON.stringify(payload, null, 2);
            try {
                const write = globalThis.navigator?.clipboard?.writeText?.(text);
                if (write && typeof write.catch === 'function') write.catch(() => {});
            } catch {
                // The in-app clipboard remains available when browser or
                // Electron system-clipboard permission is denied.
            }
            this.mutationError = null;
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `${displayName || 'Component'} copied`,
                1800
            );
        } catch (error) {
            this.mutationError = error?.message || 'The component could not be copied.';
            this.grid.modules.get('core.ui')?.api?.showNotification?.(this.mutationError, 3000);
            this.render();
        }
    }

    async _readClipboardPayload() {
        const inApp = readComponentClipboard();
        if (inApp) return inApp;
        const readText = globalThis.navigator?.clipboard?.readText;
        if (typeof readText !== 'function') {
            throw new Error('Copy a component in Grid before pasting it.');
        }
        let text;
        try {
            text = await readText.call(globalThis.navigator.clipboard);
        } catch {
            throw new Error('Clipboard access was denied. Copy a component in Grid first.');
        }
        return parseComponentClipboardPayload(text);
    }
}

/**
 * Schema editor for one unattached component draft.
 *
 * Draft edits are deliberately local: no component runtime is created and no
 * object, space, history, or persistence boundary is touched. The Component
 * List serializes the resulting record through the ordinary versioned
 * component clipboard path only when the user starts a drag.
 */
export class ComponentDraftEditor extends ComponentEditor {
    constructor(grid, {
        definition,
        component,
        targetKind = definition?.targets?.includes?.('object') ? 'object'
            : definition?.targets?.[0] || 'object',
        onChange = null
    } = {}) {
        super(grid, {
            target: {
                kind: targetKind,
                id: `component-list-draft:${String(component?.id || definition?.type || 'unknown')}`
            },
            targetKind
        });
        this.definition = definition || null;
        this.component = cloneJSON(component, null);
        this.onDraftChange = typeof onChange === 'function' ? onChange : null;
    }

    build() {
        ComponentEditor.injectStyles();
        this.root = document.createElement('div');
        this.root.className = 'component-editor component-draft-editor';
        this.root.setAttribute('data-grid-file-drop', '');
        this.render();
        return this.root;
    }

    getComponent() {
        return cloneJSON(this.component, null);
    }

    setEnabled(enabled) {
        if (!this.component) return false;
        this.component = { ...this.component, enabled: enabled !== false };
        this._publishDraft();
        return true;
    }

    // The base class owns render(); overriding the content step keeps the
    // draft editor inside the same scroll-preserving rebuild.
    _renderContent() {
        const definition = this.definition;
        const component = this.component;
        if (!definition || !component) {
            this.root.replaceChildren(this._message(
                'warning',
                'This component definition is no longer available.'
            ));
            return;
        }

        const fragment = document.createDocumentFragment();
        let validation = null;
        try {
            validation = this._api()?.validateComponent?.(component, this.targetKind);
        } catch (error) {
            validation = [{ message: error?.message || 'Draft validation failed.' }];
        }
        for (const message of validationMessages(validation)) {
            fragment.appendChild(this._message(message.kind, message.text));
        }

        const visibleProperties = {
            ...(definition.defaultProperties || {}),
            ...(component.properties || {})
        };
        const entries = descriptorEntries(definition).filter(([, schema]) =>
            fieldIsVisible(schema, visibleProperties));
        if (!entries.length) {
            const empty = document.createElement('div');
            empty.className = 'ce-empty';
            empty.textContent = 'This component has no editable default properties.';
            fragment.appendChild(empty);
        }
        this._appendFieldSections(fragment, component, definition, entries, [component]);
        this.root.replaceChildren(fragment);
    }

    _components() {
        return this.component ? [cloneJSON(this.component, this.component)] : [];
    }

    _componentsForTarget(target) {
        if (editorTargetKey(target) === editorTargetKey(this.target)) {
            return this.component ? [this.component] : [];
        }
        return super._componentsForTarget(target);
    }

    _runtimeState() {
        return null;
    }

    // Drafts have no live target for the graph editor window to bind to.
    _supportsVisualGraphEditor() {
        return false;
    }

    _setProperty(_component, key, value) {
        if (this._destroyed || !this.component) return;
        this.component = {
            ...this.component,
            properties: {
                ...(this.component.properties || {}),
                [key]: cloneJSON(value, value)
            }
        };
        this._publishDraft();
        this.render();
    }

    _setProperties(_component, updates) {
        if (this._destroyed || !this.component) return;
        this.component = {
            ...this.component,
            properties: {
                ...(this.component.properties || {}),
                ...cloneJSON(updates, updates)
            }
        };
        this._publishDraft();
        this.render();
    }

    _previewProperty(_component, key, value, { final = false } = {}) {
        if (this._destroyed || !this.component) return;
        this.component = {
            ...this.component,
            properties: {
                ...(this.component.properties || {}),
                [key]: cloneJSON(value, value)
            }
        };
        this._publishDraft();
        if (final) this.render();
    }

    _publishDraft() {
        this.onDraftChange?.(cloneJSON(this.component, null));
    }
}
