// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { BUNDLED_CORE_MODULES } from '../src/core/coreImageDefinitions.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import aiDev from '../public/modules/ai-dev/index.js';

import { Engine } from '../src/core/Engine.js';
import {
    createMeshRendererComponentDefinition
} from '../src/modules/core/components/builtins/RenderingFamilyComponents.js';
import entitiesModuleDefinition from '../src/modules/core/entities/index.js';
import { setEntityPersistenceTransform } from '../src/modules/core/entities/Entity.js';
import { DirectoryEntity } from '../src/modules/core/files/entities/DirectoryEntity.js';
import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';
import { RenderFeatureManager } from '../src/modules/core/scene/RenderFeatureManager.js';
import spacesModuleDefinition from '../src/modules/core/spaces/index.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import { HomeSpace } from '../src/modules/core/spaces/default/home.js';
import { PermissionManager } from '../src/modules/core/permissions/PermissionManager.js';
import { reviewRequiredSpaceModules } from '../src/modules/core/components/builtins/SpaceRequiredModuleComponent.js';
import { createWorldSavePreview } from '../src/modules/core/ui/WorldSavePreview.js';
import {
    WORLD_SAVE_FILE_FORMAT,
    WORLD_SAVE_FILE_MIME,
    WORLD_SAVE_FILE_VERSION,
    WORLD_SAVE_PREVIEW_MAX_BYTES,
    normalizeWorldSavePreview
} from '../src/modules/core/spaces/WorldSaveFile.js';

const OWNER_KEY = 'owner-public-key';
const VISITOR_KEY = 'visitor-public-key';
const PERSONAL_LAYER = 2;
const PLAZA_LAYER = -1;
const VISITING_LAYER = -2;

function clone(value) {
    return value === undefined ? undefined : structuredClone(value);
}

function makeWebPBytes(byteLength, width, height) {
    const bytes = Buffer.alloc(Math.max(byteLength, 30));
    bytes.write('RIFF', 0, 'ascii');
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write('WEBP', 8, 'ascii');
    bytes.write('VP8 ', 12, 'ascii');
    bytes.writeUInt32LE(bytes.length - 20, 16);
    bytes.set([0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a], 20);
    bytes.writeUInt16LE(width, 26);
    bytes.writeUInt16LE(height, 28);
    return bytes;
}

function makeJpegBytes(byteLength, width, height) {
    const bytes = Buffer.alloc(Math.max(byteLength, 23));
    bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]);
    bytes.writeUInt16BE(height, 7);
    bytes.writeUInt16BE(width, 9);
    bytes.set([
        0x03,
        0x01, 0x11, 0x00,
        0x02, 0x11, 0x00,
        0x03, 0x11, 0x00,
        0xff, 0xd9
    ], 11);
    return bytes;
}

function makePreviewBytes(byteLength, mimeType, width, height) {
    return mimeType === 'image/jpeg'
        ? makeJpegBytes(byteLength, width, height)
        : makeWebPBytes(byteLength, width, height);
}

function makePreview(byteLength = 48, mimeType = 'image/webp', width = 640, height = 360) {
    return {
        dataUrl: `data:${mimeType};base64,${makePreviewBytes(byteLength, mimeType, width, height).toString('base64')}`,
        width,
        height
    };
}

function vector(value = {}, fallback = 0) {
    return {
        x: value.x ?? fallback,
        y: value.y ?? fallback,
        z: value.z ?? fallback,
        set(x, y, z) {
            this.x = x;
            this.y = y;
            this.z = z;
        }
    };
}

function makeEntity(id, type = 'core:cube', data = {}) {
    const entityData = clone(data);
    delete entityData.position;
    delete entityData.rotation;
    delete entityData.scale;
    delete entityData.id;

    return {
        id,
        type,
        data: entityData,
        position: vector(data.position),
        rotation: vector(data.rotation),
        scale: vector(data.scale, 1),
        mesh: { visible: true }
    };
}

function makeRenderableEntity(id, data = {}) {
    const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial()
    );
    return {
        id,
        type: 'core:cube',
        data: clone(data),
        position: mesh.position,
        rotation: mesh.rotation,
        scale: mesh.scale,
        mesh
    };
}

function makeSavedEntity(id, type = 'core:cube', data = {}) {
    return {
        id,
        type,
        data: {
            ...clone(data),
            id,
            position: clone(data.position || { x: 0, y: 0, z: 0 }),
            rotation: clone(data.rotation || { x: 0, y: 0, z: 0 }),
            scale: clone(data.scale || { x: 1, y: 1, z: 1 })
        }
    };
}

function makeSave(id, entities, overrides = {}) {
    return {
        id,
        name: overrides.name || `Save ${id}`,
        createdAt: overrides.createdAt || 1_750_000_000_000,
        source: {
            context: 'personal',
            ownerPublicKey: OWNER_KEY,
            layerId: PERSONAL_LAYER,
            layerName: 'Owned Layer',
            spaceId: 'home',
            ...clone(overrides.source || {})
        },
        snapshot: overrides.snapshot || {
            version: 1,
            entities: clone(entities)
        }
    };
}

function createHarness({
    currentUserKey = OWNER_KEY,
    context = { type: 'personal', owner: OWNER_KEY, targetLayer: PERSONAL_LAYER },
    activeLayer = PERSONAL_LAYER,
    layerOwner = OWNER_KEY
} = {}) {
    let manager;
    const entities = new Map();
    const knownTypes = new Set([
        'core:cube', 'core:sphere', 'core:avatar', 'core:file', 'core:directory', 'ext.notes:note'
    ]);
    const events = [];
    const notifications = [];
    const storageWrites = [];
    const preferenceStore = new Map();
    const broadcasts = [];
    const signedBroadcasts = [];
    const signedDirectMessages = [];
    const directMessages = [];
    const networkListeners = new Map();
    const moduleListeners = new Map();
    const peers = new Map([
        ['owner-peer', { id: 'owner-peer', publicKey: OWNER_KEY }],
        ['visitor-peer', { id: 'visitor-peer', publicKey: VISITOR_KEY }]
    ]);

    const entityModule = {
        types: new Map([...knownTypes].map((type) => [type, {}])),
        api: {
            get(id) {
                return entities.get(id) || null;
            },
            getAll() {
                return [...entities.values()];
            },
            getTypes() {
                return [...knownTypes];
            },
            isTypeAvailable(type) {
                return knownTypes.has(type);
            },
            async spawn(type, data = {}, options = {}) {
                const unavailable = !knownTypes.has(type);
                if (unavailable && options.allowUnavailableType !== true) return null;
                if (options.requiredId && data.id !== options.requiredId) return null;
                const id = data.id || `generated-${entities.size + 1}`;
                if (entities.has(id)) return null;
                const entity = makeEntity(id, type, data);
                if (unavailable) {
                    entity.isUnavailableType = true;
                    entity.unavailableReason = 'unregistered';
                    entity._deferComponentRuntime = true;
                }
                entities.set(id, entity);
                return entity;
            },
            remove(id) {
                entities.delete(id);
            }
        }
    };

    const storageApi = {
        get(key, fallback = null) {
            return preferenceStore.has(key) ? clone(preferenceStore.get(key)) : fallback;
        },
        set(key, value) {
            preferenceStore.set(key, clone(value));
            return true;
        },
        async saveFile(filename, content) {
            storageWrites.push({ filename, content: clone(content) });
            return { success: true, path: filename };
        },
        async readFile() {
            return null;
        }
    };

    const networkApi = {
        on(event, listener) {
            if (!networkListeners.has(event)) networkListeners.set(event, new Set());
            networkListeners.get(event).add(listener);
        },
        off(event, listener) {
            networkListeners.get(event)?.delete(listener);
        },
        getConnectionStatus() {
            return 'connected';
        },
        getPeers() {
            return [...peers.values()];
        },
        getPeerById(id) {
            return peers.get(id) || null;
        },
        broadcast(payload) {
            broadcasts.push(clone(payload));
        },
        sendMessage(peerId, payload) {
            directMessages.push({ peerId, payload: clone(payload) });
        },
        async sendSignedToPeer(peerId, type, payload) {
            signedDirectMessages.push({ peerId, type, payload: clone(payload) });
            return true;
        },
        async broadcastSigned(type, payload) {
            signedBroadcasts.push({ type, payload: clone(payload) });
        }
    };

    const modulesById = new Map([
        ['core.entities', entityModule],
        ['core.storage', { api: storageApi }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: currentUserKey, name: 'Test User' }) } }],
        ['core.permissions', {
            api: {
                can() {
                    const info = manager?.layerInfo.get(manager.activeLayer);
                    return manager?.context.type === 'personal'
                        && manager.activeLayer >= 0
                        && info?.owner === currentUserKey;
                },
                canUser() {
                    return true;
                },
                canUserVisitLayer() {
                    return true;
                },
                getLevel() {
                    return 1;
                }
            }
        }],
        ['core.network', { api: networkApi }],
        ['core.ui', { api: { showNotification: (message) => notifications.push(message) } }]
    ]);

    const grid = {
        modules: {
            get(id) {
                return modulesById.get(id) || null;
            },
            on(event, listener) {
                if (!moduleListeners.has(event)) moduleListeners.set(event, new Set());
                moduleListeners.get(event).add(listener);
            },
            off(event, listener) {
                moduleListeners.get(event)?.delete(listener);
            },
            emit(event, payload) {
                events.push({ event, payload });
                for (const listener of moduleListeners.get(event) || []) listener(payload);
            }
        }
    };

    manager = new SpaceManager(grid);
    manager.worldSaves = [];
    manager.activeLayer = activeLayer;
    manager.context = clone(context);
    manager.layers.set(activeLayer, activeLayer >= 0 ? 'home' : 'remote-space');
    manager.layerInfo.set(activeLayer, {
        id: activeLayer,
        name: activeLayer >= 0 ? 'Owned Layer' : 'Remote Layer 7',
        owner: layerOwner,
        spaceId: activeLayer >= 0 ? 'home' : 'remote-space',
        created: 12345
    });
    manager.layerEntities.set(activeLayer, new Set());

    // Space-state persistence is orthogonal to these focused save tests and
    // otherwise leaves a 200 ms timer behind after every replacement.
    manager._schedulePersist = () => {};

    function addEntity(entity, { tracked = true } = {}) {
        entities.set(entity.id, entity);
        if (tracked) manager.layerEntities.get(activeLayer).add(entity.id);
        return entity;
    }

    return {
        manager,
        grid,
        modulesById,
        entities,
        entityModule,
        events,
        notifications,
        storageWrites,
        broadcasts,
        signedBroadcasts,
        signedDirectMessages,
        directMessages,
        networkListeners,
        networkApi,
        knownTypes,
        addEntity
    };
}

test('new Home starts with the three cubes whether persistence or loading wins', async () => {
    for (const persistFirst of [true, false]) {
        const { grid, entities } = createHarness();
        const manager = new SpaceManager(grid);
        manager.register('home', HomeSpace, { builtIn: true, notify: false });
        manager._schedulePersist = () => {};
        manager._ensureDefaultLayers();
        if (persistFirst) await manager._persistState();
        await manager.loadPersonalLayer(0);
        assert.equal(entities.size, 3);
        assert.deepEqual([...entities.values()].map(e => [e.type, e.data.color]),
            HomeSpace.entities.map(e => [e.type, e.data.color]));
        await manager._persistState();
        assert.equal(manager.persistedState.layers[0].entities.length, 3);
        assert.equal(manager.persistedState.layers[1].entities.length, 0);
        assert.equal(manager.persistedState.layers[2].entities.length, 0);
    }
});

test('returning to a saved empty Home never recreates the starter cubes', async () => {
    const { grid, entities } = createHarness();
    const manager = new SpaceManager(grid);
    manager.register('home', HomeSpace, { builtIn: true, notify: false });
    manager._schedulePersist = () => {};
    manager.persistedState = { layers: { 0: { spaceId: 'home', entities: [], components: [] } } };
    manager._ensureDefaultLayers();
    await manager.loadPersonalLayer(0);
    assert.equal(entities.size, 0);
});

function storedSave(manager, id) {
    return manager.worldSaves.find((save) => save.id === id) || null;
}

test('AI Dev capsules and VRMs retain independent placements across layer unload, return, and module reload', async () => {
    const h = createHarness();
    h.knownTypes.add('core:capsule');
    const spaces = h.manager;
    h.modulesById.set('core.spaces', { api: {
        getActiveEntityIds: () => spaces.getActiveEntityIds(),
        commitEntityTransform: (...args) => spaces.commitEntityTransform(...args)
    } });
    let spawns = 0;
    h.modulesById.get('core.ui').api.spawnEntityFromData = async (type, data) => {
        const entity = await h.entityModule.api.spawn(type, { ...data, id: `dev-${++spawns}` });
        spaces._onEntitySpawned({ entity });
        return entity;
    };
    h.modulesById.set('core.scene', { camera: {
        position: new THREE.Vector3(0, 2, 0), getWorldDirection: v => v.set(0, 0, -1)
    } });
    const instance = () => Object.assign({}, aiDev, {
        grid: h.grid, ctx: { signal: new AbortController().signal },
        embodimentOwner: OWNER_KEY, embodimentId: null, embodimentGeneration: 0,
        spawnAvatar: true, disposed: false, avatarDisabled: false, busy: false,
        _renderAll() {}, _notify() {}, _restoreAvatar: async () => {}
    });
    let dev = instance();
    h.grid.engine = { modules: {
        notifySpaceLeave: space => dev.onSpaceLeave(space),
        notifySpaceEnter: space => dev.onSpaceEnter(space)
    } };
    const previousWindow = globalThis.window;
    globalThis.window = { THREE };
    try {
        await dev.onSpaceEnter();
        assert.equal(dev._ownedEmbodiment(), null);
        assert.equal(spawns, 0, 'entry does not create an avatar');
        await dev._setSpawnAvatar(true);
        const capsule = dev._ownedEmbodiment();
        capsule.position.set(12, 3, -8);
        capsule.rotation.set(0.1, 1.2, -0.2);
        capsule.scale.set(0.8, 0.9, 0.7);
        spaces.commitEntityTransform(capsule.id);
        const capsuleRecord = spaces._serializeEntity(capsule);

        const otherLayer = PERSONAL_LAYER + 1;
        spaces.layerInfo.set(otherLayer, { id: otherLayer, name: 'Other space', owner: OWNER_KEY, spaceId: 'home' });
        spaces.persistedState = { version: 1, layers: { [otherLayer]: { spaceId: 'home', entities: [], components: [] } } };
        await spaces.switchLayer(otherLayer);
        assert.equal(h.entities.has(capsule.id), false, 'the previous layer runtime was unloaded');
        assert.deepEqual(spaces._getPersistedLayerSnapshot(PERSONAL_LAYER).entities, [capsuleRecord]);

        assert.equal(dev._ownedEmbodiment(), null, 'the next layer also requires a summon');
        assert.equal(spawns, 1);
        await dev._setSpawnAvatar(true);
        const vrm = dev._ownedEmbodiment();
        vrm.position.set(-4, 1.5, 9);
        vrm.rotation.set(0, -0.7, 0);
        vrm.scale.set(0.6, 0.6, 0.6);
        vrm.data.components.push({
            id: `ai-dev-avatar-${vrm.id}`, type: 'model', version: 1, enabled: true,
            properties: { asset: { hash: 'a'.repeat(64), name: 'agent.vrm' } }
        });
        dev._setEmbodimentBusy(false);
        spaces.commitEntityTransform(vrm.id, { components: true });
        const vrmRecord = spaces._serializeEntity(vrm);

        await spaces.switchLayer(PERSONAL_LAYER);
        assert.equal(dev.embodimentId, capsule.id);
        assert.deepEqual(spaces._serializeEntity(dev._ownedEmbodiment()), capsuleRecord);
        await spaces.switchLayer(otherLayer);
        assert.equal(dev.embodimentId, vrm.id);
        assert.deepEqual(spaces._serializeEntity(dev._ownedEmbodiment()), vrmRecord);
        for (let reload = 0; reload < 2; reload++) {
            dev = instance();
            await dev.onSpaceEnter();
            assert.equal(dev.embodimentId, vrm.id);
            assert.deepEqual(spaces._serializeEntity(dev._ownedEmbodiment()), vrmRecord);
        }
        assert.equal(spawns, 2, 'each layer spawns once and then restores its saved agent');
    } finally {
        globalThis.window = previousWindow;
    }
});

for (const action of ['dismiss here', 'disable', 'unload']) {
    test(`AI Dev ${action} removes ${action === 'dismiss here' ? 'only the active placement' : 'owned agents from every layer'}`, async () => {
        const h = createHarness();
        const spaces = h.manager;
        const coldLayer = PERSONAL_LAYER + 1;
        const backgroundLayer = PERSONAL_LAYER + 2;
        const owned = id => makeEntity(id, 'core:capsule', { owner: OWNER_KEY, aiDevAgent: true });
        const peer = makeEntity('peer-agent', 'core:capsule', { owner: VISITOR_KEY, aiDevAgent: true });
        const ordinary = makeEntity('ordinary', 'core:cube', { owner: OWNER_KEY });
        h.addEntity(owned('active-agent'));
        h.addEntity(peer);
        h.addEntity(ordinary);
        h.entities.set('background-agent', owned('background-agent'));
        spaces.layers.set(backgroundLayer, 'home');
        spaces.layerEntities.set(backgroundLayer, new Set(['background-agent']));
        spaces.backgroundLoadedLayers.add(backgroundLayer);
        for (const layer of [coldLayer, backgroundLayer]) {
            spaces.layerInfo.set(layer, { id: layer, owner: OWNER_KEY, name: `Layer ${layer}`, spaceId: 'home' });
        }
        const coldRecords = [spaces._serializeEntity(owned('cold-agent')),
            spaces._serializeEntity(peer), spaces._serializeEntity(ordinary)];
        spaces.persistedState = { version: 1, layers: { [coldLayer]: { spaceId: 'home', entities: clone(coldRecords) } } };
        spaces.worldSaves = [makeSave('archive', coldRecords)];
        const archive = clone(spaces.worldSaves);
        h.modulesById.set('core.spaces', { api: {
            getActiveEntityIds: () => spaces.getActiveEntityIds(),
            removeOwnedEntitiesByTag: (...args) => spaces.removeOwnedEntitiesByTag(...args)
        } });
        h.modulesById.get('core.ui').api.removeEntity = id => {
            assert.ok(spaces.getActiveEntityIds().has(id));
            h.entityModule.api.remove(id);
            spaces._onEntityRemoved({ id });
            return true;
        };
        const dev = Object.assign({}, aiDev, {
            grid: h.grid, embodimentOwner: OWNER_KEY, embodimentId: 'active-agent',
            spawnAvatar: true,
            views: new Set(), viewDisposals: new Set(),
            _renderAll() {}, _closeSocket() {}
        });
        if (action === 'dismiss here') await dev._setSpawnAvatar(false);
        else if (action === 'disable') await dev.onDisable();
        else await dev.onUnload(h.grid, { reloading: false });

        const dismissed = action === 'dismiss here';
        assert.deepEqual([...h.entities.keys()], ['peer-agent', 'ordinary', ...(dismissed ? ['background-agent'] : [])]);
        assert.deepEqual(spaces._getPersistedLayerSnapshot(coldLayer).entities,
            dismissed ? coldRecords : coldRecords.filter(record => record.id !== 'cold-agent'));
        assert.equal(spaces.layerEntities.get(backgroundLayer)?.has('background-agent') === true, dismissed);
        assert.deepEqual(spaces.worldSaves, archive, 'named saves remain unchanged');
        assert.equal(spaces.layerEntities.has(coldLayer), false, 'cleanup never materializes the cold layer');
        assert.equal(dev.embodimentId, null);
        await spaces._persistState();
        const saved = h.storageWrites.at(-1).content;
        assert.equal(Object.values(saved.layers).flatMap(layer => layer.entities)
            .some(record => record.data.owner === OWNER_KEY && record.data.aiDevAgent), dismissed);
        await spaces._authoritativeBroadcastQueue;
        assert.deepEqual(h.signedBroadcasts.filter(entry => entry.type === 'layer-entity')
            .map(entry => [entry.payload.layerId, entry.payload.entityId]).sort(),
        [[PERSONAL_LAYER, 'active-agent'], ...(dismissed ? [] : [[coldLayer, 'cold-agent'], [backgroundLayer, 'background-agent']])]);
        await spaces.switchLayer(coldLayer);
        assert.equal(h.entities.has('cold-agent'), dismissed, 'dismissal preserves other placements; module teardown removes them');
    });
}

test('module entity cleanup refuses another profile and preserves peers in the saved plaza', () => {
    const h = createHarness();
    const own = makeSavedEntity('own', 'core:capsule', { owner: OWNER_KEY, aiDevAgent: true });
    const peer = makeSavedEntity('peer', 'core:capsule', { owner: VISITOR_KEY, aiDevAgent: true });
    h.manager.plazaState.entities = [own, peer];
    assert.equal(h.manager.removeOwnedEntitiesByTag('aiDevAgent', VISITOR_KEY), 0);
    assert.equal(h.manager.removeOwnedEntitiesByTag('__proto__', OWNER_KEY), 0);
    assert.deepEqual(h.manager.plazaState.entities, [own, peer]);
    assert.equal(h.manager.removeOwnedEntitiesByTag('aiDevAgent', OWNER_KEY), 1);
    assert.deepEqual(h.manager.plazaState.entities, [peer]);
    assert.ok(h.manager.plazaState.removed.own, 'plaza removal creates a replication tombstone');
});

test('module teardown sends visitor removals to the correct owner using wire IDs', () => {
    const h = createHarness({ currentUserKey: VISITOR_KEY, activeLayer: VISITING_LAYER,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 } });
    const requests = [];
    h.networkApi.sendToPublicKey = (owner, request) => { requests.push({ owner, request }); return true; };
    h.manager.remoteEntityIdMap.set('wire-agent', 'local-agent');
    h.addEntity(makeEntity('local-agent', 'core:capsule', { owner: VISITOR_KEY, aiDevAgent: true }));
    h.addEntity(makeEntity('peer-agent', 'core:capsule', { owner: OWNER_KEY, aiDevAgent: true }));
    assert.equal(h.manager.removeOwnedEntitiesByTag('aiDevAgent', VISITOR_KEY), 1);
    assert.deepEqual([...h.entities.keys()], ['peer-agent']);
    assert.deepEqual(requests, [{ owner: OWNER_KEY, request: {
        type: 'layer-entity-request', ownerPublicKey: OWNER_KEY, layerId: 7,
        action: 'remove', entityId: 'wire-agent'
    } }]);
    assert.deepEqual(h.signedBroadcasts, [], 'visitors never broadcast owner-authoritative removals');
});

test('an in-flight world write cannot resurrect a cleaned cold-layer agent', async () => {
    const h = createHarness();
    const coldLayer = PERSONAL_LAYER + 1;
    h.manager.layerInfo.set(coldLayer, { id: coldLayer, owner: OWNER_KEY, name: 'Cold layer', spaceId: 'home' });
    h.manager.persistedState = { version: 1, layers: { [coldLayer]: { spaceId: 'home', entities: [
        makeSavedEntity('saved-agent', 'core:capsule', { owner: OWNER_KEY, aiDevAgent: true })
    ] } } };
    const storage = h.modulesById.get('core.storage').api;
    const saveFile = storage.saveFile.bind(storage);
    let release, started;
    const gate = new Promise(resolve => { release = resolve; });
    const writing = new Promise(resolve => { started = resolve; });
    storage.saveFile = async (...args) => { started(); await gate; return saveFile(...args); };
    const oldWrite = h.manager._persistState();
    await writing;
    assert.equal(h.manager.removeOwnedEntitiesByTag('aiDevAgent', OWNER_KEY), 1);
    release();
    await oldWrite;
    assert.deepEqual(h.manager._getPersistedLayerSnapshot(coldLayer).entities, []);
    await h.manager._persistState();
    assert.deepEqual(h.storageWrites.at(-1).content.layers[coldLayer].entities, []);
});

