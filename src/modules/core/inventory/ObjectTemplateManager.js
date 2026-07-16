import * as THREE from 'three';

export const OBJECT_TEMPLATE_STORE_VERSION = 1;

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const UNSUPPORTED_TEMPLATE_TYPES = new Set([
    'core:avatar',
    'core:window',
    'core:module'
]);

function cloneJSON(value, fallback = null) {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function freshId(prefix = 'template') {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function finiteNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function stripStaleCapabilities(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return value;
    seen.add(value);
    if (!Array.isArray(value)) delete value.shareCapability;
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
        stripStaleCapabilities(child, seen);
    }
    return value;
}

export function collectTemplateHashes(value, into = new Set(), seen = new WeakSet()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return into;
    seen.add(value);
    if (!Array.isArray(value)) {
        const hash = String(value.hash || '').toLowerCase();
        if (HASH_PATTERN.test(hash)) into.add(hash);
    }
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
        collectTemplateHashes(child, into, seen);
    }
    return into;
}

export function findExternalTemplateTargets(components) {
    const targets = new Set();
    const visit = (value, seen = new WeakSet()) => {
        if (!value || typeof value !== 'object' || seen.has(value)) return;
        seen.add(value);
        if (!Array.isArray(value) && value.target && typeof value.target === 'object') {
            const objectId = value.target.objectId;
            if (typeof objectId === 'string' && objectId && objectId !== 'self') {
                targets.add(objectId);
            }
        }
        for (const child of Array.isArray(value) ? value : Object.values(value)) visit(child, seen);
    };
    visit(components);
    return [...targets];
}

export function canCreateObjectTemplate(entity) {
    if (!entity || typeof entity.type !== 'string') return false;
    if (UNSUPPORTED_TEMPLATE_TYPES.has(entity.type)) return false;
    if (entity.data?.transient || entity.data?.generated || entity.data?.parentDir) return false;
    return true;
}

export function captureObjectTemplate(entity, {
    id = freshId(),
    now = Date.now(),
    name = null
} = {}) {
    if (!canCreateObjectTemplate(entity)) {
        throw new Error('This object type cannot be saved as a template');
    }
    const externalTargets = findExternalTemplateTargets(entity.data?.components);

    const data = cloneJSON(entity.data || {}, {});
    for (const key of [
        'id', 'owner', 'position', 'rotation', 'scale', 'transient', 'parentDir',
        'childId', 'generated', 'state', 'transferState', 'available', 'layerId',
        'spaceId', 'targetLayer', 'preparing'
    ]) delete data[key];
    stripStaleCapabilities(data);
    data.rotation = {
        x: Number(entity.rotation?.x) || 0,
        y: Number(entity.rotation?.y) || 0,
        z: Number(entity.rotation?.z) || 0
    };
    data.scale = {
        x: finiteNumber(entity.scale?.x, 1),
        y: finiteNumber(entity.scale?.y, 1),
        z: finiteNumber(entity.scale?.z, 1)
    };

    const fallbackName = data.name || entity.type.split(':').at(-1) || 'Object';
    return {
        version: 1,
        id,
        name: String(name || fallbackName).trim().slice(0, 160) || 'Untitled Object',
        type: entity.type,
        createdAt: now,
        updatedAt: now,
        externalTargets,
        data
    };
}

export function normalizeObjectTemplate(raw) {
    if (!raw || raw.version !== 1 || typeof raw.id !== 'string' || !raw.id ||
        typeof raw.type !== 'string' || !raw.type || !raw.data ||
        typeof raw.data !== 'object' || Array.isArray(raw.data)) return null;
    const data = cloneJSON(raw.data, null);
    if (!data) return null;
    stripStaleCapabilities(data);
    return {
        version: 1,
        id: raw.id,
        name: String(raw.name || raw.data.name || raw.type.split(':').at(-1) || 'Object')
            .trim().slice(0, 160) || 'Untitled Object',
        type: raw.type,
        createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
        updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
        externalTargets: Array.isArray(raw.externalTargets)
            ? [...new Set(raw.externalTargets.filter((value) =>
                typeof value === 'string' && value && value !== 'self'))]
            : findExternalTemplateTargets(data.components),
        data
    };
}

export class ObjectTemplateManager {
    constructor(grid) {
        this.grid = grid;
        this.templates = [];
        this.loaded = false;
        this._saving = Promise.resolve();
    }

