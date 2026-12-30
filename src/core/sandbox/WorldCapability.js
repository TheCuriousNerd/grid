// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// This broker deliberately uses the active-world UI and component transaction
// boundaries. Never return an Entity, module facade, registry, or authored data.
const PRIMITIVES = new Set(['core:cube', 'core:sphere', 'core:pyramid', 'core:cylinder', 'core:plane', 'core:capsule', 'core:torus']);
const PRESENTATION = {
    flatlandPresentation: ['ground', 'default'],
    color: 'color', opacity: [0, 1], wireframe: 'boolean', rotate: 'boolean',
    rotateX: 'boolean', rotateZ: 'boolean', bob: 'boolean', rotationSpeed: [0, 360]
};
const COMPONENTS = {
    light: { lightType: ['point', 'spot'], color: 'color', intensity: [0, 20], distance: [0.1, 100], angle: [1, 90], penumbra: [0, 1] },
    'material-surface': {
        tint: 'color', emissive: 'color', emissiveIntensity: [0, 10], roughness: [0, 1], metalness: [0, 1], opacity: [0, 1], wireframe: 'boolean',
        mode: ['standard', 'surface-shader'],
        shaderPreset: ['hologram', 'pulse', 'scanlines', 'iridescent', 'posterize', 'marble', 'contours', 'energy-grid', 'plasma', 'stone', 'dirt', 'grass', 'water', 'wood', 'floorboards'],
        shaderIntensity: [0, 4], shaderScale: [0.1, 20], shaderSpeed: [0, 4], shaderColorA: 'color', shaderColorB: 'color', syncTime: 'boolean',
        shaderRotation: [0, 360], shaderRelief: [0, 1], shaderUsePresetPalette: 'boolean',
        overrideBaseColor: 'boolean', overrideEmissive: 'boolean', overrideRoughness: 'boolean', overrideMetalness: 'boolean'
    }
};
function fields(value, allowed, required = []) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
        Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.includes(key) ||
            Object.getOwnPropertyDescriptor(value, key)?.enumerable !== true ||
            !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')) ||
        required.some(key => !Object.hasOwn(value, key))) {
        throw new Error('Invalid sandbox world arguments');
    }
}
function boundedString(value, max, label, empty = false) {
    if (typeof value !== 'string' || value.length > max || (!empty && !value.trim())) throw new Error(`Invalid ${label}`);
    return value;
}
function vector(value, min, max, partial = false) {
    fields(value, ['x', 'y', 'z'], partial ? [] : ['x', 'y', 'z']);
    if (!Object.keys(value).length || Object.values(value).some(part => typeof part !== 'number' || !Number.isFinite(part) || part < min || part > max)) {
        throw new Error('Invalid bounded world vector');
    }
    return { ...value };
}
function propertyValid(value, rule) {
    return rule === 'color' ? typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
        : rule === 'boolean' ? typeof value === 'boolean'
        : typeof rule?.[0] === 'number' ? typeof value === 'number' && Number.isFinite(value) && value >= rule[0] && value <= rule[1]
        : Array.isArray(rule) && rule.includes(value);
}
function properties(value, schema, allowEmpty = false) {
    fields(value, Object.keys(schema));
    if ((!allowEmpty && !Object.keys(value).length) || Object.entries(value).some(([key, part]) => !propertyValid(part, schema[key]))) {
        throw new Error('Invalid sandbox world properties');
    }
    return { ...value };
}
function safeProperties(value, schema) {
    return Object.fromEntries(Object.entries(value || {}).filter(([key, part]) => Object.hasOwn(schema, key) && propertyValid(part, schema[key])));
}
function safeVector(value) {
    if (!value || !['x', 'y', 'z'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key]))) return null;
    return { x: value.x, y: value.y, z: value.z };
}