function replacementPayload(snapshot, {
    revision = Date.now(),
    replacementId = `replacement-${revision}`
} = {}) {
    return {
        ownerPublicKey: OWNER_KEY,
        layerId: 7,
        replacementId,
        revision,
        snapshot: clone(snapshot)
    };
}

test('preview encoding produces a fixed-aspect image inside the byte budget', async () => {
    const drawCalls = [];
    const context = {
        fillRect() {},
        drawImage(...args) { drawCalls.push(args); }
    };
    const canvas = {
        width: 0,
        height: 0,
        getContext: () => context,
        toBlob(callback, mimeType) {
            callback(new Blob([makePreviewBytes(1024, mimeType, 640, 360)], { type: mimeType }));
        }
    };
    const preview = await createWorldSavePreview(
        { width: 1920, height: 1080 },
        { documentRef: { createElement: () => canvas } }
    );

    assert.equal(preview.width, 640);
    assert.equal(preview.height, 360);
    assert.equal(preview.mimeType, 'image/webp');
    assert.equal(preview.byteLength, 1024);
    assert.ok(preview.byteLength <= WORLD_SAVE_PREVIEW_MAX_BYTES);
    assert.equal(drawCalls.length, 1);
});

test('world save preview validation checks encoded image dimensions', () => {
    const webp = makePreview(48, 'image/webp', 640, 360);
    const jpeg = makePreview(64, 'image/jpeg', 512, 288);
    assert.ok(normalizeWorldSavePreview(webp));
    assert.ok(normalizeWorldSavePreview(jpeg));

    assert.equal(normalizeWorldSavePreview({ ...webp, width: 320 }), null,
        'declared dimensions must match the encoded WebP canvas');
    assert.equal(normalizeWorldSavePreview({ ...jpeg, height: 144 }), null,
        'declared dimensions must match the encoded JPEG frame');

    const oversizedIntrinsic = makePreview(48, 'image/webp', 641, 360);
    assert.equal(normalizeWorldSavePreview({ ...oversizedIntrinsic, width: 640 }), null,
        'encoded dimensions cannot hide an oversized bitmap behind bounded metadata');
});

test('network layer catalogs expose only requester-accessible layers and require a signed owner response', async () => {
    const ownerHarness = createHarness();
    ownerHarness.manager.layerInfo.set(5, {
        id: 5,
        name: 'Private Lab',
        owner: OWNER_KEY,
        spaceId: null,
        created: 2
    });
    ownerHarness.manager.layerInfo.set(6, {
        id: 6,
        name: 'Shared Gallery',
        owner: OWNER_KEY,
        spaceId: null,
        created: 3
    });
    const permissions = ownerHarness.grid.modules.get('core.permissions').api;
    permissions.canUserVisitLayer = (publicKey, layerId) =>
        publicKey === VISITOR_KEY && layerId !== 5;
    permissions.getLevel = (_publicKey, layerId) => layerId === 6 ? 2 : 1;

    ownerHarness.manager._onNetworkLayerCatalogRequest({
        type: 'space-layer-catalog-request',
        ownerPublicKey: OWNER_KEY,
        fromPeerId: 'visitor-peer'
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(ownerHarness.signedDirectMessages.length, 1);
    assert.equal(ownerHarness.signedDirectMessages[0].peerId, 'visitor-peer');
    assert.equal(ownerHarness.signedDirectMessages[0].type, 'space-layer-catalog-response');
    assert.deepEqual(ownerHarness.signedDirectMessages[0].payload.layers, [
        { id: PERSONAL_LAYER, name: 'Owned Layer', accessLevel: 1 },
        { id: 6, name: 'Shared Gallery', accessLevel: 2 }
    ]);

    const visitorHarness = createHarness({ currentUserKey: VISITOR_KEY });
    visitorHarness.networkApi.getPeerById('owner-peer').name = 'Alice';
    const payload = ownerHarness.signedDirectMessages[0].payload;
    visitorHarness.manager._onNetworkLayerCatalogResponse({
        type: 'space-layer-catalog-response',
        payload,
        fromPeerId: 'owner-peer',
        signer: OWNER_KEY,
        verified: false
    });
    assert.deepEqual(visitorHarness.manager.listNetworkLayers(), [],
        'an unsigned catalog cannot create a navigation target');

    visitorHarness.manager._onNetworkLayerCatalogResponse({
        type: 'space-layer-catalog-response',
        payload,
        fromPeerId: 'owner-peer',
        signer: OWNER_KEY,
        verified: true
    });
    assert.deepEqual(visitorHarness.manager.listNetworkLayers().map((layer) => ({
        ownerPublicKey: layer.ownerPublicKey,
        ownerName: layer.ownerName,
        id: layer.id,
        name: layer.name,
        accessLevel: layer.accessLevel
    })), [
        {
            ownerPublicKey: OWNER_KEY,
            ownerName: 'Alice',
            id: PERSONAL_LAYER,
            name: 'Owned Layer',
            accessLevel: 1
        },
        {
            ownerPublicKey: OWNER_KEY,
            ownerName: 'Alice',
            id: 6,
            name: 'Shared Gallery',
            accessLevel: 2
        }
    ]);
});

test('network layer catalogs survive a health dip and refresh when it recovers', () => {
    const harness = createHarness({ currentUserKey: VISITOR_KEY });
    const ownerPeer = harness.networkApi.getPeerById('owner-peer');
    harness.networkApi.getPeers = () => [ownerPeer];
    harness.networkApi.getConnectionStatus = () => 'connected';
    harness.manager._onNetworkStatusChanged({ status: 'connected' });
    harness.manager.networkLayerCatalogs.set(OWNER_KEY, {
        ownerName: 'Alice',
        peerId: ownerPeer.id,
        layers: [{ id: PERSONAL_LAYER, name: 'Owned Layer', accessLevel: 1 }],
        receivedAt: Date.now()
    });
    // Requested long enough ago that the throttle no longer covers it.
    harness.manager._networkLayerCatalogRequestedAt.set(OWNER_KEY, Date.now() - 60_000);
    harness.directMessages.length = 0;

    // 'unstable' grades a socket that is still open. The peers behind these
    // catalogs remain reachable, so nothing may be discarded — wiping here
    // emptied Enter Layer and the Space Map on any Wi-Fi hiccup.
    harness.networkApi.getConnectionStatus = () => 'unstable';
    harness.manager._onNetworkStatusChanged({ status: 'unstable' });

    assert.equal(harness.manager.networkLayerCatalogs.size, 1,
        'a degraded socket is not a disconnect');
    assert.notDeepEqual(harness.events.at(-1), {
        event: 'network-layers:changed',
        payload: { disconnected: true }
    });

    harness.networkApi.getConnectionStatus = () => 'connected';
    harness.manager._onNetworkStatusChanged({ status: 'connected' });

    assert.deepEqual(harness.directMessages, [{
        peerId: ownerPeer.id,
        payload: {
            type: 'space-layer-catalog-request',
            ownerPublicKey: OWNER_KEY
        }
    }], 'recovering health re-requests the catalog');
    assert.deepEqual(harness.events.at(-1), {
        event: 'network-layers:changed',
        payload: { connected: true, requested: 1 }
    });
});

test('signed layer targets remain listed during degradation but disappear on disconnect', () => {
    const harness = createHarness({ currentUserKey: VISITOR_KEY });
    const ownerPeer = harness.networkApi.getPeerById('owner-peer');
    harness.networkApi.getPeers = () => [ownerPeer];
    let status = 'connected';
    harness.networkApi.getConnectionStatus = () => status;
    harness.manager._onNetworkLayerCatalogResponse({
        verified: true,
        signer: OWNER_KEY,
        fromPeerId: ownerPeer.id,
        payload: {
            ownerPublicKey: OWNER_KEY,
            layers: [{ id: PERSONAL_LAYER, name: 'Shared Gallery', accessLevel: 1 }]
        }
    });
    const network = new NetworkManager({ modules: { get(id) {
        return id === 'core.spaces' ? { api: {
            listNetworkLayers: () => harness.manager.listNetworkLayers(),
            refreshNetworkLayers: () => harness.manager.refreshNetworkLayers()
        } } : null;
    } } });
    for (status of ['connected', 'unstable', 'connected']) {
        harness.manager._onNetworkStatusChanged({ status });
        assert.deepEqual(harness.manager.listNetworkLayers().map(layer => layer.name),
            ['Shared Gallery'], `${status} retains reachable catalog targets`);
        assert.deepEqual(network._buildEnterLayerSubmenu(OWNER_KEY).map(item => item.label),
            ['Shared Gallery'], `${status} retains the Enter Layer option`);
    }
    status = 'disconnected';
    assert.deepEqual(harness.manager.listNetworkLayers(), [],
        'the listing fails closed even before disconnect cleanup runs');
    assert.deepEqual(network._buildEnterLayerSubmenu(OWNER_KEY), [
        { label: 'No accessible layers', disabled: true }
    ]);
    harness.manager._onNetworkStatusChanged({ status });
    assert.equal(harness.manager.networkLayerCatalogs.size, 0);
});

test('a flapping health grade cannot become a catalog request storm', () => {
    const harness = createHarness({ currentUserKey: VISITOR_KEY });
    const ownerPeer = harness.networkApi.getPeerById('owner-peer');
    harness.networkApi.getPeers = () => [ownerPeer];
    harness.networkApi.getConnectionStatus = () => 'connected';
    harness.manager._onNetworkStatusChanged({ status: 'connected' });
    harness.directMessages.length = 0;

    // Packet loss is cumulative per socket, so one lost probe can hold a
    // session over the threshold and flip it repeatedly. The request throttle
    // must survive that, or every flip re-requests from every peer.
    for (let i = 0; i < 10; i++) {
        harness.networkApi.getConnectionStatus = () => 'unstable';
        harness.manager._onNetworkStatusChanged({ status: 'unstable' });
        harness.networkApi.getConnectionStatus = () => 'connected';
        harness.manager._onNetworkStatusChanged({ status: 'connected' });
    }

    // The loop is synchronous and finishes well inside the throttle window, so
    // the initial request (cleared above) covers every one of these flips.
    assert.equal(harness.directMessages.length, 0,
        'ten health flips must not produce ten rounds of catalog requests');

    // A real disconnect still clears everything.
    harness.networkApi.getConnectionStatus = () => 'disconnected';
    harness.manager._onNetworkStatusChanged({ status: 'disconnected' });
    assert.equal(harness.manager.networkLayerCatalogs.size, 0);
    assert.equal(harness.manager._networkLayerCatalogRequestedAt.size, 0);
    assert.deepEqual(harness.events.at(-1), {
        event: 'network-layers:changed',
        payload: { disconnected: true }
    });
});

async function deliverSignedReplacement(harness, {
    verified = true,
    signer = OWNER_KEY,
    fromPeerId = 'owner-peer',
    revision = Date.now(),
    replacementId,
    timestamp = Date.now(),
    snapshot
}) {
    harness.manager._setupNetworkListeners();
    const payload = replacementPayload(snapshot, { revision, replacementId });

    // NetworkManager emits a verified signed broadcast in these two canonical
    // forms: the generic `broadcast` envelope and the typed event payload.
    const typedListeners = harness.networkListeners.get('world-snapshot-replaced');
    let pending = [];
    if (typedListeners?.size) {
        const typedMessage = {
            type: 'world-snapshot-replaced',
            payload,
            timestamp,
            fromPeerId,
            signer,
            verified
        };
        pending = [...typedListeners].map((listener) => listener(typedMessage));
    } else {
        const broadcastListeners = harness.networkListeners.get('broadcast') || [];
        const envelope = {
            from: fromPeerId,
            signer,
            verified,
            data: {
                type: 'world-snapshot-replaced',
                payload,
                timestamp
            }
        };
        pending = [...broadcastListeners].map((listener) => listener(envelope));
    }

    await Promise.all(pending.filter((value) => value && typeof value.then === 'function'));
    await new Promise((resolve) => setImmediate(resolve));
}

async function deliverSignedDelta(harness, {
    verified = true,
    signer = OWNER_KEY,
    fromPeerId = 'owner-peer',
    revision = Date.now(),
    timestamp = Date.now(),
    delta
}) {
    harness.manager._setupNetworkListeners();
    const listeners = harness.networkListeners.get('layer-entity') || [];
    const message = {
        type: 'layer-entity',
        payload: { ...clone(delta), revision },
        timestamp,
        fromPeerId,
        signer,
        verified
    };
    await Promise.all([...listeners].map((listener) => listener(message)));
}

function worldState(harness) {
    return {
        entityIds: [...harness.entities.keys()].sort(),
        trackedIds: [...harness.manager.layerEntities.get(harness.manager.activeLayer)].sort(),
        layerInfo: clone(harness.manager.layerInfo.get(harness.manager.activeLayer))
    };
}

test('a visitor can save the current world while avatars and transient views are excluded', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    const cube = harness.addEntity(makeEntity('cube-1', 'core:cube', {
        label: 'Original',
        position: { x: 4, y: 5, z: 6 }
    }));
    harness.addEntity(makeEntity('avatar-1', 'core:avatar', { name: 'Owner' }));
    harness.addEntity(makeEntity('expanded-child-1', 'core:cube', { transient: true }));

    const created = await harness.manager.createWorldSave('Visitor copy');
    assert.ok(created, 'visitor save should succeed without an owner permission check');

    const listed = await harness.manager.listWorldSaves();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, 'Visitor copy');
    assert.equal(listed[0].objectCount, 1);
    assert.equal('snapshot' in listed[0], false, 'list results should not expose mutable snapshots');

    const save = storedSave(harness.manager, listed[0].id);
    assert.ok(save);
    assert.equal(save.source.context, 'visiting');
    assert.equal(save.source.ownerPublicKey, OWNER_KEY);
    assert.deepEqual(save.snapshot.entities.map((entity) => entity.id), ['cube-1']);
    assert.deepEqual(save.snapshot.entities[0].data.position, { x: 4, y: 5, z: 6 });

    cube.data.label = 'Mutated after save';
    cube.position.x = 99;
    assert.equal(save.snapshot.entities[0].data.label, 'Original');
    assert.equal(save.snapshot.entities[0].data.position.x, 4);

    assert.equal(await harness.manager.deleteWorldSave(save.id), true);
    assert.deepEqual(await harness.manager.listWorldSaves(), []);
});

test('a visitor can overwrite a named save with the current world without changing its identity', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    const previous = makeSave('visitor-overwrite', [
        makeSavedEntity('old-cube', 'core:cube', { label: 'Old' })
    ], { name: 'Visitor checkpoint', createdAt: 1_750_000_000_000 });
    harness.manager.worldSaves.push(previous);
    harness.addEntity(makeEntity('current-sphere', 'core:sphere', {
        label: 'Current',
        position: { x: 7, y: 8, z: 9 }
    }));

    const overwritten = await harness.manager.overwriteWorldSave(previous.id);

    assert.ok(overwritten);
    assert.equal(overwritten.id, previous.id);
    assert.equal(overwritten.name, previous.name);
    assert.equal(overwritten.objectCount, 1);
    assert.ok(overwritten.createdAt > previous.createdAt);
    assert.equal(harness.manager.worldSaves.length, 1);
    const stored = storedSave(harness.manager, previous.id);
    assert.equal(stored.source.context, 'visiting');
    assert.deepEqual(stored.snapshot.entities.map((entity) => entity.id), ['current-sphere']);
    assert.deepEqual(stored.snapshot.entities[0].data.position, { x: 7, y: 8, z: 9 });
    assert.ok(harness.events.some(({ event, payload }) =>
        event === 'world-save:overwritten' && payload.id === previous.id));
    assert.equal(await harness.manager.overwriteWorldSave('missing-save'), null);
});

test('world saves export as portable files and import as independent save entries', async () => {
    const harness = createHarness();
    harness.addEntity(makeEntity('portable-cube', 'core:cube', {
        label: 'Packed',
        position: { x: 2, y: 3, z: 4 }
    }));
    const preview = makePreview();
    const original = await harness.manager.createWorldSave('Portable: Checkpoint', preview);

    const descriptor = harness.manager.exportWorldSave(original.id);
    assert.equal(descriptor.name, 'Portable- Checkpoint.grid-save');
    assert.equal(descriptor.mimeType, WORLD_SAVE_FILE_MIME);
    const envelope = JSON.parse(descriptor.text);
    assert.equal(envelope.format, WORLD_SAVE_FILE_FORMAT);
    assert.equal(envelope.version, WORLD_SAVE_FILE_VERSION);
    assert.equal('id' in envelope.save, false);
    assert.deepEqual(envelope.save.preview, normalizeWorldSavePreview(preview));
    assert.deepEqual(
        envelope.save.snapshot.entities.map((entity) => entity.id),
        ['portable-cube']
    );

    const imported = await harness.manager.importWorldSaveFile(descriptor.text, {
        name: descriptor.name,
        mimeType: descriptor.mimeType
    });
    assert.ok(imported);
    assert.notEqual(imported.id, original.id);
    assert.equal(imported.name, original.name);
    assert.equal(imported.objectCount, 1);
    assert.deepEqual(imported.preview, normalizeWorldSavePreview(preview));
    assert.equal(harness.manager.worldSaves.length, 2);
    assert.notEqual(
        storedSave(harness.manager, imported.id).snapshot,
        storedSave(harness.manager, original.id).snapshot
    );
    assert.ok(harness.events.some(({ event, payload }) =>
        event === 'world-save:imported' && payload.id === imported.id));
});

test('world save previews are bounded, replaceable, clearable, and preserved on overwrite', async () => {
    const harness = createHarness();
    harness.addEntity(makeEntity('preview-cube'));
    const initialPreview = makePreview(48, 'image/webp');
    const replacementPreview = makePreview(64, 'image/jpeg', 512, 288);

    const created = await harness.manager.createWorldSave('Preview checkpoint', initialPreview);
    assert.deepEqual(created.preview, normalizeWorldSavePreview(initialPreview));
    assert.deepEqual(storedSave(harness.manager, created.id).preview, created.preview);

    const overwritten = await harness.manager.overwriteWorldSave(created.id);
    assert.deepEqual(overwritten.preview, created.preview, 'world-only overwrite should preserve preview');

    const updated = await harness.manager.setWorldSavePreview(created.id, replacementPreview);
    assert.deepEqual(updated.preview, normalizeWorldSavePreview(replacementPreview));
    assert.ok(harness.events.some(({ event, payload }) =>
        event === 'world-save:preview-changed'
        && payload.id === created.id
        && payload.hasPreview === true));

    assert.equal(await harness.manager.clearWorldSavePreview(created.id), true);
    assert.equal(harness.manager.listWorldSaves()[0].preview, null);
    assert.equal('preview' in storedSave(harness.manager, created.id), false);
    assert.ok(harness.events.some(({ event, payload }) =>
        event === 'world-save:preview-changed'
        && payload.id === created.id
        && payload.hasPreview === false));

    await assert.rejects(
        harness.manager.setWorldSavePreview(created.id, makePreview(WORLD_SAVE_PREVIEW_MAX_BYTES + 1)),
        /invalid or too large/
    );
    assert.equal(await harness.manager.clearWorldSavePreview('missing-save'), false);
});

test('world save imports discard unsafe or oversized optional previews', async () => {
    const harness = createHarness();
    const portable = {
        format: WORLD_SAVE_FILE_FORMAT,
        version: WORLD_SAVE_FILE_VERSION,
        save: makeSave('unsafe-preview', [makeSavedEntity('safe-cube')])
    };
    portable.save.preview = {
        dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        width: 640,
        height: 360
    };

    const imported = await harness.manager.importWorldSaveFile(JSON.stringify(portable), {
        name: 'unsafe-preview.grid-save',
        mimeType: WORLD_SAVE_FILE_MIME
    });
    assert.ok(imported);
    assert.equal(imported.preview, null);
    assert.equal('preview' in storedSave(harness.manager, imported.id), false);

    const oversizedIntrinsic = makePreview(48, 'image/webp', 641, 360);
    portable.save.preview = { ...oversizedIntrinsic, width: 640 };
    const crafted = await harness.manager.importWorldSaveFile(JSON.stringify(portable), {
        name: 'crafted-preview.grid-save',
        mimeType: WORLD_SAVE_FILE_MIME
    });
    assert.ok(crafted);
    assert.equal(crafted.preview, null);
    assert.equal('preview' in storedSave(harness.manager, crafted.id), false);
});

test('world save imports reject ordinary JSON and unsafe snapshots', async () => {
    const harness = createHarness();
    await assert.rejects(
        harness.manager.importWorldSaveFile('{}', {
            name: 'notes.json',
            mimeType: 'application/json'
        }),
        /must end in \.grid-save/
    );
    await assert.rejects(
        harness.manager.importWorldSaveFile(JSON.stringify({
            format: WORLD_SAVE_FILE_FORMAT,
            version: WORLD_SAVE_FILE_VERSION,
            save: makeSave('unsafe', [makeSavedEntity('avatar', 'core:avatar')])
        }), {
            name: 'unsafe.grid-save',
            mimeType: WORLD_SAVE_FILE_MIME
        }),
        /malformed or incompatible/
    );
    assert.deepEqual(harness.manager.listWorldSaves(), []);
});

test('a preparing local file keeps its original layer until its hash is ready', () => {
    const harness = createHarness();
    const pending = harness.addEntity(makeEntity('large-local-file', 'core:file', {
        name: 'archive.bin',
        size: 1024 ** 4,
        hash: null,
        transient: true,
        preparing: true,
        owner: OWNER_KEY
    }), { tracked: false });

    const captured = harness.manager.registerPendingEntity(pending.id);
    assert.equal(captured.layerId, PERSONAL_LAYER);
    assert.equal(harness.manager.getActiveEntityIds().has(pending.id), true);

    harness.manager.activeLayer = PERSONAL_LAYER + 1;
    harness.manager.layerEntities.set(PERSONAL_LAYER + 1, new Set());
    harness.manager.context = {
        type: 'personal', owner: OWNER_KEY, targetLayer: PERSONAL_LAYER + 1
    };
    harness.manager._refreshPendingEntityVisibility();
    assert.equal(pending.mesh.visible, false);
    assert.equal(harness.manager.getActiveEntityIds().has(pending.id), false);

    pending.data.hash = 'a'.repeat(64);
    pending.data.preparing = false;
    delete pending.data.transient;
    assert.equal(harness.manager.commitPendingEntity(pending.id), true);
    assert.equal(harness.manager.layerEntities.get(PERSONAL_LAYER).has(pending.id), true);
    assert.equal(harness.manager.layerEntities.get(PERSONAL_LAYER + 1).has(pending.id), false);
    assert.equal(pending.mesh.visible, false);
});

test('authored object visibility remains hidden across layer visibility changes', () => {
    const harness = createHarness();
    const hidden = harness.addEntity(makeEntity('authored-hidden', 'core:cube', {
        visible: false
    }));
    const shown = harness.addEntity(makeEntity('authored-visible'));

    harness.manager._setLayerVisibility(PERSONAL_LAYER, false);
    assert.equal(hidden.mesh.visible, false);
    assert.equal(shown.mesh.visible, false);

    harness.manager._setLayerVisibility(PERSONAL_LAYER, true);
    assert.equal(hidden.mesh.visible, false,
        'activating the layer does not override authored hidden state');
    assert.equal(shown.mesh.visible, true);

    hidden.data.visible = true;
    assert.equal(harness.manager.refreshEntityVisibility(hidden.id), true);
    assert.equal(hidden.mesh.visible, true);
});

test('persisted hidden objects remain hidden when spawned into the active layer', async () => {
    const harness = createHarness();
    await harness.manager._loadSnapshotIntoLayer({
        spaceId: 'home',
        layerInfo: harness.manager.getLayerInfo(PERSONAL_LAYER),
        entities: [makeSavedEntity('spawn-hidden', 'core:cube', {
            visible: false,
            position: { x: 1, y: 2, z: 3 }
        })]
    }, PERSONAL_LAYER);

    const hidden = harness.entities.get('spawn-hidden');
    assert.ok(hidden);
    assert.equal(hidden.data.visible, false);
    assert.equal(hidden.mesh.visible, false,
        'active-layer spawn combines layer visibility with the authored flag');
});