    async init(previousState = null) {
        if (Array.isArray(previousState?.templates)) {
            this.templates = previousState.templates
                .map(normalizeObjectTemplate)
                .filter(Boolean);
            this.loaded = true;
            return;
        }
        const stored = await this.grid.modules.get('core.storage')?.api
            ?.readFile?.(this._storeFilename());
        if (stored?.version === OBJECT_TEMPLATE_STORE_VERSION && Array.isArray(stored.templates)) {
            this.templates = stored.templates.map(normalizeObjectTemplate).filter(Boolean);
        }
        this.loaded = true;
        console.log(`[Templates] Loaded ${this.templates.length} object template(s)`);
    }

    destroy() {
        this.loaded = false;
    }

    _storeFilename() {
        const key = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || '';
        const safe = key.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || 'default';
        return `object_templates_${safe}.json`;
    }

    async _save() {
        const snapshot = cloneJSON(this.templates, []);
        this._saving = this._saving.then(() =>
            this.grid.modules.get('core.storage')?.api?.saveFile?.(this._storeFilename(), {
                version: OBJECT_TEMPLATE_STORE_VERSION,
                templates: snapshot
            })
        ).catch((error) => console.warn('[Templates] Save failed:', error));
        await this._saving;
    }

    async _changed() {
        this.grid.modules.emit('templates:changed', {});
        await this._save();
    }

    list() {
        return this.templates.map((template) => cloneJSON(template));
    }

    get(id) {
        return this.templates.find((template) => template.id === id) || null;
    }

    canCapture(entity) {
        return canCreateObjectTemplate(entity);
    }

    async createFromEntity(entity, name = null) {
        const template = captureObjectTemplate(entity, { name });
        const files = this.grid.modules.get('core.files')?.api;
        const missing = [];
        for (const hash of collectTemplateHashes(template.data)) {
            if (!await files?.hasBlobFor?.(hash)) missing.push(hash);
        }
        if (missing.length) {
            throw new Error(
                `Download this object's ${missing.length} referenced asset${missing.length === 1 ? '' : 's'} first`
            );
        }
        this.templates.unshift(template);
        await this._changed();
        return cloneJSON(template);
    }

    async rename(id, name) {
        const template = this.get(id);
        const clean = String(name || '').trim().slice(0, 160);
        if (!template || !clean || template.name === clean) return false;
        template.name = clean;
        template.updatedAt = Date.now();
        await this._changed();
        return true;
    }

    async remove(id) {
        const index = this.templates.findIndex((template) => template.id === id);
        if (index < 0) return false;
        this.templates.splice(index, 1);
        await this._changed();
        return true;
    }

    collectHashes(into = new Set()) {
        for (const template of this.templates) collectTemplateHashes(template.data, into);
        return into;
    }

    async instantiate(id, position = null) {
        const template = this.get(id);
        if (!template) throw new Error('That object template is no longer available');
        const entities = this.grid.modules.get('core.entities')?.api;
        if (!(entities?.getTypes?.() || []).includes(template.type)) {
            throw new Error(`The object type '${template.type}' is not installed`);
        }

        let data = cloneJSON(template.data, {});
        data = await this.grid.modules.get('core.files')?.api
            ?.prepareManifestForCurrentSpace?.(data) || data;
        delete data.id;
        delete data.owner;
        data.position = position || this._positionInFront();
        if (Array.isArray(data.components)) {
            data.components = this.grid.modules.get('core.components')?.api
                ?.cloneComponents?.(data.components) || cloneJSON(data.components, []);
        }

        const ui = this.grid.modules.get('core.ui')?.api;
        if (ui?.spawnEntityFromData) {
            const entity = await ui.spawnEntityFromData(template.type, data, 'place template');
            this._notifyExternalTargets(template, entity);
            return entity;
        }
        const entity = await entities.spawn(template.type, data);
        if (entity) this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
        this._notifyExternalTargets(template, entity);
        return entity;
    }

    _notifyExternalTargets(template, entity) {
        if (!entity || !template.externalTargets?.length) return;
        const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        const unresolved = template.externalTargets.filter((id) =>
            !(activeIds instanceof Set ? activeIds.has(id) :
                this.grid.modules.get('core.entities')?.api?.get?.(id)));
        if (!unresolved.length) return;
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            `Placed with ${unresolved.length} unresolved external action ` +
            `target${unresolved.length === 1 ? '' : 's'}`,
            4000
        );
    }

    _positionInFront() {
        const scene = this.grid.modules.get('core.scene');
        if (!scene?.camera) return { x: 0, y: 1, z: -3 };
        const direction = scene.camera.getWorldDirection(new THREE.Vector3());
        const position = scene.camera.position.clone().addScaledVector(direction, 3);
        return { x: position.x, y: Math.max(position.y, 0.5), z: position.z };
    }
}