export function createWorldCapability({ grid, ctx, moduleId, isCurrent, emit }) {
    const sessionOwner = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
    const controller = new AbortController();
    let disposed = false;
    let created = 0;
    const observed = new Set();
    let observedWorld = null;
    let worldEpoch = 0;
    const subscriptions = [];
    const module = id => grid.modules.get(id)?.api;
    const current = () => !disposed && !controller.signal.aborted && !ctx.signal.aborted && isCurrent() === true &&
        typeof sessionOwner === 'string' && sessionOwner.length > 0 && module('core.users')?.getCurrentUser?.()?.publicKey === sessionOwner;
    const check = () => { if (!current()) throw new Error('Sandbox world generation revoked'); };
    const layer = () => {
        const id = module('core.spaces')?.getActiveLayer?.();
        if (!Number.isSafeInteger(id)) throw new Error('Active world unavailable');
        return id;
    };
    const permitted = action => {
        check();
        if (module('core.permissions')?.can?.(action, { layerId: layer() }) !== true) throw new Error('World permission denied');
    };
    const ui = () => {
        check();
        const api = module('core.ui');
        if (typeof api?.inspectActiveWorld !== 'function') throw new Error('Active-world API unavailable');
        return api;
    };
    const worldIdentity = () => {
        const spaces = module('core.spaces');
        const activeLayer = layer();
        const layers = spaces?.getLayers?.();
        if (!(layers instanceof Map) || !layers.has(activeLayer)) throw new Error('Active world identity unavailable');
        const spaceId = layers.get(activeLayer);
        // Empty personal layers have a real active layer but no space ID yet.
        if (spaceId !== null && (typeof spaceId !== 'string' || !spaceId)) throw new Error('Active world identity unavailable');
        const context = spaces?.getContext?.();
        return JSON.stringify([activeLayer, spaceId, context?.type, context?.owner, context?.targetLayer]);
    };
    // The epoch also catches A→B→A transitions while an asynchronous edit is
    // pending, even when the same layer and space identity return.
    const worldKey = () => JSON.stringify([worldEpoch, worldIdentity()]);
    const inspect = id => ui().inspectActiveWorld({ entityId: id, limit: 1 })?.entities?.find(entity => entity.id === id);
    const editable = (id, deleting = false) => {
        boundedString(id, 160, 'entity ID');
        permitted('entity:view');
        const summary = inspect(id);
        if (!summary || !PRIMITIVES.has(summary.type) || summary.owner !== sessionOwner || summary[deleting ? 'canDelete' : 'canModify'] !== true) {
            throw new Error('Choose an owned, editable primitive in the active world');
        }
        // The summary and UI mutation repeat object mutationAccess checks. An
        // explicit layer check also refuses a missing permissions dependency.
        const entity = module('core.entities')?.get?.(id);
        if (!entity || entity.data?.owner !== sessionOwner ||
            module('core.permissions')?.can?.(deleting ? 'entity:delete' : 'entity:modify', {
                layerId: layer(), targetOwnerId: sessionOwner, targetAccess: entity.data?.mutationAccess ?? null
            }) !== true) throw new Error('World permission denied');
        return summary;
    };
    const safeComponents = list => (Array.isArray(list) ? list : [])
        .filter(component => component && Object.hasOwn(COMPONENTS, component.type)).slice(0, 16).map(component => ({
            id: String(component.id || '').slice(0, 160), type: component.type, enabled: component.enabled !== false,
            properties: safeProperties(component.properties, COMPONENTS[component.type])
        }));
    const snapshot = entity => entity ? {
        id: String(entity.id || '').slice(0, 160), type: String(entity.type || '').slice(0, 160), name: String(entity.name || '').slice(0, 120),
        position: safeVector(entity.position), rotation: safeVector(entity.rotation), scale: safeVector(entity.scale),
        appearance: safeProperties(entity.appearance, PRESENTATION), motion: safeProperties(entity.motion, PRESENTATION),
        components: safeComponents(entity.components), visible: entity.visible === true,
        owned: entity.owner === sessionOwner, canModify: entity.owner === sessionOwner && PRIMITIVES.has(entity.type) && entity.canModify === true,
        canDelete: entity.owner === sessionOwner && PRIMITIVES.has(entity.type) && entity.canDelete === true
    } : null;
    const changed = (kind, entityId) => {
        if (current()) try { emit?.('world.changed', { kind, entityId }); } catch { /* Authored commit already succeeded. */ }
    };
    const invoke = (api, name, ...args) => {
        if (typeof api[name] !== 'function') throw new Error('World action unavailable');
        const result = api[name](...args);
        if (!result) throw new Error('World action rejected');
        return result;
    };
    const operations = {
        'world.list': { permission: 'world.read', run(args) {
            fields(args, ['query', 'entityId', 'after', 'limit']);
            for (const key of ['query', 'entityId', 'after']) if (args[key] !== undefined) boundedString(args[key], key === 'query' ? 120 : 160, key, key === 'query');
            if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 25)) throw new Error('World page limit must be 1–25');
            permitted('entity:view');
            const result = ui().inspectActiveWorld({ ...args, limit: args.limit ?? 25 });
            check();
            // Only the last explicitly read page is subscribed. The Worker
            // never receives unsolicited ids from other objects/layers.
            observed.clear(); observedWorld = worldKey();
            for (const entity of (result?.entities || []).slice(0, args.limit ?? 25)) {
                if (typeof entity?.id === 'string' && entity.id.length <= 160) observed.add(entity.id);
            }
            return {
                activeLayer: layer(), total: Number.isSafeInteger(result?.total) ? result.total : 0,
                matchedTotal: Number.isSafeInteger(result?.matchedTotal) ? result.matchedTotal : 0,
                truncated: result?.truncated === true,
                nextCursor: typeof result?.nextCursor === 'string' ? result.nextCursor.slice(0, 160) : null,
                entities: (result?.entities || []).slice(0, args.limit ?? 25).map(snapshot)
            };
        } },
        'world.create': { permission: 'world.edit', async run(args) {
            fields(args, ['type', 'position', 'rotation', 'scale', 'name', 'color', 'opacity', 'wireframe'], ['type', 'position']);
            if (!PRIMITIVES.has(args.type)) throw new Error('Unsupported sandbox primitive');
            const data = { position: vector(args.position, -10000, 10000),
                rotation: args.rotation === undefined ? { x: 0, y: 0, z: 0 } : vector(args.rotation, -1000, 1000),
                scale: args.scale === undefined ? { x: 1, y: 1, z: 1 } : vector(args.scale, 0.05, 50) };
            if (args.name !== undefined) data.name = boundedString(args.name, 120, 'object name', true);
            for (const key of ['color', 'opacity', 'wireframe']) if (args[key] !== undefined) Object.assign(data, properties({ [key]: args[key] }, PRESENTATION));
            permitted('entity:spawn');
            if (created >= 64) throw new Error('Sandbox creation quota exceeded');
            const api = ui();
            if (typeof api.spawnEntityFromData !== 'function') throw new Error('World creation unavailable');
            const key = worldKey();
            // Reserve before awaiting, so parallel requests cannot exceed quota.
            created++;
            let result;
            try {
                result = await api.spawnEntityFromData(args.type, data, `${moduleId} create`, {
                    signal: controller.signal,
                    isCurrent: () => {
                        try {
                            return current() && module('core.ui') === api && worldKey() === key &&
                                module('core.permissions')?.can?.('entity:spawn', { layerId: layer() }) === true;
                        } catch { return false; }
                    }
                });
            } catch (error) { created--; throw error; }
            if (!result) { created--; throw new Error('World creation cancelled or denied'); }
            check();
            const summary = snapshot(inspect(result.id));
            if (!summary) throw new Error('Created object is no longer active');
            changed('create', summary.id);
            return summary;
        } },
        'world.transform': { permission: 'world.edit', run(args) {
            fields(args, ['entityId', 'transform'], ['entityId', 'transform']);
            fields(args.transform, ['position', 'rotation', 'scale']);
            if (!Object.keys(args.transform).length) throw new Error('Choose a transform');
            const patch = {};
            for (const key of Object.keys(args.transform)) patch[key] = vector(args.transform[key], key === 'scale' ? 0.05 : key === 'position' ? -10000 : -1000, key === 'scale' ? 50 : key === 'position' ? 10000 : 1000, true);
            editable(args.entityId);
            const result = snapshot(invoke(ui(), 'transformEntity', args.entityId, patch, `${moduleId} transform`));
            changed('transform', args.entityId); return result;
        } },
        'world.presentation': { permission: 'world.edit', run(args) {
            fields(args, ['entityId', 'properties'], ['entityId', 'properties']);
            const patch = properties(args.properties, PRESENTATION);
            editable(args.entityId);
            const result = snapshot(invoke(ui(), 'setEntityPresentation', args.entityId, patch));
            changed('presentation', args.entityId); return result;
        } },
        'world.rename': { permission: 'world.edit', run(args) {
            fields(args, ['entityId', 'name'], ['entityId', 'name']);
            boundedString(args.name, 120, 'object name', true);
            editable(args.entityId);
            const result = snapshot(invoke(ui(), 'renameEntity', args.entityId, args.name, `${moduleId} rename`));
            changed('rename', args.entityId); return result;
        } },
        'world.remove': { permission: 'world.edit', run(args) {
            fields(args, ['entityId'], ['entityId']);
            editable(args.entityId, true);
            if (invoke(ui(), 'removeEntity', args.entityId, `${moduleId} delete`) !== true) throw new Error('World deletion rejected');
            changed('remove', args.entityId); return null;
        } },
        'world.components': { permission: 'world.read', run(args) {
            fields(args, ['entityId'], ['entityId']); boundedString(args.entityId, 160, 'entity ID');
            permitted('entity:view');
            const summary = inspect(args.entityId);
            if (!summary) throw new Error('Active object unavailable');
            return safeComponents(summary.components);
        } }
    };

    async function componentEdit(args, remove) {
        fields(args, remove ? ['entityId', 'componentId'] : ['entityId', 'type', 'componentId', 'properties', 'enabled'], remove ? ['entityId', 'componentId'] : ['entityId', 'type', 'properties']);
        const schema = !remove && Object.hasOwn(COMPONENTS, args.type) ? COMPONENTS[args.type] : null;
        if (!remove && !schema) throw new Error('Unsupported sandbox component');
        const patch = remove ? null : properties(args.properties, schema, args.enabled !== undefined);
        if (args.componentId !== undefined) boundedString(args.componentId, 160, 'component ID');
        if (!remove && args.enabled !== undefined && typeof args.enabled !== 'boolean') throw new Error('Invalid enabled flag');
        editable(args.entityId);
        const api = module('core.components');
        if (!api?.getComponentsWithRevision || !api.applyComponentTransaction || !ui().registerUndo) throw new Error('Component authoring unavailable');
        const target = { kind: 'object', id: args.entityId };
        const before = api.getComponentsWithRevision(target);
        if (!before?.revision || !Array.isArray(before.components) || before.components.length > 16 || JSON.stringify(before.components).length > 131072) throw new Error('Component graph exceeds sandbox limits');
        const selected = args.componentId ? before.components.find(component => component.id === args.componentId)
            : args.type === 'material-surface' ? before.components.find(component => component.type === args.type) : null;
        if ((args.componentId || remove) && (!selected || !Object.hasOwn(COMPONENTS, selected.type) || (!remove && selected.type !== args.type))) throw new Error('Unsupported or missing component');
        if (!remove && selected?.type === 'material-surface' &&
            (String(selected.properties?.shaderFragmentBody || '').trim() ||
                ['albedoMap', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap'].some(key => selected.properties?.[key] != null))) {
            throw new Error('Sandbox cannot configure materials with custom source or asset references');
        }
        if (!selected && before.components.length >= 16) throw new Error('Sandbox component quota exceeded');
        const componentId = selected?.id || crypto.randomUUID();
        if (args.type === 'material-surface') {
            if ('tint' in patch) patch.overrideBaseColor = true;
            if ('emissive' in patch || 'emissiveIntensity' in patch) patch.overrideEmissive = true;
            if ('roughness' in patch) patch.overrideRoughness = true;
            if ('metalness' in patch) patch.overrideMetalness = true;
            if (!('shaderUsePresetPalette' in patch) && ('shaderColorA' in patch || 'shaderColorB' in patch)) patch.shaderUsePresetPalette = false;
        }
        const commands = remove ? [{ op: 'remove', componentId }]
            : selected ? [
                ...(Object.keys(patch).length ? [{ op: 'set-properties', componentId, updates: patch }] : []),
                ...(args.enabled === undefined ? [] : [{ op: 'enable', componentId, enabled: args.enabled }])
            ] : [{ op: 'add', type: args.type, id: componentId, properties: patch, enabled: args.enabled !== false }];
        if (!commands.length) throw new Error('Choose component properties or enabled state');
        const historyWorld = worldIdentity();
        const key = worldKey();
        const stillEditable = () => {
            try {
                if (!current() || module('core.components') !== api || worldKey() !== key) return false;
                editable(args.entityId);
                return true;
            } catch { return false; }
        };
        const after = await api.applyComponentTransaction(target, commands, {
            expectedRevision: before.revision, signal: controller.signal, isCurrent: stillEditable
        });
        if (!stillEditable()) throw new Error('Sandbox world generation revoked');
        // Undo belongs to the user's authored world, and remains usable after
        // the sandbox stops. The live APIs, owner, permissions and revision are
        // still checked on each undo/redo; no sandbox callback is retained.
        let expected = after.revision;
        const restore = async components => {
            const liveUi = module('core.ui');
            const currentOwner = module('core.users')?.getCurrentUser?.()?.publicKey;
            const summary = liveUi?.inspectActiveWorld?.({ entityId: args.entityId, limit: 1 })?.entities?.find(entity => entity.id === args.entityId);
            const live = module('core.components');
            const historyCurrent = () => {
                try {
                    const entity = module('core.entities')?.get?.(args.entityId);
                    return worldIdentity() === historyWorld && module('core.components') === live &&
                        module('core.users')?.getCurrentUser?.()?.publicKey === sessionOwner &&
                        module('core.ui')?.inspectActiveWorld?.({ entityId: args.entityId, limit: 1 })?.entities?.some(item => item.id === args.entityId && item.owner === sessionOwner && item.canModify === true) === true &&
                        entity?.data?.owner === sessionOwner && module('core.permissions')?.can?.('entity:modify', {
                            layerId: layer(), targetOwnerId: sessionOwner, targetAccess: entity.data.mutationAccess ?? null
                        }) === true;
                } catch { return false; }
            };
            if (currentOwner !== sessionOwner || summary?.owner !== sessionOwner || summary?.canModify !== true || !PRIMITIVES.has(summary?.type) || !live?.restoreComponentsSnapshot || !historyCurrent()) throw new Error('Component history permission denied');
            if (!await live.restoreComponentsSnapshot(target, components, { expectedRevision: expected, isCurrent: historyCurrent })) throw new Error('Component history rejected');
            expected = live.getComponentRevision(target);
        };
        module('core.ui')?.registerUndo?.({ label: `${moduleId} ${remove ? 'remove' : 'configure'} component`, undo: () => restore(before.components), redo: () => restore(after.components) });
        check();
        changed('component', args.entityId);
        return remove ? null : safeComponents(after.components).find(component => component.id === componentId) || null;
    }
    operations['world.configureComponent'] = { permission: 'world.edit', run: args => componentEdit(args, false) };
    operations['world.removeComponent'] = { permission: 'world.edit', run: args => componentEdit(args, true) };
    const forward = (kind, entityId) => {
        if (!current() || !observed.has(entityId)) return;
        try {
            if (observedWorld !== worldKey()) { observed.clear(); return; }
            permitted('entity:view');
            const summary = inspect(entityId);
            if (summary?.visible === true) changed(kind, entityId);
        } catch { /* Permission/layer/dependency changes stop notifications. */ }
    };
    for (const event of ['context:changed', 'layer:changed', 'space:loaded',
        'layer:runtime-loaded', 'layer:runtime-released', 'layer:deleted']) {
        if (ctx.on) {
            const invalidate = () => { worldEpoch++; observed.clear(); observedWorld = null; };
            ctx.on(event, invalidate);
            subscriptions.push([event, invalidate]);
        }
    }
    for (const [event, handler] of [
        ['entity:spawned', ({ entity } = {}) => forward('spawned', entity?.id)],
        ['entity:changed', ({ id } = {}) => forward('changed', id)]
    ]) {
        if (ctx.on) { ctx.on(event, handler); subscriptions.push([event, handler]); }
    }
    // External removals intentionally have no notification: after removal the
    // active-world read path can no longer prove that the id is observable.
    const dispose = () => {
        if (disposed) return;
        disposed = true; controller.abort(); observed.clear();
        for (const [event, handler] of subscriptions) ctx.off?.(event, handler);
        subscriptions.length = 0;
        ctx.signal.removeEventListener('abort', dispose);
    };
    ctx.signal.addEventListener('abort', dispose, { once: true });
    return { operations, dispose };
}