test('a deleted layer retires its pending ingest generation and cannot be recreated by stale completion', async () => {
    const harness = createHarness();
    const pending = harness.addEntity(makeEntity('pending-delete', 'core:file', {
        name: 'large.bin',
        preparing: true,
        transient: true,
        owner: OWNER_KEY
    }), { tracked: false });
    harness.manager.registerPendingEntity(pending.id);
    const stale = clone(harness.manager.pendingLocalEntities.get(pending.id));

    const nextLayer = PERSONAL_LAYER + 1;
    harness.manager.activeLayer = nextLayer;
    harness.manager.context = { type: 'personal', owner: OWNER_KEY, targetLayer: nextLayer };
    harness.manager.layerInfo.set(nextLayer, {
        id: nextLayer, name: 'Next', owner: OWNER_KEY, spaceId: null, created: 12346
    });
    harness.manager.layerEntities.set(nextLayer, new Set());

    assert.equal(await harness.manager.deleteLayer(PERSONAL_LAYER), true);
    assert.equal(harness.manager.pendingLocalEntities.has(pending.id), false);
    assert.equal(harness.entities.has(pending.id), false);
    assert.ok(harness.manager.layerGenerations.get(stale.layerKey) > stale.generation);

    // Model an already-resolved async callback retaining stale references.
    // The generation check must consume it without recreating the layer.
    harness.entities.set(pending.id, pending);
    harness.manager.pendingLocalEntities.set(pending.id, stale);
    assert.equal(harness.manager.commitPendingEntity(pending.id), true);
    assert.equal(harness.manager.layerEntities.has(PERSONAL_LAYER), false);
    assert.equal(harness.entities.has(pending.id), false);
});

test('a destructive layer replacement invalidates pending ingests from the old incarnation', async () => {
    const harness = createHarness();
    const pending = harness.addEntity(makeEntity('pending-replace', 'core:directory', {
        name: 'Archive',
        children: [],
        preparing: true,
        transient: true,
        owner: OWNER_KEY
    }), { tracked: false });
    harness.manager.registerPendingEntity(pending.id);
    const record = clone(harness.manager.pendingLocalEntities.get(pending.id));

    assert.equal(await harness.manager._replaceLayerTransaction({
        version: 1,
        entities: [makeSavedEntity('replacement-cube', 'core:cube')]
    }, PERSONAL_LAYER, { persist: false, reason: 'test-replacement' }), true);

    assert.equal(harness.manager.pendingLocalEntities.has(pending.id), false);
    assert.equal(harness.entities.has(pending.id), false);
    assert.ok(harness.manager.layerGenerations.get(record.layerKey) > record.generation);
    assert.deepEqual([...harness.manager.layerEntities.get(PERSONAL_LAYER)], ['replacement-cube']);
});

test('a visiting-space ingest survives resync when its owner send fails and retries on peer join', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    const pending = harness.addEntity(makeEntity('visitor-file', 'core:file', {
        name: 'shared.bin',
        hash: 'a'.repeat(64),
        preparing: false,
        owner: VISITOR_KEY
    }), { tracked: false });
    harness.manager.registerPendingEntity(pending.id);

    const requests = [];
    let reachable = false;
    harness.networkApi.sendToPublicKey = (_publicKey, request) => {
        requests.push(clone(request));
        return reachable;
    };
    let resyncs = 0;
    harness.manager._resyncVisitingLayer = () => { resyncs++; };

    assert.equal(harness.manager.commitPendingEntity(pending.id), true);
    assert.equal(harness.manager.pendingLocalEntities.get(pending.id)?.ready, true);
    assert.equal(harness.manager.layerEntities.get(VISITING_LAYER).has(pending.id), false);

    assert.equal(await harness.manager._replaceLayerTransaction({
        version: 1,
        entities: []
    }, VISITING_LAYER, {
        persist: false,
        reason: 'remote-layer-sync',
        invalidatePending: false
    }), true);
    assert.equal(harness.manager.pendingLocalEntities.has(pending.id), true);

    reachable = true;
    harness.manager._onPeerJoined({ id: 'owner-peer', publicKey: OWNER_KEY });
    assert.equal(requests.length, 2);
    assert.equal(harness.manager.pendingLocalEntities.has(pending.id), false);
    assert.equal(harness.manager.layerEntities.get(VISITING_LAYER).has(pending.id), true);
    assert.equal(resyncs, 0);
});

test('accepted visitor directory spawns are stamped to the authenticated requester recursively', async () => {
    const harness = createHarness();
    const forged = makeSavedEntity('visitor-directory', 'core:directory', {
        owner: OWNER_KEY,
        children: [{
            cid: 'nested',
            name: 'Nested',
            isDirectory: true,
            owner: OWNER_KEY,
            children: [{
                cid: 'file',
                name: 'secret.bin',
                isDirectory: false,
                hash: 'b'.repeat(64),
                owner: OWNER_KEY
            }]
        }]
    });

    await harness.manager._processLayerEntityRequest({
        type: 'layer-entity-request',
        action: 'spawn',
        fromPeerId: 'visitor-peer',
        ownerPublicKey: OWNER_KEY,
        layerId: PERSONAL_LAYER,
        entity: forged
    });

    const entity = harness.entities.get('visitor-directory');
    assert.equal(entity.data.owner, VISITOR_KEY);
    assert.equal(entity.data.children[0].owner, VISITOR_KEY);
    assert.equal(entity.data.children[0].children[0].owner, VISITOR_KEY);
    const rebroadcast = harness.signedBroadcasts.at(-1)?.payload?.entity;
    assert.equal(rebroadcast.data.owner, VISITOR_KEY);
    assert.equal(rebroadcast.data.children[0].children[0].owner, VISITOR_KEY);
    assert.equal(harness.events.some(({ event }) =>
        event === 'space:visitor-spawn-accepted'), false,
    'the file-custody event is not published for non-file spawns');
});

test('Users placement policy is enforced by the owner for loaded and cold visitor layers', async () => {
    for (const cold of [false, true]) {
        const h = createHarness();
        const layerId = cold ? PERSONAL_LAYER + 1 : PERSONAL_LAYER;
        const properties = { blockFilePlacement: true };
        const components = [{ type: 'space-users', enabled: true, properties }];
        h.modulesById.set('core.spaces', { api: {
            getActiveLayer: () => h.manager.activeLayer,
            getSpaceComponents: id => h.manager.getSpaceComponents(id)
        } });
        const permissions = new PermissionManager(h.grid);
        let level = 2;
        permissions.getLevel = () => level;
        h.grid.modules.get('core.permissions').api.canUser = permissions.canUser.bind(permissions);
        if (cold) {
            h.manager.layerInfo.set(layerId, { id: layerId, owner: OWNER_KEY, spaceId: 'cold-policy' });
            h.manager.persistedState = { version: 1, activeLayer: PERSONAL_LAYER, layers: {
                [layerId]: { spaceId: 'cold-policy', layerInfo: clone(h.manager.layerInfo.get(layerId)),
                    components, entities: [] }
            } };
        } else h.manager.layerComponents.set(layerId, components);
        const request = async (id, type) => h.manager._processLayerEntityRequest({
            type: 'layer-entity-request', action: 'spawn', fromPeerId: 'visitor-peer',
            ownerPublicKey: OWNER_KEY, layerId,
            entity: makeSavedEntity(id, type, { owner: VISITOR_KEY, name: 'file.bin', hash: 'a'.repeat(64) })
        });
        for (const type of ['core:file', 'core:directory']) {
            await request(`blocked-${type}`, type);
            assert.equal(h.directMessages.at(-1)?.payload?.reason, 'not permitted');
            assert.equal(h.signedBroadcasts.length, 0);
        }
        await request('permitted-cube', 'core:cube');
        assert.equal(h.signedBroadcasts.at(-1)?.payload?.entity?.id, 'permitted-cube');
        level = 3;
        await request('admin-file', 'core:file');
        assert.equal(h.signedBroadcasts.at(-1)?.payload?.entity?.id, 'admin-file');
        properties.exemptInteractionAdmins = false;
        const before = h.signedBroadcasts.length;
        await request('blocked-admin-file', 'core:file');
        assert.equal(h.signedBroadcasts.length, before);
        assert.equal(h.directMessages.at(-1)?.payload?.reason, 'not permitted');
    }
});

test('accepted visitor file spawns publish custody metadata for an unloaded owned layer', async () => {
    const harness = createHarness();
    const coldLayer = PERSONAL_LAYER + 1;
    harness.manager.layerInfo.set(coldLayer, {
        id: coldLayer,
        name: 'Unloaded Workshop',
        owner: OWNER_KEY,
        spaceId: 'unloaded-workshop',
        created: 12346
    });
    harness.manager.persistedState = {
        version: 1,
        activeLayer: PERSONAL_LAYER,
        layers: {
            [coldLayer]: {
                spaceId: 'unloaded-workshop',
                layerInfo: clone(harness.manager.layerInfo.get(coldLayer)),
                components: [],
                entities: []
            }
        }
    };
    const file = makeSavedEntity('cold-visitor-file', 'core:file', {
        name: 'cold.bin',
        size: 17,
        hash: 'c'.repeat(64),
        owner: OWNER_KEY
    });

    await harness.manager._processLayerEntityRequest({
        type: 'layer-entity-request',
        action: 'spawn',
        fromPeerId: 'visitor-peer',
        ownerPublicKey: OWNER_KEY,
        layerId: coldLayer,
        entity: file
    });

    assert.equal(harness.entities.has(file.id), false,
        'the cold path does not load or render the inactive layer');
    assert.equal(
        harness.manager.persistedState.layers[coldLayer].entities[0]?.id,
        file.id);
    const custody = harness.events.find(({ event }) =>
        event === 'space:visitor-spawn-accepted')?.payload;
    assert.deepEqual(custody, {
        entity: {
            ...file,
            data: { ...file.data, owner: VISITOR_KEY }
        },
        layerId: coldLayer,
        loaded: false,
        requesterPublicKey: VISITOR_KEY
    });
});

test('non-serializable visitor spawn payloads are denied before apply or rebroadcast', async () => {
    const harness = createHarness();
    const entity = makeSavedEntity('cyclic-spawn', 'core:cube');
    entity.data.self = entity.data;

    await harness.manager._processLayerEntityRequest({
        type: 'layer-entity-request',
        action: 'spawn',
        fromPeerId: 'visitor-peer',
        ownerPublicKey: OWNER_KEY,
        layerId: PERSONAL_LAYER,
        entity
    });

    assert.equal(harness.entities.has('cyclic-spawn'), false);
    assert.equal(harness.signedBroadcasts.length, 0);
    assert.equal(harness.directMessages.at(-1)?.payload?.reason, 'malformed spawn payload');
});

test('authoritative visitor edits use persisted object access and reserve policy changes for owners', async () => {
    const harness = createHarness();
    const object = harness.addEntity(makeEntity('shared-object', 'core:cube', {
        owner: 'different-object-owner',
        mutationAccess: {
            mode: 'specific',
            users: [VISITOR_KEY]
        }
    }));
    const checks = [];
    harness.grid.modules.get('core.permissions').api.canUser = (publicKey, action, options) => {
        checks.push({ publicKey, action, options: clone(options) });
        if (action === 'entity:permissions') {
            return publicKey === options.targetOwnerId || publicKey === OWNER_KEY;
        }
        if (action === 'entity:modify') {
            return options.targetAccess?.mode === 'specific'
                && options.targetAccess.users?.includes(publicKey);
        }
        return false;
    };

    await harness.manager._processLayerEntityRequest({
        type: 'layer-entity-request',
        action: 'move',
        fromPeerId: 'visitor-peer',
        ownerPublicKey: OWNER_KEY,
        layerId: PERSONAL_LAYER,
        entityId: object.id,
        position: { x: 4, y: 5, z: 6 },
        properties: {
            mutationAccess: {
                mode: 'specific',
                users: [VISITOR_KEY]
            }
        }
    });

    assert.equal(object.position.x, 4);
    assert.equal(checks.some(({ action }) => action === 'entity:permissions'), false,
        'echoing the unchanged access record in an ordinary commit is not a policy rewrite');
    assert.deepEqual(checks.at(-1), {
        publicKey: VISITOR_KEY,
        action: 'entity:modify',
        options: {
            layerId: PERSONAL_LAYER,
            targetOwnerId: 'different-object-owner',
            targetAccess: { mode: 'specific', users: [VISITOR_KEY] }
        }
    });
    assert.equal(harness.signedBroadcasts.length, 1);

    await harness.manager._processLayerEntityRequest({
        type: 'layer-entity-request',
        action: 'move',
        fromPeerId: 'visitor-peer',
        ownerPublicKey: OWNER_KEY,
        layerId: PERSONAL_LAYER,
        entityId: object.id,
        properties: {
            mutationAccess: { mode: 'owner', users: [VISITOR_KEY] }
        }
    });

    assert.deepEqual(object.data.mutationAccess, {
        mode: 'specific',
        users: [VISITOR_KEY]
    }, 'a collaborator cannot rewrite the policy that grants their access');
    assert.equal(harness.directMessages.at(-1)?.payload?.reason,
        'only the object or layer owner can change object access');
    assert.equal(harness.signedBroadcasts.length, 1,
        'denied policy changes are not rebroadcast');

    object.data.owner = VISITOR_KEY;
    await harness.manager._processLayerEntityRequest({
        type: 'layer-entity-request',
        action: 'move',
        fromPeerId: 'visitor-peer',
        ownerPublicKey: OWNER_KEY,
        layerId: PERSONAL_LAYER,
        entityId: object.id,
        properties: {
            mutationAccess: { mode: 'owner', users: [VISITOR_KEY] }
        }
    });

    assert.deepEqual(object.data.mutationAccess, { mode: 'owner', users: [] },
        'the object owner can replace the policy and unused user entries are removed');
    assert.equal(harness.signedBroadcasts.length, 2);
});

test('destroying a directory placeholder cancels its FileManager ingest', () => {
    const removed = [];
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.files') {
                    return { api: { removeFile: (fileId) => removed.push(fileId) } };
                }
                return null;
            }
        }
    };
    const directory = new DirectoryEntity('preparing-directory', 'core:directory', {}, grid);
    directory.childEntities = [];

    directory.onDestroy();

    assert.deepEqual(removed, ['preparing-directory']);
});

test('restore capability is restricted to the owner of an active personal layer', () => {
    const harness = createHarness();
    assert.equal(harness.manager.canRestoreWorldSave(), true);

    harness.manager.context = { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 };
    assert.equal(harness.manager.canRestoreWorldSave(), false);

    harness.manager.context = { type: 'plaza', owner: null, targetLayer: -1 };
    assert.equal(harness.manager.canRestoreWorldSave(), false);

    harness.manager.context = { type: 'personal', owner: OWNER_KEY, targetLayer: PERSONAL_LAYER };
    harness.manager.layerInfo.get(PERSONAL_LAYER).owner = 'different-owner';
    assert.equal(harness.manager.canRestoreWorldSave(), false);
});

test('owner restore replaces objects, preserves avatars, and keeps target layer metadata', async () => {
    const harness = createHarness();
    harness.addEntity(makeEntity('old-cube', 'core:cube', { label: 'Remove me' }));
    harness.addEntity(makeEntity('avatar-1', 'core:avatar', { name: 'Present user' }), { tracked: false });
    const originalLayerInfo = clone(harness.manager.layerInfo.get(PERSONAL_LAYER));

    const save = makeSave('restore-good', [
        makeSavedEntity('new-sphere', 'core:sphere', {
            label: 'Restored',
            owner: VISITOR_KEY,
            position: { x: 7, y: 8, z: 9 }
        })
    ]);
    harness.manager.worldSaves.push(save);

    assert.equal(await harness.manager.restoreWorldSave(save.id), true);
    assert.equal(harness.entities.has('old-cube'), false);
    assert.equal(harness.entities.has('avatar-1'), true);
    assert.equal(harness.entities.has('new-sphere'), true);
    assert.deepEqual([...harness.manager.layerEntities.get(PERSONAL_LAYER)], ['new-sphere']);
    assert.deepEqual(harness.manager.layerInfo.get(PERSONAL_LAYER), originalLayerInfo);
    assert.equal(harness.manager.layers.get(PERSONAL_LAYER), 'home');

    const restored = harness.entities.get('new-sphere');
    assert.deepEqual(
        { x: restored.position.x, y: restored.position.y, z: restored.position.z },
        { x: 7, y: 8, z: 9 }
    );

    const signedReplacement = harness.signedBroadcasts.find(
        (entry) => entry.type === 'world-snapshot-replaced'
    );
    assert.ok(signedReplacement, 'successful owner restore should notify current visitors');
    assert.equal(signedReplacement.payload.ownerPublicKey, OWNER_KEY);
    assert.equal(signedReplacement.payload.layerId, PERSONAL_LAYER);
});

test('a remote replacement preserves an already scheduled personal-layer persist', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    harness.addEntity(makeEntity('remote-old', 'core:cube'));

    // Simulate the debounce timer left by a personal-layer edit immediately
    // before entering or resyncing the remote visiting layer.
    const pendingTimer = setTimeout(() => {}, 60_000);
    harness.manager.persistTimer = pendingTimer;
    let rescheduled = 0;
    harness.manager._schedulePersist = () => { rescheduled++; };

    try {
        const replaced = await harness.manager._replaceLayerTransaction({
            version: 1,
            entities: [makeSavedEntity('remote-new', 'core:sphere')]
        }, VISITING_LAYER, {
            persist: false,
            reason: 'remote-layer-sync'
        });

        assert.equal(replaced, true);
        assert.equal(rescheduled, 1, 'the pending personal-layer write must remain scheduled');
        assert.equal(harness.entities.has('remote-old'), false);
        assert.equal(harness.entities.has('remote-new'), true);

        await harness.manager._replaceLayerTransaction({
            version: 1,
            entities: [makeSavedEntity('remote-newer', 'core:cube')]
        }, VISITING_LAYER, {
            persist: false,
            reason: 'remote-layer-resync'
        });
        assert.equal(rescheduled, 1, 'remote-only replacement must not schedule a disk write');
    } finally {
        clearTimeout(pendingTimer);
    }
});

test('renaming an unloaded layer survives persistence and manager re-instantiation', async () => {
    const harness = createHarness();
    const layerId = 1;
    const originalInfo = {
        id: layerId,
        name: 'Layer 1',
        owner: OWNER_KEY,
        spaceId: 'studio',
        created: 12344
    };
    const savedEntity = makeSavedEntity('inactive-cube', 'core:cube', {
        label: 'Keep inactive content'
    });
    harness.manager.layerInfo.set(layerId, clone(originalInfo));
    harness.manager.persistedState = {
        version: 1,
        savedAt: 1,
        activeLayer: PERSONAL_LAYER,
        layers: {
            [layerId]: {
                spaceId: 'studio',
                layerInfo: clone(originalInfo),
                components: [],
                entities: [savedEntity]
            }
        }
    };
    assert.equal(harness.manager.layerEntities.has(layerId), false,
        'the regression requires a persisted layer that is not loaded');

    assert.equal(harness.manager.renameLayer(layerId, 'Renamed Studio'), true);
    assert.equal(
        harness.manager._getPersistedLayerSnapshot(layerId)?.layerInfo?.name,
        'Renamed Studio',
        'an immediate layer switch must not restore stale metadata before the debounce fires'
    );
    await harness.manager.switchLayer(layerId);
    assert.equal(harness.manager.getLayerInfo(layerId)?.name, 'Renamed Studio');
    await harness.manager._persistState();

    const persisted = harness.storageWrites.find(
        (write) => write.filename === 'space_state.json'
    )?.content;
    assert.ok(persisted);
    assert.equal(persisted.layers[layerId].layerInfo.name, 'Renamed Studio');
    assert.deepEqual(persisted.layers[layerId].entities, [savedEntity],
        'renaming metadata must preserve the unloaded world snapshot');

    const reloadHarness = createHarness();
    reloadHarness.grid.modules.get('core.storage').api.readFile = async (filename) => (
        filename === 'space_state.json' ? clone(persisted) : null
    );
    const reloaded = new SpaceManager(reloadHarness.grid);
    await reloaded._loadPersistedState();

    assert.equal(reloaded.getLayerInfo(layerId)?.name, 'Renamed Studio');
    assert.deepEqual(reloaded._getPersistedLayerSnapshot(layerId)?.entities, [savedEntity]);
});

test('switching personal layers snapshots and unloads inactive runtime objects', async () => {
    const harness = createHarness();
    const nextLayer = PERSONAL_LAYER + 1;
    const current = harness.addEntity(makeEntity('current-cube', 'core:cube', {
        position: { x: 4, y: 5, z: 6 },
        rotation: { x: 0.1, y: 0.2, z: 0.3 },
        scale: { x: 2, y: 3, z: 4 }
    }));
    harness.manager.layerInfo.set(nextLayer, {
        id: nextLayer,
        name: 'Next Layer',
        owner: OWNER_KEY,
        spaceId: 'studio',
        created: 12346
    });
    harness.manager.persistedState = {
        version: 1,
        savedAt: 1,
        activeLayer: PERSONAL_LAYER,
        layers: {
            [nextLayer]: {
                spaceId: 'studio',
                layerInfo: clone(harness.manager.layerInfo.get(nextLayer)),
                components: [],
                entities: [makeSavedEntity('next-sphere', 'core:sphere', {
                    position: { x: 9, y: 8, z: 7 }
                })]
            }
        }
    };

    await harness.manager.switchLayer(nextLayer);
    assert.equal(harness.entities.has(current.id), false,
        'the previous layer object is destroyed instead of remaining hidden');
    assert.equal(harness.manager.layerEntities.has(PERSONAL_LAYER), false);
    assert.deepEqual(
        harness.manager._getPersistedLayerSnapshot(PERSONAL_LAYER).entities[0].data.scale,
        { x: 2, y: 3, z: 4 },
        'the exact authored transform is staged before runtime teardown'
    );
    assert.deepEqual([...harness.entities.keys()], ['next-sphere']);

    await harness.manager.switchLayer(PERSONAL_LAYER);
    assert.equal(harness.entities.has('next-sphere'), false,
        'the second layer is also released when it becomes inactive');
    assert.deepEqual([...harness.entities.keys()], ['current-cube']);
    const restored = harness.entities.get('current-cube');
    assert.deepEqual(
        {
            position: { x: restored.position.x, y: restored.position.y, z: restored.position.z },
            rotation: { x: restored.rotation.x, y: restored.rotation.y, z: restored.rotation.z },
            scale: { x: restored.scale.x, y: restored.scale.y, z: restored.scale.z }
        },
        {
            position: { x: 4, y: 5, z: 6 },
            rotation: { x: 0.1, y: 0.2, z: 0.3 },
            scale: { x: 2, y: 3, z: 4 }
        }
    );
});

test('space leave lifecycle runs before a personal layer is snapshotted', async () => {
    const calls = [];
    const manager = new SpaceManager({
        engine: {
            modules: {
                notifySpaceLeave: async (space) => calls.push(`leave:${space.id}`),
                notifySpaceEnter: async () => {}
            }
        },
        modules: { get: () => null, emit: () => {} }
    });
    manager.activeLayer = PERSONAL_LAYER;
    manager.context = { type: 'personal', owner: OWNER_KEY, targetLayer: PERSONAL_LAYER };
    manager.layers.set(PERSONAL_LAYER, 'home');
    manager.layerInfo.set(PERSONAL_LAYER, {
        id: PERSONAL_LAYER,
        name: 'Home',
        owner: OWNER_KEY,
        spaceId: 'home'
    });
    manager.layerEntities.set(PERSONAL_LAYER, new Set(['transient-addon-entity']));
    manager._stagePersistedLayerSnapshot = () => { calls.push('snapshot'); };
    manager._persistState = async () => { calls.push('persist'); };
    manager.unloadLayer = async () => { calls.push('unload'); };

    await manager._releaseLayerRuntime(PERSONAL_LAYER);

    assert.deepEqual(calls, ['leave:home', 'snapshot', 'persist', 'unload']);
});

test('a pending ingest completed after layer release merges into the staged snapshot', async () => {
    const harness = createHarness();
    const nextLayer = PERSONAL_LAYER + 1;
    harness.addEntity(makeEntity('existing-cube', 'core:cube', {
        label: 'Preserve me'
    }));
    const pending = harness.addEntity(makeEntity('pending-file', 'core:file', {
        name: 'large.glb',
        hash: 'a'.repeat(64),
        size: 1234,
        mimeType: 'model/gltf-binary'
    }), { tracked: false });
    harness.manager.registerPendingEntity(pending.id);

    const nextInfo = {
        id: nextLayer,
        name: 'Next Layer',
        owner: OWNER_KEY,
        spaceId: 'studio',
        created: 12346
    };
    harness.manager.layerInfo.set(nextLayer, clone(nextInfo));
    harness.manager.persistedState = {
        version: 1,
        savedAt: 1,
        activeLayer: PERSONAL_LAYER,
        layers: {
            [nextLayer]: {
                spaceId: 'studio',
                layerInfo: clone(nextInfo),
                components: [],
                entities: []
            }
        }
    };

    await harness.manager.switchLayer(nextLayer);
    assert.equal(harness.manager.layerEntities.has(PERSONAL_LAYER), false);
    assert.deepEqual(
        harness.manager._getPersistedLayerSnapshot(PERSONAL_LAYER).entities.map((entry) => entry.id),
        ['existing-cube']
    );

    assert.equal(harness.manager.commitPendingEntity(pending.id), true);
    assert.equal(harness.manager.layerEntities.has(PERSONAL_LAYER), false,
        'an inactive completion must not mark a partial runtime layer as loaded');
    assert.equal(harness.entities.has(pending.id), false,
        'the completed inactive placeholder is released after staging');
    assert.deepEqual(
        harness.manager._getPersistedLayerSnapshot(PERSONAL_LAYER).entities
            .map((entry) => entry.id).sort(),
        ['existing-cube', 'pending-file']
    );

    await harness.manager._persistState();
    const persisted = harness.storageWrites.at(-1).content.layers[PERSONAL_LAYER];
    assert.deepEqual(persisted.entities.map((entry) => entry.id).sort(), [
        'existing-cube',
        'pending-file'
    ]);
});

test('a pending ingest completed during layer release is flushed before unload', async () => {
    const harness = createHarness();
    const nextLayer = PERSONAL_LAYER + 1;
    const pending = harness.addEntity(makeEntity('mid-release-file', 'core:file', {
        name: 'large.glb',
        hash: 'b'.repeat(64),
        size: 4321,
        mimeType: 'model/gltf-binary'
    }), { tracked: false });
    harness.manager.registerPendingEntity(pending.id);

    const nextInfo = {
        id: nextLayer,
        name: 'Next Layer',
        owner: OWNER_KEY,
        spaceId: 'studio',
        created: 12346
    };
    harness.manager.layerInfo.set(nextLayer, clone(nextInfo));
    harness.manager.persistedState = {
        version: 1,
        savedAt: 1,
        activeLayer: PERSONAL_LAYER,
        layers: {
            [nextLayer]: {
                spaceId: 'studio',
                layerInfo: clone(nextInfo),
                components: [],
                entities: []
            }
        }
    };

    const storage = harness.grid.modules.get('core.storage').api;
    const saveFile = storage.saveFile.bind(storage);
    let saveCalls = 0;
    let releaseFirstSave;
    let markFirstSaveStarted;
    const firstSaveGate = new Promise((resolve) => { releaseFirstSave = resolve; });
    const firstSaveStarted = new Promise((resolve) => { markFirstSaveStarted = resolve; });
    storage.saveFile = async (filename, content) => {
        saveCalls++;
        if (saveCalls === 1) {
            markFirstSaveStarted();
            await firstSaveGate;
        }
        return await saveFile(filename, content);
    };

    const switching = harness.manager.switchLayer(nextLayer);
    await firstSaveStarted;
    assert.equal(harness.manager._releasingLayers.has(PERSONAL_LAYER), true);
    assert.equal(harness.manager.commitPendingEntity(pending.id), true);
    releaseFirstSave();
    await switching;

    assert.ok(saveCalls >= 2, 'a completion during the first write forces a follow-up flush');
    assert.equal(harness.manager.layerEntities.has(PERSONAL_LAYER), false);
    assert.equal(harness.entities.has(pending.id), false);
    assert.deepEqual(
        harness.manager._getPersistedLayerSnapshot(PERSONAL_LAYER).entities
            .map((entry) => entry.id),
        [pending.id]
    );
});

test('an ordinary live mutation during layer release is flushed before unload', async () => {
    const harness = createHarness();
    const nextLayer = PERSONAL_LAYER + 1;
    harness.addEntity(makeEntity('release-base'));
    const nextInfo = {
        id: nextLayer,
        name: 'Next Layer',
        owner: OWNER_KEY,
        spaceId: 'studio',
        created: 12346
    };
    harness.manager.layerInfo.set(nextLayer, clone(nextInfo));
    harness.manager.persistedState = {
        version: 1,
        savedAt: 1,
        activeLayer: PERSONAL_LAYER,
        layers: {
            [nextLayer]: {
                spaceId: 'studio',
                layerInfo: clone(nextInfo),
                components: [],
                entities: []
            }
        }
    };

    const storage = harness.grid.modules.get('core.storage').api;
    const saveFile = storage.saveFile.bind(storage);
    let saveCalls = 0;
    let releaseFirstSave;
    let markFirstSaveStarted;
    const firstSaveGate = new Promise((resolve) => { releaseFirstSave = resolve; });
    const firstSaveStarted = new Promise((resolve) => { markFirstSaveStarted = resolve; });
    storage.saveFile = async (filename, content) => {
        saveCalls++;
        if (saveCalls === 1) {
            markFirstSaveStarted();
            await firstSaveGate;
        }
        return await saveFile(filename, content);
    };
    harness.manager._schedulePersist = () => {
        harness.manager._markPersistedStateMutation();
    };

    const switching = harness.manager.switchLayer(nextLayer);
    await firstSaveStarted;
    harness.addEntity(makeEntity('release-late-spawn'));
    harness.manager._schedulePersist();
    releaseFirstSave();
    await switching;

    assert.ok(saveCalls >= 2, 'a changed live generation forces another write');
    assert.deepEqual(
        harness.manager._getPersistedLayerSnapshot(PERSONAL_LAYER).entities
            .map((entry) => entry.id).sort(),
        ['release-base', 'release-late-spawn']
    );
});

test('a failed release write retains a mid-flight completion and schedules retry', async () => {
    const harness = createHarness();
    const nextLayer = PERSONAL_LAYER + 1;
    harness.addEntity(makeEntity('release-existing'));
    const pending = harness.addEntity(makeEntity('release-failure-file', 'core:file', {
        name: 'retry.bin',
        hash: 'd'.repeat(64),
        size: 101,
        mimeType: 'application/octet-stream'
    }), { tracked: false });
    harness.manager.registerPendingEntity(pending.id);
    harness.manager.layerInfo.set(nextLayer, {
        id: nextLayer,
        name: 'Next Layer',
        owner: OWNER_KEY,
        spaceId: 'studio',
        created: 12346
    });

    let failFirstSave;
    let markFirstSaveStarted;
    const firstSaveGate = new Promise((resolve) => { failFirstSave = resolve; });
    const firstSaveStarted = new Promise((resolve) => { markFirstSaveStarted = resolve; });
    harness.grid.modules.get('core.storage').api.saveFile = async () => {
        markFirstSaveStarted();
        await firstSaveGate;
        throw new Error('disk unavailable');
    };
    let retrySchedules = 0;
    harness.manager._schedulePersist = () => { retrySchedules++; };

    const switching = harness.manager.switchLayer(nextLayer);
    await firstSaveStarted;
    assert.equal(harness.manager.commitPendingEntity(pending.id), true);
    failFirstSave();
    await assert.rejects(switching, /disk unavailable/);

    assert.ok(retrySchedules >= 2,
        'the completion and failed release both retain a persistence retry');
    assert.equal(harness.manager.activeLayer, PERSONAL_LAYER);
    assert.equal(harness.manager.layerEntities.get(PERSONAL_LAYER)?.has(pending.id), true);
    assert.equal(harness.entities.has(pending.id), true);
    assert.deepEqual(
        harness.manager._getPersistedLayerSnapshot(PERSONAL_LAYER).entities
            .map((entry) => entry.id).sort(),
        ['release-existing', 'release-failure-file']
    );
});

test('an inactive pending completion survives an already in-flight persistence write', async () => {
    const harness = createHarness();
    const inactiveLayer = PERSONAL_LAYER + 1;
    const info = {
        id: inactiveLayer,
        name: 'Inactive Layer',
        owner: OWNER_KEY,
        spaceId: 'studio',
        created: 12346
    };
    harness.manager.layerInfo.set(inactiveLayer, clone(info));
    harness.manager.persistedState = {
        version: 1,
        savedAt: 1,
        activeLayer: PERSONAL_LAYER,
        layers: {
            [inactiveLayer]: {
                spaceId: 'studio',
                layerInfo: clone(info),
                components: [],
                entities: [makeSavedEntity('existing-inactive')]
            }
        }
    };

    const pending = makeEntity('concurrent-pending-file', 'core:file', {
        name: 'concurrent.bin',
        hash: 'c'.repeat(64),
        size: 99,
        mimeType: 'application/octet-stream'
    });
    harness.entities.set(pending.id, pending);
    const layerKey = `layer:${inactiveLayer}`;
    harness.manager.pendingLocalEntities.set(pending.id, {
        layerId: inactiveLayer,
        context: { type: 'personal', owner: OWNER_KEY, targetLayer: inactiveLayer },
        layerKey,
        generation: 0,
        ready: false
    });

    const storage = harness.grid.modules.get('core.storage').api;
    const saveFile = storage.saveFile.bind(storage);
    let releaseFirstSave;
    let markFirstSaveStarted;
    const firstSaveGate = new Promise((resolve) => { releaseFirstSave = resolve; });
    const firstSaveStarted = new Promise((resolve) => { markFirstSaveStarted = resolve; });
    let saveCalls = 0;
    storage.saveFile = async (filename, content) => {
        saveCalls++;
        if (saveCalls === 1) {
            markFirstSaveStarted();
            await firstSaveGate;
        }
        return await saveFile(filename, content);
    };

    const firstPersist = harness.manager._persistState();
    await firstSaveStarted;
    assert.equal(harness.manager.commitPendingEntity(pending.id), true);
    const followUpPersist = harness.manager._persistState();
    releaseFirstSave();
    await Promise.all([firstPersist, followUpPersist]);

    assert.equal(saveCalls, 2, 'persistence writes are serialized');
    const expectedIds = ['concurrent-pending-file', 'existing-inactive'];
    assert.deepEqual(
        harness.manager._getPersistedLayerSnapshot(inactiveLayer).entities
            .map((entry) => entry.id).sort(),
        expectedIds
    );
    assert.deepEqual(
        harness.storageWrites.at(-1).content.layers[inactiveLayer].entities
            .map((entry) => entry.id).sort(),
        expectedIds
    );
});

test('clearing or replacing a layer invalidates pending ingests and resets its space id', async () => {
    const clearHarness = createHarness();
    const clearedLayer = PERSONAL_LAYER + 1;
    const clearedInfo = {
        id: clearedLayer,
        name: 'Clear Me',
        owner: OWNER_KEY,
        spaceId: 'old-space',
        created: 12346
    };
    clearHarness.manager.layerInfo.set(clearedLayer, clone(clearedInfo));
    clearHarness.manager.persistedState = {
        version: 1,
        savedAt: 1,
        activeLayer: PERSONAL_LAYER,
        layers: {
            [clearedLayer]: {
                spaceId: 'old-space',
                layerInfo: clone(clearedInfo),
                components: [],
                entities: [makeSavedEntity('old-object')]
            }
        }
    };
    const pendingClear = makeEntity('pending-clear', 'core:file');
    clearHarness.entities.set(pendingClear.id, pendingClear);
    const layerKey = `layer:${clearedLayer}`;
    const stalePending = {
        layerId: clearedLayer,
        context: { type: 'personal', owner: OWNER_KEY, targetLayer: clearedLayer },
        layerKey,
        generation: 0,
        ready: false
    };
    clearHarness.manager.pendingLocalEntities.set(pendingClear.id, stalePending);

    await clearHarness.manager.unloadLayer(clearedLayer, { clearPersisted: true });

    assert.equal(clearHarness.manager.layerGenerations.get(layerKey), 1);
    assert.equal(clearHarness.entities.has(pendingClear.id), false);
    assert.equal(clearHarness.manager.pendingLocalEntities.has(pendingClear.id), false);
    assert.equal(clearHarness.manager.listLayers()
        .find((layer) => layer.id === clearedLayer).spaceId, null);

    const staleCompletion = makeEntity(pendingClear.id, 'core:file');
    clearHarness.entities.set(staleCompletion.id, staleCompletion);
    clearHarness.manager.pendingLocalEntities.set(staleCompletion.id, stalePending);
    assert.equal(clearHarness.manager.commitPendingEntity(staleCompletion.id), true);
    assert.equal(clearHarness.entities.has(staleCompletion.id), false,
        'a stale completion after clear is retired');
    assert.equal(clearHarness.manager.layerEntities.has(clearedLayer), false,
        'a stale completion cannot recreate the cleared runtime layer');

    await clearHarness.manager._persistState();
    const clearedSnapshot = clearHarness.storageWrites.at(-1).content.layers[clearedLayer];
    assert.equal(clearedSnapshot.spaceId, null);
    assert.equal(clearedSnapshot.layerInfo.spaceId, null);
    assert.deepEqual(clearedSnapshot.entities, []);

    const reloadHarness = createHarness();
    reloadHarness.grid.modules.get('core.storage').api.readFile = async (filename) => (
        filename === 'space_state.json'
            ? clone(clearHarness.storageWrites.at(-1).content)
            : null
    );
    const reloaded = new SpaceManager(reloadHarness.grid);
    await reloaded._loadPersistedState();
    assert.equal(reloaded.listLayers().find((layer) => layer.id === clearedLayer).spaceId, null,
        'the cleared space id stays absent after a manager restart');

    const replaceHarness = createHarness();
    const pendingReplace = replaceHarness.addEntity(makeEntity('pending-replace', 'core:file'), {
        tracked: false
    });
    replaceHarness.manager.registerPendingEntity(pendingReplace.id);
    const staleReplacementPending = clone(
        replaceHarness.manager.pendingLocalEntities.get(pendingReplace.id)
    );
    replaceHarness.manager.register('replacement', {
        name: 'Replacement',
        entities: []
    });

    assert.equal(await replaceHarness.manager.load('replacement', PERSONAL_LAYER), true);
    assert.equal(replaceHarness.entities.has(pendingReplace.id), false);
    assert.equal(replaceHarness.manager.pendingLocalEntities.has(pendingReplace.id), false);
    assert.equal(replaceHarness.manager.layerInfo.get(PERSONAL_LAYER).spaceId, 'replacement');
    assert.ok(
        replaceHarness.manager.layerGenerations.get(staleReplacementPending.layerKey)
            > staleReplacementPending.generation
    );

    const lateReplacement = makeEntity(pendingReplace.id, 'core:file');
    replaceHarness.entities.set(lateReplacement.id, lateReplacement);
    replaceHarness.manager.pendingLocalEntities.set(lateReplacement.id, staleReplacementPending);
    assert.equal(replaceHarness.manager.commitPendingEntity(lateReplacement.id), true);
    assert.equal(replaceHarness.entities.has(lateReplacement.id), false,
        'a stale completion cannot populate the replacement layer');
    assert.deepEqual(replaceHarness.manager._snapshotLayer(PERSONAL_LAYER).entities, []);
});

test('loading a space into an inactive personal layer stages objects without instantiating them', async () => {
    const harness = createHarness();
    const nextLayer = PERSONAL_LAYER + 1;
    harness.manager.layerInfo.set(nextLayer, {
        id: nextLayer,
        name: 'Gallery',
        owner: OWNER_KEY,
        spaceId: null,
        created: 12346
    });
    harness.manager.register('gallery', {
        name: 'Gallery',
        components: [{ id: 'ambient', type: 'test:ambient', enabled: true, properties: {} }],
        entities: [{
            type: 'core:cube',
            data: {
                position: { x: 7, y: 8, z: 9 },
                rotation: { x: 0.1, y: 0.2, z: 0.3 },
                scale: { x: 2, y: 3, z: 4 }
            }
        }]
    });

    assert.equal(await harness.manager.load('gallery', nextLayer), true);
    assert.equal(harness.manager.layerEntities.has(nextLayer), false);
    assert.equal(harness.manager.layers.has(nextLayer), false);
    assert.equal(harness.entities.size, 0, 'inactive definitions do not allocate runtime entities');
    assert.equal(harness.manager.getLayerInfo(nextLayer).spaceId, 'gallery');
    const staged = harness.manager._getPersistedLayerSnapshot(nextLayer);
    assert.equal(staged.spaceId, 'gallery');
    assert.equal(staged.entities.length, 1);
    assert.equal(staged.entities[0].type, 'core:cube');
    assert.deepEqual(staged.entities[0].data.scale, { x: 2, y: 3, z: 4 });
    assert.deepEqual(staged.components, [
        { id: 'ambient', type: 'test:ambient', enabled: true, properties: {} }
    ]);
});

test('the active personal layer can be kept loaded before leaving and unpinned in place', async () => {
    const harness = createHarness();
    const destinationLayer = PERSONAL_LAYER + 1;
    const activeEntity = harness.addEntity(makeEntity('active-retained-cube'));
    const destinationInfo = {
        id: destinationLayer,
        name: 'Destination',
        owner: OWNER_KEY,
        spaceId: 'home',
        created: 12346
    };
    harness.manager.layerInfo.set(destinationLayer, clone(destinationInfo));
    harness.manager.persistedState = {
        version: 1,
        savedAt: 1,
        activeLayer: PERSONAL_LAYER,
        backgroundLoadedLayers: [],
        layers: {
            [destinationLayer]: {
                spaceId: 'home',
                layerInfo: clone(destinationInfo),
                components: [],
                entities: [makeSavedEntity('destination-cube')]
            }
        }
    };

    assert.equal(
        await harness.manager.setLayerRuntimeLoaded(PERSONAL_LAYER, true),
        true
    );
    let activeLayer = harness.manager.listLayers().find(
        ({ id }) => id === PERSONAL_LAYER
    );
    assert.equal(activeLayer.selected, true);
    assert.equal(activeLayer.retained, true);
    assert.equal(harness.manager._sessionBackgroundLayers.has(PERSONAL_LAYER), true,
        'an explicit choice also overrides safe-boot suppression for this session');

    await harness.manager._persistState();
    assert.deepEqual(
        harness.storageWrites.at(-1).content.backgroundLoadedLayers,
        [PERSONAL_LAYER]
    );

    await harness.manager.switchLayer(destinationLayer);
    assert.equal(harness.entities.get(activeEntity.id)?.mesh?.visible, false);
    assert.equal(harness.entities.has(activeEntity.id), true,
        'the layer selected while active remains instantiated after leaving');

    await harness.manager.switchLayer(PERSONAL_LAYER);
    assert.equal(harness.entities.get(activeEntity.id)?.mesh?.visible, true);
    assert.equal(
        await harness.manager.setLayerRuntimeLoaded(PERSONAL_LAYER, false),
        true
    );
    activeLayer = harness.manager.listLayers().find(
        ({ id }) => id === PERSONAL_LAYER
    );
    assert.equal(activeLayer.selected, false);
    assert.equal(activeLayer.retained, false);
    assert.equal(harness.entities.has(activeEntity.id), true,
        'clearing retention does not unload the layer while it is active');

    await harness.manager.switchLayer(destinationLayer);
    assert.equal(harness.entities.has(activeEntity.id), false,
        'the unpinned layer releases normally when the user leaves');
    await harness.manager._persistState();
    assert.deepEqual(
        harness.storageWrites.at(-1).content.backgroundLoadedLayers,
        []
    );
    assert.ok(harness.events.some(({ event, payload }) =>
        event === 'layer:runtime-retention-changed'
        && payload.layerId === PERSONAL_LAYER
        && payload.retained === true));
    assert.ok(harness.events.some(({ event, payload }) =>
        event === 'layer:runtime-retention-changed'
        && payload.layerId === PERSONAL_LAYER
        && payload.retained === false));
});

test('layer visibility wins after visible renderer runtimes tear down', async () => {
    const harness = createHarness();
    const overlayLayer = PERSONAL_LAYER + 1;
    const destinationLayer = PERSONAL_LAYER + 2;
    const renderFeatures = new RenderFeatureManager();
    harness.modulesById.set('core.scene', {
        api: { getRenderFeatureManager: () => renderFeatures }
    });

    const definition = createMeshRendererComponentDefinition();
    assert.equal(definition.runtimeScope, 'visible');
    const runtimes = new Map();
    const createRuntime = (entity, layerId) => {
        const component = {
            id: `mesh-renderer-${entity.id}`,
            type: definition.type,
            enabled: true,
            properties: clone(definition.defaultProperties)
        };
        entity.data.components = [component];
        const runtime = definition.createRuntime({
            grid: harness.grid,
            host: { layerId },
            object: entity,
            component,
            getComponent: () => component,
            setStatus() {}
        });
        runtime.start();
        runtimes.set(layerId, runtime);
        return runtime;
    };
    const reconcileVisibleRuntimes = () => {
        const visibleLayers = new Set(harness.manager.getVisibleLayerIds());
        for (const [layerId, runtime] of runtimes) {
            if (!visibleLayers.has(layerId)) runtime.destroy();
        }
    };
    harness.grid.modules.on('layer:overlay-changed', reconcileVisibleRuntimes);
    harness.grid.modules.on('context:changed', reconcileVisibleRuntimes);

    const overlayInfo = {
        id: overlayLayer,
        name: 'Overlay',
        owner: OWNER_KEY,
        spaceId: 'overlay',
        created: 12346
    };
    harness.manager.layerInfo.set(overlayLayer, overlayInfo);
    harness.manager.layers.set(overlayLayer, overlayInfo.spaceId);
    harness.manager.layerEntities.set(overlayLayer, new Set());
    harness.manager.backgroundLoadedLayers.add(overlayLayer);
    harness.manager._sessionBackgroundLayers.add(overlayLayer);
    harness.manager.overlayLayers.add(overlayLayer);
    const overlayEntity = makeRenderableEntity('overlay-renderer');
    harness.entities.set(overlayEntity.id, overlayEntity);
    harness.manager.layerEntities.get(overlayLayer).add(overlayEntity.id);
    createRuntime(overlayEntity, overlayLayer);

    assert.equal(overlayEntity.mesh.visible, true);
    assert.equal(await harness.manager.setLayerOverlay(overlayLayer, false), true);
    assert.equal(overlayEntity.mesh.visible, false,
        'renderer cleanup cannot reveal an overlay after it is hidden');

    const activeEntity = makeRenderableEntity('retained-renderer');
    harness.entities.set(activeEntity.id, activeEntity);
    harness.manager.layerEntities.get(PERSONAL_LAYER).add(activeEntity.id);
    createRuntime(activeEntity, PERSONAL_LAYER);
    harness.manager.backgroundLoadedLayers.add(PERSONAL_LAYER);
    harness.manager._sessionBackgroundLayers.add(PERSONAL_LAYER);

    const destinationInfo = {
        id: destinationLayer,
        name: 'Destination',
        owner: OWNER_KEY,
        spaceId: 'destination',
        created: 12347
    };
    harness.manager.layerInfo.set(destinationLayer, destinationInfo);
    harness.manager.layers.set(destinationLayer, destinationInfo.spaceId);
    harness.manager.layerEntities.set(destinationLayer, new Set());

    await harness.manager.switchLayer(destinationLayer);
    assert.equal(harness.entities.has(activeEntity.id), true);
    assert.equal(activeEntity.mesh.visible, false,
        'renderer cleanup cannot reveal a retained layer after leaving it');

    renderFeatures.destroy();
    for (const entity of [overlayEntity, activeEntity]) {
        entity.mesh.geometry.dispose();
        entity.mesh.material.dispose();
    }
});

test('retained personal layers stay instantiated in the background and stop non-destructively', async () => {
    const harness = createHarness();
    const backgroundLayer = PERSONAL_LAYER + 1;
    const destinationLayer = PERSONAL_LAYER + 2;
    const backgroundInfo = {
        id: backgroundLayer,
        name: 'Automation',
        owner: OWNER_KEY,
        spaceId: 'automation',
        created: 12346
    };
    const destinationInfo = {
        id: destinationLayer,
        name: 'Destination',
        owner: OWNER_KEY,
        spaceId: 'destination',
        created: 12347
    };
    harness.manager.layerInfo.set(backgroundLayer, clone(backgroundInfo));
    harness.manager.layerInfo.set(destinationLayer, clone(destinationInfo));
    harness.manager.persistedState = {
        version: 1,
        savedAt: 1,
        activeLayer: PERSONAL_LAYER,
        backgroundLoadedLayers: [],
        layers: {
            [backgroundLayer]: {
                spaceId: 'automation',
                layerInfo: clone(backgroundInfo),
                components: [{
                    id: 'timer', type: 'timer-sequence', version: 1,
                    enabled: true, properties: { autostart: true }
                }],
                entities: [makeSavedEntity('background-cube')]
            },
            [destinationLayer]: {
                spaceId: 'destination',
                layerInfo: clone(destinationInfo),
                components: [],
                entities: [makeSavedEntity('destination-sphere', 'core:sphere')]
            }
        }
    };

    assert.equal(await harness.manager.loadLayerRuntime(backgroundLayer), true);
    assert.equal(harness.entities.get('background-cube')?.mesh?.visible, false);
    assert.equal(harness.manager.listLayers().find(
        (layer) => layer.id === backgroundLayer
    )?.retained, true);

    await harness.manager.switchLayer(backgroundLayer);
    assert.equal(harness.entities.get('background-cube')?.mesh?.visible, true);
    await harness.manager.switchLayer(destinationLayer);
    assert.equal(harness.entities.has('background-cube'), true,
        'a retained previous layer remains instantiated');
    assert.equal(harness.entities.get('background-cube')?.mesh?.visible, false);
    assert.equal(harness.entities.has('destination-sphere'), true);

    const backgroundCube = harness.entities.get('background-cube');
    backgroundCube.position.x = 12;
    assert.equal(harness.manager.commitEntityTransform(backgroundCube.id), true,
        'background automation can durably commit an authored object mutation');
    await harness.manager._authoritativeBroadcastQueue;
    assert.equal(harness.signedBroadcasts.at(-1)?.payload?.layerId, backgroundLayer,
        'background object changes synchronize in their own layer scope');

    harness.manager.layerComponents.set(backgroundLayer, [{
        id: 'timer', type: 'timer-sequence', version: 1,
        enabled: true, properties: { autostart: true, tick: 2 }
    }]);
    assert.equal(harness.manager.commitSpaceComponents(backgroundLayer), true);
    await harness.manager._authoritativeBroadcastQueue;
    assert.equal(harness.signedBroadcasts.at(-1)?.payload?.layerId, backgroundLayer,
        'background space-component state synchronizes to current visitors');

    const releaseLayer = harness.manager._releaseLayerRuntime.bind(harness.manager);
    harness.manager._releaseLayerRuntime = async () => {
        throw new Error('disk unavailable');
    };
    assert.equal(await harness.manager.releaseLayerRuntime(backgroundLayer), false);
    assert.equal(harness.manager.backgroundLoadedLayers.has(backgroundLayer), true,
        'a failed Stop restores the retained selection');
    assert.equal(harness.manager.listLayers().find(
        (layer) => layer.id === backgroundLayer
    )?.running, true, 'a failed Stop still reports the live runtime');
    harness.manager._releaseLayerRuntime = releaseLayer;

    assert.equal(await harness.manager.releaseLayerRuntime(backgroundLayer), true);
    assert.equal(harness.entities.has('background-cube'), false);
    assert.ok(harness.manager._getPersistedLayerSnapshot(backgroundLayer)?.entities
        ?.some((entry) => entry.id === 'background-cube'));
    assert.equal(harness.manager.backgroundLoadedLayers.has(backgroundLayer), false);
});

test('live personal-layer moves update membership, visibility, persistence, and both sync scopes', async () => {
    const harness = createHarness();
    const overlayLayer = PERSONAL_LAYER + 1;
    const hiddenLayer = PERSONAL_LAYER + 2;
    for (const [id, name] of [
        [overlayLayer, 'Reference'],
        [hiddenLayer, 'Automation']
    ]) {
        harness.manager.layerInfo.set(id, {
            id,
            name,
            owner: OWNER_KEY,
            spaceId: name.toLowerCase(),
            created: 12345 + id
        });
        harness.manager.layers.set(id, name.toLowerCase());
        harness.manager.layerEntities.set(id, new Set());
        harness.manager.backgroundLoadedLayers.add(id);
        harness.manager._sessionBackgroundLayers.add(id);
    }
    harness.manager.overlayLayers.add(overlayLayer);

    const cube = harness.addEntity(makeEntity('layer-move-cube', 'core:cube', {
        name: 'Movable',
        position: { x: 4, y: 5, z: 6 }
    }));
    assert.equal(harness.manager.moveEntityToLayer(cube.id, overlayLayer), true);
    assert.equal(harness.manager.layerEntities.get(PERSONAL_LAYER).has(cube.id), false);
    assert.equal(harness.manager.layerEntities.get(overlayLayer).has(cube.id), true);
    assert.equal(cube.mesh.visible, true, 'an overlaid destination stays visible');
    assert.deepEqual(
        harness.events.filter(({ event }) => event === 'entity:changed').at(-1)?.payload,
        {
            id: cube.id,
            entity: cube,
            reason: 'layer-membership',
            fromLayerId: PERSONAL_LAYER,
            toLayerId: overlayLayer
        }
    );

    await harness.manager._authoritativeBroadcastQueue;
    assert.deepEqual(
        harness.signedBroadcasts.slice(-2).map(({ payload }) => [
            payload.action,
            payload.layerId,
            payload.entityId || payload.entity?.id
        ]),
        [
            ['remove', PERSONAL_LAYER, cube.id],
            ['spawn', overlayLayer, cube.id]
        ]
    );

    assert.equal(harness.manager.moveEntityToLayer(cube.id, hiddenLayer), true);
    assert.equal(cube.mesh.visible, false, 'a retained non-overlay destination hides the object');
    await harness.manager._persistState();
    const persisted = harness.storageWrites.at(-1).content.layers;
    assert.equal(
        persisted[PERSONAL_LAYER].entities.some(({ id }) => id === cube.id),
        false
    );
    assert.equal(
        persisted[overlayLayer].entities.some(({ id }) => id === cube.id),
        false
    );
    assert.equal(
        persisted[hiddenLayer].entities.some(({ id }) => id === cube.id),
        true
    );

    assert.equal(harness.manager.moveEntityToLayer(cube.id, hiddenLayer), false,
        'the current layer is never a destination');
    assert.equal(harness.manager.moveEntityToLayer(cube.id, VISITING_LAYER), false,
        'cross-owner network transfers are not presented as atomic moves');
    assert.equal(harness.manager.moveEntityToLayer('missing', PERSONAL_LAYER), false);
});

test('batched layer moves commit complete membership before reconciliation events', async () => {
    const harness = createHarness();
    const targetLayer = PERSONAL_LAYER + 1;
    harness.manager.layerInfo.set(targetLayer, {
        id: targetLayer,
        name: 'Reference',
        owner: OWNER_KEY,
        spaceId: 'reference',
        created: 12346
    });
    harness.manager.layers.set(targetLayer, 'reference');
    harness.manager.layerEntities.set(targetLayer, new Set());
    harness.manager.backgroundLoadedLayers.add(targetLayer);
    harness.manager._sessionBackgroundLayers.add(targetLayer);

    const parent = harness.addEntity(makeEntity('batch-parent'));
    const child = harness.addEntity(makeEntity('batch-child', 'core:sphere', {
        components: [{
            id: 'batch-attachment',
            type: 'parent-attachment',
            version: 1,
            enabled: true,
            properties: { parentObjectId: parent.id }
        }]
    }));
    const membershipAtEvent = [];
    harness.grid.modules.on('entity:changed', ({ reason }) => {
        if (reason !== 'layer-membership') return;
        membershipAtEvent.push([
            harness.manager.getEntityLayerId(parent.id),
            harness.manager.getEntityLayerId(child.id)
        ]);
    });

    assert.equal(
        harness.manager.moveEntitiesToLayer([parent.id, child.id], targetLayer),
        true
    );
    assert.deepEqual(membershipAtEvent, [
        [targetLayer, targetLayer],
        [targetLayer, targetLayer]
    ], 'every reconciliation observes the whole attachment graph in its destination');

    await harness.manager._authoritativeBroadcastQueue;
    assert.deepEqual(
        harness.signedBroadcasts.slice(-4).map(({ payload }) => [
            payload.action,
            payload.layerId,
            payload.entityId || payload.entity?.id
        ]),
        [
            ['remove', PERSONAL_LAYER, parent.id],
            ['spawn', targetLayer, parent.id],
            ['remove', PERSONAL_LAYER, child.id],
            ['spawn', targetLayer, child.id]
        ]
    );
});

test('cold startup restores every personal layer marked loaded before any user switch', async () => {
    const backgroundLayer = PERSONAL_LAYER + 1;
    const activeInfo = {
        id: PERSONAL_LAYER,
        name: 'Home automation',
        owner: OWNER_KEY,
        spaceId: 'home',
        created: 12345
    };
    const backgroundInfo = {
        id: backgroundLayer,
        name: 'Background automation',
        owner: OWNER_KEY,
        spaceId: 'home',
        created: 12346
    };
    const persisted = {
        version: 1,
        savedAt: 1,
        activeLayer: PERSONAL_LAYER,
        backgroundLoadedLayers: [backgroundLayer],
        layers: {
            [PERSONAL_LAYER]: {
                spaceId: 'home',
                layerInfo: clone(activeInfo),
                components: [],
                entities: [makeSavedEntity('startup-active-cube')]
            },
            [backgroundLayer]: {
                spaceId: 'home',
                layerInfo: clone(backgroundInfo),
                components: [{
                    id: 'startup-timer', type: 'timer-sequence', version: 1,
                    enabled: true, properties: { autostart: true }
                }],
                entities: [makeSavedEntity('startup-background-cube')]
            }
        }
    };
    const harness = createHarness();
    harness.grid.modules.get('core.storage').api.readFile = async (filename) => (
        filename === 'space_state.json' ? clone(persisted) : null
    );
    const manager = new SpaceManager(harness.grid);
    manager._schedulePersist = () => {};

    await manager._loadPersistedState();
    await manager.loadPersonalLayer(manager.getSavedActiveLayer());
    const restored = await manager.restoreBackgroundLayers();

    assert.deepEqual(restored, [backgroundLayer]);
    assert.equal(manager.activeLayer, PERSONAL_LAYER);
    assert.equal(harness.entities.get('startup-active-cube')?.mesh?.visible, true);
    assert.equal(harness.entities.get('startup-background-cube')?.mesh?.visible, false);
    assert.deepEqual(manager.getSpaceComponents(backgroundLayer), [
        {
            id: 'startup-timer', type: 'timer-sequence', version: 1,
            enabled: true, properties: { autostart: true }
        }
    ]);
    assert.deepEqual(
        manager.listLayers().find((layer) => layer.id === backgroundLayer),
        {
            ...backgroundInfo,
            loaded: true,
            running: true,
            retained: true,
            selected: true,
            overlay: false,
            priority: 1,
            active: false
        }
    );
    assert.ok(harness.events.some(({ event, payload }) =>
        event === 'layer:runtime-loaded' && payload.layerId === backgroundLayer));
});

test('loaded layer overlays stay visually ordered without joining the active edit scope', async () => {
    const harness = createHarness();
    const overlayLayer = PERSONAL_LAYER + 1;
    const lowerLayer = PERSONAL_LAYER + 2;
    const activeEntity = harness.addEntity(makeEntity('active-cube'));
    const layerInfo = (id, name) => ({
        id,
        name,
        owner: OWNER_KEY,
        spaceId: 'home',
        created: 12345 + id
    });
    harness.manager.layerInfo.set(overlayLayer, layerInfo(overlayLayer, 'Overlay'));
    harness.manager.layerInfo.set(lowerLayer, layerInfo(lowerLayer, 'Lower'));
    harness.manager.layerOrder = [PERSONAL_LAYER, overlayLayer, lowerLayer];
    harness.manager.persistedState = {
        version: 1,
        savedAt: 1,
        activeLayer: PERSONAL_LAYER,
        backgroundLoadedLayers: [],
        overlayLayers: [],
        layerOrder: [...harness.manager.layerOrder],
        layers: {
            [overlayLayer]: {
                spaceId: 'home',
                layerInfo: layerInfo(overlayLayer, 'Overlay'),
                components: [],
                entities: [makeSavedEntity('overlay-cube')]
            },
            [lowerLayer]: {
                spaceId: 'home',
                layerInfo: layerInfo(lowerLayer, 'Lower'),
                components: [],
                entities: [makeSavedEntity('lower-cube')]
            }
        }
    };

    assert.equal(await harness.manager.loadLayerRuntime(overlayLayer), true);
    assert.equal(await harness.manager.loadLayerRuntime(lowerLayer), true);
    assert.equal(harness.entities.get('overlay-cube').mesh.visible, false);
    assert.equal(await harness.manager.setLayerOverlay(overlayLayer, true), true);
    assert.equal(harness.entities.get('overlay-cube').mesh.visible, true);
    assert.ok(
        activeEntity.mesh.renderOrder > harness.entities.get('overlay-cube').mesh.renderOrder,
        'enabling the first overlay immediately reapplies current-layer-first render priority'
    );
    assert.equal(harness.manager.getActiveEntityIds().has('overlay-cube'), false,
        'overlay objects stay outside active-layer picking and editing');
    assert.equal(harness.manager.getVisibleEntityIds().has('overlay-cube'), true,
        'separate renderers can include overlay objects without widening edit scope');
    assert.deepEqual(
        new Set(harness.manager.getVisibleLayerIds()),
        new Set([PERSONAL_LAYER, overlayLayer])
    );

    await harness.manager._processLayerEntityRequest({
        action: 'spawn',
        fromPeerId: 'visitor-peer',
        ownerPublicKey: OWNER_KEY,
        layerId: overlayLayer,
        entity: makeSavedEntity('overlay-visitor-spawn')
    });
    const visitorSpawn = harness.entities.get('overlay-visitor-spawn');
    assert.ok(visitorSpawn, 'an allowed remote spawn materializes in the loaded overlay');
    assert.equal(visitorSpawn.mesh.visible, true);
    assert.equal(harness.manager.getActiveEntityIds().has(visitorSpawn.id), false);
    assert.equal(harness.manager.getVisibleEntityIds().has(visitorSpawn.id), true);
    assert.equal(harness.manager.getEntityLayerId(visitorSpawn.id), overlayLayer);
    assert.equal(harness.signedBroadcasts.at(-1)?.payload?.layerId, overlayLayer,
        'the authoritative echo stays scoped to the overlaid layer');

    await harness.manager._processLayerEntityRequest({
        action: 'move',
        fromPeerId: 'visitor-peer',
        ownerPublicKey: OWNER_KEY,
        layerId: overlayLayer,
        entityId: visitorSpawn.id,
        position: { x: 9, y: 8, z: 7 }
    });
    assert.deepEqual(
        {
            x: visitorSpawn.position.x,
            y: visitorSpawn.position.y,
            z: visitorSpawn.position.z
        },
        { x: 9, y: 8, z: 7 },
        'remote overlay changes update the live presentation immediately'
    );

    harness.manager.activeLayer = PLAZA_LAYER;
    harness.manager.context = { type: 'plaza', owner: null, targetLayer: PLAZA_LAYER };
    harness.manager._refreshAllLayerVisibility();
    assert.equal(harness.entities.get('overlay-cube').mesh.visible, false,
        'personal overlays are hidden while the user is in Plaza');
    assert.equal(harness.manager.getVisibleEntityIds().has('overlay-cube'), false,
        'alternate renderers also exclude personal overlays in Plaza');

    harness.manager.activeLayer = VISITING_LAYER;
    harness.manager.context = {
        type: 'visiting',
        owner: VISITOR_KEY,
        targetLayer: 7
    };
    harness.manager._refreshAllLayerVisibility();
    assert.equal(harness.entities.get('overlay-cube').mesh.visible, true,
        'personal overlays remain visible beside a network primary layer');
    assert.equal(harness.manager.getVisibleEntityIds().has('overlay-cube'), true);

    harness.manager.activeLayer = PERSONAL_LAYER;
    harness.manager.context = {
        type: 'personal',
        owner: OWNER_KEY,
        targetLayer: PERSONAL_LAYER
    };
    harness.manager._refreshAllLayerVisibility();
    assert.equal(harness.entities.get('overlay-cube').mesh.visible, true,
        'the saved overlay composition returns with the personal context');

    assert.equal(harness.manager.reorderLayers([
        overlayLayer,
        PERSONAL_LAYER,
        lowerLayer
    ]), true);
    assert.deepEqual(
        harness.manager.listLayers().map(({ id }) => id),
        [overlayLayer, PERSONAL_LAYER, lowerLayer]
    );
    assert.ok(
        activeEntity.mesh.renderOrder > harness.entities.get('overlay-cube').mesh.renderOrder,
        'the current layer keeps primary renderer priority inside the active composition'
    );
    assert.ok(
        activeEntity.mesh.renderOrder > harness.entities.get('lower-cube').mesh.renderOrder
    );

    await harness.manager._persistState();
    const persisted = harness.storageWrites.at(-1).content;
    assert.deepEqual(persisted.overlayLayers, [overlayLayer]);
    assert.deepEqual(persisted.layerOrder, [
        overlayLayer,
        PERSONAL_LAYER,
        lowerLayer
    ]);

    assert.equal(await harness.manager.setLayerOverlay(overlayLayer, false), true);
    assert.equal(harness.entities.get('overlay-cube').mesh.visible, false);
    assert.equal(harness.manager.listLayers().find(
        ({ id }) => id === overlayLayer
    ).retained, true, 'hiding an overlay keeps its loaded runtime alive');
    assert.equal(await harness.manager.releaseLayerRuntime(overlayLayer), true);
    assert.equal(harness.entities.has('overlay-cube'), false);
});

test('network layers join one live composition and can trade the primary role', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: {
            type: 'personal',
            owner: VISITOR_KEY,
            targetLayer: PERSONAL_LAYER
        },
        activeLayer: PERSONAL_LAYER,
        layerOwner: VISITOR_KEY
    });
    const personal = harness.addEntity(makeEntity('personal-primary'));
    const snapshots = new Map([
        [7, {
            revision: 10,
            entity: makeSavedEntity('remote-seven', 'core:sphere')
        }],
        [8, {
            revision: 20,
            entity: makeSavedEntity('remote-eight', 'core:cube')
        }]
    ]);
    harness.networkApi.sendToPublicKey = (_publicKey, request) => {
        const source = snapshots.get(request.layerId);
        queueMicrotask(() => harness.manager._onLayerResponse({
            type: 'space-layer-response',
            payload: {
                requestId: request.requestId,
                ownerPublicKey: OWNER_KEY,
                layerId: request.layerId,
                denied: false,
                accessLevel: 2,
                worldRevision: source.revision,
                snapshot: {
                    spaceId: `remote-${request.layerId}`,
                    entities: [source.entity]
                }
            },
            timestamp: Date.now(),
            fromPeerId: 'owner-peer',
            signer: OWNER_KEY,
            verified: true
        }));
        return true;
    };

    assert.equal(await harness.manager.setNetworkLayerOverlay(OWNER_KEY, 7, true), true);
    assert.equal(await harness.manager.setNetworkLayerOverlay(OWNER_KEY, 8, true), true);

    const sevenRuntime = harness.manager._findRemoteLayerRuntime(OWNER_KEY, 7);
    const eightRuntime = harness.manager._findRemoteLayerRuntime(OWNER_KEY, 8);
    assert.equal(sevenRuntime, VISITING_LAYER);
    assert.equal(eightRuntime, VISITING_LAYER - 1);
    assert.equal(harness.manager.activeLayer, PERSONAL_LAYER);
    assert.deepEqual(harness.manager.getContext(), {
        type: 'personal',
        owner: VISITOR_KEY,
        targetLayer: PERSONAL_LAYER
    });
    assert.deepEqual(
        harness.manager.listLayerComposition().map((layer) => [
            layer.runtimeLayerId,
            layer.active,
            layer.overlay
        ]),
        [
            [PERSONAL_LAYER, true, false],
            [sevenRuntime, false, true],
            [eightRuntime, false, true]
        ]
    );
    assert.equal(harness.manager.getActiveEntityIds().has('remote-seven'), false);
    assert.equal(harness.manager.getVisibleEntityIds().has('remote-seven'), true);
    assert.equal(harness.manager.getVisibleEntityIds().has('remote-eight'), true);

    assert.equal(harness.manager.reorderLayerComposition([
        eightRuntime,
        sevenRuntime
    ]), true);
    assert.deepEqual(
        harness.manager.listLayerComposition().map((layer) => layer.runtimeLayerId),
        [PERSONAL_LAYER, eightRuntime, sevenRuntime]
    );

    await harness.manager._applySignedLayerEntityNow({
        type: 'layer-entity',
        payload: {
            context: 'layer',
            ownerPublicKey: OWNER_KEY,
            layerId: 8,
            revision: 21,
            action: 'spawn',
            entity: makeSavedEntity('remote-eight-live', 'core:sphere')
        },
        timestamp: Date.now(),
        fromPeerId: 'owner-peer',
        signer: OWNER_KEY,
        verified: true
    });
    assert.equal(
        harness.manager.layerEntities.get(eightRuntime).has('remote-eight-live'),
        true,
        'live network deltas route to the matching owner and layer runtime'
    );
    assert.equal(harness.manager.layerEntities.get(sevenRuntime).has('remote-eight-live'), false);

    assert.equal(await harness.manager.activateLayerComposition(eightRuntime), true);
    assert.equal(harness.manager.activeLayer, eightRuntime);
    assert.deepEqual(harness.manager.getContext(), {
        type: 'visiting',
        owner: OWNER_KEY,
        targetLayer: 8
    });
    assert.equal(harness.manager.overlayLayers.has(PERSONAL_LAYER), true);
    assert.equal(personal.mesh.visible, true);
    assert.equal(harness.manager.getActiveEntityIds().has('remote-eight'), true);
    assert.equal(harness.manager.getActiveEntityIds().has('personal-primary'), false);

    assert.equal(await harness.manager.activateLayerComposition(PERSONAL_LAYER), true);
    assert.equal(harness.manager.activeLayer, PERSONAL_LAYER);
    assert.equal(harness.manager.getContext().type, 'personal');
    assert.equal(harness.manager.overlayLayers.has(eightRuntime), true);

    assert.equal(await harness.manager.setNetworkLayerOverlay(OWNER_KEY, 7, false), true);
    assert.equal(harness.manager._findRemoteLayerRuntime(OWNER_KEY, 7), null);
    assert.equal(harness.entities.has('remote-seven'), false);
    assert.equal(
        harness.manager.listLayerComposition().some((layer) => layer.id === 7),
        false
    );
});

test('Plaza rejects new local and network overlays that it cannot render', async () => {
    const harness = createHarness({
        context: { type: 'plaza', owner: null, targetLayer: PLAZA_LAYER },
        activeLayer: PLAZA_LAYER
    });
    const localLayer = PERSONAL_LAYER + 1;
    harness.manager.layerInfo.set(localLayer, {
        id: localLayer,
        name: 'Local reference',
        owner: OWNER_KEY,
        spaceId: 'home',
        created: 12346
    });
    harness.manager.layers.set(localLayer, 'home');
    harness.manager.layerEntities.set(localLayer, new Set());
    harness.manager.backgroundLoadedLayers.add(localLayer);

    let networkRequests = 0;
    harness.networkApi.sendToPublicKey = () => {
        networkRequests++;
        return true;
    };

    assert.equal(await harness.manager.setLayerOverlay(localLayer, true), false);
    assert.equal(harness.manager.overlayLayers.has(localLayer), false);
    assert.equal(
        await harness.manager.setNetworkLayerOverlay(OWNER_KEY, 7, true),
        false
    );
    assert.equal(networkRequests, 0,
        'a rejected Plaza overlay does not request a remote snapshot');
});

test('engine startup restores marked background layers after the active layer is stable', async () => {
    const calls = [];
    const spacesModule = {
        api: {
            async getStartupPreference() {
                calls.push('startup-preference');
                return 'layer0';
            },
            async restoreBackgroundLayers(options) {
                calls.push(['background-layers', options]);
                return [3, 4];
            }
        },
        manager: {
            getSavedActiveLayer() {
                return PERSONAL_LAYER;
            },
            async loadPersonalLayer(layerId) {
                calls.push(['active-layer', layerId]);
                return true;
            }
        }
    };
    const engine = Object.create(Engine.prototype);
    engine.coreModules = BUNDLED_CORE_MODULES;
    engine.modules = {
        async loadModule(id) {
            return id === 'core.spaces' ? spacesModule : null;
        },
        get() {
            return null;
        },
        async loadInstalled() {
            calls.push('installed-modules');
        },
        async ready() {
            calls.push('modules-ready');
        },
        async applyPersistedDisabled() {
            calls.push('disabled-modules');
        }
    };
    engine.animate = () => calls.push('animate');

    await engine.init();

    assert.deepEqual(calls, [
        'installed-modules',
        'modules-ready',
        'disabled-modules',
        'startup-preference',
        ['active-layer', PERSONAL_LAYER],
        ['background-layers', { enabled: true }],
        'animate'
    ]);
});

test('safe boot suppresses persisted background layers until explicitly loaded', async () => {
    const harness = createHarness();
    const layerId = PERSONAL_LAYER + 1;
    const info = {
        id: layerId,
        name: 'Dormant automation',
        owner: OWNER_KEY,
        spaceId: 'home',
        created: 12346
    };
    harness.manager.layerInfo.set(layerId, clone(info));
    harness.manager.backgroundLoadedLayers.add(layerId);
    harness.manager.persistedState = {
        version: 1,
        activeLayer: PERSONAL_LAYER,
        backgroundLoadedLayers: [layerId],
        layers: {
            [layerId]: {
                spaceId: 'home', layerInfo: clone(info), components: [],
                entities: [makeSavedEntity('safe-boot-cube')]
            }
        }
    };

    assert.deepEqual(await harness.manager.restoreBackgroundLayers({ enabled: false }), []);
    let layer = harness.manager.listLayers().find((entry) => entry.id === layerId);
    assert.equal(layer.selected, true, 'safe boot preserves the stored preference');
    assert.equal(layer.retained, false);
    assert.equal(layer.running, false);
    assert.equal(harness.entities.has('safe-boot-cube'), false);

    assert.equal(await harness.manager.loadLayerRuntime(layerId), true);
    layer = harness.manager.listLayers().find((entry) => entry.id === layerId);
    assert.equal(layer.retained, true);
    assert.equal(layer.running, true);
    assert.equal(harness.entities.get('safe-boot-cube')?.mesh?.visible, false);
});

test('registered spaces appear as protected world entries and load through owner restore', async () => {
    const harness = createHarness();
    harness.addEntity(makeEntity('old-object'));
    harness.manager.register('studio-template', {
        name: 'Studio Template',
        description: 'A built-in starting point',
        components: [],
        entities: [{ type: 'core:sphere', data: { id: 'template-sphere' } }]
    });

    const entry = harness.manager.listWorldEntries().find(
        (candidate) => candidate.id === 'space-template:studio-template'
    );
    assert.deepEqual({
        name: entry?.name,
        kind: entry?.kind,
        protected: entry?.protected,
        builtIn: entry?.builtIn,
        owner: entry?.owner,
        objectCount: entry?.objectCount
    }, {
        name: 'Studio Template',
        kind: 'space-template',
        protected: true,
        builtIn: true,
        owner: 'core.spaces',
        objectCount: 1
    });
    assert.equal(await harness.manager.deleteWorldSave(entry.id), false);
    assert.equal(await harness.manager.overwriteWorldSave(entry.id), null);
    assert.equal(await harness.manager.restoreWorldSave(entry.id), true);
    assert.equal(harness.entities.has('old-object'), false);
    assert.equal(harness.entities.size, 1);
    assert.equal([...harness.entities.values()][0].type, 'core:sphere');
});

test('external space definitions are owner-aware module templates, not built-ins', () => {
    const harness = createHarness();
    const firstDefinition = {
        name: 'Weather Studio',
        entities: [{ type: 'core:cube', data: {} }]
    };
    const firstDisposer = harness.manager.register('ext.weather:studio', firstDefinition, {
        owner: 'ext.weather'
    });
    assert.equal(typeof firstDisposer, 'function');

    const entry = harness.manager.listWorldEntries().find(
        (candidate) => candidate.id === 'space-template:ext.weather:studio'
    );
    assert.deepEqual({
        protected: entry?.protected,
        builtIn: entry?.builtIn,
        owner: entry?.owner,
        layerName: entry?.source?.layerName
    }, {
        protected: true,
        builtIn: false,
        owner: 'ext.weather',
        layerName: 'Module: ext.weather'
    });

    const replacement = { name: 'Updated Weather Studio', entities: [] };
    const replacementDisposer = harness.manager.register('ext.weather:studio', replacement, {
        owner: 'ext.weather'
    });
    firstDisposer();
    assert.equal(harness.manager.spaces.get('ext.weather:studio'), replacement,
        'an older token cannot dispose a newer same-owner replacement');
    assert.equal(harness.manager.register('ext.weather:studio', {}, {
        owner: 'ext.other'
    }), null, 'a different owner cannot replace the definition');
    assert.equal(replacementDisposer(), undefined);
    assert.equal(harness.manager.spaces.has('ext.weather:studio'), false);
});

test('foreign space definitions survive core reload and their original disposer follows the live registry', async () => {
    const harness = createHarness();
    const dispose = harness.manager.register('ext.weather:reloadable', {
        name: 'Reloadable Studio',
        entities: []
    }, { owner: 'ext.weather' });
    const carried = harness.manager.captureState();

    const replacementManager = new SpaceManager(harness.grid);
    replacementManager.register('home', { name: 'Home', entities: [] }, {
        owner: 'core.spaces', builtIn: true, notify: false
    });
    harness.modulesById.set('core.spaces', { manager: replacementManager });
    await replacementManager.init(carried);

    assert.equal(replacementManager.spaces.has('home'), true);
    assert.equal(replacementManager.spaces.has('ext.weather:reloadable'), true);
    assert.equal(replacementManager.listWorldEntries().find(
        (entry) => entry.spaceId === 'ext.weather:reloadable'
    )?.builtIn, false);

    dispose();
    assert.equal(replacementManager.spaces.has('ext.weather:reloadable'), false);

    replacementManager.register('ext.weather:owned', { name: 'Owned', entities: [] }, {
        owner: 'ext.weather'
    });
    harness.grid.modules.emit('module:unloaded', { id: 'ext.weather' });
    assert.equal(replacementManager.spaces.has('ext.weather:owned'), false,
        'owner unload purges any remaining definitions');
    replacementManager.destroy();
});

test('the public spaces API requires an external owner and returns the registry disposer', () => {
    const calls = [];
    const disposer = () => {};
    const receiver = {
        manager: {
            register(...args) {
                calls.push(args);
                return disposer;
            }
        }
    };
    const register = spacesModuleDefinition.api.register;

    assert.throws(() => register.call(receiver, 'ext.weather:studio', {}), /exact owner/);
    assert.throws(() => register.call(receiver, 'home', {}, {
        owner: 'core.spaces'
    }), /reserved/);
    assert.equal(register.call(receiver, 'ext.weather:studio', {}, {
        owner: 'ext.weather'
    }), disposer);
    assert.deepEqual(calls, [[
        'ext.weather:studio',
        {},
        { owner: 'ext.weather', builtIn: false }
    ]]);
});

test('custom display labels are bounded and clear through authoritative property patches', () => {
    const harness = createHarness();
    const entity = harness.addEntity(makeEntity('labelled'));
    const patch = harness.manager._entityPropertyPatch(entity, {
        propertyOverrides: { displayLabel: `  ${'x'.repeat(200)}  ` }
    });
    assert.equal(patch.displayLabel.length, 128);
    assert.equal(harness.manager._applyEntityPropertyPatch(entity, patch), true);
    assert.equal(entity.data.displayLabel, 'x'.repeat(128));
    assert.equal(harness.manager._applyEntityPropertyPatch(entity, { displayLabel: '   ' }), true);
    assert.equal(Object.hasOwn(entity.data, 'displayLabel'), false);
});

test('a save from another layer remaps global entity ids and nested references', async () => {
    const harness = createHarness();
    harness.addEntity(makeEntity('target-old', 'core:cube'));
    harness.addEntity(makeEntity('source-object', 'core:cube'), { tracked: false });

    const save = makeSave('cross-layer', [
        makeSavedEntity('source-object', 'ext.notes:note', {
            linkedEntityId: 'source-object'
        })
    ], {
        source: {
            context: 'personal',
            ownerPublicKey: OWNER_KEY,
            layerId: 0,
            layerName: 'Home'
        }
    });
    harness.manager.worldSaves.push(save);

    assert.equal(await harness.manager.restoreWorldSave(save.id), true);
    assert.equal(harness.entities.has('source-object'), true, 'source-layer object should remain');
    assert.equal(harness.entities.has('target-old'), false);

    const [restoredId] = [...harness.manager.layerEntities.get(PERSONAL_LAYER)];
    assert.notEqual(restoredId, 'source-object');
    assert.equal(harness.entities.get(restoredId).data.linkedEntityId, restoredId);
});

test('malformed and colliding saves are rejected without changing the world', async (t) => {
    const cases = [
        {
            name: 'malformed snapshot',
            save: makeSave('bad-shape', [], { snapshot: { version: 1, entities: 'not-an-array' } })
        },
        {
            name: 'entity id collides with an untracked avatar',
            save: makeSave('bad-collision', [makeSavedEntity('avatar-1', 'core:cube')])
        }
    ];

    for (const item of cases) {
        await t.test(item.name, async () => {
            const harness = createHarness();
            harness.addEntity(makeEntity('old-cube', 'core:cube', { label: 'Keep me' }));
            harness.addEntity(makeEntity('avatar-1', 'core:avatar', { name: 'Present user' }), { tracked: false });
            harness.manager.worldSaves.push(item.save);
            const before = worldState(harness);

            assert.equal(await harness.manager.restoreWorldSave(item.save.id), false);
            assert.deepEqual(worldState(harness), before);
            assert.equal(harness.signedBroadcasts.length, 0);
        });
    }
});

test('an unavailable custom object survives personal restore and save round trips', async () => {
    const harness = createHarness();
    harness.addEntity(makeEntity('old-cube', 'core:cube'));
    const opaqueData = {
        owner: 'custom-object-owner',
        mutationAccess: { mode: 'allow', users: [VISITOR_KEY] },
        providerState: { nested: ['untouched', { value: 7 }] },
        fallbackPresentation: {
            version: 1,
            shape: 'sphere',
            color: '#336699',
            label: 'Mystery orb',
            bounds: { x: 2, y: 3, z: 4 }
        },
        position: { x: 4, y: 5, z: 6 },
        rotation: { x: 0.1, y: 0.2, z: 0.3 },
        scale: { x: 1.5, y: 2, z: 2.5 }
    };
    const save = makeSave('missing-provider', [
        makeSavedEntity('mystery-1', 'ext.missing:thing', opaqueData)
    ]);
    harness.manager.worldSaves.push(save);

    assert.equal(await harness.manager.restoreWorldSave(save.id), true);
    const placeholder = harness.entities.get('mystery-1');
    assert.equal(placeholder?.isUnavailableType, true);
    assert.equal(placeholder.type, 'ext.missing:thing');
    assert.deepEqual(placeholder.data.providerState, opaqueData.providerState);
    assert.deepEqual(placeholder.data.mutationAccess, opaqueData.mutationAccess);

    const roundTrip = await harness.manager.createWorldSave('Still safe');
    const stored = harness.manager.worldSaves.find((entry) => entry.id === roundTrip.id);
    const retained = stored.snapshot.entities[0];
    assert.equal(retained.type, 'ext.missing:thing');
    assert.equal(retained.id, 'mystery-1');
    assert.deepEqual(retained.data.providerState, opaqueData.providerState);
    assert.deepEqual(retained.data.mutationAccess, opaqueData.mutationAccess);
});

test('a restore rolls back when a spawn hook changes an entity id', async () => {
    const harness = createHarness();
    harness.addEntity(makeEntity('old-cube', 'core:cube', { label: 'Keep me' }));
    const save = makeSave('hook-rewrite', [makeSavedEntity('expected-id', 'core:sphere')]);
    harness.manager.worldSaves.push(save);

    const spawn = harness.entityModule.api.spawn.bind(harness.entityModule.api);
    harness.entityModule.api.spawn = async (type, data) => {
        if (data.id === 'expected-id') {
            const rewritten = makeEntity('hook-rewritten-id', type, data);
            harness.entities.set(rewritten.id, rewritten);
            return rewritten;
        }
        return await spawn(type, data);
    };

    assert.equal(await harness.manager.restoreWorldSave(save.id), false);
    assert.deepEqual([...harness.entities.keys()], ['old-cube']);
    assert.deepEqual([...harness.manager.layerEntities.get(PERSONAL_LAYER)], ['old-cube']);
    assert.equal(harness.signedBroadcasts.length, 0);
});

test('entity removal completes registry cleanup when an extension destructor throws', () => {
    const removed = [];
    const detached = [];
    const entity = {
        id: 'broken-extension',
        type: 'ext.broken:thing',
        mesh: {},
        onDestroy() {
            throw new Error('broken cleanup');
        }
    };
    const receiver = {
        entities: new Map([[entity.id, entity]]),
        grid: {
            modules: {
                get(id) {
                    return id === 'core.scene'
                        ? { scene: { remove: (mesh) => detached.push(mesh) } }
                        : null;
                },
                emit(event, payload) {
                    removed.push({ event, payload });
                }
            }
        }
    };

    entitiesModuleDefinition.api.remove.call(receiver, entity.id, { reason: 'test' });
    assert.equal(receiver.entities.has(entity.id), false);
    assert.deepEqual(detached, [entity.mesh]);
    assert.equal(removed.length, 1);
    assert.equal(removed[0].payload.reason, 'test');
});

test('an in-flight visitor edit is ordered before a queued owner restore', async () => {
    const harness = createHarness();
    harness.addEntity(makeEntity('old-cube', 'core:cube'));
    const save = makeSave('ordered-restore', [makeSavedEntity('saved-cube', 'core:cube')]);
    harness.manager.worldSaves.push(save);

    let releaseSpawn;
    const gate = new Promise((resolve) => { releaseSpawn = resolve; });
    let requestSpawnStarted;
    const started = new Promise((resolve) => { requestSpawnStarted = resolve; });
    const spawn = harness.entityModule.api.spawn.bind(harness.entityModule.api);
    harness.entityModule.api.spawn = async (type, data) => {
        if (data.id === 'visitor-edit') {
            requestSpawnStarted();
            await gate;
        }
        return await spawn(type, data);
    };

    const request = harness.manager._onLayerEntityRequest({
        type: 'layer-entity-request',
        action: 'spawn',
        fromPeerId: 'visitor-peer',
        ownerPublicKey: OWNER_KEY,
        layerId: PERSONAL_LAYER,
        entity: makeSavedEntity('visitor-edit', 'core:cube')
    });
    await started;
    const restore = harness.manager.restoreWorldSave(save.id);
    releaseSpawn();

    await Promise.all([request, restore]);
    assert.deepEqual([...harness.manager.layerEntities.get(PERSONAL_LAYER)], ['saved-cube']);
    assert.deepEqual(
        harness.signedBroadcasts.map((entry) => entry.type),
        ['layer-entity', 'world-snapshot-replaced']
    );
    assert.ok(
        harness.signedBroadcasts[0].payload.revision
            < harness.signedBroadcasts[1].payload.revision,
        'authoritative messages should carry increasing revisions'
    );
});

test('layer responses require a fresh signature from the requested owner', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    const response = harness.manager._waitForLayerResponse('request-1', OWNER_KEY);
    let settled = false;
    response.then(() => { settled = true; });

    harness.manager._onLayerResponse({
        type: 'space-layer-response',
        payload: {
            requestId: 'request-1',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            denied: false,
            worldRevision: Number.MAX_SAFE_INTEGER,
            snapshot: { entities: [] }
        },
        timestamp: Date.now(),
        fromPeerId: 'visitor-peer',
        signer: VISITOR_KEY,
        verified: true
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(harness.manager.pendingLayerRequests.has('request-1'), true);

    harness.manager._onLayerResponse({
        type: 'space-layer-response',
        payload: {
            requestId: 'request-1',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            denied: false,
            worldRevision: 4,
            snapshot: { entities: [] }
        },
        timestamp: Date.now(),
        fromPeerId: 'owner-peer',
        signer: OWNER_KEY,
        verified: true
    });
    const accepted = await response;
    assert.equal(accepted.worldRevision, 4);
});

test('a verified layer response survives an owner reconnect roster race', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    harness.networkApi.getPeerById = () => null;
    const response = harness.manager._waitForLayerResponse('reconnect-request', OWNER_KEY);

    harness.manager._onLayerResponse({
        type: 'space-layer-response',
        payload: {
            requestId: 'reconnect-request',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            denied: false,
            worldRevision: 5,
            snapshot: { entities: [] }
        },
        timestamp: Date.now(),
        fromPeerId: 'new-owner-peer-id',
        signer: OWNER_KEY,
        verified: true
    });

    assert.equal((await response).worldRevision, 5);
});

test('signed layer requests authenticate by signer and answer by stable public key', async () => {
    const harness = createHarness();
    harness.networkApi.getPeerById = () => null;
    const responses = [];
    harness.networkApi.sendSignedToPublicKey = async (publicKey, type, payload) => {
        responses.push({ publicKey, type, payload });
        return true;
    };

    await harness.manager._onLayerRequest({
        type: 'space-layer-request',
        payload: {
            requestId: 'signed-request',
            ownerPublicKey: OWNER_KEY,
            layerId: PERSONAL_LAYER
        },
        timestamp: Date.now(),
        fromPeerId: 'reconnected-visitor-peer',
        signer: VISITOR_KEY,
        verified: true
    });

    assert.equal(responses.length, 1);
    assert.equal(responses[0].publicKey, VISITOR_KEY);
    assert.equal(responses[0].type, 'space-layer-response');
    assert.equal(responses[0].payload.requestId, 'signed-request');
    assert.equal(responses[0].payload.denied, false);
});

test('remote layer entry keeps unavailable objects and reports success after joining', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    harness.addEntity(makeEntity('old-remote', 'core:cube'));
    const requests = [];
    harness.networkApi.sendToPublicKey = () => {
        assert.fail('signed public-key routing should be preferred');
    };
    harness.networkApi.sendSignedToPublicKey = async (publicKey, type, payload) => {
        requests.push({ publicKey, type, payload });
        queueMicrotask(() => harness.manager._onLayerResponse({
            type: 'space-layer-response',
            payload: {
                requestId: payload.requestId,
                ownerPublicKey: OWNER_KEY,
                layerId: 7,
                denied: false,
                worldRevision: 6,
                snapshot: {
                    spaceId: 'remote-space',
                    entities: [
                        makeSavedEntity('fresh-remote', 'core:sphere'),
                        makeSavedEntity('missing-remote', 'ext.missing:artifact', {
                            providerState: { preserved: true }
                        })
                    ]
                }
            },
            timestamp: Date.now(),
            fromPeerId: 'owner-peer',
            signer: OWNER_KEY,
            verified: true
        }));
        return true;
    };

    assert.equal(await harness.manager.enterUserLayer(OWNER_KEY, 7), true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].publicKey, OWNER_KEY);
    assert.equal(requests[0].type, 'space-layer-request');
    assert.deepEqual(
        [...harness.manager.layerEntities.get(VISITING_LAYER)],
        ['fresh-remote', 'missing-remote']
    );
    assert.equal(harness.entities.get('missing-remote')?.isUnavailableType, true);
    assert.deepEqual(harness.entities.get('missing-remote')?.data.providerState, {
        preserved: true
    });
    assert.deepEqual(harness.notifications, [
        'Layer loaded — 1 unavailable object shown as a safe placeholder'
    ]);
});

test('signed deltas received during layer entry apply after the signed snapshot', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    harness.addEntity(makeEntity('remote-old', 'core:cube'));

    let baseSpawnStarted;
    const started = new Promise((resolve) => { baseSpawnStarted = resolve; });
    let releaseBaseSpawn;
    const gate = new Promise((resolve) => { releaseBaseSpawn = resolve; });
    const spawn = harness.entityModule.api.spawn.bind(harness.entityModule.api);
    harness.entityModule.api.spawn = async (type, data) => {
        if (data.id === 'snapshot-base') {
            baseSpawnStarted();
            await gate;
        }
        return await spawn(type, data);
    };

    harness.networkApi.sendToPublicKey = (_publicKey, request) => {
        queueMicrotask(() => harness.manager._onLayerResponse({
            type: 'space-layer-response',
            payload: {
                requestId: request.requestId,
                ownerPublicKey: OWNER_KEY,
                layerId: 7,
                denied: false,
                worldRevision: 10,
                snapshot: {
                    spaceId: 'remote-space',
                    entities: [makeSavedEntity('snapshot-base', 'core:cube')]
                }
            },
            timestamp: Date.now(),
            fromPeerId: 'owner-peer',
            signer: OWNER_KEY,
            verified: true
        }));
        return true;
    };

    const entering = harness.manager.enterUserLayer(OWNER_KEY, 7);
    await started;
    let saveSettled = false;
    const saving = harness.manager.createWorldSave('During entry')
        .then((result) => {
            saveSettled = true;
            return result;
        });
    await harness.manager._onSignedLayerEntity({
        type: 'layer-entity',
        payload: {
            context: 'layer',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            revision: 11,
            action: 'spawn',
            entity: makeSavedEntity('after-snapshot', 'core:sphere')
        },
        timestamp: Date.now(),
        fromPeerId: 'owner-peer',
        signer: OWNER_KEY,
        verified: true
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(saveSettled, false, 'save must wait for the entry snapshot and buffered deltas');
    releaseBaseSpawn();

    assert.equal(await entering, true);
    const saved = await saving;
    assert.equal(saved.objectCount, 2);
    assert.deepEqual(
        [...harness.manager.layerEntities.get(VISITING_LAYER)].sort(),
        ['after-snapshot', 'snapshot-base']
    );
    assert.equal(harness.manager._getWorldRevision(OWNER_KEY, 7), 11);
});

test('a personal ingest completed during remote entry is flushed before release', async () => {
    const harness = createHarness();
    harness.addEntity(makeEntity('personal-base', 'core:cube'));
    const pending = harness.addEntity(makeEntity('personal-pending-file', 'core:file', {
        name: 'large.bin',
        size: 1024 ** 4,
        hash: null,
        transient: true,
        preparing: true,
        owner: OWNER_KEY
    }), { tracked: false });
    harness.manager.registerPendingEntity(pending.id);

    let remoteSpawnStarted;
    const started = new Promise((resolve) => { remoteSpawnStarted = resolve; });
    let releaseRemoteSpawn;
    const gate = new Promise((resolve) => { releaseRemoteSpawn = resolve; });
    const spawn = harness.entityModule.api.spawn.bind(harness.entityModule.api);
    harness.entityModule.api.spawn = async (type, data) => {
        if (data.id === 'remote-base') {
            remoteSpawnStarted();
            await gate;
        }
        return await spawn(type, data);
    };

    harness.networkApi.sendToPublicKey = (_publicKey, request) => {
        queueMicrotask(() => harness.manager._onLayerResponse({
            type: 'space-layer-response',
            payload: {
                requestId: request.requestId,
                ownerPublicKey: OWNER_KEY,
                layerId: 7,
                denied: false,
                worldRevision: 10,
                snapshot: {
                    spaceId: 'remote-space',
                    entities: [makeSavedEntity('remote-base', 'core:cube')]
                }
            },
            timestamp: Date.now(),
            fromPeerId: 'owner-peer',
            signer: OWNER_KEY,
            verified: true
        }));
        return true;
    };

    const entering = harness.manager.enterUserLayer(OWNER_KEY, 7);
    await started;
    pending.data.hash = 'a'.repeat(64);
    pending.data.transient = false;
    pending.data.preparing = false;
    assert.equal(harness.manager.commitPendingEntity(pending.id), true);
    assert.equal(harness.manager.layerEntities.get(PERSONAL_LAYER).has(pending.id), true);
    releaseRemoteSpawn();

    assert.equal(await entering, true);
    assert.equal(harness.manager.layerEntities.has(PERSONAL_LAYER), false);
    assert.deepEqual(
        harness.manager._getPersistedLayerSnapshot(PERSONAL_LAYER).entities
            .map((entity) => entity.id).sort(),
        ['personal-base', 'personal-pending-file']
    );
});

test('a failed personal-layer release rolls remote entry back to the live personal world', async () => {
    const harness = createHarness();
    const personal = harness.addEntity(makeEntity('personal-base', 'core:cube'));
    const previousContext = harness.manager.getContext();
    const storage = harness.grid.modules.get('core.storage').api;
    const saveFile = storage.saveFile.bind(storage);
    let saveCalls = 0;
    storage.saveFile = async (filename, content) => {
        saveCalls++;
        if (saveCalls === 2) throw new Error('disk unavailable during release');
        return await saveFile(filename, content);
    };

    harness.networkApi.sendToPublicKey = (_publicKey, request) => {
        queueMicrotask(() => harness.manager._onLayerResponse({
            type: 'space-layer-response',
            payload: {
                requestId: request.requestId,
                ownerPublicKey: OWNER_KEY,
                layerId: 7,
                denied: false,
                worldRevision: 10,
                snapshot: {
                    spaceId: 'remote-space',
                    entities: [
                        makeSavedEntity('remote-base', 'core:sphere'),
                        makeSavedEntity('remote-missing', 'ext.missing:thing')
                    ]
                }
            },
            timestamp: Date.now(),
            fromPeerId: 'owner-peer',
            signer: OWNER_KEY,
            verified: true
        }));
        return true;
    };

    await assert.rejects(
        harness.manager.enterUserLayer(OWNER_KEY, 7),
        /disk unavailable during release/
    );

    assert.equal(saveCalls, 2);
    assert.equal(harness.manager.activeLayer, PERSONAL_LAYER);
    assert.deepEqual(harness.manager.getContext(), previousContext);
    assert.equal(harness.manager.layerEntities.get(PERSONAL_LAYER)?.has(personal.id), true);
    assert.equal(personal.mesh.visible, true);
    assert.equal(harness.manager.layerEntities.has(VISITING_LAYER), false);
    assert.equal(harness.entities.has('remote-base'), false);
    assert.equal(harness.entities.has('remote-missing'), false);
    assert.deepEqual(harness.notifications, [],
        'a rolled-back join must not report placeholder success');
    assert.deepEqual(
        harness.manager._getPersistedLayerSnapshot(PERSONAL_LAYER).entities
            .map((entity) => entity.id),
        ['personal-base']
    );
});

test('save waits for a mandatory follow-up resync after layer entry', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });

    let firstSpawnStarted;
    const firstStarted = new Promise((resolve) => { firstSpawnStarted = resolve; });
    let releaseFirstSpawn;
    const firstGate = new Promise((resolve) => { releaseFirstSpawn = resolve; });
    const spawn = harness.entityModule.api.spawn.bind(harness.entityModule.api);
    harness.entityModule.api.spawn = async (type, data) => {
        if (data.id === 'stale-baseline') {
            firstSpawnStarted();
            await firstGate;
        }
        return await spawn(type, data);
    };

    let requestCount = 0;
    let releaseFreshResponse;
    const freshResponseGate = new Promise((resolve) => { releaseFreshResponse = resolve; });
    let secondRequestStarted;
    const secondStarted = new Promise((resolve) => { secondRequestStarted = resolve; });
    harness.networkApi.sendToPublicKey = (_publicKey, request) => {
        requestCount++;
        if (requestCount === 1) {
            queueMicrotask(() => harness.manager._onLayerResponse({
                type: 'space-layer-response',
                payload: {
                    requestId: request.requestId,
                    ownerPublicKey: OWNER_KEY,
                    layerId: 7,
                    denied: false,
                    worldRevision: 10,
                    snapshot: {
                        spaceId: 'remote-space',
                        entities: [makeSavedEntity('stale-baseline', 'core:cube')]
                    }
                },
                timestamp: Date.now(),
                fromPeerId: 'owner-peer',
                signer: OWNER_KEY,
                verified: true
            }));
        } else {
            secondRequestStarted();
            freshResponseGate.then(() => harness.manager._onLayerResponse({
                type: 'space-layer-response',
                payload: {
                    requestId: request.requestId,
                    ownerPublicKey: OWNER_KEY,
                    layerId: 7,
                    denied: false,
                    worldRevision: 12,
                    snapshot: {
                        spaceId: 'remote-space',
                        entities: [makeSavedEntity('fresh-baseline', 'core:sphere')]
                    }
                },
                timestamp: Date.now(),
                fromPeerId: 'owner-peer',
                signer: OWNER_KEY,
                verified: true
            }));
        }
        return true;
    };

    const entering = harness.manager.enterUserLayer(OWNER_KEY, 7);
    await firstStarted;
    harness.manager._resyncVisitingLayer();
    let saveSettled = false;
    const saving = harness.manager.createWorldSave('After resync').then((save) => {
        saveSettled = true;
        return save;
    });
    releaseFirstSpawn();
    await secondStarted;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(saveSettled, false, 'save must wait for the required fresh snapshot');
    releaseFreshResponse();

    assert.equal(await entering, true);
    const saved = await saving;
    assert.equal(saved.objectCount, 1);
    assert.equal(storedSave(harness.manager, saved.id).snapshot.entities[0].id, 'fresh-baseline');
    assert.equal(harness.manager._getWorldRevision(OWNER_KEY, 7), 12);
});

test('visitor edit requests translate remapped local ids back to owner wire ids', () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    harness.manager.remoteEntityIdMap = new Map([
        ['wire-parent', 'local-parent'],
        ['wire-child', 'local-child']
    ]);
    const requests = [];
    harness.networkApi.sendToPublicKey = (_publicKey, request) => {
        requests.push(request);
        return true;
    };

    harness.manager._sendEntityRequest('move', {
        entityId: 'local-parent',
        position: { x: 1, y: 2, z: 3 }
    });
    harness.manager._sendEntityRequest('remove', { entityId: 'local-child' });
    harness.manager._sendEntityRequest('spawn', {
        entity: makeSavedEntity('new-local', 'ext.notes:note', {
            parentId: 'local-parent',
            links: { 'local-child': 'local-parent' }
        })
    });

    assert.equal(requests[0].entityId, 'wire-parent');
    assert.equal(requests[1].entityId, 'wire-child');
    assert.equal(requests[2].entity.id, 'new-local');
    assert.equal(requests[2].entity.data.parentId, 'wire-parent');
    assert.deepEqual(requests[2].entity.data.links, { 'wire-child': 'wire-parent' });
});

test('model up-axis property patches share the transform persistence boundary', async () => {
    const harness = createHarness();
    const model = makeEntity('model-file', 'core:file', {
        modelUpAxis: 'auto',
        rotation: { x: 0, y: 0, z: 0 }
    });
    let orientationUpdates = 0;
    model.applyModelOrientation = () => { orientationUpdates++; };
    harness.addEntity(model);

    let outgoing = null;
    harness.manager._broadcastEntityDelta = (action, payload) => {
        outgoing = { action, payload: clone(payload) };
    };
    harness.manager.commitEntityTransform(model.id);
    assert.equal(outgoing.action, 'move');
    assert.deepEqual(outgoing.payload.properties, { modelUpAxis: 'auto' });

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: model.id,
        properties: { modelUpAxis: 'z-up' }
    }, PERSONAL_LAYER);
    assert.equal(model.data.modelUpAxis, 'z-up');
    assert.equal(orientationUpdates, 1);

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: model.id,
        properties: { modelUpAxis: null }
    }, PERSONAL_LAYER);
    assert.equal(Object.prototype.hasOwnProperty.call(model.data, 'modelUpAxis'), false);
    assert.equal(orientationUpdates, 2);
});

test('transform deltas broadcast the authored transform beneath animation presentation', () => {
    const harness = createHarness();
    const cube = makeEntity('animated-transform', 'core:cube', {
        position: { x: 20, y: 2, z: 3 },
        rotation: { x: 0, y: 0.75, z: 0 },
        scale: { x: 1, y: 1, z: 1 }
    });
    const presentationOwner = {
        reconcilePersistenceTransform() {
            return setEntityPersistenceTransform(cube, presentationOwner, {
                position: { x: 10, y: 2, z: 3 },
                rotation: { x: 0, y: 0.75, z: 0 },
                scale: { x: 1, y: 1, z: 1 }
            });
        }
    };
    setEntityPersistenceTransform(cube, presentationOwner, {
        position: { x: 10, y: 2, z: 3 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 }
    });
    harness.addEntity(cube);

    let outgoing = null;
    harness.manager._broadcastEntityDelta = (action, payload) => {
        outgoing = { action, payload: clone(payload) };
    };
    harness.manager.commitEntityTransform(cube.id);

    assert.equal(outgoing.action, 'move');
    assert.equal(outgoing.payload.position.x, 10,
        'the sampled presentation channel is not broadcast as authored state');
    assert.equal(outgoing.payload.rotation.y, 0.75,
        'the unrelated authored rotation edit is broadcast');
    assert.equal(cube.position.x, 20,
        'broadcasting authored state does not disturb live presentation');
});

test('animation loop property patches share the transform persistence boundary', async () => {
    const harness = createHarness();
    const video = makeEntity('video-file', 'core:file', {
        name: 'clip.mp4',
        mimeType: 'video/mp4',
        loopAnimation: true
    });
    let loopUpdates = 0;
    video.applyAnimationLoop = () => { loopUpdates++; };
    harness.addEntity(video);

    let outgoing = null;
    harness.manager._broadcastEntityDelta = (action, payload) => {
        outgoing = { action, payload: clone(payload) };
    };
    harness.manager.commitEntityTransform(video.id);
    assert.equal(outgoing.action, 'move');
    assert.deepEqual(outgoing.payload.properties, {
        modelUpAxis: null,
        loopAnimation: true
    });

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: video.id,
        properties: { loopAnimation: false }
    }, PERSONAL_LAYER);
    assert.equal(video.data.loopAnimation, false);
    assert.equal(loopUpdates, 1);
});

test('shared visual toggles travel with transform property patches', async () => {
    const harness = createHarness();
    const model = makeEntity('shared-toggle-model', 'core:file', {
        name: 'scene.glb',
        mimeType: 'model/gltf-binary',
        visible: true,
        bob: true,
        presentationEpoch: 1234,
        showNameTag: false,
        showModel: true
    });
    let nameTagUpdates = 0;
    let modelUpdates = 0;
    model.nameTag = { update() { nameTagUpdates++; } };
    model.applyModelVisibility = () => { modelUpdates++; };
    harness.addEntity(model);

    let outgoing = null;
    harness.manager._broadcastEntityDelta = (action, payload) => {
        outgoing = { action, payload: clone(payload) };
    };
    harness.manager.commitEntityTransform(model.id);
    assert.equal(outgoing.action, 'move');
    assert.deepEqual(outgoing.payload.properties, {
        visible: true,
        bob: true,
        presentationEpoch: 1234,
        showNameTag: false,
        modelUpAxis: null,
        showModel: true
    });

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: model.id,
        properties: {
            visible: false,
            bob: false,
            presentationEpoch: 5678,
            showNameTag: true,
            showModel: false
        }
    }, PERSONAL_LAYER);
    assert.equal(model.data.visible, false);
    assert.equal(model.mesh.visible, false);
    assert.equal(model.data.bob, false);
    assert.equal(model.data.presentationEpoch, 5678);
    assert.equal(model.data.showNameTag, true);
    assert.equal(model.data.showModel, false);
    assert.equal(nameTagUpdates, 1);
    assert.equal(modelUpdates, 1);
});

test('clearing bob on a parented object leaves its rendered pose to the attachment', async () => {
    const harness = createHarness();
    // A parented object's authored position is meaningless on its own — the
    // attachment chain supplies the rendered pose.
    const child = makeEntity('bob-parented-child', 'core:cube', {
        bob: true,
        position: { x: 200, y: 200, z: 200 },
        components: [{
            id: 'attachment-bob-parented-child',
            type: 'parent-attachment',
            enabled: true,
            properties: { parentObjectId: 'bob-parent', localX: 1 }
        }]
    });
    child.mesh = { visible: true, position: { x: 4, y: 1, z: 0, copy(v) { Object.assign(this, v); } } };
    harness.addEntity(child);

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: child.id,
        properties: { bob: false }
    }, PERSONAL_LAYER);

    assert.equal(child.data.bob, false);
    assert.deepEqual(
        { x: child.mesh.position.x, y: child.mesh.position.y, z: child.mesh.position.z },
        { x: 4, y: 1, z: 0 },
        'the patch never teleports a parented mesh to its authored coordinates'
    );
});

test('selection surfaces replicate independently of movement locks', async () => {
    const harness = createHarness();
    const cube = makeEntity('surface', 'core:cube', { movementLocked: true });
    harness.addEntity(cube);
    const source = makeEntity('wall', 'core:cube', { selectionSurface: true });
    for (const value of [true, false]) {
        source.data.selectionSurface = value;
        const properties = harness.manager._entityPropertyPatch(source);
        assert.equal(properties.selectionSurface, value);
        await harness.manager._applyDeltaLive({ action: 'move', entityId: cube.id, properties }, PERSONAL_LAYER);
        assert.equal(cube.data.selectionSurface, value);
        assert.equal(cube.data.movementLocked, true);
    }
    harness.manager._applyEntityPropertyPatch(cube, { selectionSurface: 'true' });
    assert.equal(cube.data.selectionSurface, false);
});

test('property overrides sync implicit defaults without changing local entity data', () => {
    const harness = createHarness();
    const cube = makeEntity('implicit-toggle-cube', 'core:cube');
    harness.addEntity(cube);

    let outgoing = null;
    harness.manager._broadcastEntityDelta = (action, payload) => {
        outgoing = { action, payload: clone(payload) };
    };
    harness.manager.commitEntityTransform(cube.id, {
        propertyOverrides: { animate: false, movementLocked: false, visible: true }
    });

    assert.equal(Object.prototype.hasOwnProperty.call(cube.data, 'animate'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cube.data, 'movementLocked'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cube.data, 'visible'), false);
    assert.deepEqual(outgoing.payload.properties, {
        animate: false,
        movementLocked: false,
        visible: true
    });
});

test('rename property overrides are sanitized and applied through authoritative move deltas', async () => {
    const harness = createHarness();
    const cube = makeEntity('rename-cube', 'core:cube', { name: 'Original' });
    let nameTagValue = null;
    cube.nameTag = { setName: (name) => { nameTagValue = name; } };
    harness.addEntity(cube);

    let outgoing = null;
    harness.manager._broadcastEntityDelta = (action, payload) => {
        outgoing = { action, payload: clone(payload) };
    };
    harness.manager.commitEntityTransform(cube.id, {
        propertyOverrides: { name: '  Renamed by module  ' }
    });

    assert.equal(outgoing.action, 'move');
    assert.deepEqual(outgoing.payload.properties, { name: 'Renamed by module' });
    assert.equal(cube.data.name, 'Original', 'an outgoing override does not mutate local data');

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: cube.id,
        properties: { name: 'Authoritative name' }
    }, PERSONAL_LAYER);
    assert.equal(cube.data.name, 'Authoritative name');
    assert.equal(nameTagValue, 'Authoritative name');

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: cube.id,
        properties: { name: '   ' }
    }, PERSONAL_LAYER);
    assert.equal(cube.data.name, '', 'an empty-name undo converges on remote peers');
    assert.equal(nameTagValue, '');
});

test('a placed window resize reaches peers, persists, and is clamped on arrival', async () => {
    const harness = createHarness();
    const anchor = makeEntity('window-anchor', 'core:window', {
        title: 'Notes', width: 260, height: 180
    });
    let resizes = 0;
    anchor.applyPanelSize = () => { resizes++; return true; };
    harness.addEntity(anchor);

    let outgoing = null;
    harness.manager._broadcastEntityDelta = (action, payload) => {
        outgoing = { action, payload: clone(payload) };
    };

    // The owner writes the settled size locally (that is what persistence
    // serializes) and commits it as an override (that is what peers receive).
    anchor.data.width = 520;
    anchor.data.height = 400;
    harness.manager.commitEntityTransform(anchor.id, {
        propertyOverrides: { width: 520, height: 400 }
    });
    assert.equal(outgoing.action, 'move');
    assert.equal(outgoing.payload.properties.width, 520);
    assert.equal(outgoing.payload.properties.height, 400);

    // Size rides on EVERY commit for this type, not only the resize itself, so a
    // peer that missed one debounced delta reconverges on the next move.
    outgoing = null;
    harness.manager.commitEntityTransform(anchor.id);
    assert.equal(outgoing.payload.properties.width, 520);
    assert.equal(outgoing.payload.properties.height, 400);

    // Receiving end: the placeholder follows, once per real change.
    await harness.manager._applyDeltaLive({
        action: 'move', entityId: anchor.id, properties: { width: 640, height: 480 }
    }, PERSONAL_LAYER);
    assert.equal(anchor.data.width, 640);
    assert.equal(anchor.data.height, 480);
    assert.equal(resizes, 1);

    await harness.manager._applyDeltaLive({
        action: 'move', entityId: anchor.id, properties: { width: 640, height: 480 }
    }, PERSONAL_LAYER);
    assert.equal(resizes, 1, 'a repeated size does not rebuild the placeholder');

    // Hostile or nonsense values from the wire become a THREE geometry and a
    // canvas allocation, so they are clamped rather than trusted.
    for (const [width, expected] of [[0, 640], [-5, 640], [Number.NaN, 640], ['nope', 640]]) {
        await harness.manager._applyDeltaLive({
            action: 'move', entityId: anchor.id, properties: { width }
        }, PERSONAL_LAYER);
        assert.equal(anchor.data.width, expected, `width ${String(width)} is refused`);
    }
    await harness.manager._applyDeltaLive({
        action: 'move', entityId: anchor.id, properties: { width: 1e9, height: 1 }
    }, PERSONAL_LAYER);
    assert.equal(anchor.data.width, 8192, 'an absurd width is clamped, not applied');
    assert.equal(anchor.data.height, 40, 'a sub-minimum height is clamped, not applied');

    // Persistence carries it with no extra plumbing: _serializeEntity deep-clones
    // the whole data object.
    const serialized = harness.manager._serializeEntity(anchor);
    assert.equal(serialized.data.width, 8192);
    assert.equal(serialized.data.height, 40);
});

test('video autoplay property patches persist and only reapply on transitions', async () => {
    const harness = createHarness();
    const video = makeEntity('autoplay-video', 'core:file', {
        name: 'trailer.mp4',
        mimeType: 'video/mp4',
        autoplay: true
    });
    let autoplayUpdates = 0;
    video.applyAutoplay = () => { autoplayUpdates++; return true; };
    harness.addEntity(video);

    let outgoing = null;
    harness.manager._broadcastEntityDelta = (action, payload) => {
        outgoing = { action, payload: clone(payload) };
    };
    harness.manager.commitEntityTransform(video.id);
    assert.equal(outgoing.action, 'move');
    assert.deepEqual(outgoing.payload.properties, {
        modelUpAxis: null,
        autoplay: true
    });

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: video.id,
        properties: { autoplay: false }
    }, PERSONAL_LAYER);
    assert.equal(video.data.autoplay, false);
    assert.equal(autoplayUpdates, 1);

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: video.id,
        properties: { autoplay: false }
    }, PERSONAL_LAYER);
    assert.equal(autoplayUpdates, 1, 'repeated transform patches do not retry autoplay');

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: video.id,
        properties: { autoplay: true }
    }, PERSONAL_LAYER);
    assert.equal(autoplayUpdates, 2, 'a new false-to-true transition starts a new attempt');
});

test('media volume, GIF speed, and bezel patches share persistence and live sync', async () => {
    const harness = createHarness();
    const gif = makeEntity('styled-gif', 'core:file', {
        name: 'animation.gif',
        mimeType: 'image/gif',
        animationSpeed: 2,
        volume: 0.4,
        showBezel: false
    });
    let bezelUpdates = 0;
    let volumeUpdates = 0;
    gif.applyBezelVisibility = () => { bezelUpdates++; };
    gif.applyVolume = () => { volumeUpdates++; };
    harness.addEntity(gif);

    let outgoing = null;
    harness.manager._broadcastEntityDelta = (action, payload) => {
        outgoing = { action, payload: clone(payload) };
    };
    harness.manager.commitEntityTransform(gif.id);
    assert.equal(outgoing.action, 'move');
    assert.deepEqual(outgoing.payload.properties, {
        modelUpAxis: null,
        animationSpeed: 2,
        volume: 0.4,
        showBezel: false
    });

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: gif.id,
        properties: { animationSpeed: 0.5, volume: 0.7, showBezel: true }
    }, PERSONAL_LAYER);
    assert.equal(gif.data.animationSpeed, 0.5);
    assert.equal(gif.data.volume, 0.7);
    assert.equal(gif.data.showBezel, true);
    assert.equal(volumeUpdates, 1);
    assert.equal(bezelUpdates, 1);
});

test('directory child metadata patches persist and synchronize explicitly', async () => {
    const harness = createHarness();
    const folder = makeEntity('folder', 'core:directory', {
        children: [{ cid: 'gif', name: 'animation.gif', loopAnimation: true }]
    });
    folder.children = folder.data.children;
    let refreshes = 0;
    folder.setChildren = function setChildren(children) {
        this.children.splice(0, this.children.length, ...children);
        refreshes++;
    };
    harness.addEntity(folder);

    let outgoing = null;
    harness.manager._broadcastEntityDelta = (action, payload) => {
        outgoing = { action, payload: clone(payload) };
    };
    delete folder.children[0].loopAnimation;
    harness.manager.commitEntityTransform(folder.id);
    assert.equal(outgoing.action, 'move');
    assert.deepEqual(outgoing.payload.properties, {
        directoryChildren: [{ cid: 'gif', name: 'animation.gif' }]
    });

    await harness.manager._applyDeltaLive({
        action: 'move',
        entityId: folder.id,
        properties: {
            directoryChildren: [{ cid: 'gif', name: 'animation.gif', loopAnimation: false }]
        }
    }, PERSONAL_LAYER);
    assert.deepEqual(folder.data.children, [
        { cid: 'gif', name: 'animation.gif', loopAnimation: false }
    ]);
    assert.equal(refreshes, 1);
});

test('a failed signed delta does not advance the accepted revision', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    harness.entityModule.api.spawn = async () => null;
    let resyncs = 0;
    harness.manager._resyncVisitingLayer = () => { resyncs++; };

    await deliverSignedDelta(harness, {
        revision: 1,
        delta: {
            context: 'layer',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            action: 'spawn',
            entity: makeSavedEntity('will-not-spawn', 'core:cube')
        }
    });

    assert.equal(harness.entities.has('will-not-spawn'), false);
    assert.equal(harness.manager._getWorldRevision(OWNER_KEY, 7), 0);
    assert.equal(resyncs, 1);
});

test('a signed spawn for an unavailable type materializes a placeholder without resync', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    let resyncs = 0;
    harness.manager._resyncVisitingLayer = () => { resyncs++; };

    await deliverSignedDelta(harness, {
        revision: 1,
        delta: {
            context: 'layer',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            action: 'spawn',
            entity: makeSavedEntity('live-mystery', 'ext.missing:live', {
                owner: OWNER_KEY,
                mutationAccess: { mode: 'allow', users: [VISITOR_KEY] },
                opaque: { counter: 12 }
            })
        }
    });

    const placeholder = harness.entities.get('live-mystery');
    assert.equal(placeholder?.isUnavailableType, true);
    assert.equal(placeholder.type, 'ext.missing:live');
    assert.deepEqual(placeholder.data.opaque, { counter: 12 });
    assert.deepEqual(placeholder.data.mutationAccess, {
        mode: 'allow', users: [VISITOR_KEY]
    });
    assert.equal(harness.manager.layerEntities.get(VISITING_LAYER).has(placeholder.id), true);
    assert.equal(harness.manager._getWorldRevision(OWNER_KEY, 7), 1);
    assert.equal(resyncs, 0);
});

test('network quiescence waits for async verified typed listeners', async () => {
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.crypto') {
                    return { api: { verify: async () => true } };
                }
                return null;
            }
        }
    };
    const manager = new NetworkManager(grid);
    manager.peers = [{ id: 'owner-peer', publicKey: OWNER_KEY }];

    let releaseListener;
    const listenerGate = new Promise((resolve) => { releaseListener = resolve; });
    manager.on('world-snapshot-replaced', async () => {
        await listenerGate;
    });

    manager._messageQueue = manager._handleMessage({
        type: 'broadcast',
        from: 'owner-peer',
        data: {
            signed: true,
            data: {
                type: 'world-snapshot-replaced',
                payload: {},
                timestamp: Date.now()
            },
            signature: 'signature',
            signer: OWNER_KEY
        }
    });

    let quiesced = false;
    const quiesce = manager.quiesce().then(() => { quiesced = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(quiesced, false);
    releaseListener();
    await quiesce;
    assert.equal(quiesced, true);
});

test('visiting a peer retains unavailable objects and skips only invalid records', () => {
    const harness = createHarness({ currentUserKey: VISITOR_KEY });
    const raw = {
        version: 1,
        components: [],
        entities: [
            { id: 'shown', type: 'core:cube', data: { id: 'shown' } },
            { id: 'exotic', type: 'addon:not-installed-here', data: { id: 'exotic' } },
            { id: 'avatar', type: 'core:avatar', data: { id: 'avatar' } },
            { id: 'also-shown', type: 'core:cube', data: { id: 'also-shown' } }
        ]
    };

    const visiting = harness.manager._normalizeWorldSnapshot(raw, -2, { lenient: true });
    assert.ok(visiting, 'a peer layer is not refused over unavailable objects');
    assert.deepEqual(visiting.entities.map((e) => e.id), [
        'shown', 'exotic', 'also-shown'
    ]);
    assert.equal(harness.manager._lastSnapshotSkipped, 1);
    assert.equal(harness.manager._lastSnapshotUnavailable, 1);
    assert.deepEqual(harness.manager._lastSnapshotUnavailableTypes, [
        'addon:not-installed-here'
    ]);

    // Reported out of band: this snapshot gets persisted, and a diagnostic
    // counter has no business in a saved world.
    assert.ok(!('skipped' in visiting));
});

test('id problems are skipped during remapping, not fatal to the layer', () => {
    // Remapping runs before normalization, so leniency has to reach it too —
    // otherwise an entity with no usable id still rejects the whole layer
    // before the lenient normalize path is ever consulted.
    const harness = createHarness({ currentUserKey: VISITOR_KEY });
    const raw = {
        version: 1,
        components: [],
        entities: [
            { id: 'good', type: 'core:cube', data: { id: 'good' } },
            { type: 'core:cube', data: {} },                        // no id at all
            { id: 'good', type: 'core:cube', data: { id: 'good' } }, // duplicate
            { id: 'other', type: 'core:cube', data: { id: 'other' } }
        ]
    };

    const visiting = harness.manager._remapRemoteSnapshot(raw, { lenient: true });
    assert.ok(visiting, 'a peer layer is not refused over unusable ids');
    assert.equal(visiting.snapshot.entities.length, 2);
    assert.equal(harness.manager._lastRemapSkipped, 2);

    // Own-world loads still refuse the whole thing rather than dropping data.
    assert.equal(harness.manager._remapRemoteSnapshot(raw), null);
});

test('loading your own world retains unavailable records without weakening structural validation', () => {
    const harness = createHarness();
    const raw = {
        version: 1,
        components: [],
        entities: [
            { id: 'keep', type: 'core:cube', data: { id: 'keep' } },
            { id: 'exotic', type: 'addon:module-not-loaded-yet', data: { id: 'exotic' } }
        ]
    };

    const retained = harness.manager._normalizeWorldSnapshot(raw, 0);
    assert.deepEqual(retained.entities.map((e) => e.id), ['keep', 'exotic']);
    assert.equal(harness.manager._lastSnapshotSkipped, 0);
    assert.equal(harness.manager._lastSnapshotUnavailable, 1);

    const clean = harness.manager._normalizeWorldSnapshot({
        ...raw,
        entities: [raw.entities[0]]
    }, 0);
    assert.deepEqual(clean.entities.map((e) => e.id), ['keep']);
});

test('remote world replacement applies only when signed by the owner being visited', async (t) => {
    const replacement = {
        version: 1,
        entities: [makeSavedEntity('remote-new', 'core:sphere', { label: 'Authoritative' })]
    };

    const cases = [
        { name: 'verified owner signature', verified: true, signer: OWNER_KEY, fromPeerId: 'owner-peer', applies: true },
        { name: 'unsigned owner claim', verified: false, signer: OWNER_KEY, fromPeerId: 'owner-peer', applies: false },
        { name: 'owner signature relayed by visitor', verified: true, signer: OWNER_KEY, fromPeerId: 'visitor-peer', applies: false },
        { name: 'verified different signer', verified: true, signer: VISITOR_KEY, fromPeerId: 'visitor-peer', applies: false }
    ];

    for (const item of cases) {
        await t.test(item.name, async () => {
            const harness = createHarness({
                currentUserKey: VISITOR_KEY,
                context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
                activeLayer: VISITING_LAYER,
                layerOwner: OWNER_KEY
            });
            harness.addEntity(makeEntity('remote-old', 'core:cube'));
            harness.addEntity(makeEntity('avatar-1', 'core:avatar'), { tracked: false });
            const originalLayerInfo = clone(harness.manager.layerInfo.get(VISITING_LAYER));

            await deliverSignedReplacement(harness, { ...item, snapshot: replacement });

            assert.equal(harness.entities.has('avatar-1'), true);
            assert.deepEqual(harness.manager.layerInfo.get(VISITING_LAYER), originalLayerInfo);
            if (item.applies) {
                assert.equal(harness.entities.has('remote-old'), false);
                assert.equal(harness.entities.has('remote-new'), true);
                assert.deepEqual([...harness.manager.layerEntities.get(VISITING_LAYER)], ['remote-new']);
            } else {
                assert.equal(harness.entities.has('remote-old'), true);
                assert.equal(harness.entities.has('remote-new'), false);
                assert.deepEqual([...harness.manager.layerEntities.get(VISITING_LAYER)], ['remote-old']);
            }
        });
    }
});

test('remote replacements and deltas reject replays, stale signatures, and unsigned owner claims', async () => {
    const harness = createHarness({
        currentUserKey: VISITOR_KEY,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 },
        activeLayer: VISITING_LAYER,
        layerOwner: OWNER_KEY
    });
    harness.addEntity(makeEntity('remote-old', 'core:cube'));

    const revision = Date.now();
    const firstSnapshot = {
        version: 1,
        entities: [makeSavedEntity('remote-new', 'core:sphere')]
    };
    await deliverSignedReplacement(harness, { snapshot: firstSnapshot, revision });
    assert.equal(harness.entities.has('remote-new'), true);

    await deliverSignedDelta(harness, {
        revision: revision + 1,
        delta: {
            context: 'layer',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            action: 'spawn',
            entity: makeSavedEntity('post-restore', 'core:cube')
        }
    });
    await deliverSignedReplacement(harness, { snapshot: firstSnapshot, revision });
    assert.equal(harness.entities.has('post-restore'), true, 'same-revision replay must be ignored');

    await deliverSignedDelta(harness, {
        revision: revision + 2,
        delta: {
            context: 'layer',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            action: 'remove',
            entityId: 'post-restore'
        }
    });
    assert.equal(harness.entities.has('post-restore'), false);

    await deliverSignedDelta(harness, {
        revision: revision + 3,
        delta: {
            context: 'layer',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            action: 'spawn',
            entity: makeSavedEntity('after-delta', 'core:cube')
        }
    });
    await deliverSignedDelta(harness, {
        revision: revision + 3,
        delta: {
            context: 'layer',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            action: 'remove',
            entityId: 'after-delta'
        }
    });
    assert.equal(harness.entities.has('after-delta'), true, 'same-revision delta replay must be ignored');

    let resyncs = 0;
    harness.manager._resyncVisitingLayer = () => { resyncs++; };
    await deliverSignedDelta(harness, {
        revision: revision + 5,
        delta: {
            context: 'layer',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            action: 'remove',
            entityId: 'after-delta'
        }
    });
    assert.equal(harness.entities.has('after-delta'), true, 'a revision gap must not apply atop stale state');
    assert.equal(resyncs, 1);

    const broadcastListeners = harness.networkListeners.get('broadcast') || [];
    await Promise.all([...broadcastListeners].map((listener) => listener({
        from: 'visitor-peer',
        data: {
            type: 'layer-entity',
            context: 'layer',
            ownerPublicKey: OWNER_KEY,
            layerId: 7,
            action: 'remove',
            entityId: 'after-delta'
        }
    })));
    assert.equal(harness.entities.has('after-delta'), true, 'unsigned personal-layer delta must be ignored');

    await deliverSignedReplacement(harness, {
        snapshot: { version: 1, entities: [] },
        revision: revision + 4,
        timestamp: Date.now() - 10 * 60 * 1000
    });
    assert.equal(harness.entities.has('after-delta'), true, 'stale signed replacement must be ignored');
});

test('world saves reject cancelled authoring contexts at snapshot time', async () => {
    const harness = createHarness();
    await assert.rejects(harness.manager.createWorldSave('Wrong layer', null, { isCurrent: () => false }), /cancelled/);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(harness.manager.createWorldSave('Cancelled', null, { signal: controller.signal }), /cancelled/);
    assert.equal(harness.manager.listWorldSaves().length, 0);
});

test('declined required modules fail a remote join without leaving the source space', async () => {
    const requirement = { id: 'required-tool', type: 'space-required-module', enabled: true,
        properties: { moduleId: 'ext.tool', url: 'https://example.com/tool.js', kickOnDecline: true } };
    for (const source of [
        { activeLayer: PLAZA_LAYER, context: { type: 'plaza', owner: null, targetLayer: PLAZA_LAYER } },
        { activeLayer: PERSONAL_LAYER, context: { type: 'personal', owner: VISITOR_KEY, targetLayer: PERSONAL_LAYER } },
        { activeLayer: VISITING_LAYER, context: { type: 'visiting', owner: 'previous-host', targetLayer: 9 } }
    ]) {
        const h = createHarness({ ...source, currentUserKey: VISITOR_KEY });
        const original = h.addEntity(makeEntity('source-object'));
        let resolveReview;
        h.modulesById.set('core.components', { api: {
            reviewSpaceRequirements: async (components) => {
                assert.deepEqual(components, [requirement]);
                return new Promise((resolve) => { resolveReview = resolve; });
            }
        } });
        h.networkApi.sendSignedToPublicKey = async (_publicKey, _type, payload) => {
            queueMicrotask(() => h.manager._onLayerResponse({
                type: 'space-layer-response', verified: true, signer: OWNER_KEY,
                fromPeerId: 'owner-peer', timestamp: Date.now(),
                payload: { requestId: payload.requestId, ownerPublicKey: OWNER_KEY,
                    layerId: 7, worldRevision: 6, denied: false,
                    snapshot: { entities: [makeSavedEntity('destination-object')], components: [requirement] } }
            }));
            return true;
        };
        h.manager._notifySpaceLeave = () => assert.fail('must not leave source before accepting requirements');
        h.manager._replaceLayerTransaction = () => assert.fail('must not construct destination on decline');
        h.manager._resyncRemoteLayer = () => assert.fail('declined joins must not retry through resync');
        const join = h.manager.enterUserLayer(OWNER_KEY, 7);
        while (!resolveReview) await new Promise((resolve) => setImmediate(resolve));
        assert.equal(h.manager.activeLayer, source.activeLayer);
        assert.deepEqual(h.manager.context, source.context);
        h.manager._pendingLayerEntry.needsResync = true;
        resolveReview(false);
        assert.equal(await join, false);
        assert.equal(h.manager.activeLayer, source.activeLayer);
        assert.deepEqual(h.manager.context, source.context);
        assert.equal(h.entities.get('source-object'), original);
        assert.equal(h.entities.has('destination-object'), false);
        assert.equal(h.manager._pendingLayerEntry, null);
        assert.equal(h.events.some(({ event }) => ['layer:visiting', 'context:changed'].includes(event)), false);
    }
});

test('declining requirements during remote overlay promotion preserves the composition', async () => {
    const h = createHarness({ currentUserKey: VISITOR_KEY });
    const targetLayer = -3;
    h.manager.remoteLayerRuntimes.set(targetLayer, { ownerPublicKey: OWNER_KEY, layerId: 7 });
    h.manager.layerEntities.set(targetLayer, new Set());
    h.manager.overlayLayers.add(targetLayer);
    h.manager.overlayOrder.push(targetLayer);
    h.manager.layerComponents.set(targetLayer, [{ type: 'space-required-module', properties: { kickOnDecline: true } }]);
    h.modulesById.set('core.components', { api: { reviewSpaceRequirements: async () => false } });
    h.manager._notifySpaceLeave = () => assert.fail('declining must not leave the primary layer');
    const order = [...h.manager.overlayOrder];
    assert.equal(await h.manager.activateLayerComposition(targetLayer), false);
    assert.equal(h.manager.activeLayer, PERSONAL_LAYER);
    assert.deepEqual(h.manager.overlayOrder, order);
    assert.equal(h.manager.overlayLayers.has(targetLayer), true);
});


test('a visitor can decline a join, retry the same space, and accept its required module', async (t) => {
    const h = createHarness({ currentUserKey: VISITOR_KEY });
    h.addEntity(makeEntity('source-object'));
    const requirement = { id: 'required-tool', type: 'space-required-module', enabled: true,
        properties: { moduleId: 'ext.tool', url: 'https://example.com/tool.js', kickOnDecline: true } };
    const loaded = new Set();
    let reviews = 0;
    let fetches = 0;
    let loads = 0;
    const requestIds = [];
    t.mock.method(globalThis, 'fetch', async () => {
        fetches++;
        return new Response('export default { onLoad() {} };');
    });
    Object.assign(h.grid.modules, {
        has: (id) => loaded.has(id),
        getState: (id) => loaded.has(id) ? 'active' : null,
        getInstalled: () => [],
        acquireSpaceModule: async ({ id }) => { loads++; loaded.add(id); return true; }
    });
    h.modulesById.get('core.ui').api.confirm = async () => ++reviews > 1;
    h.modulesById.set('core.components', { api: {
        reviewSpaceRequirements: (components, options) => reviewRequiredSpaceModules(h.grid, components, options)
    } });
    h.networkApi.sendSignedToPublicKey = async (_publicKey, _type, payload) => {
        requestIds.push(payload.requestId);
        queueMicrotask(() => h.manager._onLayerResponse({
            type: 'space-layer-response', verified: true, signer: OWNER_KEY,
            fromPeerId: 'owner-peer', timestamp: Date.now(),
            payload: { requestId: payload.requestId, ownerPublicKey: OWNER_KEY,
                layerId: 7, worldRevision: 6, denied: false,
                snapshot: { spaceId: 'destination-space', entities: [makeSavedEntity('destination-object')], components: [requirement] } }
        }));
        return true;
    };

    assert.equal(await h.manager.enterUserLayer(OWNER_KEY, 7), false);
    assert.equal(reviews, 1);
    assert.equal(loads, 0);
    assert.equal(h.manager.activeLayer, PERSONAL_LAYER);
    assert.equal(h.manager._pendingLayerEntry, null);
    assert.equal(h.manager._requiredModuleReview, null);

    assert.equal(await h.manager.enterUserLayer(OWNER_KEY, 7), true);
    assert.equal(reviews, 2, 'retry presents a new review instead of remembering rejection');
    assert.equal(fetches, 2, 'retry reviews freshly fetched source');
    assert.equal(loads, 1, 'only the accepted attempt loads code');
    assert.notEqual(requestIds[0], requestIds[1]);
    assert.deepEqual(h.manager.context, { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 });
    assert.equal(h.manager.layers.get(h.manager.activeLayer), 'destination-space');
    assert.equal(h.entities.has('destination-object'), true);
});

test('avatar exemption roles use the correct owner and only owner-authenticated remote role hints', () => {
    const h = createHarness({ currentUserKey: VISITOR_KEY, activeLayer: VISITING_LAYER,
        context: { type: 'visiting', owner: OWNER_KEY, targetLayer: 7 } });
    const now = Date.now();
    h.manager.remoteLayerRuntimes.set(VISITING_LAYER, { ownerPublicKey: OWNER_KEY, layerId: 7,
        avatarRoles: { editor: 2, admin: 3 }, avatarRoleUpdatedAt: now - 1000 });
    h.modulesById.get('core.permissions').api.getLevel = (key, layer, options) => {
        assert.equal(key, VISITOR_KEY);
        assert.equal(layer, 7);
        assert.deepEqual(options, { ownerPublicKey: OWNER_KEY });
        return 2;
    };
    assert.equal(h.manager.getAvatarPermissionLevel(OWNER_KEY), 4);
    assert.equal(h.manager.getAvatarPermissionLevel(VISITOR_KEY), 2);
    assert.equal(h.manager.getAvatarPermissionLevel('editor'), 2);
    assert.equal(h.manager.getAvatarPermissionLevel('unknown'), 0);
    const catalog = (signer, timestamp, avatarRoles) => ({
        verified: true, signer, fromPeerId: 'owner-peer', timestamp,
        payload: { ownerPublicKey: signer, layers: [{ id: 7, name: 'Gallery', accessLevel: 2, avatarRoles }] }
    });
    h.manager._onNetworkLayerCatalogResponse(catalog('impostor', now, { unknown: 3 }));
    assert.equal(h.manager.getAvatarPermissionLevel('unknown'), 0);
    h.manager._onNetworkLayerCatalogResponse(catalog(OWNER_KEY, now, { editor: 1, admin: 3, unknown: 4 }));
    assert.equal(h.manager.getAvatarPermissionLevel('editor'), 0, 'revocation replaces snapshot role hints');
    assert.equal(h.manager.getAvatarPermissionLevel('admin'), 3);
    assert.equal(h.manager.getAvatarPermissionLevel('unknown'), 0, 'remote hints cannot forge owner level');
    h.manager._onNetworkLayerCatalogResponse(catalog(OWNER_KEY, now - 500, { editor: 2 }));
    assert.equal(h.manager.getAvatarPermissionLevel('editor'), 0, 'an older catalog cannot undo a revocation');
    h.manager._onNetworkLayerCatalogResponse(catalog(OWNER_KEY, now - 10 * 60 * 1000, { editor: 2 }));
    assert.equal(h.manager.getAvatarPermissionLevel('editor'), 0);
});

test('owner advertises only bounded editor/admin presentation roles when disc exemptions are enabled', () => {
    const h = createHarness();
    const properties = { forceIdentityDiscs: true, exemptIdentityDiscAdmins: true, exemptIdentityDiscEditors: false };
    h.manager.layerComponents.set(PERSONAL_LAYER, [{ type: 'space-users', properties }]);
    h.modulesById.get('core.permissions').api.getLayerPermissions = () => ({
        users: { editor: 2, admin: 3, viewer: 1, invalidOwner: 4 }
    });
    assert.deepEqual(h.manager._avatarRolesForLayer(PERSONAL_LAYER), { editor: 2, admin: 3 });
    assert.equal(h.manager.getAvatarPermissionLevel(OWNER_KEY), 4);
    assert.equal(h.manager.getAvatarPermissionLevel('admin'), 3);
    const catalog = h.manager._networkLayerCatalogFor(VISITOR_KEY);
    assert.deepEqual(catalog.find((layer) => layer.id === PERSONAL_LAYER).avatarRoles, { editor: 2, admin: 3 });
    properties.exemptIdentityDiscAdmins = false;
    assert.equal(h.manager._avatarRolesForLayer(PERSONAL_LAYER), null);
});

test('stroke paint deltas restore and clear fills while rejecting malformed colors', () => {
    const snapshot = {type:'core:stroke', data:{color:'#123456'}};
    const patch = properties => SpaceManager.prototype._applyEntityPropertyPatch(snapshot, properties);
    assert.equal(patch({strokeFill:'#aaaaaa', color:'#ffffff'}), true);
    assert.deepEqual(snapshot.data, {strokeFill:'#aaaaaa', color:'#ffffff'});
    assert.equal(patch({strokeFill:['#abcdef'], color:'invalid'}), false);
    assert.equal(snapshot.data.strokeFill, '#aaaaaa');
    assert.equal(patch({strokeFill:null}), true);
    assert.equal(snapshot.data.strokeFill, null);
});

test('Flatland order patches replicate overrides and explicit reset, ignoring invalid values', () => {
    const manager = Object.create(SpaceManager.prototype);
    const entity = {data:{flatlandOrder:-1}};
    const target = {data:{}};
    const patch = manager._entityPropertyPatch(entity);
    assert.equal(manager._applyEntityPropertyPatch(target,patch),true);
    assert.equal(target.data.flatlandOrder,-1);
    for (const flatlandOrder of ['1',true,5,null]) {
        assert.equal(manager._applyEntityPropertyPatch(target,{flatlandOrder}),false);
        assert.equal(target.data.flatlandOrder,-1);
    }
    assert.equal(manager._applyEntityPropertyPatch(target,{flatlandOrder:0}),true);
    assert.equal(Object.hasOwn(target.data,'flatlandOrder'),false);
});

test('the starter cubes can be told apart by name', () => {
    const names = HomeSpace.entities.map((entity) => entity.data.name);
    assert.deepEqual(names, ['Green cube', 'Red cube', 'Blue cube']);
});

test('Ground presentation replicates independently from order and has an explicit reset', () => {
    const manager = Object.create(SpaceManager.prototype);
    const target = {data:{flatlandOrder:1}};
    const patch = manager._entityPropertyPatch({data:{flatlandPresentation:'ground'}});
    assert.equal(manager._applyEntityPropertyPatch(target,patch),true);
    for (const flatlandPresentation of [true,null,'canonical','upright',{}]) {
        assert.equal(manager._applyEntityPropertyPatch(target,{flatlandPresentation}),false);
    }
    assert.equal(target.data.flatlandPresentation,'ground');
    const reset = manager._entityPropertyPatch({data:{}},{propertyOverrides:{flatlandPresentation:'default'}});
    assert.equal(manager._applyEntityPropertyPatch(target,reset),true);
    assert.deepEqual(target.data,{flatlandOrder:1});
});
