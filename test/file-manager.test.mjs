// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as THREE from 'three';
import { FlatlandDepthManager } from '../src/core/FlatlandDepth.js';

import {
    DEFAULT_FILE_DATA_POLICY,
    FileManager,
    isGridInternalDrag,
    normalizeFileDataPolicy
} from '../src/modules/core/files/FileManager.js';
import { DirectoryEntity } from '../src/modules/core/files/entities/DirectoryEntity.js';
import { FileEntity } from '../src/modules/core/files/entities/FileEntity.js';
import { NameTag } from '../src/modules/core/entities/NameTag.js';
import { Entity } from '../src/modules/core/entities/Entity.js';
import CoreFiles, {
    refreshFileVisualBehavior,
    refreshModelPreviewBehavior
} from '../src/modules/core/files/index.js';
import { normalizeSpaceFile } from '../src/modules/core/ui/FileDataView.js';
import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';
import { safeFileOpenContentType } from '../src/modules/core/files/FileOpenContentType.js';

const CHUNK_BYTES = 4 * 1024 * 1024;
const MIB = 1024 * 1024;

test('a retired model preview stops before reading the unloaded file manager after an await', async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    let limitsRead = false;
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'retired-preview', data: { size: 3 }, _setModelPreviewStatus() {},
        grid: { modules: { get: () => ({ api: {
            getAuthoritativeFileSize: () => pending,
            getPreviewLimits() { limitsRead = true; throw new Error('manager has unloaded'); }
        } }) } }
    });
    const loading = entity._load3DModelPreview();
    entity._destroyed = true;
    finish(3);
    await loading;
    assert.equal(limitsRead, false);
});

test('file types activate only after their byte API is ready and cleanup tolerates the unload gap', async t => {
    const previousDocument = globalThis.document;
    globalThis.document = { addEventListener() {}, removeEventListener() {} };
    const storage = makeStorage();
    let finishSettings;
    storage.api.getUserSettings = () => new Promise(resolve => { finishSettings = resolve; });
    const grid = makeGrid({ network: new NetworkHub().add('reload', 'reload-key'), storage, userKey: 'reload-key' });
    grid.modules.on = () => {};
    grid.modules.emit = () => {};
    const module = Object.assign(Object.create(CoreFiles), { api: { ...CoreFiles.api }, manager: null });
    const activated = [];
    grid.modules.get('core.entities').api.registerType = type => {
        assert.ok(module.manager);
        assert.doesNotThrow(() => module.api.getPreviewLimits());
        activated.push(type);
    };
    t.after(() => { module.onUnload(grid); globalThis.document = previousDocument; });
    const loading = module.onLoad(grid, {});
    assert.deepEqual(activated, []);
    finishSettings({});
    await loading;
    assert.deepEqual(activated, ['core:file', 'core:directory']);
    module.onUnload(grid, { reloading: true });
    assert.doesNotThrow(() => module.api.removeFile('retired-file'));
});

function avatarSharingPair(t, { bytes = new Uint8Array([1, 2, 3]), hostedByViewer = false } = {}) {
    const hub = new NetworkHub();
    const primary = { kind: 'vrm', hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
    const lightBytes = new Uint8Array([4, 5]);
    primary.fallback = { kind: 'vrm', hash: createHash('sha256').update(lightBytes).digest('hex'), size: lightBytes.length };
    const ownerKey = 'avatar-owner', viewerKey = 'avatar-viewer';
    const spaceOwner = hostedByViewer ? viewerKey : ownerKey;
    const pair = { hub, primary, bytes, lightBytes, nodes: [] };
    for (const key of [ownerKey, viewerKey]) {
        const other = key === ownerKey ? viewerKey : ownerKey;
        const context = { type: key === spaceOwner ? 'personal' : 'visiting', owner: spaceOwner, targetLayer: 2 };
        const blocked = [];
        const storage = makeStorage();
        const network = hub.add(key, key);
        const grid = makeGrid({ network, storage, userKey: key, context, blockedUsers: blocked });
        const presence = Object.assign(Object.create(PresenceManager.prototype), {
            grid, localPresence: { avatarModel: key === ownerKey ? primary : { kind: 'disc' } },
            remotePresences: new Map([[other, {
                avatarModel: other === ownerKey ? primary : { kind: 'disc' },
                activity: { context: other === spaceOwner ? 'personal' : 'visiting', owner: spaceOwner, layerId: 2 }
            }]])
        });
        const get = grid.modules.get;
        grid.modules.get = id => id === 'core.presence' ? { api: {
            getLocalPresence: () => presence.getLocalPresence(),
            getPresence: key => presence.remotePresences.get(key),
            isColocated: (key, options) => presence.isColocated(key, options),
            getColocatedPublicKeys: options => presence.getColocatedPublicKeys(options)
        } } : get(id);
        const manager = new FileManager(grid);
        manager._setupTransferHandlers();
        const node = { key, other, grid, manager, presence, storage, network, context, blocked };
        pair.nodes.push(node);
        pair[key === ownerKey ? 'owner' : 'viewer'] = node;
    }
    pair.owner.manager.blobsByHash.set(primary.hash, new Blob([bytes]));
    pair.owner.manager.blobsByHash.set(primary.fallback.hash, new Blob([lightBytes]));
    t.after(() => pair.nodes.forEach(node => node.manager.destroy()));
    return pair;
}

test('equipped primary and fallback transfer automatically without publishing inventory files', async t => {
    for (const hostedByViewer of [false, true]) {
        const { owner, viewer, hub, primary, bytes, lightBytes } = avatarSharingPair(t, { hostedByViewer });
        for (const [model, content] of [[primary, bytes], [primary.fallback, lightBytes]]) {
            const completed = waitFor(viewer.manager, 'transfer-complete');
            assert.equal((await viewer.manager.requestAvatarTransfer(owner.key, model)).ok, true);
            await completed;
            assert.deepEqual(viewer.storage.blobs.get(model.hash), content);
            assert.equal(viewer.manager.transfersByHash.get(model.hash).storageOrigin, 'remote');
        }
        await hub.flush();
        assert.equal(owner.manager.files.size, 0);
        assert.equal(viewer.manager.files.size, 0, 'avatar cache creates no shareable world manifest');
        assert.ok(hub.messages.filter(m => m.type === 'file-fetch-request')
            .every(m => m.signed && m.payload.purpose === 'avatar' && m.to === owner.key));
        assert.equal(await viewer.manager._authorizeUploadHash(primary.hash, owner.key,
            viewer.manager._getTransferSpaceBinding()), false, 'cache does not authorize ordinary re-seeding');
        await viewer.manager.clearOldRemoteData();
        assert.ok(viewer.storage.cleanupCalls.at(-1).keep.includes(primary.hash));
        assert.ok(viewer.storage.cleanupCalls.at(-1).keep.includes(primary.fallback.hash));
    }
});

test('avatar upload refuses private hashes, stale selections, other spaces, absent activity, blocks and denied visits', async t => {
    const mutations = [
        pair => { pair.request.hash = 'f'.repeat(64); },
        pair => { pair.owner.presence.localPresence.avatarModel = { kind: 'disc' }; },
        pair => { pair.request.space.layerId++; },
        pair => { delete pair.owner.presence.remotePresences.get(pair.viewer.key).activity; },
        pair => { pair.owner.blocked.push(pair.viewer.key); },
        pair => { pair.owner.presence._paused = true; },
        pair => { pair.owner.grid.modules.get('core.permissions').api.canUserVisitLayer = () => false; }
    ];
    for (const mutate of mutations) {
        const pair = avatarSharingPair(t);
        pair.request = { requestId: crypto.randomUUID(), hash: pair.primary.hash, purpose: 'avatar',
            space: pair.owner.manager._getTransferSpaceBinding() };
        mutate(pair);
        await pair.viewer.network.sendSignedToPeer(pair.owner.key, 'file-fetch-request', pair.request);
        await pair.hub.flush();
        assert.equal(pair.owner.manager.activeUploads.size, 0);
        assert.ok(pair.hub.messages.filter(m => m.type === 'file-fetch-response').every(m => m.payload.ok === false));
    }
});

test('avatar authorization is checked again after reading each upload chunk', async t => {
    for (const change of ['selection', 'space', 'blocked', 'disabled']) {
        const { owner, viewer, hub, primary } = avatarSharingPair(t);
        const read = owner.manager._readBlobChunk.bind(owner.manager);
        owner.manager._readBlobChunk = async (...args) => {
            const bytes = await read(...args);
            if (change === 'selection') owner.presence.localPresence.avatarModel = { kind: 'disc' };
            if (change === 'space') owner.context.targetLayer++;
            if (change === 'blocked') owner.blocked.push(viewer.key);
            if (change === 'disabled') owner.presence._paused = true;
            return bytes;
        };
        await viewer.manager.requestAvatarTransfer(owner.key, primary);
        await hub.flush();
        assert.equal(hub.messages.filter(m => m.type === 'file-fetch-chunk').length, 0, change);
        assert.equal(owner.manager.activeUploads.size, 0, change);
        assert.equal(viewer.storage.blobs.size, 0);
    }
});

test('leaving the space during an avatar chunk write prevents finalization', async t => {
    const { owner, viewer, hub, primary } = avatarSharingPair(t);
    const save = viewer.storage.api.savePartialChunk;
    viewer.storage.api.savePartialChunk = async (...args) => {
        const result = await save(...args);
        viewer.context.targetLayer++;
        return result;
    };
    const failed = waitFor(viewer.manager, 'transfer-failed');
    await viewer.manager.requestAvatarTransfer(owner.key, primary);
    assert.match((await failed).error, /no longer shared/);
    await hub.flush();
    assert.equal(viewer.storage.blobs.size, 0);
    assert.equal(viewer.manager._providerWaits.size, 0, 'old profiles do not become background downloads');
});

test('avatar download budgets apply before requests and inconsistent size is rejected before chunks', async t => {
    const { owner, viewer, hub, primary } = avatarSharingPair(t);
    viewer.storage.api.getUserSettings = async () => ({ avatarResourceLimits: { remote: { bytes: 1 } } });
    assert.equal((await viewer.manager.requestAvatarTransfer(owner.key, primary)).reason, 'avatar-size-limit');
    assert.equal(hub.messages.length, 0);
    viewer.storage.api.getUserSettings = async () => ({});
    const send = owner.network.sendSignedToPeer;
    owner.network.sendSignedToPeer = (peer, type, payload) => send(peer, type,
        type === 'file-fetch-response' && payload.ok ? { ...payload, size: primary.size + 1 } : payload);
    const failed = waitFor(viewer.manager, 'transfer-failed');
    await viewer.manager.requestAvatarTransfer(owner.key, primary);
    assert.match((await failed).error, /avatar size mismatch/);
    await hub.flush();
    assert.equal(hub.messages.filter(m => m.type === 'file-fetch-chunk-request').length, 0);
});

test('avatar download resumes verified partial bytes after both file managers reload', async t => {
    const pair = avatarSharingPair(t, { bytes: new Uint8Array(CHUNK_BYTES + 7).fill(12) });
    const { owner, viewer, hub, primary } = pair;
    const fileId = `avatar:${owner.key}:${primary.hash}`;
    viewer.manager.on('transfer-progress', state => {
        if (state.state === 'downloading' && state.completedChunks === 1) void viewer.manager.pauseTransfer(fileId);
    });
    const paused = waitFor(viewer.manager, 'transfer-paused');
    await viewer.manager.requestAvatarTransfer(owner.key, primary);
    await paused;
    await hub.flush();
    for (const node of pair.nodes) {
        const blobs = node.manager.blobsByHash;
        node.manager.destroy();
        assert.ok([...hub.nodesById.get(node.key).listeners.values()].every(list => list.size === 0));
        node.manager = new FileManager(node.grid);
        node.manager.blobsByHash = blobs;
        node.manager._setupTransferHandlers();
    }
    const complete = waitFor(viewer.manager, 'transfer-complete');
    await viewer.manager.requestAvatarTransfer(owner.key, primary);
    await complete;
    assert.deepEqual(viewer.storage.blobs.get(primary.hash), pair.bytes);
    assert.deepEqual(hub.messages.filter(m => m.type === 'file-fetch-chunk-request').map(m => m.seq), [0, 1]);
});

async function placeAvatarAsWorldFile(pair, id = 'world-vrm') {
    for (const node of pair.nodes) {
        await node.grid.modules.get('core.entities').api.spawn('core:file', {
            id, hash: pair.primary.hash, size: pair.primary.size, name: 'avatar.vrm',
            mimeType: 'model/gltf-binary', owner: 'offline-original-uploader', state: 'remote'
        });
        node.grid.modules.get('core.spaces').manager.layerEntities.get(2).add(id);
    }
    return id;
}

function holdFirstCall(target, key) {
    const original = target[key].bind(target);
    let release, entered;
    const ready = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    let first = true;
    target[key] = async (...args) => {
        if (first) { first = false; entered(); await gate; }
        return original(...args);
    };
    return { ready, release };
}

for (const phase of ['starting', 'queued', 'downloading', 'writing', 'verifying']) {
    test(`world-file acquisition survives avatar deselection during ${phase}`, async t => {
        const pair = avatarSharingPair(t);
        const { viewer, owner, primary, hub, bytes } = pair;
        const id = await placeAvatarAsWorldFile(pair);
        const targets = {
            starting: [viewer.manager, 'hasBlobFor'],
            queued: [owner.manager, '_getBlobSize'],
            downloading: [owner.manager, '_readBlobChunk'],
            writing: [viewer.storage.api, 'savePartialChunk'],
            verifying: [viewer.storage.api, 'finalizePartial']
        };
        const gate = holdFirstCall(...targets[phase]);
        t.after(gate.release);
        const avatarRequest = viewer.manager.requestAvatarTransfer(owner.key, primary);
        await gate.ready;
        const old = viewer.manager.transfersByHash.get(primary.hash);
        assert.equal(old.state, phase === 'writing' ? 'downloading' : phase);
        owner.presence.localPresence.avatarModel = { kind: 'disc' };
        viewer.presence.remotePresences.get(owner.key).avatarModel = { kind: 'disc' };
        const completed = waitFor(viewer.manager, 'transfer-complete');
        const fileRequest = phase === 'downloading'
            ? viewer.manager.maybeAutoDownload(id)
            : viewer.manager.requestTransfer(id, 'offline-original-uploader');
        gate.release();
        await Promise.all([avatarRequest, fileRequest]);
        await completed;
        await hub.flush();
        const transfer = viewer.manager.transfersByHash.get(primary.hash);
        assert.equal(transfer.state, 'available');
        assert.equal(transfer.avatar, null);
        assert.equal(transfer.recordedProvider || transfer.provider, 'offline-original-uploader');
        assert.equal(transfer.sourceSpace.ownerPublicKey, owner.key, 'normal host fallback is retained');
        assert.deepEqual(viewer.storage.blobs.get(primary.hash), bytes);
        assert.equal(viewer.grid.modules.get('core.entities').api.get(id).data.state, 'local');
        assert.ok([...viewer.manager.files.keys()].every(key => key === id));
        if (phase !== 'verifying') {
            assert.ok(hub.messages.some(m => m.type === 'file-fetch-request' && m.payload.purpose !== 'avatar'));
        }
        assert.equal(viewer.manager._downloadReservations.size, 0);
    });
}

test('a world download replacing an avatar download waits for the ordinary host to reconnect', async t => {
    const pair = avatarSharingPair(t);
    const { owner, viewer, hub, primary } = pair;
    const id = await placeAvatarAsWorldFile(pair);
    const gate = holdFirstCall(owner.manager, '_readBlobChunk');
    t.after(gate.release);
    await viewer.manager.requestAvatarTransfer(owner.key, primary);
    await gate.ready;
    const host = hub.nodesByKey.get(owner.key);
    hub.nodesByKey.delete(owner.key); hub.nodesById.delete(owner.key);
    const result = await viewer.manager.requestTransfer(id, 'offline-original-uploader', { automatic: true });
    assert.equal(result.reason, 'provider-unreachable');
    assert.deepEqual(viewer.manager._providerWaits.get(primary.hash).fileIds, [id]);
    owner.presence.localPresence.avatarModel = { kind: 'disc' };
    viewer.presence.remotePresences.get(owner.key).avatarModel = { kind: 'disc' };
    gate.release(); await hub.flush();
    const completed = waitFor(viewer.manager, 'transfer-complete');
    hub.nodesByKey.set(owner.key, host); hub.nodesById.set(owner.key, host);
    await hub.emit(viewer.key, 'peer-joined', { id: owner.key, publicKey: owner.key });
    await completed; await hub.flush();
    assert.deepEqual(viewer.storage.blobs.get(primary.hash), pair.bytes);
});

test('an avatar joining an ordinary file download creates no synthetic file records', async t => {
    const pair = avatarSharingPair(t);
    const { viewer, owner, primary, hub } = pair;
    const id = await placeAvatarAsWorldFile(pair);
    const gate = holdFirstCall(owner.manager, '_readBlobChunk');
    t.after(gate.release);
    const completed = waitFor(viewer.manager, 'transfer-complete');
    await viewer.manager.requestTransfer(id, 'offline-original-uploader');
    await gate.ready;
    const result = await viewer.manager.requestAvatarTransfer(owner.key, primary);
    assert.equal(result.shared, true);
    gate.release(); await completed; await hub.flush();
    assert.deepEqual([...viewer.manager.files.keys()], [id]);
    assert.deepEqual(viewer.manager.transfersByHash.get(primary.hash).fileIds, [id]);
});

test('concurrent file and avatar consumers share one normal transfer after a pending avatar write settles', async t => {
    const pair = avatarSharingPair(t);
    const { viewer, owner, primary, hub } = pair;
    const id = await placeAvatarAsWorldFile(pair);
    const secondId = await placeAvatarAsWorldFile(pair, 'second-world-vrm');
    const gate = holdFirstCall(viewer.storage.api, 'savePartialChunk');
    t.after(gate.release);
    await viewer.manager.requestAvatarTransfer(owner.key, primary);
    await gate.ready;
    const completed = waitFor(viewer.manager, 'transfer-complete');
    const requests = [viewer.manager.requestTransfer(id), viewer.manager.requestTransfer(secondId),
        viewer.manager.requestAvatarTransfer(owner.key, primary)];
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(hub.messages.filter(m => m.type === 'file-fetch-request').length, 1,
        'no replacement writer starts while the retired avatar write is pending');
    gate.release();
    await Promise.all(requests); await completed; await hub.flush();
    assert.deepEqual([...viewer.manager.files.keys()].sort(), [id, secondId].sort());
    assert.equal(hub.messages.filter(m => m.type === 'file-fetch-request' && !m.payload.purpose).length, 1);
    assert.equal(viewer.manager.transfers.size, 0);
    assert.equal(viewer.manager.transferSessions.size, 0);
    assert.equal(viewer.manager._downloadReservations.size, 0);
});

test('superseding an avatar download does not grant ordinary file upload authority', async t => {
    const pair = avatarSharingPair(t);
    const { viewer, owner, primary, hub } = pair;
    const id = await placeAvatarAsWorldFile(pair);
    owner.grid.modules.get('core.entities').api.remove(id);
    const gate = holdFirstCall(owner.manager, '_readBlobChunk');
    t.after(gate.release);
    await viewer.manager.requestAvatarTransfer(owner.key, primary);
    await gate.ready;
    const failed = waitFor(viewer.manager, 'transfer-failed');
    await viewer.manager.requestTransfer(id);
    gate.release(); await failed; await hub.flush();
    assert.equal(viewer.storage.blobs.size, 0);
    assert.equal(viewer.manager._providerWaits.size, 0);
    assert.equal(owner.manager.activeUploads.size, 0);
});

test('space file rows preserve a separate live Details target', () => {
    const normalized = normalizeSpaceFile({
        id: 'remote-directory/song.mp3',
        detailsId: 'remote-directory-copy',
        name: 'song.mp3'
    });
    assert.equal(normalized.id, 'remote-directory/song.mp3');
    assert.equal(normalized.detailsId, 'remote-directory-copy');
});

test('file blob URLs carry the resolved media type for browser decoders', () => {
    const calls = [];
    const manager = Object.create(FileManager.prototype);
    manager.grid = {
        modules: {
            get: (id) => id === 'core.storage'
                ? { api: { getBlobUrl: (hash, options) => {
                    calls.push({ hash, options });
                    return `/blob/${hash}`;
                } } }
                : null
        }
    };
    const hash = 'f'.repeat(64);

    assert.equal(manager.getBlobUrl(hash, {
        mimeType: 'application/octet-stream',
        name: 'photo.png',
        preview: true
    }), `/blob/${hash}`);
    assert.deepEqual(calls, [{
        hash,
        options: { mimeType: 'image/png', name: 'photo.png', preview: true }
    }]);
});

test('OS file drop handling ignores every GRID-internal drag type', () => {
    const event = (types) => ({ dataTransfer: { types } });
    assert.equal(isGridInternalDrag(event(['Files'])), false);
    for (const type of [
        'application/x-grid-inventory',
        'application/x-grid-local-file',
        'application/x-grid-world-save',
        'application/x-grid-module',
        'application/x-grid-ai-dev-workspace-file',
        'application/x-grid-component',
        'application/x-grid-component-template',
        'application/x-grid-object-hierarchy',
        'application/x-grid-layer-order',
        'application/x-grid-chat-tab'
    ]) {
        assert.equal(isGridInternalDrag(event(['text/plain', type])), true, type);
    }
});

test('the OS file overlay lifts over a panel whose fields take files', (t) => {
    const handlers = {};
    const panel = { closest: (selector) => selector === '[data-grid-file-drop]' ? panel : null };
    const world = { closest: () => null };
    const classes = new Set();
    const overlay = {
        closest: () => null,
        contains: (node) => node === overlay,
        classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) }
    };
    let beneath = world;
    const previous = globalThis.document;
    globalThis.document = {
        addEventListener: (type, handler) => { handlers[type] = handler; },
        elementsFromPoint: () => [overlay, beneath]
    };
    t.after(() => { globalThis.document = previous; });
    const manager = Object.assign(Object.create(FileManager.prototype), { dropZone: overlay });
    manager._setupDragDrop();
    const over = (target) => {
        let prevented = false;
        handlers.dragover({ target, clientX: 5, clientY: 5, dataTransfer: { types: ['Files'] },
            preventDefault() { prevented = true; } });
        assert.ok(prevented, 'the browser keeps offering the drop');
        return classes.has('visible');
    };
    assert.equal(over(world), true);
    beneath = panel;
    assert.equal(over(overlay), false, 'the overlay gets out of the way of a panel under it');
    assert.equal(over(panel), false, 'and stays away while the file is over the panel');
    beneath = world;
    assert.equal(over(world), true, 'back over the world it returns');
});

test('generated portable files can be stored without spawning a world entity', async (t) => {
    const storage = makeStorage();
    const hash = 'a'.repeat(64);
    const storedCalls = [];
    storage.api.storeBlob = async (file, meta) => {
        storedCalls.push({ file, meta });
        return { hash, size: file.size, storageKind: 'copy' };
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());

    const file = new Blob(['portable save'], {
        type: 'application/vnd.grid.world-save+json'
    });
    Object.defineProperties(file, {
        name: { value: 'Checkpoint.grid-save' },
        lastModified: { value: 123 }
    });

    const manifest = await manager.storeFile(file);

    assert.equal(storedCalls.length, 1);
    assert.equal(storedCalls[0].file, file);
    assert.equal(storedCalls[0].meta.referenceEligible, false);
    assert.deepEqual(manifest, {
        name: file.name,
        size: file.size,
        mimeType: file.type,
        hash,
        owner: 'local-key',
        lastModified: 123,
        storageKind: 'copy',
        shareCapability: null
    });
    assert.equal(manager.blobsByHash.has(hash), false, 'persisted imports must not cache their mutable source');
});

test('OS file drops spawn three metres in front of the camera', async () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(-3, 5, 8);
    camera.lookAt(2, 1, -4);
    camera.updateMatrixWorld(true);
    const manager = Object.create(FileManager.prototype);
    manager.grid = {
        modules: { get: (id) => id === 'core.scene' ? { camera } : null }
    };
    const expected = camera.position.clone().addScaledVector(
        camera.getWorldDirection(new THREE.Vector3()),
        3
    );

    assert.deepEqual(await manager._getDropPosition(0, 0), {
        x: expected.x,
        y: Math.max(expected.y, 0.5),
        z: expected.z
    });
    assert.deepEqual(
        await manager._getDropPosition(9999, -9999),
        await manager._getDropPosition(0, 0)
    );
});

test('OS file drops prefer the viewer-local scene placement pose', async () => {
    const calls = [];
    const manager = Object.create(FileManager.prototype);
    manager.grid = { modules: { get: () => ({
        camera: { position: { x: -40, y: 80, z: 90 } },
        api: { getPlacementPose(options) {
            calls.push(options);
            return { position: { x: 11, y: 1, z: -2 } };
        } }
    }) } };

    assert.deepEqual(await manager._getDropPosition(500, 300), { x: 11, y: 1, z: -2 });
    assert.deepEqual(calls, [{ distance: 3, minY: 0.5 }]);
});

test('Flatland batch drops scale grid offsets with the placement multiplier', async () => {
    const spawned = [];
    let multiplierReads = 0;
    const manager = Object.assign(Object.create(FileManager.prototype), {
        grid: {
            modules: {
                get: (id) => id === 'core.scene' ? {
                    api: {
                        getPlacementPose: () => ({ position: { x: 10, y: 2, z: 3 } }),
                        getPlacementScaleMultiplier: () => {
                            multiplierReads++;
                            return 4;
                        }
                    }
                } : null
            }
        },
        spawnFileEntity: async (file, position) => {
            spawned.push({ name: file.name, position });
            return {};
        },
        _emit() {}
    });
    const makeItem = (name) => ({
        kind: 'file',
        webkitGetAsEntry: () => null,
        getAsFile: () => ({ name })
    });

    await manager._handleDrop({
        clientX: 500,
        clientY: 300,
        timeStamp: 42,
        dataTransfer: { items: [makeItem('one.png'), makeItem('two.png')] }
    });

    assert.equal(multiplierReads, 1, 'one spacing multiplier is retained for the batch');
    assert.deepEqual(spawned, [
        { name: 'one.png', position: { x: 10, y: 2, z: 3 } },
        { name: 'two.png', position: { x: 14.8, y: 2, z: 3 } }
    ]);
});

test('core.files spawn API normalizes invalid options before forwarding', async () => {
    const calls = [];
    const file = { name: 'clipboard.gif' };
    const position = { x: 1, y: 2, z: 3 };
    const context = {
        manager: {
            async spawnFileEntity(...args) {
                calls.push(args);
                return 'spawned';
            }
        }
    };

    assert.equal(
        await CoreFiles.api.spawnFileEntity.call(context, file, position, null),
        'spawned'
    );
    assert.deepEqual(calls[0], [file, position, {}]);

    const options = { referenceEligible: true };
    await CoreFiles.api.spawnFileEntity.call(context, file, position, options);
    assert.equal(calls[1][2], options, 'valid option objects retain their identity');
});

test('file placement carries caller validity into awaited entity creation and cleans rejected pending state', async (t) => {
    const grid = makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: makeStorage(), userKey: 'local-key'
    });
    const manager = new FileManager(grid);
    t.after(() => manager.destroy());
    const entities = grid.modules.get('core.entities').api;
    const file = new File(['clipboard bytes'], 'clipboard.txt', { type: 'text/plain' });
    let current = false;
    const canCommit = () => current;
    let calls = 0;
    let finish;
    const deferred = new Promise(resolve => { finish = resolve; });
    entities.spawn = async (_type, _data, options) => {
        calls++;
        assert.equal(options.placement, true);
        assert.equal(options.canCommit, canCommit);
        await deferred;
        return options.canCommit() ? { id: 'unexpected-entity' } : null;
    };
    assert.equal(await manager.spawnFileEntity(file, { x: 0, y: 1, z: 0 }, { canCommit }), null);
    assert.equal(calls, 0, 'a retired request never starts entity construction');
    assert.equal(manager.files.size, 0);
    current = true;
    const spawning = manager.spawnFileEntity(file, { x: 0, y: 1, z: 0 }, { canCommit });
    assert.equal(calls, 1);
    assert.equal(manager.files.size, 1, 'pending file metadata belongs to the in-flight spawn');
    current = false;
    finish();
    assert.equal(await spawning, null);
    assert.equal(manager.files.size, 0, 'a rejected spawn releases private file metadata');
    assert.equal(manager.localIngests.size, 0, 'rejected clipboard bytes never enter blob ingestion');
});

test('video autoplay reports one policy block and manual Play clears it', async () => {
    const notifications = [];
    const emitted = [];
    let playCalls = 0;
    const policyError = new Error('play() requires user interaction');
    policyError.name = 'NotAllowedError';
    const media = {
        el: {
            paused: true,
            ended: false,
            async play() {
                playCalls++;
                if (playCalls === 1) throw policyError;
            },
            pause() {}
        }
    };
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'autoplay-policy-video',
        type: 'core:file',
        data: {
            name: 'policy.mp4',
            mimeType: 'video/mp4',
            autoplay: true,
            state: 'local'
        },
        mesh: { userData: {} },
        playOverlay: {
            material: { color: new THREE.Color(0xffffff) }
        },
        _media: media,
        async _ensureMedia() { return true; },
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.ui') {
                        return { api: { showNotification: (message) => notifications.push(message) } };
                    }
                    return null;
                },
                emit(event, payload) { emitted.push({ event, payload }); }
            }
        }
    });

    assert.equal(entity.applyAutoplay(), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(entity.autoplayState, 'blocked');
    assert.equal(entity.autoplayBlocked, true);
    assert.equal(entity.mesh.userData.autoplayBlocked, true);
    assert.equal(entity.playOverlay.material.color.getHex(), 0xffb347);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0], /Autoplay blocked.*press Play/);
    assert.equal(entity.retryAutoplayAfterTransfer(), false);
    assert.equal(playCalls, 1, 'a policy rejection is not retried automatically');

    await entity.togglePlayback();
    assert.equal(entity.autoplayState, 'idle');
    assert.equal(entity.autoplayBlocked, false);
    assert.equal(entity.mesh.userData.autoplayBlocked, false);
    assert.equal(entity.playOverlay.material.color.getHex(), 0xffffff);
    assert.equal(playCalls, 2);
    assert.equal(notifications.length, 1, 'manual playback does not repeat the autoplay notice');
    assert.ok(emitted.some(({ event, payload }) =>
        event === 'file:autoplay-state-changed' && payload.state === 'blocked'));
});

test('remote video autoplay retries once after transfer completion', async () => {
    let local = false;
    let ensureCalls = 0;
    let playCalls = 0;
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'remote-autoplay-video',
        type: 'core:file',
        data: {
            name: 'remote.mp4',
            mimeType: 'video/mp4',
            hash: 'a'.repeat(64),
            autoplay: true,
            state: 'remote'
        },
        mesh: { userData: {} },
        async _ensureMedia() {
            ensureCalls++;
            if (!local) return false;
            this._media = {
                el: {
                    paused: true,
                    ended: false,
                    async play() { playCalls++; },
                    pause() {}
                }
            };
            return true;
        },
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.files') return { api: { hasBlobFor: async () => local } };
                    return null;
                },
                emit() {}
            }
        }
    });

    entity.applyAutoplay();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(entity.autoplayState, 'waiting');
    assert.equal(ensureCalls, 1);
    assert.equal(playCalls, 0);

    local = true;
    assert.equal(entity.retryAutoplayAfterTransfer(), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(entity.autoplayState, 'idle');
    assert.equal(ensureCalls, 2);
    assert.equal(playCalls, 1);
    assert.equal(entity.retryAutoplayAfterTransfer(), false);
    assert.equal(ensureCalls, 2, 'only one transfer-completion retry is allowed');
});

test('remote video autoplay uses automatic-download admission and fails when rejected', async () => {
    let admissionCalls = 0;
    let manualTransferCalls = 0;
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'policy-autoplay-video',
        type: 'core:file',
        mediaKind: 'video',
        data: {
            name: 'policy-remote.mp4',
            mimeType: 'video/mp4',
            hash: 'c'.repeat(64),
            autoplay: true,
            state: 'remote'
        },
        mesh: { userData: {} },
        requestTransfer() {
            manualTransferCalls++;
            return null;
        },
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.files') {
                        return { api: {
                            hasBlobFor: async () => false,
                            ensureBlob: async () => null,
                            maybeAutoDownload: async () => {
                                admissionCalls++;
                                return false;
                            }
                        } };
                    }
                    return null;
                },
                emit() {}
            }
        }
    });

    entity.applyAutoplay();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(admissionCalls, 1);
    assert.equal(manualTransferCalls, 0, 'autoplay never uses user-initiated transfer semantics');
    assert.equal(entity.autoplayState, 'failed');
    assert.match(entity.autoplayStatusMessage, /not admitted/i);
    assert.equal(entity.retryAutoplayAfterTransfer(), false);
});

test('manual Play supersedes an in-flight automatic media setup', async () => {
    let resolveAdmission;
    let admissionStarted;
    const started = new Promise((resolve) => { admissionStarted = resolve; });
    const admission = new Promise((resolve) => { resolveAdmission = resolve; });
    let manualTransferCalls = 0;
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'manual-supersedes-autoplay',
        type: 'core:file',
        mediaKind: 'video',
        data: {
            name: 'manual.mp4',
            mimeType: 'video/mp4',
            hash: 'f'.repeat(64),
            autoplay: true,
            state: 'remote'
        },
        mesh: { userData: {} },
        requestTransfer() {
            manualTransferCalls++;
            return { ok: true };
        },
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.files') {
                        return { api: {
                            hasBlobFor: async () => false,
                            ensureBlob: async () => null,
                            maybeAutoDownload: async () => {
                                admissionStarted();
                                return await admission;
                            }
                        } };
                    }
                    if (id === 'core.ui') return { api: { showNotification() {} } };
                    return null;
                },
                emit() {}
            }
        }
    });

    entity.applyAutoplay();
    await started;
    await entity.togglePlayback();

    assert.equal(manualTransferCalls, 1, 'the first deliberate click starts a manual transfer');
    assert.equal(entity.autoplayState, 'idle');
    resolveAdmission(false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(entity.autoplayState, 'idle', 'the retired automatic setup cannot overwrite manual state');
    assert.equal(entity._mediaPending, null);
});

test('destroying a file invalidates an in-flight media blob lookup', async () => {
    let resolveBlob;
    let lookupStarted;
    const started = new Promise((resolve) => { lookupStarted = resolve; });
    const blobLookup = new Promise((resolve) => { resolveBlob = resolve; });
    let createElementCalls = 0;
    let objectUrlCalls = 0;
    const originalDocument = globalThis.document;
    const originalCreateObjectURL = URL.createObjectURL;
    globalThis.document = {
        createElement() {
            createElementCalls++;
            return {};
        }
    };
    URL.createObjectURL = () => {
        objectUrlCalls++;
        return 'blob:late-media';
    };

    const files = { api: {
        hasBlobFor: async () => false,
        ensureBlob: async () => {
            lookupStarted();
            return await blobLookup;
        },
        removeFile() {}
    } };
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'destroyed-media-video',
        type: 'core:file',
        mediaKind: 'video',
        data: {
            name: 'destroyed.mp4',
            mimeType: 'video/mp4',
            hash: 'd'.repeat(64),
            state: 'local'
        },
        mesh: new THREE.Group(),
        grid: { modules: { get: (id) => id === 'core.files' ? files : null } }
    });

    try {
        const pending = entity._ensureMedia();
        await started;
        entity.onDestroy();
        resolveBlob(new Blob(['late'], { type: 'video/mp4' }));

        assert.equal(await pending, false);
        assert.equal(entity._media, undefined);
        assert.equal(createElementCalls, 0);
        assert.equal(objectUrlCalls, 0, 'late bytes never become a renderer-owned URL');
    } finally {
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
        URL.createObjectURL = originalCreateObjectURL;
    }
});

test('failed media setup revokes its partially-created object URL', async () => {
    const originalDocument = globalThis.document;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const originalWarn = console.warn;
    const revoked = [];
    globalThis.document = {
        createElement() {
            throw new Error('DOM setup failed');
        }
    };
    URL.createObjectURL = () => 'blob:partial-media';
    URL.revokeObjectURL = (url) => revoked.push(url);
    console.warn = () => {};

    const files = { api: {
        hasBlobFor: async () => false,
        ensureBlob: async () => new Blob(['video'], { type: 'video/mp4' }),
        removeFile() {}
    } };
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'partial-media-video',
        type: 'core:file',
        mediaKind: 'video',
        data: {
            name: 'partial.mp4',
            mimeType: 'video/mp4',
            hash: 'e'.repeat(64),
            state: 'local'
        },
        mesh: new THREE.Group(),
        grid: { modules: { get: (id) => id === 'core.files' ? files : null } }
    });

    try {
        assert.equal(await entity._ensureMedia(), false);
        assert.deepEqual(revoked, ['blob:partial-media']);
        assert.equal(entity._media, undefined);
    } finally {
        entity.onDestroy();
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
        URL.createObjectURL = originalCreateObjectURL;
        URL.revokeObjectURL = originalRevokeObjectURL;
        console.warn = originalWarn;
    }
});

test('file visual hot reload adopts video autoplay behavior without starting it', () => {
    const staleApply = () => 'stale';
    const entity = {
        id: 'stale-video',
        type: 'core:file',
        data: { name: 'stale.mp4', mimeType: 'video/mp4' },
        applyAutoplay: staleApply
    };

    assert.equal(refreshFileVisualBehavior(entity), true);
    assert.equal(entity.data.autoplay, false);
    assert.notEqual(entity.applyAutoplay, staleApply);
    assert.equal(entity.applyAutoplay, FileEntity.prototype.applyAutoplay);
    assert.equal(entity.autoplayState, undefined, 'refresh alone does not create a new autoplay attempt');
});

test('model preview hot reload recovers the retained inner placeholder mesh', () => {
    const outer = new THREE.Mesh(
        new THREE.IcosahedronGeometry(0.2),
        new THREE.MeshBasicMaterial({ color: 0x9966ff })
    );
    const legacyInner = new THREE.Mesh(
        new THREE.IcosahedronGeometry(0.18),
        new THREE.MeshBasicMaterial({ color: 0x6633cc })
    );
    const placeholderGroup = new THREE.Group();
    placeholderGroup.add(outer, legacyInner);
    const entity = {
        type: 'core:file',
        data: { name: 'legacy.spz', mimeType: 'model/vnd.spz' },
        mesh: new THREE.Group(),
        modelPreview: outer,
        placeholderGroup
    };

    assert.equal(refreshModelPreviewBehavior(entity), true);
    assert.equal(entity.modelPreviewInner, legacyInner);
    entity._setModelPreviewStatus('too large for this device');
    assert.equal(outer.material.color.getHex(), 0xffa726);
    assert.equal(legacyInner.material.color.getHex(), 0x7a3212);
});

test('transfer-complete autoplay retry resolves the live entity registry after reload', async () => {
    const originalDocument = globalThis.document;
    globalThis.document = {
        addEventListener() {},
        removeEventListener() {}
    };

    const storage = makeStorage();
    const modules = new Map();
    const listeners = new Map();
    let staleEntity = null;
    const grid = {
        moduleId: 'core.files',
        hooks: null,
        modules: {
            get: (id) => modules.get(id) || null,
            on(event, handler) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(handler);
            },
            emit() {}
        }
    };
    modules.set('core.storage', { api: storage.api });
    modules.set('core.network', { api: new NetworkHub().add('local-peer', 'local-key') });
    modules.set('core.entities', {
        api: {
            get: (id) => id === staleEntity?.id ? staleEntity : null,
            getAll: () => []
        }
    });

    const module = Object.create(CoreFiles);
    module.api = { ...CoreFiles.api };
    try {
        await module.onLoad(grid, {});

        const makeWaitingVideo = () => Object.assign(Object.create(FileEntity.prototype), {
            id: 'reload-autoplay-video',
            type: 'core:file',
            data: {
                name: 'reload.mp4',
                mimeType: 'video/mp4',
                hash: 'b'.repeat(64),
                autoplay: true,
                state: 'remote'
            },
            mesh: { userData: {} },
            autoplayState: 'waiting',
            _autoplayAttemptId: 1,
            _autoplayRetryAvailable: true,
            grid
        });
        staleEntity = makeWaitingVideo();
        const liveEntity = makeWaitingVideo();

        // Simulate core.entities unloading and installing a replacement API
        // after core.files registered its manager-owned transfer listener.
        modules.set('core.entities', {
            api: {
                get: (id) => id === liveEntity.id ? liveEntity : null,
                getAll: () => [liveEntity]
            }
        });
        module.manager._emit('transfer-complete', { fileId: liveEntity.id });
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(staleEntity.autoplayState, 'waiting');
        assert.equal(liveEntity.autoplayState, 'failed');

        const terminalEntity = makeWaitingVideo();
        modules.set('core.entities', {
            api: {
                get: (id) => id === terminalEntity.id ? terminalEntity : null,
                getAll: () => [terminalEntity]
            }
        });
        module.manager._emit('transfer-unavailable', {
            fileId: terminalEntity.id,
            state: 'unavailable',
            reason: 'provider-unreachable'
        });
        assert.equal(terminalEntity.autoplayState, 'failed');
        assert.match(terminalEntity.autoplayStatusMessage, /provider-unreachable/);
        assert.equal(terminalEntity._autoplayRetryAvailable, false);
    } finally {
        module.onUnload(grid, {});
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
    }
});

test('core.files buffers cold-layer custody events while its manager initializes', async () => {
    const originalDocument = globalThis.document;
    globalThis.document = {
        addEventListener() {},
        removeEventListener() {}
    };
    const ownerKey = 'reload-custody-owner';
    const uploaderKey = 'reload-custody-uploader';
    const fileId = 'reload-custody-file';
    const hash = '9'.repeat(64);
    const manifest = {
        id: fileId,
        type: 'core:file',
        data: { name: 'during-reload.bin', size: 9, hash, owner: uploaderKey }
    };
    const storage = makeStorage();
    let releaseCatalog;
    storage.api.getBlobStats = () => new Promise((resolve) => {
        releaseCatalog = () => resolve({ partials: [] });
    });
    const listeners = new Map();
    const modules = new Map();
    const grid = {
        moduleId: 'core.files',
        hooks: null,
        modules: {
            get: (id) => modules.get(id) || null,
            on(event, handler) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(handler);
            },
            emit() {}
        }
    };
    modules.set('core.storage', { api: storage.api });
    modules.set('core.network', {
        api: new NetworkHub().add('reload-custody-owner-peer', ownerKey)
    });
    modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: ownerKey }) } });
    modules.set('core.entities', {
        api: {
            registerType() {},
            get: () => null,
            getAll: () => []
        }
    });
    modules.set('core.spaces', {
        manager: {
            layerInfo: new Map([[3, { id: 3, owner: ownerKey }]]),
            layerEntities: new Map([[0, new Set()]]),
            persistedState: {
                layers: {
                    3: {
                        layerInfo: { id: 3, owner: ownerKey },
                        entities: [manifest]
                    }
                }
            }
        },
        api: {
            getContext: () => ({ type: 'personal', owner: ownerKey, targetLayer: 0 }),
            getActiveLayer: () => 0,
            getVisibleLayerIds: () => [0],
            getEntityLayerId: () => null
        }
    });

    const module = Object.create(CoreFiles);
    module.api = { ...CoreFiles.api };
    try {
        const loading = module.onLoad(grid, {});
        while (!releaseCatalog) await new Promise((resolve) => setImmediate(resolve));
        for (const handler of listeners.get('space:visitor-spawn-accepted') || []) {
            handler({ entity: manifest, layerId: 3 });
        }
        assert.equal(module.manager.files.has(fileId), false,
            'the event waits until transfer handlers are installed');

        releaseCatalog();
        await loading;
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(module.manager.files.get(fileId)?.requiredCustody, true);
        assert.deepEqual(module.manager.files.get(fileId)?.sourceSpace, {
            type: 'personal', ownerPublicKey: ownerKey, layerId: 3
        });
    } finally {
        module.onUnload(grid, {});
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
    }
});

function rangesFor(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const ranges = [];
    for (const value of sorted) {
        const last = ranges.at(-1);
        if (last && value === last[1] + 1) last[1] = value;
        else ranges.push([value, value]);
    }
    return ranges;
}

function makeStorage() {
    const blobs = new Map();
    const partials = new Map();
    const preferences = new Map();
    const cleanupCalls = [];
    let maxChunkBytes = 0;

    return {
        blobs,
        partials,
        cleanupCalls,
        get maxChunkBytes() { return maxChunkBytes; },
        api: {
            get(key, fallback = null) {
                return preferences.has(key) ? structuredClone(preferences.get(key)) : fallback;
            },
            set(key, value) {
                preferences.set(key, structuredClone(value));
                return true;
            },
            async hasBlob(hash) {
                return blobs.has(hash);
            },
            async getPartial(hash) {
                const partial = partials.get(hash);
                if (!partial) return null;
                const completed = new Set(partial.chunks.keys());
                const receivedBytes = [...partial.chunks.values()]
                    .reduce((sum, chunk) => sum + chunk.byteLength, 0);
                return {
                    hash,
                    total: partial.total,
                    size: partial.size,
                    chunkSize: partial.chunkSize,
                    session: partial.session,
                    receivedBytes,
                    completedRanges: rangesFor(completed)
                };
            },
            async savePartialChunk(hash, seq, bytes, meta) {
                assert.match(meta.session, /^[A-Za-z0-9._~-]{16,128}$/);
                let partial = partials.get(hash);
                if (!partial) {
                    partial = {
                        total: meta.total,
                        size: meta.size,
                        chunkSize: meta.chunkSize,
                        session: meta.session,
                        chunks: new Map()
                    };
                    partials.set(hash, partial);
                }
                assert.equal(partial.total, meta.total);
                assert.equal(partial.size, meta.size);
                assert.equal(partial.chunkSize, meta.chunkSize);
                assert.equal(partial.session, meta.session);
                const copy = new Uint8Array(bytes);
                maxChunkBytes = Math.max(maxChunkBytes, copy.byteLength);
                partial.chunks.set(seq, copy);
                return { success: true };
            },
            async finalizePartial(hash, meta) {
                const partial = partials.get(hash);
                if (!partial || partial.chunks.size !== partial.total) {
                    return { success: false, error: 'incomplete' };
                }
                assert.equal(meta.session, partial.session);
                const complete = new Uint8Array(partial.size);
                for (let seq = 0; seq < partial.total; seq++) {
                    complete.set(partial.chunks.get(seq), seq * partial.chunkSize);
                }
                const actual = createHash('sha256').update(complete).digest('hex');
                if (actual !== hash) return { success: false, error: 'hash mismatch' };
                blobs.set(hash, complete);
                partials.delete(hash);
                return { success: true, hash, size: complete.byteLength };
            },
            async deletePartial(hash, session) {
                const partial = partials.get(hash);
                if (partial) assert.equal(session, partial.session);
                partials.delete(hash);
                return true;
            },
            async getBlobStats() {
                const completedBytes = [...blobs.values()]
                    .reduce((sum, bytes) => sum + bytes.byteLength, 0);
                const partialBytes = [...partials.values()]
                    .flatMap((partial) => [...partial.chunks.values()])
                    .reduce((sum, bytes) => sum + bytes.byteLength, 0);
                return {
                    totalBytes: completedBytes,
                    remoteBytes: completedBytes,
                    partialBytes,
                    remoteCacheBytes: completedBytes + partialBytes,
                    entries: []
                };
            },
            async cleanupBlobs(options) {
                cleanupCalls.push(structuredClone(options));
                return { deleted: 0, freedBytes: 0 };
            }
        }
    };
}

test('local availability revalidates a retained original before using a peer provider', async (t) => {
    const hash = '9'.repeat(64);
    const storage = makeStorage();
    const calls = [];
    storage.api.revalidateBlobReference = async (requestedHash) => {
        calls.push(requestedHash);
        return {
            hash: requestedHash,
            storageKind: 'reference',
            referenced: true,
            available: true,
            repaired: true
        };
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());

    assert.equal(await manager.hasBlobFor(hash), true);
    assert.deepEqual(calls, [hash]);
});

test('a missing file owned by the current profile does not wait for itself as a provider', async (t) => {
    const hash = 'a'.repeat(64);
    const fileId = 'locally-owned-missing-file';
    const notifications = [];
    const entity = {
        id: fileId,
        type: 'core:file',
        data: {
            id: fileId,
            name: 'missing.bin',
            size: 7,
            hash,
            owner: 'local-key',
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; }
    };
    const network = {
        on() {},
        off() {},
        getPeerByPublicKey() { return null; },
        async sendSignedToPeer() { return false; }
    };
    const manager = new FileManager(makeGrid({
        network,
        storage: makeStorage(),
        entity,
        userKey: 'local-key',
        notifications
    }));
    t.after(() => manager.destroy());

    const unavailable = waitFor(manager, 'transfer-unavailable');
    const result = await manager.requestTransfer(fileId, 'local-key');
    assert.deepEqual(result, { ok: false, reason: 'owned-file-unavailable' });
    assert.equal((await unavailable).reason, 'owned-file-unavailable');
    assert.equal(manager._providerWaits.has(hash), false);
    assert.equal(entity.data.state, 'unavailable');
    assert.match(notifications.at(-1)?.message, /your file.*local bytes.*Find Missing Files/i);
});

function makeBackgroundLayerFile(fileId, { hash, owner = 'visitor-key', size = 7 }) {
    return {
        id: fileId,
        type: 'core:file',
        data: { id: fileId, name: `${fileId}.bin`, size, hash, owner, state: 'remote' },
        updateVisualState(state) { this.data.state = state; }
    };
}

function makeSingleProviderNetwork(publicKey, requests) {
    const peer = { id: `${publicKey}-peer`, publicKey };
    return {
        on() {},
        off() {},
        getPeerByPublicKey: (key) => (key === publicKey ? { ...peer } : null),
        getPeerById: (id) => (id === peer.id ? { ...peer } : null),
        sendMessage: () => true,
        async sendSignedToPeer(peerId, type, payload) {
            requests.push({ peerId, type, payload });
            return true;
        }
    };
}

test('a file dropped in a loaded inactive layer is fetched bound to that layer', async (t) => {
    const hash = 'b'.repeat(64);
    const fileId = 'dropped-while-away';
    const requests = [];
    const manager = new FileManager(makeGrid({
        network: makeSingleProviderNetwork('visitor-key', requests),
        storage: makeStorage(),
        entity: makeBackgroundLayerFile(fileId, { hash }),
        userKey: 'local-key',
        // We are standing in an empty layer 0 while layer 3 stays loaded.
        activeEntityIds: [],
        backgroundLayers: { 3: [fileId] }
    }));
    t.after(() => manager.destroy());

    const result = await manager.requestTransfer(fileId, 'visitor-key');

    assert.equal(result.ok, true);
    const request = requests.find((entry) => entry.type === 'file-fetch-request');
    // The provider only holds a capability for the layer the file was dropped
    // in, so a request naming the layer we happen to be standing in is refused.
    assert.deepEqual(request?.payload?.space, {
        type: 'personal', ownerPublicKey: 'local-key', layerId: 3
    });
    const transfer = manager.transfersByHash.get(hash);
    assert.equal(transfer.spaceKey, 'personal:local-key:3');
    // Bytes landing in a layer we own are our copy, not evictable remote cache.
    assert.equal(transfer.storageOrigin, 'owned');
});

test('a file in a loaded inactive network layer is fetched bound to its owner', async (t) => {
    const hash = 'c'.repeat(64);
    const fileId = 'dropped-in-visited-layer';
    const requests = [];
    const manager = new FileManager(makeGrid({
        network: makeSingleProviderNetwork('visitor-key', requests),
        storage: makeStorage(),
        entity: makeBackgroundLayerFile(fileId, { hash }),
        userKey: 'local-key',
        activeEntityIds: [],
        backgroundLayers: { 4: [fileId] },
        layerOwners: { 4: 'host-key' }
    }));
    t.after(() => manager.destroy());

    assert.equal((await manager.requestTransfer(fileId, 'visitor-key')).ok, true);

    const request = requests.find((entry) => entry.type === 'file-fetch-request');
    assert.deepEqual(request?.payload?.space, {
        type: 'personal', ownerPublicKey: 'host-key', layerId: 4
    });
    const transfer = manager.transfersByHash.get(hash);
    assert.equal(transfer.spaceKey, 'visiting:host-key:4');
    assert.equal(transfer.storageOrigin, 'remote');
    // The layer's host is worth asking for its content even though we are not
    // standing in that layer.
    assert.deepEqual(transfer.candidateProviders, ['visitor-key', 'host-key']);
});

// Distinct valid content hashes, one per queued fixture file.
function hashForFile(fileId) {
    let digest = 0;
    for (const character of fileId) digest = (digest * 31 + character.charCodeAt(0)) >>> 0;
    return digest.toString(16).padStart(64, '0');
}

test('a visitor retrieves twelve small component assets without provider rejections', { timeout: 5000 }, async t => {
    await checkComponentBurst(t, 'host', 12);
});

test('the thirteenth component waits for the fallback host when the uploader is offline', { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
    await checkComponentBurst(t, 'offline-uploader', 13);
});

async function checkComponentBurst(t, uploader, count) {
    const hub = new NetworkHub();
    const space = { type: 'personal', ownerPublicKey: 'host', layerId: 0 };
    const store = makeStorage();
    const refs = Array.from({ length: count }, (_, i) => {
        const bytes = new Uint8Array(4096).fill(i);
        const hash = createHash('sha256').update(bytes).digest('hex');
        store.blobs.set(hash, bytes);
        return { id: 'component:' + i, hash, owner: 'host', size: bytes.length,
            shareCapability: { version: 1, signer: 'host', signature: 'test',
                data: { type: 'grid-file-share-v1', hash, owner: 'host', space } } };
    });
    const host = new FileManager(makeGrid({
        userKey: 'host', network: hub.add('host-peer', 'host'), storage: store,
        componentReferences: refs, cryptoApi: { verify: async () => true }
    }));
    for (const [hash, bytes] of store.blobs) host.blobsByHash.set(hash, new Blob([bytes]));
    const received = makeStorage();
    const visitor = new FileManager(makeGrid({
        userKey: 'visitor', network: hub.add('visitor-peer', 'visitor'), storage: received,
        context: { type: 'visiting', owner: 'host', targetLayer: 0 }
    }));
    t.after(() => { visitor.destroy(); host.destroy(); });
    host._setupTransferHandlers();
    visitor._setupTransferHandlers();
    const complete = Promise.withResolvers();
    const hashes = new Set();
    visitor.on('transfer-complete', ({ hash }) => {
        hashes.add(hash);
        if (hashes.size === refs.length) complete.resolve();
    });
    visitor.on('transfer-failed', ({ error }) => complete.reject(new Error(error)));
    const finished = Promise.all([complete.promise, ...refs.map(ref => {
        // The host independently shares the same bytes under its own signed reference.
        visitor.registerAssetReference(ref.id, uploader === ref.owner ? ref : {
            ...ref, owner: uploader, shareCapability: null
        });
        return visitor.requestTransfer(ref.id, uploader, { automatic: true });
    })]);
    if (count > 12) {
        await Promise.race([hub.flush(), finished]);
        assert.equal(hashes.size, 12);
        assert.equal(hub.messages.filter(m => m.type === 'file-fetch-request').length, 12);
        assert.equal(visitor.autoDownloadQueue.size, 1);
        t.mock.timers.tick(9999);
        assert.equal(visitor.autoDownloadQueue.size, 1);
        t.mock.timers.tick(101);
    }
    await finished;
    await hub.flush();
    assert.equal(hub.messages.filter(m => m.type === 'file-fetch-request').length, refs.length);
    for (const { hash } of refs) assert.deepEqual(received.blobs.get(hash), store.blobs.get(hash));
}

test('component bursts share the two transfer slots and queued references are cancellable', async t => {
    const requests = [];
    const manager = new FileManager(makeGrid({
        network: makeSingleProviderNetwork('host', requests), storage: makeStorage(), userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    const request = (id, key = id) => {
        manager.registerAssetReference(id, { hash: hashForFile(key), size: 4096, owner: 'host' });
        return manager.requestTransfer(id, 'host', { automatic: true });
    };
    const first = request('first');
    const second = request('second');
    const third = request('third');
    const copy = request('copy', 'third');
    const retired = request('retired');
    await Promise.all([first, second]);
    const fetches = () => requests.filter(r => r.type === 'file-fetch-request');
    assert.equal(fetches().length, 2);
    assert.equal(manager._activeTransferCount(), 2);
    assert.equal(manager.autoDownloadQueue.size, 3);
    manager.unregisterAssetReference('retired');
    assert.equal((await retired).ok, false);
    await manager.cancelTransfer('first');
    assert.equal((await third).ok, true);
    assert.equal((await copy).shared, true);
    assert.equal(fetches().length, 3);
    assert.equal(manager.autoDownloadQueue.size, 0);
    assert.equal(manager._activeTransferCount(), 2);
});

test('a saturated provider window defers only that peer and wakes without another transfer', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
    const { manager, queue, started } = makeAutoDownloadHarness(t, { active: ['a', 'b'] });
    manager._fetchWindows.set('visitor-key', Array(12).fill(Date.now()));
    queue('a');
    queue('b');
    manager.autoDownloadQueue.get('b').provider = 'another-peer';
    await manager._drainAutoDownloadQueue();
    assert.deepEqual(started, ['b']);
    t.mock.timers.tick(10100);
    assert.deepEqual(started, ['b', 'a']);
});

function makeAutoDownloadHarness(t, { active = [], background = [] }) {
    const entities = [...active, ...background].map((id) =>
        makeBackgroundLayerFile(id, { hash: hashForFile(id) }));
    const manager = new FileManager(makeGrid({
        network: { on() {}, off() {}, getPeerByPublicKey: () => null },
        storage: makeStorage(),
        entities,
        userKey: 'local-key',
        activeEntityIds: active,
        backgroundLayers: { 3: background }
    }));
    t.after(() => manager.destroy());

    const started = [];
    manager.requestTransfer = async (fileId) => {
        started.push(fileId);
        return { ok: true };
    };
    const queue = (fileId) => manager.autoDownloadQueue.set(fileId, {
        fileId, fileIds: [fileId], hash: hashForFile(fileId), provider: 'visitor-key'
    });
    // Stand in for a download holding one of the shared concurrency slots.
    let startedAt = 0;
    const occupy = (fileId) => {
        const transfer = {
            requestId: `request-${fileId}`,
            fileId,
            fileIds: [fileId],
            hash: hashForFile(fileId),
            state: 'downloading',
            automatic: true,
            startedAt: ++startedAt,
            updatedAt: startedAt,
            receivedSet: new Set(),
            completedRanges: [],
            inFlightSeqs: new Map(),
            providerSessions: new Map(),
            controller: new AbortController()
        };
        manager.transfersByHash.set(transfer.hash, transfer);
        manager.transfers.set(transfer.requestId, transfer);
        return transfer;
    };
    const finish = (fileId) => manager.transfersByHash.delete(hashForFile(fileId));
    // Walk to another layer: only what counts as rendered changes.
    const spaces = manager.grid.modules.get('core.spaces').api;
    const enterLayer = (layerId) => {
        spaces.getActiveLayer = () => layerId;
        spaces.getVisibleLayerIds = () => [layerId];
    };
    return { manager, started, queue, occupy, finish, enterLayer };
}

test('the layer being rendered drains before layers kept loaded behind it', async (t) => {
    const { manager, started, queue } = makeAutoDownloadHarness(t, {
        active: ['a1'], background: ['b1', 'b2']
    });

    queue('b1');
    queue('a1');
    queue('b2');
    await manager._drainAutoDownloadQueue();

    assert.deepEqual(started, ['a1', 'b1', 'b2']);
});

test('background-layer downloads leave a slot free for the active layer', async (t) => {
    const { manager, started, queue, occupy, finish } = makeAutoDownloadHarness(t, {
        active: ['a1'], background: ['b1', 'b2']
    });
    manager.requestTransfer = async (fileId) => {
        started.push(fileId);
        occupy(fileId);
        return { ok: true };
    };

    queue('b1');
    queue('b2');
    await manager._drainAutoDownloadQueue();
    // One background transfer runs; the second waits rather than filling the
    // last slot, and stays queued instead of being dropped.
    assert.deepEqual(started, ['b1']);
    assert.deepEqual([...manager.autoDownloadQueue.keys()], ['b2']);

    queue('a1');
    await manager._drainAutoDownloadQueue();
    assert.deepEqual(started, ['b1', 'a1']);

    finish('b1');
    finish('a1');
    await manager._drainAutoDownloadQueue();
    assert.deepEqual(started, ['b1', 'a1', 'b2']);
});

test('entering a layer reclaims a slot from downloads it left behind', async (t) => {
    const { manager, started, queue, occupy, enterLayer } = makeAutoDownloadHarness(t, {
        active: ['a1'], background: ['b1', 'b2']
    });
    manager.requestTransfer = async (fileId) => {
        started.push(fileId);
        occupy(fileId);
        return { ok: true };
    };
    const paused = [];
    manager.on('transfer-paused', ({ fileId }) => paused.push(fileId));

    // Both downloads start while their own layer is the one on screen, so
    // neither is background and both take a slot.
    enterLayer(3);
    queue('b1');
    queue('b2');
    await manager._drainAutoDownloadQueue();
    assert.deepEqual(started, ['b1', 'b2']);

    // Walking to layer 0 reclassifies both as background while they are still
    // holding every slot. The layer now on screen must not wait for them.
    enterLayer(0);
    queue('a1');
    await manager._drainAutoDownloadQueue();

    assert.deepEqual(started, ['b1', 'b2', 'a1']);
    // The newest yields; the longer-running one keeps the background slot.
    assert.deepEqual(paused, ['b2']);
    assert.deepEqual([...manager.autoDownloadQueue.keys()], ['b2'],
        'the yielded download is re-queued, not abandoned');
    assert.equal(manager.transfersByHash.get(hashForFile('b1')).state, 'downloading');
});

test('a download the user asked for is not demoted by walking away', async (t) => {
    const { manager, started, queue, occupy, enterLayer } = makeAutoDownloadHarness(t, {
        active: ['a1'], background: ['b1', 'b2']
    });
    manager.requestTransfer = async (fileId) => {
        started.push(fileId);
        // A manual download is not part of the automatic budget.
        occupy(fileId).automatic = false;
        return { ok: true };
    };
    enterLayer(3);
    queue('b1');
    queue('b2');
    await manager._drainAutoDownloadQueue();

    enterLayer(0);
    queue('a1');
    await manager._drainAutoDownloadQueue();

    assert.deepEqual(started, ['b1', 'b2']);
    assert.deepEqual([...manager.autoDownloadQueue.keys()], ['a1']);
});

test('parked waits retry the active layer first and reserve its slot too', async (t) => {
    const { manager, started, occupy } = makeAutoDownloadHarness(t, {
        active: ['a1'], background: ['b1', 'b2']
    });
    manager.requestTransfer = async (fileId) => {
        started.push(fileId);
        occupy(fileId);
        return { ok: true };
    };
    manager.grid.modules.get('core.network').api.getPeerByPublicKey = (key) =>
        ({ id: `${key}-peer`, publicKey: key });
    for (const fileId of ['b1', 'a1', 'b2']) {
        manager._recordProviderWait(
            hashForFile(fileId), [fileId], 'visitor-key', ['visitor-key'], true);
    }

    await manager._retryProviderWaits();

    // Active layer first, then a single background wait; the rest stay parked
    // for the sweep each finished transfer re-runs.
    assert.deepEqual(started, ['a1', 'b1']);
    assert.equal(manager.autoDownloadQueue.size, 0);
    assert.equal(manager._providerWaits.size, 3);
});

function makeLocalStorage(initial = {}) {
    const values = new Map(Object.entries(initial));
    return {
        get length() { return values.size; },
        key(index) { return [...values.keys()][index] ?? null; },
        getItem(key) { return values.has(key) ? values.get(key) : null; },
        setItem(key, value) { values.set(key, String(value)); },
        removeItem(key) { values.delete(key); },
        clear() { values.clear(); }
    };
}

class NetworkHub {
    constructor() {
        this.nodesById = new Map();
        this.nodesByKey = new Map();
        this.messages = [];
        this.pending = new Set();
        this.outstandingChunkRequests = 0;
        this.maxOutstandingChunkRequests = 0;
    }

    add(id, publicKey) {
        const listeners = new Map();
        const node = { id, publicKey, listeners, api: null };
        const deliver = (target, data, { signed = false } = {}) => {
            this.messages.push({
                from: id,
                to: target.id,
                type: data.type,
                seq: data.seq,
                signed,
                payload: signed ? data.payload : data
            });
            if (data.type === 'file-fetch-chunk-request') {
                this.outstandingChunkRequests++;
                this.maxOutstandingChunkRequests = Math.max(
                    this.maxOutstandingChunkRequests,
                    this.outstandingChunkRequests);
            } else if (data.type === 'file-fetch-chunk') {
                this.outstandingChunkRequests--;
            }
            const pending = Promise.resolve().then(async () => {
                const payload = signed
                    ? {
                        type: data.type,
                        payload: data.payload,
                        fromPeerId: id,
                        signer: publicKey,
                        verified: true
                    }
                    : { ...data, fromPeerId: id, signer: null, verified: false };
                for (const listener of target.listeners.get(data.type) || []) {
                    await listener(payload);
                }
            });
            this.pending.add(pending);
            void pending.finally(() => this.pending.delete(pending));
        };
        node.api = {
            on(event, listener) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(listener);
            },
            off(event, listener) {
                listeners.get(event)?.delete(listener);
            },
            sendMessage: (peerId, data) => {
                const target = this.nodesById.get(peerId);
                if (!target) return false;
                deliver(target, data);
                return true;
            },
            sendSignedToPeer: async (peerId, type, payload) => {
                const target = this.nodesById.get(peerId);
                if (!target) return false;
                deliver(target, { type, payload }, { signed: true });
                return true;
            },
            sendToPublicKey: (key, data) => {
                const target = this.nodesByKey.get(key);
                if (!target) return false;
                deliver(target, data);
                return true;
            },
            getPeerById: (peerId) => {
                const peer = this.nodesById.get(peerId);
                return peer ? { id: peer.id, publicKey: peer.publicKey } : null;
            },
            getPeerByPublicKey: (key) => {
                const peer = this.nodesByKey.get(key);
                return peer ? { id: peer.id, publicKey: peer.publicKey } : null;
            }
        };
        this.nodesById.set(id, node);
        this.nodesByKey.set(publicKey, node);
        return node.api;
    }

    // Roster events (peer-joined, connected) reach a node directly rather than
    // through the message transport.
    emit(nodeId, event, payload) {
        const node = this.nodesById.get(nodeId);
        const pending = Promise.resolve().then(async () => {
            for (const listener of node?.listeners.get(event) || []) await listener(payload);
        });
        this.pending.add(pending);
        void pending.finally(() => this.pending.delete(pending));
        return pending;
    }

    async flush() {
        do {
            await Promise.all([...this.pending]);
            await new Promise((resolve) => setImmediate(resolve));
        } while (this.pending.size > 0);
    }
}

function makeGrid({ network, storage, entity = null, entities: entityList = null,
    userKey, blockedUsers = [], activeEntityIds = null, context = null,
    persistedLayers = {}, canUserVisitLayer = () => true, plazaEntities = [],
    plazaComponents = null, componentReferences = [], layerComponents = {},
    cryptoApi = null, notifications = [], installedEntries = [],
    liveModuleManifests = [], colocated = null, backgroundLayers = {},
    layerOwners = {} }) {
    const initialEntities = entityList || (entity ? [entity] : []);
    const entities = new Map(initialEntities.map((item) => [item.id, item]));
    const activeIds = activeEntityIds || [...entities.keys()];
    const activeContext = context || {
        type: 'personal', owner: userKey, targetLayer: 0
    };
    const activeLayer = activeContext.targetLayer ?? 0;
    // Layers kept loaded while the user stands elsewhere: their objects live in
    // core.entities exactly like the active layer's, but are not in the active
    // id set and are not what the camera is rendering.
    const layerEntities = new Map([[activeLayer, new Set(activeIds)]]);
    for (const [layerId, ids] of Object.entries(backgroundLayers)) {
        layerEntities.set(Number(layerId), new Set(ids));
    }
    const spacesModule = {
        manager: {
            layerEntities,
            layerComponents: new Map(Object.entries(layerComponents)
                .map(([layerId, components]) => [Number(layerId), components])),
            persistedState: { layers: persistedLayers },
            plazaState: { entities: plazaEntities, components: plazaComponents }
        },
        api: {
            getActiveEntityIds: () => new Set(activeIds),
            getLoadedEntityIds: () => new Set(
                [...layerEntities.values()].flatMap((ids) => [...ids])),
            getActiveLayer: () => activeLayer,
            getVisibleLayerIds: () => [activeLayer],
            getEntityLayerId: (entityId) => {
                for (const [layerId, ids] of layerEntities) {
                    if (ids.has(entityId)) return layerId;
                }
                return null;
            },
            getLayerContext: (layerId) => {
                const id = Number(layerId);
                if (id === activeLayer) return { ...activeContext };
                const owner = layerOwners[id];
                return owner && owner !== userKey
                    ? { type: 'visiting', owner, targetLayer: id }
                    : { type: 'personal', owner: owner || null, targetLayer: id };
            },
            getContext: () => ({ ...activeContext }),
            registerPendingEntity: () => true,
            commitPendingEntity: () => true,
            discardPendingEntity: () => true
        }
    };
    const modules = new Map([
        ['core.network', { api: network }],
        ['core.storage', { api: storage.api }],
        ['core.crypto', { api: cryptoApi || {} }],
        ['core.entities', {
            api: {
                get: (id) => entities.get(id) || null,
                getAll: () => [...entities.values()],
                async spawn(type, data) {
                    const entity = {
                        id: data.id || crypto.randomUUID(),
                        type,
                        data: { ...data },
                        updateVisualState(state) { this.data.state = state; },
                        setTransferProgress(progress) { this.progress = progress; },
                        setChildren(children) { this.data.children = children; }
                    };
                    entities.set(entity.id, entity);
                    return entity;
                },
                remove(id) {
                    return entities.delete(id);
                }
            }
        }],
        ['core.users', { api: {
            getCurrentUser: () => ({ publicKey: userKey }),
            getBlockedUsers: () => [...blockedUsers]
        } }],
        ['core.spaces', spacesModule],
        ['core.permissions', { api: { canUserVisitLayer } }],
        ...(colocated ? [['core.presence', { api: {
            isColocated: (publicKey) => colocated.includes(publicKey),
            getColocatedPublicKeys: () => [...colocated]
        } }]] : []),
        ['core.components', { api: {
            collectAssetReferences: () => structuredClone(componentReferences)
        } }],
        ['core.ui', { api: {
            showNotification(message, duration) { notifications.push({ message, duration }); }
        } }]
    ]);
    return {
        modules: {
            get: (id) => modules.get(id) || null,
            getInstalled: () => structuredClone(installedEntries),
            list: () => liveModuleManifests.map((manifest) => ({
                id: manifest.id,
                state: 'active',
                manifest: structuredClone(manifest)
            }))
        },
        hooks: null
    };
}

function waitFor(manager, event, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            manager.off(event, listener);
            reject(new Error(`Timed out waiting for ${event}`));
        }, timeoutMs);
        const listener = (payload) => {
            clearTimeout(timer);
            manager.off(event, listener);
            resolve(payload);
        };
        manager.on(event, listener);
    });
}

test('file data policy normalization is bounded and preserves explicit zero caps', () => {
    assert.deepEqual(normalizeFileDataPolicy({
        autoDownload: 'small',
        autoDownloadMaxBytes: 0,
        remoteCacheCapBytes: 0,
        cleanupAfterDays: 0
    }), {
        ...DEFAULT_FILE_DATA_POLICY,
        autoDownload: 'small',
        autoDownloadMaxBytes: 0,
        remoteCacheCapBytes: 0,
        cleanupAfterDays: 0
    });
    assert.deepEqual(
        normalizeFileDataPolicy({ autoDownload: 'surprise', remoteCacheCapBytes: -1 }),
        DEFAULT_FILE_DATA_POLICY);
    assert.deepEqual(normalizeFileDataPolicy({
        autoDownload: 'always',
        autoDownloadMaxBytes: 12.9,
        remoteCacheCapBytes: 34.8,
        cleanupAfterDays: 2.7,
        modelPreviewMaxBytes: Number.MAX_SAFE_INTEGER
    }), {
        ...DEFAULT_FILE_DATA_POLICY,
        autoDownload: 'always',
        autoDownloadMaxBytes: 12,
        remoteCacheCapBytes: 34,
        cleanupAfterDays: 2,
        modelPreviewMaxBytes: 5 * 1024 * MIB
    });
    assert.deepEqual(normalizeFileDataPolicy({
        referenceLargeLocalFiles: true,
        localReferenceThresholdBytes: 12.9
    }), {
        ...DEFAULT_FILE_DATA_POLICY,
        referenceLargeLocalFiles: true,
        localReferenceThresholdBytes: 12
    });
});

test('preview budgets clamp bytes, vertices, and texture dimensions', () => {
    const raised = normalizeFileDataPolicy({
        modelPreviewMaxBytes: 2048 * MIB,
        modelPreviewMaxVertices: 8_000_000,
        imagePreviewMaxBytes: 1024 * MIB,
        imagePreviewMaxDimension: 8192,
        animatedImagePreviewMaxDimension: 4096
    });
    assert.equal(raised.modelPreviewMaxBytes, 2048 * MIB, '2 GiB model previews are allowed');
    assert.equal(raised.modelPreviewMaxVertices, 8_000_000);
    assert.equal(raised.imagePreviewMaxBytes, 1024 * MIB);
    assert.equal(raised.imagePreviewMaxDimension, 8192);
    assert.equal(raised.animatedImagePreviewMaxDimension, 4096);

    const clamped = normalizeFileDataPolicy({
        modelPreviewMaxBytes: Number.MAX_SAFE_INTEGER,
        modelPreviewMaxVertices: Number.MAX_SAFE_INTEGER,
        imagePreviewMaxBytes: Number.MAX_SAFE_INTEGER,
        imagePreviewMaxDimension: 99999,
        animatedImagePreviewMaxDimension: 8
    });
    assert.equal(clamped.modelPreviewMaxBytes, 5 * 1024 * MIB);
    assert.equal(clamped.imagePreviewMaxBytes, 5 * 1024 * MIB);
    assert.equal(clamped.modelPreviewMaxVertices, 64_000_000);
    assert.equal(clamped.imagePreviewMaxDimension, 16384);
    assert.equal(clamped.animatedImagePreviewMaxDimension, 64,
        'a degenerate texture ceiling is raised to the usable minimum');

    // Zero disables a preview kind; a zero or malformed dimension has no such
    // meaning, so it falls back to the default rather than to an empty texture.
    const zeroed = normalizeFileDataPolicy({
        modelPreviewMaxBytes: 0,
        imagePreviewMaxBytes: 0,
        modelPreviewMaxVertices: 0,
        imagePreviewMaxDimension: 0,
        animatedImagePreviewMaxDimension: -5
    });
    assert.equal(zeroed.modelPreviewMaxBytes, 0);
    assert.equal(zeroed.imagePreviewMaxBytes, 0);
    assert.equal(zeroed.modelPreviewMaxVertices, 0);
    assert.equal(zeroed.imagePreviewMaxDimension,
        DEFAULT_FILE_DATA_POLICY.imagePreviewMaxDimension);
    assert.equal(zeroed.animatedImagePreviewMaxDimension,
        DEFAULT_FILE_DATA_POLICY.animatedImagePreviewMaxDimension);
});

test('local storage catalog includes managed copies, references, and broken references with manifest names', async () => {
    const copyHash = 'a'.repeat(64);
    const referenceHash = 'b'.repeat(64);
    const brokenHash = 'c'.repeat(64);
    const cachedHash = 'd'.repeat(64);
    const storage = makeStorage();
    storage.api.getBlobStats = async ({ details, verifyReferences } = {}) => {
        assert.equal(details, true);
        assert.equal(verifyReferences, undefined,
            'opening Local Files must not touch every retained external path');
        return {
            blobs: [
                {
                    hash: copyHash,
                    size: 12,
                    storageKind: 'copy',
                    origin: 'owned',
                    available: true,
                    createdAt: 10,
                    lastAccessAt: 20
                },
                {
                    hash: cachedHash,
                    size: 34,
                    storageKind: 'copy',
                    origin: 'remote',
                    available: true
                }
            ],
            references: [
                {
                    hash: copyHash,
                    size: 12,
                    storageKind: 'copy',
                    referenced: true,
                    available: true
                },
                {
                    hash: referenceHash,
                    size: 1024,
                    storageKind: 'reference',
                    referenced: true,
                    available: true
                },
                {
                    hash: brokenHash,
                    size: 2048,
                    storageKind: 'missing',
                    referenced: true,
                    available: false,
                    broken: true,
                    reason: 'source-missing'
                }
            ]
        };
    };
    storage.api.listFiles = async () => [
        'space_state.json',
        'inventory_local.json',
        'world_saves_local.json',
        'settings.json'
    ];
    const stored = {
        'space_state.json': {
            layers: {
                0: {
                    entities: [{
                        type: 'core:file',
                        data: { name: 'manual.pdf', hash: copyHash, size: 12, mimeType: 'application/pdf' }
                    }]
                }
            }
        },
        'inventory_local.json': {
            items: [{ name: 'archive.mov', hash: referenceHash, size: 1024, mimeType: 'video/quicktime' }]
        },
        'world_saves_local.json': {
            saves: [{ entities: [{
                type: 'core:file',
                data: { name: 'offline.iso', hash: brokenHash, size: 2048, mimeType: 'application/octet-stream' }
            }] }]
        },
        'settings.json': {
            ignored: { name: 'not-a-file.txt', hash: cachedHash, size: 99, mimeType: 'text/plain' }
        }
    };
    storage.api.readFile = async (name) => stored[name] || null;

    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        entities: [
            {
                id: 'active-reference',
                type: 'core:file',
                data: {
                    name: 'archive.mov',
                    hash: referenceHash,
                    size: 1024,
                    mimeType: 'video/quicktime'
                }
            },
            {
                id: 'active-directory',
                type: 'core:directory',
                data: {
                    children: [{
                        cid: 'nested-reference',
                        name: 'archive-copy.mov',
                        hash: referenceHash,
                        size: 1024,
                        mimeType: 'video/quicktime'
                    }]
                }
            }
        ]
    }));
    manager.files.set('cached-file', {
        name: 'download.bin',
        hash: cachedHash,
        size: 34,
        mimeType: 'application/octet-stream'
    });

    const rows = await manager.listLocalStorageFiles();
    assert.equal(rows.length, 4);
    const byHash = new Map(rows.map((row) => [row.hash, row]));
    assert.deepEqual({
        name: byHash.get(copyHash).name,
        storageKind: byHash.get(copyHash).storageKind,
        referenced: byHash.get(copyHash).referenced,
        mimeType: byHash.get(copyHash).mimeType
    }, {
        name: 'manual.pdf',
        storageKind: 'copy',
        referenced: true,
        mimeType: 'application/pdf'
    });
    assert.deepEqual({
        name: byHash.get(referenceHash).name,
        storageKind: byHash.get(referenceHash).storageKind,
        available: byHash.get(referenceHash).available,
        inCurrentSpace: byHash.get(referenceHash).inCurrentSpace,
        currentSpaceCount: byHash.get(referenceHash).currentSpaceCount
    }, {
        name: 'archive.mov',
        storageKind: 'reference',
        available: true,
        inCurrentSpace: true,
        currentSpaceCount: 2
    });
    assert.deepEqual({
        name: byHash.get(brokenHash).name,
        referenced: byHash.get(brokenHash).referenced,
        available: byHash.get(brokenHash).available,
        broken: byHash.get(brokenHash).broken,
        reason: byHash.get(brokenHash).reason
    }, {
        name: 'offline.iso',
        referenced: true,
        available: false,
        broken: true,
        reason: 'source-missing'
    });
    assert.equal(byHash.get(cachedHash).name, 'download.bin');
    assert.equal(byHash.get(copyHash).inCurrentSpace, false);
    assert.equal(byHash.get(brokenHash).inCurrentSpace, false);
    assert.equal(byHash.get(cachedHash).inCurrentSpace, false);
});

test('missing-file catalog combines active-profile manifests and broken references by hash', async (t) => {
    const missingHash = '1'.repeat(64);
    const availableHash = '2'.repeat(64);
    const brokenHash = '3'.repeat(64);
    const templateHash = '4'.repeat(64);
    const unknownSizeHash = '5'.repeat(64);
    const storage = makeStorage();
    storage.api.getBlobStats = async ({ details, verifyReferences } = {}) => {
        assert.equal(details, true);
        assert.equal(verifyReferences, false,
            'missing-file discovery must not validate retained paths without user action');
        return {
            blobs: [{
                hash: availableHash,
                size: 5,
                storageKind: 'copy',
                available: true
            }],
            references: [{
                hash: brokenHash,
                size: 19,
                storageKind: 'missing',
                referenced: true,
                available: false,
                broken: true,
                reason: 'source-missing',
                sourcePath: '/private/path-must-not-leak'
            }],
            entries: []
        };
    };
    storage.api.listFiles = async () => ['object_templates_local.json'];
    storage.api.readFile = async (name) => name === 'object_templates_local.json'
        ? {
            templates: [{
                name: 'template-map.png',
                hash: templateHash,
                size: 23,
                mimeType: 'image/png'
            }]
        }
        : null;
    const duplicate = {
        id: 'missing-live',
        type: 'core:file',
        data: {
            name: 'missing.bin',
            hash: missingHash,
            size: 11,
            mimeType: 'application/octet-stream',
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; }
    };
    const available = {
        id: 'available-live',
        type: 'core:file',
        data: {
            name: 'available.txt',
            hash: availableHash,
            size: 5,
            mimeType: 'text/plain',
            state: 'local'
        },
        updateVisualState(state) { this.data.state = state; }
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        entities: [duplicate, available]
    }));
    t.after(() => manager.destroy());
    manager.files.set('same-missing-hash', {
        name: 'missing-alias.bin',
        hash: missingHash,
        size: 11,
        mimeType: 'application/octet-stream'
    });
    manager.files.set('legacy-size-missing', {
        name: 'legacy-no-size.bin',
        hash: unknownSizeHash,
        mimeType: 'application/octet-stream'
    });

    const rows = await manager.listMissingFiles();
    assert.deepEqual(new Set(rows.map((row) => row.hash)), new Set([
        missingHash,
        brokenHash,
        templateHash,
        unknownSizeHash
    ]));
    assert.equal(rows.filter((row) => row.hash === missingHash).length, 1,
        'duplicate manifests collapse to one content target');
    assert.equal(rows.some((row) => row.hash === availableHash), false);
    const missing = rows.find((row) => row.hash === missingHash);
    assert.equal(missing.name, 'missing-alias.bin');
    assert.ok(missing.aliases.includes('missing.bin'));
    assert.equal(missing.inCurrentSpace, true);
    assert.equal(missing.currentSpaceCount, 1);
    const broken = rows.find((row) => row.hash === brokenHash);
    assert.deepEqual({
        referenced: broken.referenced,
        broken: broken.broken,
        reason: broken.reason,
        size: broken.size
    }, {
        referenced: true,
        broken: true,
        reason: 'source-missing',
        size: 19
    });
    assert.equal(JSON.stringify(rows).includes('/private/path-must-not-leak'), false);
    assert.equal(rows.find((row) => row.hash === templateHash).name, 'template-map.png');
    assert.equal(rows.find((row) => row.hash === unknownSizeHash).size, null,
        'legacy manifests preserve an unknown size instead of becoming zero-byte targets');
});

test('local deletion names every affected space and inventory item before removing bytes', async (t) => {
    const hash = '6'.repeat(64);
    const storage = makeStorage();
    const deletions = [];
    storage.api.listFiles = async () => [];
    storage.api.deleteBlob = async (requestedHash) => {
        deletions.push(requestedHash);
        return {
            success: true,
            deleted: true,
            deletedCopy: true,
            deletedReference: false,
            freedBytes: 42
        };
    };
    const liveEntity = {
        id: 'photo-home',
        type: 'core:file',
        data: { name: 'Wall Photo', hash },
        applyMissingFileState(state) { this.missingState = state; }
    };
    const grid = makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        entities: [liveEntity],
        persistedLayers: {
            0: {
                layerInfo: { name: 'Home' },
                entities: [{ id: 'photo-home', data: { name: 'Wall Photo', hash } }],
                components: []
            },
            1: {
                layerInfo: { name: 'Studio' },
                entities: [{ id: 'photo-studio', data: { name: 'Skybox Photo', hash } }],
                components: []
            }
        }
    });
    const getModule = grid.modules.get;
    grid.modules.get = (id) => id === 'core.ui'
        ? { api: { confirm: async ({ message }) => globalThis.confirm(message) } }
        : id === 'core.inventory'
        ? { manager: { items: [{ cid: 'inventory-photo', name: 'Saved Photo', hash }] } }
        : getModule(id);
    const manager = new FileManager(grid);
    t.after(() => manager.destroy());

    const previousConfirm = globalThis.confirm;
    let prompt = '';
    let approve = false;
    globalThis.confirm = (message) => {
        prompt = message;
        return approve;
    };
    t.after(() => {
        if (previousConfirm === undefined) delete globalThis.confirm;
        else globalThis.confirm = previousConfirm;
    });

    const cancelled = await manager.deleteLocalFiles([{ hash, name: 'photo.png' }]);
    assert.equal(cancelled.cancelled, true);
    assert.deepEqual(deletions, []);
    assert.match(prompt, /Home — Wall Photo/);
    assert.match(prompt, /Studio — Skybox Photo/);
    assert.match(prompt, /Inventory — Saved Photo/);
    assert.match(prompt, /never deletes the original file outside Grid/i);

    approve = true;
    const deleted = await manager.deleteLocalFiles([{ hash, name: 'photo.png' }]);
    assert.equal(deleted.cancelled, false);
    assert.equal(deleted.deleted, 1);
    assert.deepEqual(deletions, [hash]);
    assert.equal(liveEntity.missingState, 'remote');
});

test('missing-file deletion removes matching Inventory entries when no local record remains', async (t) => {
    const hash = '7'.repeat(64);
    const storage = makeStorage();
    storage.api.listFiles = async () => [];
    storage.api.deleteBlob = async () => ({
        success: true,
        deleted: false,
        deletedCopy: false,
        deletedReference: false,
        freedBytes: 0
    });
    const inventory = {
        items: [{
            cid: 'folder',
            name: 'Modules',
            isDirectory: true,
            children: [{ cid: 'source', name: 'source.js', hash, isDirectory: false }]
        }],
        async removeRecords(records) {
            assert.deepEqual(records.map(({ cid, path }) => ({ cid, path })), [
                { cid: 'source', path: ['folder'] }
            ]);
            this.items[0].children = [];
            return records.length;
        }
    };
    const grid = makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    });
    const getModule = grid.modules.get;
    grid.modules.get = (id) => id === 'core.inventory'
        ? { manager: inventory }
        : getModule(id);
    const manager = new FileManager(grid);
    t.after(() => manager.destroy());

    const result = await manager.deleteLocalFiles([{ hash, name: 'source.js' }], {
        scope: 'missing',
        confirmed: true
    });

    assert.equal(result.cancelled, false);
    assert.equal(result.deleted, 0);
    assert.equal(result.removedInventoryItems, 1);
    assert.deepEqual(inventory.items[0].children, []);
});

test('missing-file deletion prunes saved directory children from every world save', async (t) => {
    const hash = '8'.repeat(64);
    const keepHash = '9'.repeat(64);
    const storage = makeStorage();
    const documents = new Map([
        ['world_saves_oldowner.json', {
            version: 1,
            saves: [{
                id: 'older-save',
                name: 'Older Home',
                snapshot: {
                    entities: [{
                        id: 'folder-old',
                        type: 'core:directory',
                        data: {
                            name: 'dnd',
                            children: [
                                { cid: 'stale-old', name: '.DS_Store', hash, isDirectory: false },
                                { cid: 'keep-old', name: 'photo.png', hash: keepHash, isDirectory: false }
                            ]
                        }
                    }]
                }
            }]
        }],
        ['world_saves_localkey.json', {
            version: 1,
            saves: [{
                id: 'current-save',
                name: 'Current Home',
                snapshot: {
                    entities: [{
                        id: 'folder-current',
                        type: 'core:directory',
                        data: {
                            name: 'dnd',
                            children: [{
                                cid: 'nested',
                                name: 'nested',
                                isDirectory: true,
                                children: [{
                                    cid: 'stale-current',
                                    name: '.DS_Store',
                                    hash,
                                    isDirectory: false
                                }]
                            }]
                        }
                    }]
                }
            }]
        }]
    ]);
    const saved = [];
    storage.api.listFiles = async () => [...documents.keys()];
    storage.api.readFile = async (name) => structuredClone(documents.get(name));
    storage.api.saveFile = async (name, value) => {
        documents.set(name, structuredClone(value));
        saved.push(name);
        return { success: true };
    };
    storage.api.deleteBlob = async () => ({
        success: true,
        deleted: false,
        deletedCopy: false,
        deletedReference: false,
        freedBytes: 0
    });
    const grid = makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    });
    const manager = new FileManager(grid);
    t.after(() => manager.destroy());

    const result = await manager.deleteLocalFiles([{ hash, name: '.DS_Store' }], {
        scope: 'missing',
        confirmed: true
    });

    assert.equal(result.deleted, 0);
    assert.equal(result.removedGridReferences, 2);
    assert.deepEqual(result.remainingUsages, []);
    assert.deepEqual(saved.sort(), [...documents.keys()].sort());
    assert.deepEqual(result.impact[0].usages.map((usage) => usage.label), [
        'World save — Current Home',
        'World save — Older Home'
    ]);
    const olderChildren = documents.get('world_saves_oldowner.json')
        .saves[0].snapshot.entities[0].data.children;
    assert.deepEqual(olderChildren.map((child) => child.name), ['photo.png']);
    const currentChildren = documents.get('world_saves_localkey.json')
        .saves[0].snapshot.entities[0].data.children[0].children;
    assert.deepEqual(currentChildren, []);
});

test('missing-file deletion uses live manager queues without losing concurrent saves or Prefabs',
    async (t) => {
        const hash = '5'.repeat(64);
        const keepHash = '4'.repeat(64);
        const currentSave = {
            id: 'current-save',
            name: 'Current Home',
            createdAt: 1,
            snapshot: {
                version: 1,
                entities: [{
                    id: 'saved-folder',
                    type: 'core:directory',
                    data: {
                        children: [{
                            cid: 'stale-save', name: '.DS_Store', hash, isDirectory: false
                        }]
                    }
                }]
            }
        };
        const concurrentSave = {
            id: 'new-save',
            name: 'Created While Open',
            createdAt: 2,
            snapshot: { version: 1, entities: [] }
        };
        const currentPrefab = {
            id: 'current-prefab',
            name: 'Current Prefab',
            type: 'core:directory',
            data: {
                children: [{
                    cid: 'stale-prefab', name: '.DS_Store', hash, isDirectory: false
                }]
            }
        };
        const concurrentPrefab = {
            id: 'new-prefab',
            name: 'Created While Open',
            type: 'core:file',
            data: { hash: keepHash }
        };
        const documents = new Map([
            ['world_saves_localkey.json', {
                version: 1,
                saves: [currentSave, { invalid: true }]
            }],
            ['object_templates_localkey.json', {
                version: 1,
                templates: [currentPrefab, { invalid: true }]
            }]
        ]);
        const storage = makeStorage();
        storage.api.listFiles = async () => [...documents.keys()];
        storage.api.readFile = async (name) => structuredClone(documents.get(name));
        storage.api.saveFile = async (name, value) => {
            documents.set(name, structuredClone(value));
            return { success: true };
        };
        storage.api.deleteBlob = async () => ({ success: true, deleted: false });
        const grid = makeGrid({
            network: new NetworkHub().add('local-peer', 'local-key'),
            storage,
            userKey: 'local-key'
        });
        const spaces = grid.modules.get('core.spaces').manager;
        spaces.worldSavesLoaded = true;
        spaces.worldSaves = structuredClone([currentSave, concurrentSave]);
        spaces._worldSavesFilename = () => 'world_saves_localkey.json';
        let worldSaveQueueCalls = 0;
        spaces._queueWorldSaveMutation = async (work) => {
            worldSaveQueueCalls++;
            return await work();
        };
        spaces._persistWorldSaves = async () => {
            await storage.api.saveFile('world_saves_localkey.json', {
                version: 1,
                saves: spaces.worldSaves
            });
        };
        let prefabChangedCalls = 0;
        const templateManager = {
            loaded: true,
            templates: structuredClone([currentPrefab, concurrentPrefab]),
            _saving: Promise.resolve(),
            _storeFilename: () => 'object_templates_localkey.json',
            async _changed() {
                prefabChangedCalls++;
                await storage.api.saveFile('object_templates_localkey.json', {
                    version: 1,
                    templates: this.templates
                });
            }
        };
        const getModule = grid.modules.get;
        grid.modules.get = (id) => id === 'core.inventory'
            ? { templateManager }
            : getModule(id);
        const manager = new FileManager(grid);
        t.after(() => manager.destroy());

        const result = await manager.deleteLocalFiles([{ hash, name: '.DS_Store' }], {
            scope: 'missing',
            confirmed: true
        });

        assert.equal(result.removedGridReferences, 2);
        assert.deepEqual(result.remainingUsages, []);
        assert.equal(worldSaveQueueCalls, 1);
        assert.equal(prefabChangedCalls, 1);
        assert.deepEqual(spaces.worldSaves.map((save) => save.id), ['current-save', 'new-save']);
        assert.deepEqual(spaces.worldSaves[0].snapshot.entities[0].data.children, []);
        assert.deepEqual(templateManager.templates.map((prefab) => prefab.id), [
            'current-prefab', 'new-prefab'
        ]);
        assert.deepEqual(templateManager.templates[0].data.children, []);
        assert.equal(documents.get('world_saves_localkey.json').saves.some((save) =>
            save.id === 'new-save'), true);
        assert.equal(documents.get('object_templates_localkey.json').templates.some((prefab) =>
            prefab.id === 'new-prefab'), true);
        assert.equal(documents.get('world_saves_localkey.json').saves.some((save) =>
            save.invalid), false, 'raw invalid world-save records are not adopted into live state');
        assert.equal(documents.get('object_templates_localkey.json').templates.some((prefab) =>
            prefab.invalid), false, 'raw invalid Prefab records are not adopted into live state');
    });

test('missing-file deletion leaves inactive spaces intact and prunes removable Prefab records',
    async (t) => {
        const hash = '6'.repeat(64);
        const spaceState = {
            layers: {
                0: {
                    layerInfo: { name: 'Studio' },
                    entities: [{
                        id: 'missing-file',
                        type: 'core:file',
                        data: { name: 'gone.bin', hash }
                    }],
                    components: [{
                        id: 'audio-component',
                        type: 'audio-source',
                        properties: { asset: { name: 'gone.bin', hash } }
                    }]
                }
            }
        };
        const prefabDocument = {
            version: 1,
            templates: [{
                id: 'folder-prefab',
                name: 'Folder Prefab',
                type: 'core:directory',
                data: {
                    children: [{ cid: 'stale-legacy', name: 'gone.bin', hash, isDirectory: false }]
                }
            }],
            prefabs: [{
                version: 2,
                id: 'folder-prefab',
                name: 'Folder Prefab',
                rootNodeId: 'root',
                nodes: [{
                    id: 'root',
                    type: 'core:directory',
                    parentNodeId: null,
                    data: {
                        children: [{ cid: 'stale-rich', name: 'gone.bin', hash, isDirectory: false }]
                    }
                }]
            }]
        };
        const documents = new Map([
            ['space_state.json', spaceState],
            ['object_templates_localkey.json', prefabDocument]
        ]);
        const storage = makeStorage();
        storage.api.listFiles = async () => [...documents.keys()];
        storage.api.readFile = async (name) => structuredClone(documents.get(name));
        storage.api.saveFile = async (name, value) => {
            documents.set(name, structuredClone(value));
            return { success: true };
        };
        storage.api.deleteBlob = async () => ({ success: true, deleted: false });
        const grid = makeGrid({
            network: new NetworkHub().add('local-peer', 'local-key'),
            storage,
            userKey: 'local-key',
            persistedLayers: structuredClone(spaceState.layers)
        });
        const manager = new FileManager(grid);
        t.after(() => manager.destroy());

        const result = await manager.deleteLocalFiles([{ hash, name: 'gone.bin' }], {
            scope: 'missing',
            confirmed: true
        });

        assert.equal(result.removedGridReferences, 1);
        assert.deepEqual(result.remainingUsages.map((usage) => usage.label), [
            'Studio — gone.bin',
            'Studio — Object audio-co'
        ]);
        assert.equal(documents.get('space_state.json').layers[0].entities.length, 1,
            'inactive space state stays behind the active-world authority boundary');
        assert.equal(documents.get('space_state.json').layers[0].components.length, 1,
            'an asset-bearing component is retained rather than damaged');
        const storedPrefabs = documents.get('object_templates_localkey.json');
        assert.deepEqual(storedPrefabs.templates[0].data.children, []);
        assert.deepEqual(storedPrefabs.prefabs[0].nodes[0].data.children, []);
    });

test('missing-file deletion reports only references removed for successful blob operations',
    async (t) => {
        const removedHash = 'a'.repeat(64);
        const failedHash = 'b'.repeat(64);
        const documents = new Map([
            ['world_saves_oldowner.json', {
                version: 1,
                saves: [{
                    id: 'mixed-save',
                    name: 'Mixed Save',
                    snapshot: {
                        entities: [
                            { id: 'gone', type: 'core:file', data: { hash: removedHash } },
                            { id: 'failed', type: 'core:file', data: { hash: failedHash } }
                        ]
                    }
                }]
            }]
        ]);
        const storage = makeStorage();
        storage.api.listFiles = async () => [...documents.keys()];
        storage.api.readFile = async (name) => structuredClone(documents.get(name));
        storage.api.saveFile = async (name, value) => {
            documents.set(name, structuredClone(value));
            return { success: true };
        };
        storage.api.deleteBlob = async (hash) => hash === removedHash
            ? { success: true, deleted: false }
            : { success: false, error: 'locked' };
        const manager = new FileManager(makeGrid({
            network: new NetworkHub().add('local-peer', 'local-key'),
            storage,
            userKey: 'local-key'
        }));
        t.after(() => manager.destroy());

        const result = await manager.deleteLocalFiles([
            { hash: removedHash, name: 'removed.bin' },
            { hash: failedHash, name: 'failed.bin' }
        ], { scope: 'missing', confirmed: true });

        assert.equal(result.removedGridReferences, 1);
        assert.deepEqual(result.remainingUsages.map((usage) => usage.label), [
            'World save — Mixed Save'
        ]);
        assert.deepEqual(documents.get('world_saves_oldowner.json')
            .saves[0].snapshot.entities.map((entity) => entity.id), ['failed']);
    });

test('browser missing-file recovery size-prefilters, hashes in chunks, and restores every same-hash view', async (t) => {
    const bytes = new Uint8Array(CHUNK_BYTES + 31);
    for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251;
    const expectedHash = createHash('sha256').update(bytes).digest('hex');
    const storage = makeStorage();
    let stored = null;
    storage.api.getBlobStats = async () => ({
        references: [{
            hash: expectedHash,
            size: bytes.length,
            storageKind: 'missing',
            referenced: true,
            available: false,
            broken: true,
            reason: 'source-changed'
        }],
        blobs: [],
        entries: []
    });
    storage.api.listFiles = async () => [];
    storage.api.saveBlob = async (hash, file, meta, onProgress, signal) => {
        assert.equal(hash, expectedHash);
        assert.equal(meta.origin, 'owned');
        assert.match(meta.spaceKey, /^personal:/);
        assert.equal(signal.aborted, false);
        onProgress?.({ loaded: file.size, total: file.size });
        stored = { hash, file, meta };
        return true;
    };

    const first = {
        id: 'missing-one',
        type: 'core:file',
        data: {
            hash: expectedHash,
            name: 'archive.bin',
            size: bytes.length,
            mimeType: 'application/octet-stream',
            state: 'unavailable'
        },
        updateVisualState(state) { this.data.state = state; }
    };
    const second = {
        id: 'missing-two',
        type: 'core:file',
        data: {
            hash: expectedHash,
            name: 'archive-copy.bin',
            size: bytes.length,
            mimeType: 'application/octet-stream',
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; }
    };
    const grid = makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        entities: [first, second]
    });
    const manager = new FileManager(grid);
    t.after(() => manager.destroy());
    manager.files.set(first.id, { ...first.data, id: first.id });

    const partialSession = 'recovery-partial-session';
    storage.partials.set(expectedHash, {
        total: 2,
        size: bytes.length,
        chunkSize: CHUNK_BYTES,
        session: partialSession,
        chunks: new Map([[0, new Uint8Array([1, 2, 3])]])
    });
    manager.persistedPartialsByHash.set(expectedHash, {
        hash: expectedHash,
        size: bytes.length,
        session: partialSession,
        state: 'paused'
    });
    const staleController = new AbortController();
    const staleTransfer = {
        requestId: 'stale-recovery-transfer',
        fileId: first.id,
        fileIds: [first.id, second.id],
        hash: expectedHash,
        provider: 'remote-owner',
        providerPeerId: null,
        state: 'failed',
        error: 'provider offline',
        size: bytes.length,
        total: 2,
        completedRanges: [[0, 0]],
        receivedBytes: 3,
        controller: staleController,
        partialSession,
        startedAt: Date.now(),
        updatedAt: Date.now()
    };
    manager.transfersByHash.set(expectedHash, staleTransfer);
    manager.transfers.set(staleTransfer.requestId, staleTransfer);
    manager.autoDownloadQueue.set('queued-same-hash', {
        fileId: 'queued-same-hash',
        fileIds: ['queued-same-hash'],
        hash: expectedHash,
        state: 'queued',
        size: bytes.length
    });

    let wrongSizeSlices = 0;
    const wrongSize = {
        name: 'not-a-candidate.bin',
        size: bytes.length - 1,
        slice() {
            wrongSizeSlices++;
            throw new Error('size-prefilter should skip this file');
        }
    };
    const wrongBytes = new Uint8Array(bytes.length);
    wrongBytes.fill(7);
    const wrongBlob = new Blob([wrongBytes]);
    const wrongCandidate = {
        name: 'same-size-wrong-content.bin',
        size: wrongBlob.size,
        slice: wrongBlob.slice.bind(wrongBlob)
    };
    const exactBlob = new Blob([bytes]);
    let maxSlice = 0;
    const exact = {
        name: 'found-archive.bin',
        size: exactBlob.size,
        slice(start, end) {
            maxSlice = Math.max(maxSlice, end - start);
            return exactBlob.slice(start, end);
        }
    };
    const events = [];
    for (const event of [
        'missing-file-restored', 'transfer-complete',
        'storage-changed', 'missing-files-restored'
    ]) manager.on(event, (payload) => events.push({ event, payload }));

    const result = await manager.restoreMissingFiles([
        wrongSize,
        wrongCandidate,
        exact
    ]);

    assert.equal(result.state, 'complete');
    assert.equal(result.restoredCount, 1);
    assert.equal(result.recovered.length, 1,
        'the window completion alias reports only verified restores');
    assert.equal(result.matchedCount, 1);
    assert.equal(result.candidateFiles, 2);
    assert.equal(result.hashedFiles, 2);
    assert.equal(wrongSizeSlices, 0);
    assert.ok(maxSlice <= CHUNK_BYTES, `largest hash allocation was ${maxSlice}`);
    assert.equal(stored.file, exact);
    assert.equal(first.data.state, 'local');
    assert.equal(second.data.state, 'local');
    assert.deepEqual(new Set(result.restored[0].fileIds), new Set([first.id, second.id]));
    assert.equal(grid.modules.get('core.entities').api.getAll().length, 2,
        'recovery does not spawn a duplicate world entity');
    assert.ok(events.some(({ event, payload }) =>
        event === 'transfer-complete' && payload.hash === expectedHash));
    assert.ok(events.some(({ event }) => event === 'storage-changed'));
    assert.equal(JSON.stringify(result).includes('webkitRelativePath'), false);
    assert.equal(staleController.signal.aborted, true);
    assert.equal(manager.transfers.has(staleTransfer.requestId), false);
    assert.equal(manager.transfersByHash.has(expectedHash), false);
    assert.equal(manager.persistedPartialsByHash.has(expectedHash), false);
    assert.equal(manager.autoDownloadQueue.has('queued-same-hash'), false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(storage.partials.has(expectedHash), false);
    assert.equal(manager.getTransferSnapshot(first.id), null,
        'a recovered file no longer reports stale failed or paused transfer state');
    manager._failTransfer(staleTransfer.requestId, 'late timeout', staleTransfer);
    assert.equal(first.data.state, 'local',
        'a late transfer callback cannot undo local recovery');
});

test('recovery during an awaited peer handshake cannot restart the retired transfer', async (t) => {
    const hash = 'f'.repeat(64);
    const storage = makeStorage();
    const hub = new NetworkHub();
    hub.add('provider-peer', 'provider-key');
    const localNetwork = hub.add('local-peer', 'local-key');
    const originalSendSigned = localNetwork.sendSignedToPeer;
    let releaseRequest;
    let requestStartedResolve;
    const requestStarted = new Promise((resolve) => { requestStartedResolve = resolve; });
    let cancellations = 0;
    localNetwork.sendSignedToPeer = async (peerId, type, payload) => {
        if (type === 'file-fetch-request') {
            requestStartedResolve();
            return await new Promise((resolve) => { releaseRequest = resolve; });
        }
        if (type === 'file-fetch-cancel') cancellations++;
        return await originalSendSigned(peerId, type, payload);
    };
    const entity = {
        id: 'recovered-during-handshake',
        type: 'core:file',
        data: {
            hash,
            size: 9,
            name: 'handshake.bin',
            owner: 'provider-key',
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; }
    };
    const manager = new FileManager(makeGrid({
        network: localNetwork,
        storage,
        userKey: 'local-key',
        entity
    }));
    t.after(() => manager.destroy());
    let lateStarts = 0;
    manager.on('transfer-started', () => { lateStarts++; });

    const pending = manager.requestTransfer(entity.id, 'provider-key');
    await requestStarted;
    manager._markHashAvailable(hash, {
        size: 9,
        storageKind: 'reference',
        source: 'test-recovery'
    });
    assert.equal(entity.data.state, 'local');
    releaseRequest(true);

    const result = await pending;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(result, { ok: false, reason: 'cancelled' });
    assert.equal(entity.data.state, 'local');
    assert.equal(manager.transfersByHash.has(hash), false);
    assert.equal(manager.transfers.size, 0);
    assert.equal(lateStarts, 0);
    assert.ok(cancellations >= 1);
});

test('browser missing-file recovery hashes non-empty candidates for unknown-size manifests', async (t) => {
    const bytes = Buffer.from('non-empty legacy file without a manifest size');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const storage = makeStorage();
    let saved = null;
    let saveAttempts = 0;
    storage.api.getBlobStats = async () => ({
        references: [{
            hash,
            storageKind: 'missing',
            referenced: true,
            available: false,
            broken: true,
            reason: 'source-missing'
        }],
        blobs: [],
        entries: []
    });
    storage.api.listFiles = async () => [];
    storage.api.saveBlob = async (savedHash, file) => {
        saveAttempts++;
        saved = { hash: savedHash, file };
        return saveAttempts > 1;
    };
    const entity = {
        id: 'legacy-unknown-size',
        type: 'core:file',
        data: { hash, name: 'legacy.bin', state: 'unavailable' },
        updateVisualState(state) { this.data.state = state; }
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        entity
    }));
    t.after(() => manager.destroy());
    manager.files.set(entity.id, { ...entity.data, id: entity.id });

    const blob = new Blob([bytes]);
    const selected = { name: 'renamed.bin', size: blob.size, slice: blob.slice.bind(blob) };
    const result = await manager.restoreMissingFiles([selected, selected]);

    assert.equal(result.matchedCount, 1);
    assert.equal(result.restoredCount, 1);
    assert.equal(result.hashedFiles, 2);
    assert.equal(result.failed.length, 0,
        'a later successful exact copy clears the earlier storage failure for the same hash');
    assert.equal(saveAttempts, 2);
    assert.equal(saved.hash, hash);
    assert.equal(saved.file, selected);
    assert.equal(entity.data.size, bytes.length);
    assert.equal(entity.data.state, 'local');
});

test('browser missing-file recovery aborts before storing a partially hashed file', async (t) => {
    const bytes = new Uint8Array(CHUNK_BYTES + 1);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const storage = makeStorage();
    let saves = 0;
    storage.api.getBlobStats = async () => ({
        references: [{
            hash,
            size: bytes.length,
            storageKind: 'missing',
            referenced: true,
            available: false,
            broken: true
        }],
        entries: [],
        blobs: []
    });
    storage.api.listFiles = async () => [];
    storage.api.saveBlob = async () => { saves++; return true; };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    manager.files.set('abort-target', {
        hash,
        size: bytes.length,
        name: 'abort.bin',
        mimeType: 'application/octet-stream'
    });
    const blob = new Blob([bytes]);
    const file = { name: 'abort.bin', size: blob.size, slice: blob.slice.bind(blob) };
    const controller = new AbortController();

    await assert.rejects(manager.restoreMissingFiles([file], {
        signal: controller.signal,
        onProgress(progress) {
            if (progress.phase === 'hashing' && progress.currentFileBytes > 0) controller.abort();
        }
    }), { name: 'AbortError' });
    assert.equal(saves, 0);
});

test('desktop missing-file search forwards unknown sizes and publishes verified matches', async (t) => {
    const hash = '9'.repeat(64);
    const storage = makeStorage();
    let startedTargets = null;
    storage.api.getBlobStats = async () => ({
        references: [{
            hash,
            size: 42,
            storageKind: 'missing',
            referenced: true,
            available: false,
            broken: true,
            reason: 'source-missing'
        }],
        entries: [],
        blobs: []
    });
    storage.api.listFiles = async () => [];
    storage.api.canSearchMissingFiles = () => true;
    storage.api.startMissingFileSearch = async (targets) => {
        startedTargets = structuredClone(targets);
        return { cancelled: false, jobId: 'desktop-search-job' };
    };
    storage.api.getMissingFileSearch = async () => ({
        jobId: 'desktop-search-job',
        state: 'complete',
        scannedFiles: 12,
        scannedDirectories: 3,
        candidateFiles: 2,
        hashedFiles: 1,
        hashedBytes: 42,
        totalTargets: 1,
        matchedCount: 1,
        remainingCount: 0,
        matches: [{
            hash,
            size: 42,
            storageKind: 'reference',
            sourcePath: '/private/found.bin'
        }]
    });
    storage.api.cancelMissingFileSearch = async () => true;
    storage.api.getBlobStatus = async () => ({
        hash,
        size: 42,
        storageKind: 'reference',
        referenced: true,
        available: true,
        broken: false
    });
    const entity = {
        id: 'desktop-missing',
        type: 'core:file',
        data: { hash, size: 42, name: 'found.bin', state: 'unavailable' },
        updateVisualState(state) { this.data.state = state; }
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        entity
    }));
    t.after(() => manager.destroy());

    const progress = [];
    const result = await manager.searchMissingFilesOnDesktop([{ hash, size: null }], {
        onProgress: (snapshot) => progress.push(snapshot)
    });
    assert.deepEqual(startedTargets, [{ hash, size: null }]);
    assert.equal(result.state, 'complete');
    assert.equal(result.restoredCount, 1);
    assert.equal(result.recovered.length, 1);
    assert.equal(result.restored[0].storageKind, 'reference');
    assert.equal(progress.at(-1).restoredCount, 1,
        'the final progress snapshot includes verified restores');
    assert.equal(entity.data.state, 'local');
    assert.equal(JSON.stringify(result).includes('/private/found.bin'), false);
});

test('known-location search uses the path-private desktop starter', async (t) => {
    const hash = 'a'.repeat(64);
    const storage = makeStorage();
    let knownTargets = null;
    let deepStarterCalled = false;
    storage.api.canSearchKnownFileLocations = () => true;
    storage.api.startKnownLocationMissingFileSearch = async (targets) => {
        knownTargets = structuredClone(targets);
        return { cancelled: false, jobId: 'known-location-job' };
    };
    storage.api.startMissingFileSearch = async () => {
        deepStarterCalled = true;
        return { cancelled: false, jobId: 'wrong-job' };
    };
    storage.api.getMissingFileSearch = async () => ({
        jobId: 'known-location-job',
        state: 'complete',
        totalTargets: 1,
        matchedCount: 0,
        remainingCount: 1,
        matches: []
    });
    storage.api.cancelMissingFileSearch = async () => true;
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());

    const result = await manager.searchMissingFilesAtKnownLocations([
        { hash, size: 81, sourcePath: '/private/must-not-cross' }
    ]);
    assert.deepEqual(knownTargets, [{ hash, size: 81 }]);
    assert.equal(deepStarterCalled, false);
    assert.equal(result.state, 'complete');
    assert.equal(result.restoredCount, 0);
    assert.equal(JSON.stringify(result).includes('/private/'), false);
});

test('desktop missing-file search cancellation stops the native job', async (t) => {
    const hash = '8'.repeat(64);
    const storage = makeStorage();
    let cancelledJob = null;
    storage.api.canSearchMissingFiles = () => true;
    storage.api.startMissingFileSearch = async () => ({
        cancelled: false,
        jobId: 'cancel-search-job'
    });
    storage.api.getMissingFileSearch = async () => ({
        jobId: 'cancel-search-job',
        state: 'scanning',
        totalTargets: 1,
        scannedFiles: 1,
        matches: []
    });
    storage.api.cancelMissingFileSearch = async (jobId) => {
        cancelledJob = jobId;
        return {
            jobId,
            state: 'cancelled',
            totalTargets: 1,
            matchedCount: 1,
            remainingCount: 0,
            matches: [{ hash, size: 7, storageKind: 'reference' }]
        };
    };
    storage.api.getBlobStatus = async () => ({
        hash,
        size: 7,
        storageKind: 'reference',
        referenced: true,
        available: true,
        broken: false
    });
    const entity = {
        id: 'cancelled-search-match',
        type: 'core:file',
        data: { hash, size: 7, name: 'found-before-cancel.bin', state: 'unavailable' },
        updateVisualState(state) { this.data.state = state; }
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        entity
    }));
    t.after(() => manager.destroy());
    const controller = new AbortController();
    let terminal = null;
    manager.on('missing-files-restored', (result) => { terminal = result; });

    await assert.rejects(manager.searchMissingFilesOnDesktop([{ hash, size: 7 }], {
        signal: controller.signal,
        onProgress(progress) {
            if (progress.state === 'scanning') controller.abort();
        }
    }), { name: 'AbortError' });
    assert.equal(cancelledJob, 'cancel-search-job');
    assert.equal(entity.data.state, 'local',
        'matches committed before cancellation are still published locally');
    assert.equal(terminal?.cancelled, true);
    assert.equal(terminal?.restoredCount, 1);
});

test('desktop missing-file search publishes committed batches before reporting a later failure', async (t) => {
    const hash = '7'.repeat(64);
    const storage = makeStorage();
    storage.api.canSearchMissingFiles = () => true;
    storage.api.startMissingFileSearch = async () => ({
        cancelled: false,
        jobId: 'partially-failed-search'
    });
    storage.api.getMissingFileSearch = async () => ({
        jobId: 'partially-failed-search',
        state: 'failed',
        error: 'search-root-unavailable',
        totalTargets: 2,
        matchedCount: 1,
        remainingCount: 1,
        matches: [{ hash, size: 9, storageKind: 'reference' }]
    });
    storage.api.cancelMissingFileSearch = async () => true;
    storage.api.getBlobStatus = async () => ({
        hash,
        size: 9,
        storageKind: 'reference',
        referenced: true,
        available: true,
        broken: false
    });
    const entity = {
        id: 'committed-before-failure',
        type: 'core:file',
        data: { hash, size: 9, name: 'partial.bin', state: 'unavailable' },
        updateVisualState(state) { this.data.state = state; }
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        entity
    }));
    t.after(() => manager.destroy());

    await assert.rejects(
        manager.searchMissingFilesOnDesktop([{ hash, size: 9 }, {
            hash: '6'.repeat(64), size: 10
        }]),
        (error) => error.message === 'search-root-unavailable' &&
            error.recoveryResult?.restoredCount === 1
    );
    assert.equal(entity.data.state, 'local');
});

test('local file opening preserves MIME types and streams very large files', async (t) => {
    const previousWindow = globalThis.window;
    const opened = [];
    globalThis.window = { open: (url, target, features) => opened.push({ url, target, features }) };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    const manager = new FileManager({ modules: { get: () => null } });
    const hash = 'e'.repeat(64);
    let ensured = null;
    manager.hasBlobFor = async () => true;
    manager.getAuthoritativeFileSize = async () => 5;
    manager.ensureBlob = async (fileId, meta) => {
        ensured = { fileId, meta };
        return new Blob(['hello'], { type: meta.mimeType });
    };

    assert.equal(await manager.openLocalFile({
        hash,
        name: 'hello.txt',
        size: 5,
        mimeType: 'text/plain'
    }), true);
    assert.equal(ensured.fileId, null);
    assert.equal(ensured.meta.mimeType, 'text/plain');
    assert.match(opened[0].url, /^blob:/);
    assert.equal(opened[0].target, '_blank');
    assert.equal(opened[0].features, 'noopener');

    manager.getAuthoritativeFileSize = async () => 256 * MIB;
    manager.getBlobUrl = () => `/api/storage/blob/${hash}`;
    manager.ensureBlob = async () => assert.fail('large local files should stream directly');
    assert.equal(await manager.openLocalFile({ hash, name: 'huge.bin', size: 256 * MIB }), true);
    assert.deepEqual(opened[1], { url: `/api/storage/blob/${hash}`, target: '_blank', features: 'noopener' });
});

test('file-window MIME policy normalizes known decoders and refuses unknown document types', () => {
    for (const [input, expected] of [
        [' IMAGE/PNG ; charset=binary', 'image/png'],
        [' Application/PDF;version=1.7', 'application/pdf'],
        ['Text/HTML; Charset=UTF-8', 'text/plain'],
        ['image/svg+xml', 'text/plain'],
        ['application/xhtml+xml', 'text/plain'],
        ['application/vnd.grid.world-save+json', 'text/plain'],
        ['text/x-python', 'text/plain'],
        ['application/javascript', 'text/plain'],
        ['application/x-ecmascript', 'text/plain'],
        ['application/yaml', 'text/plain'],
        ['image/unknown', 'application/octet-stream'],
        ['video/unknown', 'application/octet-stream'],
        ['application/zip', 'application/octet-stream'],
        ['', 'application/octet-stream'],
        [null, 'application/octet-stream'],
        ['not a MIME type', 'application/octet-stream']
    ]) {
        assert.equal(safeFileOpenContentType(input), expected, String(input));
    }
});

test('opening active file documents exposes inert source without changing cached bytes or MIME', async (t) => {
    const previousWindow = globalThis.window;
    const previousCreateObjectURL = URL.createObjectURL;
    const created = [];
    const opened = [];
    URL.createObjectURL = (blob) => {
        created.push(blob);
        return `blob:http://localhost:312/file-${created.length}`;
    };
    globalThis.window = { open: (...args) => opened.push(args) };
    t.after(() => {
        URL.createObjectURL = previousCreateObjectURL;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    const manager = new FileManager({ modules: { get: () => null } });
    const hash = 'f'.repeat(64);
    const source = '<script>localStorage.setItem("file-open-probe", "executed")</script>'
        + '<form action="/api/storage/document" method="post"><button>submit</button></form>'
        + '<iframe src="/index.html"></iframe>';
    manager.hasBlobFor = async () => true;
    manager.getAuthoritativeFileSize = async () => source.length;

    for (const type of [
        'text/html', 'image/svg+xml', 'application/xhtml+xml', 'application/xml',
        'text/xml', 'text/javascript', 'application/javascript', 'text/css',
        'application/json', 'model/gltf+json'
    ]) {
        const cached = new Blob([source], { type });
        manager.blobsByHash.set(hash, cached);
        const meta = { hash, name: 'source', mimeType: type };
        assert.equal(await manager.openLocalFile(meta), true, type);
        assert.equal(created.at(-1).type, 'text/plain', type);
        assert.equal(await created.at(-1).text(), source, 'source bytes are preserved');
        assert.equal(manager.blobsByHash.get(hash), cached, 'opening must not replace the original cache');
        assert.equal(cached.type, type);
        assert.equal(meta.mimeType, type);
        assert.deepEqual(opened.at(-1), [
            `blob:http://localhost:312/file-${created.length}`, '_blank', 'noopener'
        ]);
    }
});

test('opening passive text, raster, media and PDF files retains native MIME while unknown bytes download safely', async (t) => {
    const previousWindow = globalThis.window;
    const previousCreateObjectURL = URL.createObjectURL;
    let outgoing;
    URL.createObjectURL = (blob) => { outgoing = blob; return 'blob:http://localhost:312/passive'; };
    globalThis.window = { open() {} };
    t.after(() => {
        URL.createObjectURL = previousCreateObjectURL;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    const manager = new FileManager({ modules: { get: () => null } });
    const hash = 'f'.repeat(64);
    const bytes = new Uint8Array([0, 1, 2, 127, 255]);
    manager.hasBlobFor = async () => true;
    manager.getAuthoritativeFileSize = async () => bytes.length;
    for (const type of [
        'text/plain', 'image/png', 'image/jpeg', 'image/gif', 'image/webp',
        'audio/mpeg', 'audio/ogg', 'video/mp4', 'video/webm', 'application/pdf',
        'application/zip', 'image/unknown', ''
    ]) {
        const cached = new Blob([bytes], { type });
        manager.blobsByHash.set(hash, cached);
        assert.equal(await manager.openLocalFile({ hash, mimeType: type }), true);
        assert.equal(outgoing.type, ['application/zip', 'image/unknown', ''].includes(type)
            ? 'application/octet-stream' : type, type);
        assert.deepEqual(new Uint8Array(await outgoing.arrayBuffer()), bytes);
        assert.equal(manager.blobsByHash.get(hash), cached);
    }
});

test('large-file opening passes only inert MIME hints to both server and standalone URL providers', async (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { open() {} };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    const manager = new FileManager({ modules: { get: () => null } });
    const hash = 'f'.repeat(64);
    let requested;
    manager.hasBlobFor = async () => true;
    manager.getAuthoritativeFileSize = async () => 256 * MIB;
    manager.ensureBlob = async () => assert.fail('large files must not be materialized');
    for (const directUrl of [`/api/storage/blob/${hash}`, 'blob:http://localhost:312/large']) {
        manager.getBlobUrl = (_hash, options) => { requested = options; return directUrl; };
        for (const [mimeType, expected] of [
            ['text/html', 'text/plain'], ['image/svg+xml', 'text/plain'],
            ['application/xhtml+xml', 'text/plain'], ['image/png', 'image/png'],
            ['video/mp4', 'video/mp4'], ['application/pdf', 'application/pdf'],
            ['', 'application/octet-stream']
        ]) {
            const meta = { hash, name: 'large', mimeType };
            assert.equal(await manager.openLocalFile(meta), true);
            assert.equal(requested.mimeType, expected, `${directUrl}: ${mimeType}`);
            assert.equal(meta.mimeType, mimeType);
        }
    }
});

test('large-file opening cannot infer an active MIME again after its safe fallback is selected', async (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { open() {} };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    const hash = 'f'.repeat(64);
    let storageOptions;
    const storage = { api: { getBlobUrl: (_hash, options) => {
        storageOptions = options;
        return 'blob:http://localhost:312/large-standalone';
    } } };
    const manager = new FileManager({ modules: { get: (id) => id === 'core.storage' ? storage : null } });
    manager.hasBlobFor = async () => true;
    manager.getAuthoritativeFileSize = async () => 256 * MIB;
    manager.ensureBlob = async () => assert.fail('large files must not be materialized');
    for (const [mimeType, name, expected] of [
        ['application/x-unknown', 'payload.html', 'application/octet-stream'],
        ['image/unknown', 'payload.svg', 'application/octet-stream'],
        ['application/octet-stream', 'payload.html', 'text/plain'],
        ['', 'payload.svg', 'text/plain'],
        ['application/octet-stream', 'photo.png', 'image/png']
    ]) {
        assert.equal(await manager.openLocalFile({ hash, mimeType, name }), true);
        assert.equal(storageOptions.mimeType, expected, `${mimeType}: ${name}`);
        assert.equal(storageOptions.name, undefined, 'do not pass a name that can re-infer an unsafe type');
    }
});

test('file data policy persists model preview limits and refreshes live file entities', async () => {
    const applied = [];
    const images = [];
    const entity = {
        id: 'model-id',
        type: 'core:file',
        modelGroup: {},
        imagePlane: {},
        applyModelPreviewLimit(limit) {
            applied.push(limit);
            return true;
        },
        applyImagePreviewLimit(limits) {
            images.push(limits);
            return true;
        }
    };
    const storage = makeStorage();
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        entity,
        userKey: 'local-key'
    }));

    const updated = await manager.setDownloadCachePolicy(
        { modelPreviewMaxBytes: 32 * MIB },
        { enforceCap: false });
    assert.equal(updated.modelPreviewMaxBytes, 32 * MIB);
    assert.equal(manager.getModelPreviewLimitBytes(), 32 * MIB);
    assert.deepEqual(applied, [32 * MIB]);
    assert.deepEqual(images, [], 'a model-only change leaves image textures alone');

    await manager.setDownloadCachePolicy(
        { modelPreviewMaxBytes: 32 * MIB },
        { enforceCap: false });
    assert.deepEqual(applied, [32 * MIB]);

    // The geometry budget gates the same previews, so it refreshes them too.
    await manager.setDownloadCachePolicy(
        { modelPreviewMaxVertices: 500_000 },
        { enforceCap: false });
    assert.deepEqual(applied, [32 * MIB, 32 * MIB]);
    assert.deepEqual(images, []);

    await manager.setDownloadCachePolicy(
        { imagePreviewMaxDimension: 4096 },
        { enforceCap: false });
    assert.deepEqual(applied, [32 * MIB, 32 * MIB], 'an image change leaves models alone');
    assert.equal(images.length, 1);
    assert.deepEqual(images[0], {
        modelMaxBytes: 32 * MIB,
        modelMaxVertices: 500_000,
        imageMaxBytes: 128 * MIB,
        imageMaxDimension: 4096,
        animatedImageMaxDimension: 1024
    });
    assert.deepEqual(manager.getPreviewLimits(), images[0]);
});

test('image preview budget unloads oversized pictures and reloads when raised', async () => {
    const sourceSize = 80 * MIB;
    let limits = {
        modelMaxBytes: 16 * MIB,
        modelMaxVertices: 2_000_000,
        imageMaxBytes: 64 * MIB,
        imageMaxDimension: 2048,
        animatedImageMaxDimension: 1024
    };
    const files = {
        api: {
            async getAuthoritativeFileSize() { return sourceSize; },
            getPreviewLimits() { return limits; }
        }
    };
    let loads = 0;
    let disposals = 0;
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'big-image',
        type: 'core:file',
        data: { name: 'huge.png', mimeType: 'image/png', size: sourceSize },
        grid: { modules: { get: (id) => (id === 'core.files' ? files : null) } },
        imagePlane: { material: { needsUpdate: false } },
        _loadImagePreview() {
            loads++;
            this._previewLoaded = true;
        },
        _disposeImagePreview() {
            disposals++;
            this._previewLoaded = false;
        }
    });

    assert.equal(await entity.applyImagePreviewLimit(), false);
    assert.equal(loads, 0, 'an oversized image is never decoded');
    assert.equal(disposals, 1);

    limits = { ...limits, imageMaxBytes: 128 * MIB };
    assert.equal(await entity.applyImagePreviewLimit(), true);
    assert.equal(loads, 1);
    assert.equal(entity._imagePreviewLimits.imageMaxBytes, 128 * MIB);

    // A resolution change re-decodes an in-budget picture at the new ceiling.
    limits = { ...limits, imageMaxDimension: 4096 };
    assert.equal(await entity.applyImagePreviewLimit(), true);
    assert.equal(loads, 2);
    assert.equal(entity._imagePreviewLimits.imageMaxDimension, 4096);
});

test('a decode started under the old budget cannot paint after the budget changes', async () => {
    const sourceSize = 80 * MIB;
    let limits = {
        modelMaxBytes: 50 * MIB,
        modelMaxVertices: 2_000_000,
        imageMaxBytes: 128 * MIB,
        imageMaxDimension: 2048,
        animatedImageMaxDimension: 1024
    };
    const files = {
        api: {
            async getAuthoritativeFileSize() { return sourceSize; },
            getPreviewLimits() { return limits; }
        }
    };
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'racing-image',
        type: 'core:file',
        data: { name: 'wide.png', mimeType: 'image/png', size: sourceSize },
        grid: { modules: { get: (id) => (id === 'core.files' ? files : null) } },
        imagePlane: { material: { needsUpdate: false } },
        _loadImagePreview() {},
        _disposeImagePreview() { this._previewLoaded = false; }
    });

    // Stand in for a decode that is already awaiting its texture: it captured
    // this generation before the user touched the settings.
    const inFlight = entity._imagePreviewGeneration || 0;
    assert.equal(entity._imagePreviewCurrent(inFlight), true);

    // Lowering the budget below the file size must retire that decode, or it
    // would assign its texture and mark the oversized preview loaded.
    limits = { ...limits, imageMaxBytes: 64 * MIB };
    assert.equal(await entity.applyImagePreviewLimit(), false);
    assert.equal(entity._imagePreviewCurrent(inFlight), false);
    assert.equal(entity._previewReloadPending, false,
        'the retired decode must not queue a reload of what was just unloaded');

    // Raising it again retires the previous generation too, so a decode from
    // the smaller ceiling cannot win a race against the fresh one.
    const second = entity._imagePreviewGeneration;
    limits = { ...limits, imageMaxBytes: 256 * MIB };
    assert.equal(await entity.applyImagePreviewLimit(), true);
    assert.equal(entity._imagePreviewCurrent(second), false);
    assert.equal(entity._imagePreviewCurrent(entity._imagePreviewGeneration), true);

    // A destroyed or plane-less entity is never current, whatever the count.
    entity._destroyed = true;
    assert.equal(entity._imagePreviewCurrent(entity._imagePreviewGeneration), false);
});

test('lowering the image budget mid-decode abandons the in-flight load', async () => {
    const sourceSize = 80 * MIB;
    let limits = {
        modelMaxBytes: 50 * MIB,
        modelMaxVertices: 2_000_000,
        imageMaxBytes: 128 * MIB,
        imageMaxDimension: 2048,
        animatedImageMaxDimension: 1024
    };
    let releaseSize = null;
    let sizeCalls = 0;
    let blobReads = 0;
    const files = {
        api: {
            getAuthoritativeFileSize() {
                // The decode's own size probe is the await it is parked on;
                // every later caller resolves immediately.
                if (++sizeCalls === 1) {
                    return new Promise((resolve) => { releaseSize = () => resolve(sourceSize); });
                }
                return Promise.resolve(sourceSize);
            },
            getPreviewLimits() { return limits; },
            getFileBlob() {
                blobReads++;
                return null;
            }
        }
    };
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'mid-decode',
        type: 'core:file',
        data: { name: 'wide.png', mimeType: 'image/png', size: sourceSize },
        grid: { modules: { get: (id) => (id === 'core.files' ? files : null) } },
        imagePlane: { material: { needsUpdate: false } },
        _disposeImagePreview() { this._previewLoaded = false; }
    });

    const decoding = entity._loadImagePreview();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(entity._previewLoading, true, 'the decode is parked on its size probe');
    assert.equal(blobReads, 0);

    limits = { ...limits, imageMaxBytes: 64 * MIB };
    assert.equal(await entity.applyImagePreviewLimit(), false);

    releaseSize();
    await decoding;
    assert.equal(blobReads, 0, 'the abandoned decode never reads the bytes it was going to draw');
    assert.notEqual(entity._previewLoaded, true);
    assert.equal(entity._previewLoading, false);
});

test('geometry budget gates model previews independently of source size', async () => {
    const sourceSize = 4 * MIB;
    let limits = {
        modelMaxBytes: 16 * MIB,
        modelMaxVertices: 8,
        imageMaxBytes: 64 * MIB,
        imageMaxDimension: 2048,
        animatedImageMaxDimension: 1024
    };
    const files = {
        api: {
            async getAuthoritativeFileSize() { return sourceSize; },
            getModelPreviewLimitBytes() { return limits.modelMaxBytes; },
            getPreviewLimits() { return limits; },
            async ensureBlob() { return new Blob([new Uint8Array([1, 2, 3])], { type: 'model/stl' }); }
        }
    };
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'dense-model',
        type: 'core:file',
        data: {
            name: 'dense.stl',
            mimeType: 'model/stl',
            size: sourceSize,
            showModel: true
        },
        grid: { modules: { get: (id) => (id === 'core.files' ? files : null) } },
        mesh: new THREE.Group(),
        modelGroup: new THREE.Group(),
        placeholderGroup: new THREE.Group(),
        async _parseModelBlob() {
            // A box carries 24 vertices — over the 8-vertex budget below.
            return new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
        }
    });
    entity.mesh.add(entity.placeholderGroup, entity.modelGroup);

    await entity._load3DModelPreview();
    assert.notEqual(entity._modelLoaded, true, 'a model over the vertex budget stays a placeholder');
    assert.equal(entity.modelGroup.children.length, 0);

    limits = { ...limits, modelMaxVertices: 1000 };
    assert.equal(await entity.applyModelPreviewLimit(), true);
    assert.equal(entity._modelLoaded, true);
    assert.equal(entity._modelVertexCount, 24);

    limits = { ...limits, modelMaxVertices: 8 };
    assert.equal(await entity.applyModelPreviewLimit(), false,
        'lowering the budget unloads a model that already parsed');
    assert.equal(entity._modelLoaded, false);
    assert.equal(entity.modelGroup.children.length, 0);
    assert.equal(entity.placeholderGroup.visible, true);
});

test('a file preview initializes the shared renderer only after parsing splat content', async () => {
    let ensureCalls = 0;
    let limits = {
        modelMaxBytes: 1024,
        modelMaxVertices: 100,
        imageMaxBytes: 1024,
        imageMaxDimension: 64,
        animatedImageMaxDimension: 64
    };
    const files = {
        api: {
            async getAuthoritativeFileSize() { return 128; },
            getPreviewLimits() { return limits; },
            async ensureBlob() { return new Blob(['splat'], { type: 'model/vnd.spz' }); }
        }
    };
    const scene = {
        api: {
            async ensureGaussianSplatRenderer() { ensureCalls++; }
        }
    };
    const splat = new THREE.Object3D();
    splat.userData.gridGaussianSplat = {
        format: 'spz',
        splatCount: 100,
        renderedSplatCount: 50,
        mobileOptimized: true,
        lod: false
    };
    splat.getBoundingBox = () => new THREE.Box3(
        new THREE.Vector3(-1, -1, -1),
        new THREE.Vector3(1, 1, 1)
    );
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'lazy-splat',
        type: 'core:file',
        data: {
            name: 'lazy.spz',
            mimeType: 'model/vnd.spz',
            size: 128,
            state: 'local',
            showModel: true
        },
        grid: {
            modules: {
                get: (id) => id === 'core.files' ? files : id === 'core.scene' ? scene : null
            }
        },
        mesh: new THREE.Group(),
        modelGroup: new THREE.Group(),
        placeholderGroup: new THREE.Group(),
        async _parseModelBlob() { return splat; }
    });
    entity.mesh.add(entity.placeholderGroup, entity.modelGroup);

    assert.equal(ensureCalls, 0);
    await entity._load3DModelPreview();
    assert.equal(ensureCalls, 1);
    assert.equal(entity._modelLoaded, true);
    assert.equal(splat.parent, entity.modelGroup);
    assert.equal(entity._modelPreviewStatus, 'mobile preview 50 of 100 splats');

    limits = { ...limits, modelMaxVertices: 99 };
    assert.equal(await entity.applyModelPreviewLimit(), false);
    assert.equal(entity._modelLoaded, false);
    assert.equal(entity._modelPreviewStatus, 'over the configured splat limit',
        'unloading the optimized preview replaces its stale success label');
});

test('a failed mobile splat preview leaves a visible, labelled error placeholder', async () => {
    const files = {
        api: {
            async getAuthoritativeFileSize() { return 128; },
            getPreviewLimits() {
                return {
                    modelMaxBytes: 1024,
                    modelMaxVertices: 100,
                    imageMaxBytes: 1024,
                    imageMaxDimension: 64,
                    animatedImageMaxDimension: 64
                };
            },
            async ensureBlob() { return new Blob(['splat'], { type: 'model/vnd.spz' }); }
        }
    };
    const labels = [];
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'oversized-mobile-splat',
        type: 'core:file',
        data: {
            name: 'room.spz',
            mimeType: 'model/vnd.spz',
            size: 128,
            showModel: true
        },
        grid: { modules: { get: (id) => id === 'core.files' ? files : null } },
        mesh: new THREE.Group(),
        modelGroup: new THREE.Group(),
        placeholderGroup: new THREE.Group(),
        modelPreview: new THREE.Mesh(
            new THREE.IcosahedronGeometry(0.2),
            new THREE.MeshBasicMaterial({ color: 0x9966ff })
        ),
        modelPreviewInner: new THREE.Mesh(
            new THREE.IcosahedronGeometry(0.18),
            new THREE.MeshBasicMaterial({ color: 0x6633cc })
        ),
        nameTag: {
            setName(label) { labels.push(label); },
            refreshBounds() {}
        },
        async _parseModelBlob() {
            const error = new Error('device splat budget');
            error.code = 'GAUSSIAN_SPLAT_DEVICE_BUDGET';
            throw error;
        }
    });
    entity.placeholderGroup.add(entity.modelPreview, entity.modelPreviewInner);
    entity.mesh.add(entity.placeholderGroup, entity.modelGroup);

    const previousWarn = console.warn;
    console.warn = () => {};
    try {
        await entity._load3DModelPreview();
    } finally {
        console.warn = previousWarn;
    }

    assert.equal(entity._modelPreviewStatus, 'too large for this device');
    assert.equal(entity.modelPreview.userData.previewError, true);
    assert.equal(entity.modelPreview.material.color.getHex(), 0xffa726);
    assert.equal(entity.placeholderGroup.visible, true);
    assert.equal(labels.at(-1), 'room.spz · too large for this device');
});

test('model preview limit skips, retries, and unloads an existing preview', async () => {
    const sourceSize = 30 * MIB;
    let configuredLimit = 16 * MIB;
    let parseCalls = 0;
    const files = {
        api: {
            async getAuthoritativeFileSize() { return sourceSize; },
            getModelPreviewLimitBytes() { return configuredLimit; },
            async ensureBlob() { return new Blob([new Uint8Array([1, 2, 3])], { type: 'model/stl' }); }
        }
    };
    const entity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'large-model',
        type: 'core:file',
        data: {
            name: 'large-model.stl',
            mimeType: 'model/stl',
            size: sourceSize,
            showModel: true
        },
        grid: { modules: { get: (id) => id === 'core.files' ? files : null } },
        mesh: new THREE.Group(),
        modelGroup: new THREE.Group(),
        placeholderGroup: new THREE.Group(),
        async _parseModelBlob() {
            parseCalls++;
            return new THREE.Mesh(
                new THREE.BoxGeometry(1, 1, 1),
                new THREE.MeshBasicMaterial());
        }
    });
    entity.mesh.add(entity.placeholderGroup, entity.modelGroup);

    await entity._load3DModelPreview();
    assert.equal(parseCalls, 0);
    assert.equal(entity._modelLoaded, undefined);

    configuredLimit = 32 * MIB;
    assert.equal(await entity.applyModelPreviewLimit(configuredLimit), true);
    assert.equal(parseCalls, 1);
    assert.equal(entity._modelLoaded, true);
    assert.equal(entity.modelGroup.visible, true);
    assert.equal(entity.placeholderGroup.visible, false);

    configuredLimit = 16 * MIB;
    assert.equal(await entity.applyModelPreviewLimit(configuredLimit), false);
    assert.equal(entity._modelLoaded, false);
    assert.equal(entity.modelGroup.children.length, 0);
    assert.equal(entity.modelGroup.visible, false);
    assert.equal(entity.placeholderGroup.visible, true);
});

test('double-click starts a remote placeholder download and opens preparing-file data', () => {
    const emitted = [];
    const grid = { modules: { emit: (event, payload) => emitted.push([event, payload]) } };
    const remote = new FileEntity('remote-id', 'core:file', {
        state: 'remote', hash: 'a'.repeat(64), name: 'remote.bin'
    }, grid);
    let requested = 0;
    remote.requestTransfer = () => { requested++; };

    remote.onInteract({ type: 'click' });
    remote.onInteract({ type: 'dblclick' });
    assert.equal(requested, 1);

    const preparing = new FileEntity('preparing-id', 'core:file', {
        state: 'transferring', preparing: true, name: 'huge.bin'
    }, grid);
    preparing.requestTransfer = () => { requested++; };
    preparing.onInteract({ type: 'dblclick' });
    assert.equal(requested, 1);
    assert.deepEqual(emitted, [[
        'file:show-data', { entityId: 'preparing-id' }
    ]]);
});

test('remote and unavailable files show one universal missing placeholder until bytes are local', () => {
    const entity = new FileEntity('missing-visual', 'core:file', {
        state: 'remote',
        hash: 'f'.repeat(64),
        name: 'shared.bin',
        mimeType: 'application/octet-stream'
    }, { modules: { get: () => null } });
    entity.mesh = entity.createGenericMesh();

    assert.equal(entity._ensureMissingFileGroups(), true);
    const missing = entity.missingFileGroup;
    assert.ok(missing, 'every file type receives the same missing-bytes visual');
    assert.equal(entity._ensureMissingFileGroups(), true);
    assert.equal(entity.missingFileGroup, missing, 'reapplying the visual is idempotent');
    assert.equal(entity.mesh.children.filter(
        (child) => child.userData?.fileAvailabilityRole === 'missing').length, 1);
    assert.ok(missing.children.length > 0);
    assert.ok(missing.children.every((child) => child.userData.entityId === entity.id),
        'placeholder meshes remain selectable as the file entity');

    entity.updateVisualState('remote');
    assert.equal(entity.fileContentGroup.visible, false);
    assert.equal(missing.visible, true);
    assert.ok(missing.children.every((child) => child.material.opacity === 0.6));

    entity.updateVisualState('local');
    assert.equal(entity.fileContentGroup.visible, true);
    assert.equal(missing.visible, false);

    entity.updateVisualState('unavailable');
    assert.equal(entity.fileContentGroup.visible, false);
    assert.equal(missing.visible, true);

    entity.data.preparing = true;
    entity.updateVisualState('transferring');
    assert.equal(entity.fileContentGroup.visible, true,
        'a local ingest keeps its type-specific visual while bytes are prepared');
    assert.equal(missing.visible, false);

    entity._removeProgressRing();
    entity._disposeMissingFileGroup();
    entity._destroyed = true;
    assert.equal(entity.updateVisualState('remote'), false);
    assert.equal(entity.missingFileGroup, null,
        'a late availability result cannot recreate resources after destruction');
    entity.fileContentGroup.traverse((object) => {
        object.geometry?.dispose?.();
        const materials = Array.isArray(object.material)
            ? object.material
            : object.material ? [object.material] : [];
        for (const material of materials) material.dispose?.();
    });
});

test('an unavailable file restores its original material color when local bytes return', () => {
    const entity = new FileEntity('color-file', 'core:file', { state: 'local' });
    entity.mesh = new THREE.Group();
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = new THREE.MeshBasicMaterial({ color: 0x3366cc });
    entity.mesh.add(new THREE.Mesh(geometry, material));
    entity.updateVisualState('unavailable');
    assert.notEqual(material.color.getHex(), 0x3366cc);
    entity.updateVisualState('local');
    assert.equal(material.color.getHex(), 0x3366cc);
    entity._disposeMissingFileGroup();
    material.dispose();
    geometry.dispose();
});

test('Flatland keeps late image textures, privacy changes and disposal across frames', () => {
    const depth = new FlatlandDepthManager();
    const entity = new FileEntity('flat-image', 'core:file', { mimeType:'image/jpeg' });
    entity.mesh = new THREE.Group();
    const source = new THREE.MeshBasicMaterial({ color:0x6366f1 });
    entity.imagePlane = new THREE.Mesh(new THREE.PlaneGeometry(), source);
    entity.mesh.add(entity.imagePlane);
    entity._previewTexture = new THREE.Texture();
    entity._lowResTexture = new THREE.Texture();
    try {
        depth.apply([entity]);
        assert.notEqual(entity.imagePlane.material, source);
        entity.applyImageHidden();
        depth.apply([entity]);
        assert.equal(entity.imagePlane.material.map, entity._previewTexture);
        entity._setMeshGrayscale(false);
        assert.equal(entity.imagePlane.material.color.getHex(), 0xffffff);
        entity.data.imageHidden = true;
        entity.applyImageHidden();
        depth.restore();
        assert.equal(source.map, entity._lowResTexture);
        assert.equal(source.userData._fileOriginalColor, 0xffffff);
        depth.apply([entity]);
        entity._disposeImagePreview();
        depth.restore();
        assert.equal(source.map, null);
    } finally {
        depth.destroy();
        entity.imagePlane.geometry.dispose();
        source.dispose();
    }
});

test('a failed drop preview retries the newly stored hash exactly once', async t => {
    const calls = [];
    let fail;
    t.mock.method(THREE.TextureLoader.prototype, 'load', (url, success, progress, error) => {
        calls.push(url);
        if (calls.length === 1) fail = error;
        else queueMicrotask(() => error(new Error('invalid image')));
        return new THREE.Texture();
    });
    t.mock.method(console, 'warn', () => {});
    const entity = new FileEntity('pending-image', 'core:file', {
        mimeType:'image/jpeg', name:'drop.jpg', preparing:true, size:4
    });
    const api = {
        getFileBlob: () => entity.data.hash ? null : new Blob(['test']),
        hasBlobFor: async () => true,
        getBlobUrl: () => '/stored-image'
    };
    entity.grid = { modules:{ get: () => ({ api }) } };
    entity.imagePlane = { material:{} };
    const loading = entity._loadImagePreview();
    await new Promise(resolve => setImmediate(resolve));
    entity.data.hash = 'a'.repeat(64);
    entity.data.preparing = false;
    await entity._loadImagePreview();
    fail(new Error('original file no longer readable'));
    await loading;
    await new Promise(resolve => setImmediate(resolve));
    assert.match(calls[0], /^blob:/);
    assert.deepEqual(calls.slice(1), ['/stored-image']);
    assert.equal(entity._previewLoading, false);
});

test('a dropped image keeps a neutral texture tint when ingest completes', () => {
    const entity = new FileEntity('image-file', 'core:file', {
        mimeType: 'image/png',
        state: 'transferring'
    });
    entity.mesh = new THREE.Group();
    entity.imagePlane = new THREE.Mesh(
        new THREE.PlaneGeometry(1, 1),
        new THREE.MeshBasicMaterial({ color: 0x6366f1 })
    );
    entity.mesh.add(entity.imagePlane);

    // The transferring state runs before the async image preview resolves and
    // records the blue placeholder as the material's initial base color.
    entity._setMeshGrayscale(false);
    entity._previewTexture = new THREE.Texture();
    entity.applyImageHidden();
    assert.equal(entity.imagePlane.material.color.getHex(), 0xffffff);

    // Completing local ingest refreshes availability and must not restore the
    // placeholder tint over the newly loaded texture.
    entity._setMeshGrayscale(false);
    assert.equal(entity.imagePlane.material.color.getHex(), 0xffffff);

    entity._previewTexture.dispose();
    entity.imagePlane.geometry.dispose();
    entity.imagePlane.material.dispose();
});

test('serialized object alpha restores generically and composes with file availability', () => {
    const legacy = new Entity('legacy-appearance', 'ext:appearance', {
        color: null,
        opacity: null
    }, { modules: { get: () => null } });
    legacy.mesh = new THREE.Group();
    const legacyMaterial = new THREE.MeshBasicMaterial({ color: 0x123456 });
    legacy.mesh.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), legacyMaterial));
    assert.equal(legacy.applyStoredAppearance(), false,
        'legacy null appearance fields are treated as absent');
    assert.equal(legacyMaterial.color.getHex(), 0x123456);
    assert.equal(legacyMaterial.opacity, 1);

    const generic = new Entity('appearance', 'ext:appearance', {
        color: '#33669980'
    }, { modules: { get: () => null } });
    generic.mesh = new THREE.Group();
    const genericMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff });
    generic.mesh.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), genericMaterial));
    assert.equal(generic.applyStoredAppearance(), true);
    assert.equal(genericMaterial.color.getHexString(), '336699');
    assert.ok(Math.abs(genericMaterial.opacity - (128 / 255)) < 1e-9);
    assert.equal(genericMaterial.transparent, true);

    const file = new FileEntity('appearance-file', 'core:file', {
        state: 'local',
        color: 0xaa5500,
        opacity: 0.5
    }, { modules: { get: () => null } });
    file.mesh = new THREE.Group();
    const fileMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff });
    file.mesh.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), fileMaterial));
    file.updateVisualState('remote');
    assert.equal(fileMaterial.color.getHex(), 0xaa5500);
    assert.equal(fileMaterial.opacity, 0.3);
    file.applyStoredAppearance();
    assert.equal(fileMaterial.opacity, 0.3,
        'the generic post-create hook retains the file availability fade');
    file.updateVisualState('local');
    assert.equal(fileMaterial.opacity, 0.5);

    legacy.onDestroy();
    generic.onDestroy();
    file.onDestroy();
});

test('live file opacity edits update loaded Gaussian splats immediately', () => {
    const file = new FileEntity('splat-appearance', 'core:file', {
        state: 'local',
        opacity: 0.25
    }, { modules: { get: () => null } });
    file.mesh = new THREE.Group();
    file.modelGroup = new THREE.Group();
    const splat = new THREE.Object3D();
    splat.userData.gridGaussianSplat = { format: 'spz', splatCount: 1 };
    file.modelGroup.add(splat);
    file.mesh.add(file.modelGroup);

    assert.equal(file.applyStoredAppearance({ forceOpacity: true }), true);
    assert.equal(splat.opacity, 0.25);

    file.data.opacity = 0.8;
    file.applyStoredAppearance({ forceOpacity: true });
    assert.equal(splat.opacity, 0.8, 'a live edit does not wait for a state change or reload');

    file._setMeshOpacity(0.5);
    assert.equal(splat.opacity, 0.4, 'availability fades compose with authored opacity');
    file.onDestroy();
});

test('inventory manifests rebind locally held bytes to the destination space', async (t) => {
    const localHash = 'a'.repeat(64);
    const remoteHash = 'b'.repeat(64);
    const storage = makeStorage();
    storage.blobs.set(localHash, new Uint8Array([1]));
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        context: { type: 'visiting', owner: 'space-owner-key', targetLayer: 7 },
        cryptoApi: {
            async sign(data) {
                return {
                    data: structuredClone(data),
                    signature: 'local-signature',
                    signer: 'local-key'
                };
            },
            async verify() { return false; }
        }
    }));
    t.after(() => manager.destroy());
    const original = {
        name: 'folder',
        isDirectory: true,
        owner: 'old-owner',
        components: [{
            id: 'folder-audio',
            type: 'audio-source',
            version: 1,
            enabled: true,
            properties: {
                asset: { name: 'local.mp3', hash: localHash, owner: 'old-owner' }
            }
        }],
        children: [{
            name: 'local.bin', hash: localHash, owner: 'old-owner',
            components: [{
                id: 'nested-model',
                type: 'model',
                version: 1,
                enabled: true,
                properties: {
                    asset: { name: 'remote.glb', hash: remoteHash, owner: 'remote-owner',
                        shareCapability: { version: 1, signature: 'stale' } }
                }
            }]
        }, {
            name: 'remote.bin', hash: remoteHash, owner: 'remote-owner',
            shareCapability: { version: 1, signature: 'stale' }
        }]
    };

    const prepared = await manager.prepareManifestForCurrentSpace(original);
    assert.equal(prepared.owner, 'local-key');
    assert.equal(prepared.children[0].owner, 'local-key');
    assert.deepEqual(prepared.children[0].shareCapability, {
        version: 1,
        data: {
            type: 'grid-file-share-v1',
            hash: localHash,
            owner: 'local-key',
            space: {
                type: 'personal',
                ownerPublicKey: 'space-owner-key',
                layerId: 7
            }
        },
        signature: 'local-signature',
        signer: 'local-key'
    });
    assert.equal(prepared.children[1].owner, 'remote-owner');
    assert.equal(prepared.children[1].shareCapability, undefined);
    assert.equal(prepared.components[0].properties.asset.owner, 'local-key');
    assert.deepEqual(
        prepared.components[0].properties.asset.shareCapability.data.space,
        { type: 'personal', ownerPublicKey: 'space-owner-key', layerId: 7 }
    );
    assert.equal(
        prepared.children[0].components[0].properties.asset.shareCapability,
        undefined
    );
    assert.equal(original.owner, 'old-owner');
    assert.equal(original.children[0].owner, 'old-owner');
    assert.equal(original.components[0].properties.asset.owner, 'old-owner');
    assert.deepEqual(
        original.children[0].components[0].properties.asset.shareCapability,
        { version: 1, signature: 'stale' }
    );
});

test('current-space file rows preserve remote grants for component asset picking', async (t) => {
    const directoryHash = '8'.repeat(64);
    const componentHash = '9'.repeat(64);
    const binding = { type: 'personal', ownerPublicKey: 'local-key', layerId: 0 };
    const capability = (hash, owner) => ({
        version: 1,
        data: { type: 'grid-file-share-v1', hash, owner, space: binding },
        signature: `signed-${hash[0]}`,
        signer: owner
    });
    const directoryGrant = capability(directoryHash, 'directory-provider');
    const componentGrant = capability(componentHash, 'component-provider');
    const storage = makeStorage();
    storage.api.getBlobStats = async ({ details } = {}) => {
        if (details !== undefined) assert.equal(details, true);
        return { entries: [] };
    };
    const networkHub = new NetworkHub();
    const localNetwork = networkHub.add('local-peer', 'local-key');
    networkHub.add('directory-peer', 'directory-provider');
    const manager = new FileManager(makeGrid({
        network: localNetwork,
        storage,
        userKey: 'local-key',
        entities: [{
            id: 'remote-directory',
            type: 'core:directory',
            data: {
                owner: 'directory-provider',
                children: [{
                    cid: 'remote-directory/song.mp3',
                    name: 'song.mp3',
                    hash: directoryHash,
                    size: 123,
                    mimeType: 'audio/mpeg',
                    owner: 'directory-provider',
                    shareCapability: directoryGrant
                }]
            }
        }, {
            id: 'remote-directory-copy',
            type: 'core:file',
            data: {
                name: 'song-copy.mp3',
                hash: directoryHash,
                size: 123,
                mimeType: 'audio/mpeg',
                owner: 'unavailable-copy-provider'
            }
        }],
        componentReferences: [{
            id: 'component:object:remote:model:asset',
            referenceId: 'component:object:remote:model:asset',
            assetReference: true,
            name: 'remote.glb',
            hash: componentHash,
            size: 456,
            mimeType: 'model/gltf-binary',
            owner: 'component-provider',
            shareCapability: componentGrant
        }],
        cryptoApi: { async verify() { return true; } }
    }));
    t.after(() => manager.destroy());

    const rows = await manager.listCurrentSpaceFiles();
    assert.equal(rows.length, 2, 'identical content is listed once per hash');
    const byHash = new Map(rows.map((row) => [row.hash, row]));
    assert.deepEqual(byHash.get(directoryHash)?.shareCapability, directoryGrant);
    assert.deepEqual(byHash.get(componentHash)?.shareCapability, componentGrant);
    assert.notEqual(byHash.get(directoryHash)?.shareCapability, directoryGrant,
        'catalog rows must not expose mutable space configuration');
    assert.equal(byHash.get(directoryHash)?.available, false);
    assert.equal(byHash.get(componentHash)?.available, false);
    assert.equal(byHash.get(directoryHash)?.instanceCount, 2);
    assert.deepEqual(byHash.get(directoryHash)?.instanceIds.sort(), [
        'remote-directory-copy',
        'remote-directory/song.mp3'
    ]);
    assert.deepEqual(byHash.get(directoryHash)?.aliases, ['song-copy.mp3']);
    assert.equal(byHash.get(directoryHash)?.id, 'remote-directory/song.mp3',
        'the transfer row retains the provider that supplied the usable grant');
    assert.equal(byHash.get(directoryHash)?.owner, 'directory-provider');
    assert.equal(byHash.get(directoryHash)?.detailsId, 'remote-directory-copy',
        'Details can still target a live entity independently of the transfer source');

    const preparedDirectory = await manager.prepareManifestForCurrentSpace(byHash.get(directoryHash));
    const preparedComponent = await manager.prepareManifestForCurrentSpace(byHash.get(componentHash));
    assert.deepEqual(preparedDirectory.shareCapability, directoryGrant);
    assert.deepEqual(preparedComponent.shareCapability, componentGrant);

    const transferResult = await manager.requestTransfer(
        byHash.get(directoryHash).id,
        byHash.get(directoryHash).owner,
        { manifest: byHash.get(directoryHash) }
    );
    assert.equal(transferResult.ok, true);
    assert.equal(manager.transfersByHash.get(directoryHash)?.providerPeerId, 'directory-peer');
    assert.equal(
        manager.getTransferSnapshot(
            byHash.get(directoryHash).id,
            byHash.get(directoryHash)
        )?.provider,
        'directory-provider'
    );
});

test('component assets require a signed destination-bound capability', async (t) => {
    const hash = 'c'.repeat(64);
    const binding = { type: 'personal', ownerPublicKey: 'local-key', layerId: 0 };
    const references = [{
        id: 'component:object:radio:audio:asset',
        hash,
        owner: 'local-key',
        name: 'private.mp3',
        mimeType: 'audio/mpeg'
    }];
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: makeStorage(),
        userKey: 'local-key',
        activeEntityIds: ['radio'],
        componentReferences: references,
        cryptoApi: { async verify() { return true; } }
    }));
    t.after(() => manager.destroy());

    assert.equal(await manager._authorizeUploadHash(hash, 'visitor-key', binding), false,
        'a serialized owner field is not proof of component-asset sharing');
    references[0].shareCapability = {
        version: 1,
        data: { type: 'grid-file-share-v1', hash, owner: 'local-key', space: binding },
        signature: 'signed-for-layer',
        signer: 'local-key'
    };
    assert.equal(await manager._authorizeUploadHash(hash, 'visitor-key', binding), true);
    assert.equal(await manager._authorizeUploadHash(hash, 'visitor-key', {
        ...binding, layerId: 1
    }), false);
});

test('current module artifacts require a signed destination-bound capability', async (t) => {
    const hash = '8'.repeat(64);
    const binding = { type: 'personal', ownerPublicKey: 'local-key', layerId: 0 };
    const chip = {
        id: 'portable-chip',
        type: 'core:module',
        data: {
            owner: 'local-key',
            artifact: {
                hash,
                name: 'portable.js',
                mimeType: 'text/javascript'
            }
        }
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: makeStorage(),
        userKey: 'local-key',
        entity: chip,
        cryptoApi: { async verify() { return true; } }
    }));
    t.after(() => manager.destroy());

    const manifest = manager._collectCurrentSpaceFileManifests()
        .find((candidate) => candidate.hash === hash);
    assert.equal(manifest.id, 'portable-chip:artifact');
    assert.equal(manifest.owner, 'local-key');
    assert.equal(manifest.assetReference, true);
    assert.equal(await manager._authorizeUploadHash(
        hash, 'visitor-key', binding
    ), false);

    chip.data.artifact.shareCapability = {
        version: 1,
        data: { type: 'grid-file-share-v1', hash, owner: 'local-key', space: binding },
        signature: 'signed-for-layer-zero',
        signer: 'local-key'
    };
    assert.equal(await manager._authorizeUploadHash(
        hash, 'visitor-key', binding
    ), true);
    assert.equal(await manager._authorizeUploadHash(hash, 'visitor-key', {
        ...binding, layerId: 1
    }), false);
});

test('a visitor cannot fetch a file that is only in Trash', async (t) => {
    const hash = 'c'.repeat(64);
    const binding = { type: 'personal', ownerPublicKey: 'local-key', layerId: 0 };
    const data = { hash, name: 'secret.txt', owner: 'local-key', shareCapability: {
        version: 1,
        data: { type: 'grid-file-share-v1', hash, owner: 'local-key', space: binding },
        signature: 'signed', signer: 'local-key'
    } };
    const storage = makeStorage();
    storage.blobs.set(hash, new Uint8Array([1]));
    const { readFile } = storage.api;
    storage.api.readFile = async (name, ...rest) => name === 'trash.json' ? { version: 1, items: [
        { id: 'one', module: 'core.spaces', kind: 'layer', name: 'Old', payload: { entities: [{ type: 'core:file', data }] } }
    ] } : await readFile?.call(storage.api, name, ...rest);
    const setup = (entity) => {
        const manager = new FileManager(makeGrid({
            network: new NetworkHub().add('local-peer', 'local-key'), storage, userKey: 'local-key', entity,
            cryptoApi: { async verify() { return true; } }
        }));
        t.after(() => manager.destroy());
        return manager;
    };
    const placed = setup({ id: 'placed', type: 'core:file', data });
    assert.equal(await placed._authorizeUploadHash(hash, 'visitor-key', binding), true, 'shared while it is placed');
    const trashed = setup(null);
    for (const space of [binding, { ...binding, layerId: 1 }, { type: 'plaza' }, { ...binding, ownerPublicKey: 'visitor-key' }]) {
        assert.equal(await trashed._authorizeUploadHash(hash, 'visitor-key', space), false);
    }
});

test('persisted inactive object and space component assets remain authorizable', async (t) => {
    const objectHash = 'd'.repeat(64);
    const spaceHash = 'e'.repeat(64);
    const binding = { type: 'personal', ownerPublicKey: 'local-key', layerId: 7 };
    const capability = (hash) => ({
        version: 1,
        data: { type: 'grid-file-share-v1', hash, owner: 'local-key', space: binding },
        signature: `signed-${hash[0]}`,
        signer: 'local-key'
    });
    const asset = (hash, name) => ({
        hash, name, owner: 'local-key', shareCapability: capability(hash)
    });
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: makeStorage(),
        userKey: 'local-key',
        persistedLayers: {
            7: {
                layerInfo: { owner: 'local-key' },
                entities: [{
                    type: 'core:cube',
                    data: { components: [{
                        id: 'inactive-model', type: 'model', version: 1, enabled: true,
                        properties: { asset: asset(objectHash, 'inactive.glb') }
                    }] }
                }],
                components: [{
                    id: 'ambient-audio', type: 'audio-source', version: 1, enabled: true,
                    properties: { asset: asset(spaceHash, 'ambient.mp3') }
                }]
            }
        },
        cryptoApi: { async verify() { return true; } }
    }));
    t.after(() => manager.destroy());

    assert.equal(await manager._authorizeUploadHash(objectHash, 'visitor-key', binding), true);
    assert.equal(await manager._authorizeUploadHash(spaceHash, 'visitor-key', binding), true);
});

test('persisted inactive module artifacts require a signed destination-bound capability', async (t) => {
    const hash = '9'.repeat(64);
    const binding = { type: 'personal', ownerPublicKey: 'local-key', layerId: 7 };
    const artifact = {
        hash,
        name: 'inactive.js',
        mimeType: 'text/javascript'
    };
    const definition = {
        type: 'core:module',
        data: { owner: 'local-key', artifact }
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: makeStorage(),
        userKey: 'local-key',
        persistedLayers: {
            7: {
                layerInfo: { owner: 'local-key' },
                entities: [definition]
            }
        },
        cryptoApi: { async verify() { return true; } }
    }));
    t.after(() => manager.destroy());

    const manifest = manager._findEntityDefinitionManifests(
        [definition], hash
    )[0];
    assert.equal(manifest.owner, 'local-key');
    assert.equal(manifest.assetReference, true);
    assert.equal(await manager._authorizeUploadHash(
        hash, 'visitor-key', binding
    ), false);

    artifact.shareCapability = {
        version: 1,
        data: { type: 'grid-file-share-v1', hash, owner: 'local-key', space: binding },
        signature: 'signed-for-inactive-layer',
        signer: 'local-key'
    };
    assert.equal(await manager._authorizeUploadHash(
        hash, 'visitor-key', binding
    ), true);
    assert.equal(await manager._authorizeUploadHash(hash, 'visitor-key', {
        ...binding, layerId: 8
    }), false);
});

test('a later valid component manifest is not masked by an invalid same-hash manifest', async (t) => {
    const hash = 'f'.repeat(64);
    const binding = { type: 'personal', ownerPublicKey: 'space-owner', layerId: 7 };
    const references = [{
        id: 'component:first', hash, owner: 'local-key', name: 'stale.glb'
    }, {
        id: 'component:second', hash, owner: 'local-key', name: 'shared.glb',
        shareCapability: {
            version: 1,
            data: { type: 'grid-file-share-v1', hash, owner: 'local-key', space: binding },
            signature: 'valid-second',
            signer: 'local-key'
        }
    }];
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: makeStorage(),
        userKey: 'local-key',
        context: { type: 'visiting', owner: 'space-owner', targetLayer: 7 },
        componentReferences: references,
        cryptoApi: { async verify() { return true; } }
    }));
    t.after(() => manager.destroy());
    assert.equal(await manager._authorizeUploadHash(hash, 'requester-key', binding), true);
});

test('runtime and stable references for one component asset count once logically', (t) => {
    const hash = '1'.repeat(64);
    const base = 'component:object:radio:audio-id:asset';
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: makeStorage(),
        userKey: 'local-key',
        componentReferences: [{ id: base, hash, owner: 'local-key' }]
    }));
    t.after(() => manager.destroy());
    manager.registerAssetReference(`${base}:3:2`, { hash, owner: 'local-key' });
    const matches = manager._collectCurrentSpaceFileManifests()
        .filter((manifest) => manifest.hash === hash);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].id, base);
    assert.equal(manager.files.has(`${base}:3:2`), true,
        'the generation reference remains registered for race-safe cleanup');
});

test('blob GC preserves hashes referenced only by persisted Plaza components', async (t) => {
    const hash = '2'.repeat(64);
    const storage = makeStorage();
    storage.api.readFile = async (name) => {
        if (name === 'space_state.json') return { layers: {} };
        if (name === 'plaza_state.json') {
            return {
                entities: [],
                components: [{
                    id: 'plaza-asset', type: 'audio-source', version: 1, enabled: true,
                    properties: { asset: { hash, owner: 'local-key' } }
                }]
            };
        }
        return null;
    };
    storage.api.listFiles = async () => [];
    let kept = null;
    storage.api.gcBlobs = async (hashes) => {
        kept = [...hashes];
        return { deleted: 0, freedBytes: 0 };
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    await manager._runBlobGC();
    assert.equal(kept.includes(hash), true);
});

test('blob GC preserves portable source artifacts on module chips and installed modules', async (t) => {
    const liveHash = '4'.repeat(64);
    const persistedHash = '5'.repeat(64);
    const installedHash = '6'.repeat(64);
    const sessionHash = '7'.repeat(64);
    const storage = makeStorage();
    storage.api.readFile = async (name) => {
        if (name === 'space_state.json') {
            return {
                layers: {
                    0: {
                        entities: [{
                            type: 'core:module',
                            data: { artifact: { hash: persistedHash } }
                        }]
                    }
                }
            };
        }
        if (name === 'plaza_state.json') return { entities: [] };
        return null;
    };
    storage.api.listFiles = async () => [];
    let kept = [];
    storage.api.gcBlobs = async (hashes) => {
        kept = [...hashes];
        return { deleted: 0, freedBytes: 0 };
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        entities: [{
            id: 'live-module-chip',
            type: 'core:module',
            data: { artifact: { hash: liveHash } }
        }],
        installedEntries: [{
            id: 'ext.portable',
            kind: 'code',
            artifact: { hash: installedHash }
        }],
        liveModuleManifests: [{
            id: 'ext.session-portable',
            artifact: { hash: sessionHash }
        }]
    }));
    t.after(() => manager.destroy());

    await manager._runBlobGC();

    assert.equal(kept.includes(liveHash), true);
    assert.equal(kept.includes(persistedHash), true);
    assert.equal(kept.includes(installedHash), true);
    assert.equal(kept.includes(sessionHash), true);
});

test('blob GC preserves installed module artifacts from inactive and legacy profiles', async (t) => {
    const inactiveHash = 'a'.repeat(64);
    const legacyHash = 'b'.repeat(64);
    const defaultHash = 'c'.repeat(64);
    const previousStorage = globalThis.localStorage;
    globalThis.localStorage = makeLocalStorage({
        'grid-profile-inactiveprofile:installedModules': JSON.stringify([{
            id: 'ext.inactive',
            artifact: { hash: inactiveHash }
        }, {
            id: 'ext.duplicate',
            artifact: { hash: inactiveHash }
        }]),
        'grid-dev-profile:installedModules': JSON.stringify([{
            id: 'ext.legacy',
            artifact: { nested: { hash: legacyHash } }
        }]),
        'grid:installedModules': JSON.stringify([{
            id: 'ext.default',
            artifact: { hash: defaultHash }
        }]),
        'grid-profile-inactiveprofile:theme': '{not-json',
        'unrelated:installedModules': '{not-json'
    });
    t.after(() => {
        if (previousStorage === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = previousStorage;
    });

    const storage = makeStorage();
    storage.api.readFile = async (name) => name === 'space_state.json'
        ? { layers: {} }
        : (name === 'plaza_state.json' ? { entities: [] } : null);
    storage.api.listFiles = async () => [];
    let kept = [];
    storage.api.gcBlobs = async (hashes) => {
        kept = [...hashes];
        return { deleted: 0, freedBytes: 0 };
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());

    await manager._runBlobGC();

    assert.equal(kept.filter((hash) => hash === inactiveHash).length, 1);
    assert.equal(kept.includes(legacyHash), true);
    assert.equal(kept.includes(defaultHash), true);
});

test('blob GC fails closed when a profile install record is malformed', async (t) => {
    const previousStorage = globalThis.localStorage;
    globalThis.localStorage = makeLocalStorage({
        'grid-profile-broken:installedModules': '{not-json'
    });
    t.after(() => {
        if (previousStorage === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = previousStorage;
    });

    const storage = makeStorage();
    let gcCalls = 0;
    storage.api.gcBlobs = async () => {
        gcCalls++;
        return { deleted: 0, freedBytes: 0 };
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());

    await manager._runBlobGC();

    assert.equal(gcCalls, 0);
});

test('blob GC preserves hashes referenced only by persisted object templates', async (t) => {
    const hash = '3'.repeat(64);
    const storage = makeStorage();
    storage.api.readFile = async (name) => {
        if (name === 'space_state.json') return { layers: {} };
        if (name === 'plaza_state.json') return { entities: [] };
        if (name === 'object_templates_localkey123456.json') {
            return {
                version: 1,
                templates: [{
                    id: 'template-only-asset',
                    type: 'core:cube',
                    data: {
                        components: [{
                            id: 'model-1',
                            type: 'model',
                            properties: { asset: { hash } }
                        }]
                    }
                }]
            };
        }
        return null;
    };
    storage.api.listFiles = async () => ['object_templates_localkey123456.json'];
    let kept = null;
    storage.api.gcBlobs = async (hashes) => {
        kept = [...hashes];
        return { deleted: 0, freedBytes: 0 };
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());

    await manager._runBlobGC();

    assert.equal(kept.includes(hash), true,
        'durable template stores protect assets without core.inventory loaded');
});

test('large local imports stay queued behind two bounded streaming ingests', async (t) => {
    const storage = makeStorage();
    const pendingStores = [];
    let activeStores = 0;
    let maxActiveStores = 0;
    storage.api.storeBlob = (file, _meta, onProgress, signal) => new Promise((resolve, reject) => {
        activeStores++;
        maxActiveStores = Math.max(maxActiveStores, activeStores);
        onProgress?.({ loaded: Math.floor(file.size / 2), total: file.size });
        const finish = (value) => {
            activeStores--;
            resolve(value);
        };
        const abort = () => {
            activeStores--;
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        };
        signal?.addEventListener('abort', abort, { once: true });
        pendingStores.push({ file, finish });
    });

    const entities = Array.from({ length: 3 }, (_, index) => ({
        id: `local-${index}`,
        type: 'core:file',
        data: { name: `huge-${index}.bin`, state: 'transferring', transient: true },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    }));
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        entities,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());

    for (let index = 0; index < entities.length; index++) {
        const file = new Blob([new Uint8Array(32 + index)]);
        Object.defineProperties(file, {
            name: { value: `huge-${index}.bin` },
            lastModified: { value: 1 }
        });
        manager.files.set(entities[index].id, {
            id: entities[index].id,
            name: file.name,
            size: file.size,
            blob: file,
            preparing: true,
            spaceKey: 'personal:local-key:0'
        });
        manager._queueLocalIngest(entities[index].id, file);
    }

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(pendingStores.length, 2);
    assert.equal(maxActiveStores, 2);
    assert.equal(manager.getTransferSnapshot('local-2')?.state, 'queued');
    assert.equal(manager.getTransferSnapshot('local-0')?.progress, 0.5);

    pendingStores[0].finish({ hash: 'a'.repeat(64) });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(pendingStores.length, 3);
    assert.equal(maxActiveStores, 2);
    assert.equal(entities[0].data.state, 'local');
    assert.equal(entities[0].data.transient, undefined);

    pendingStores[1].finish({ hash: 'b'.repeat(64) });
    pendingStores[2].finish({ hash: 'c'.repeat(64) });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(manager.localIngests.size, 0);
});

test('reference-mode ingest keeps paths private and never retains or copies the source File', async (t) => {
    const storage = makeStorage();
    const hash = 'e'.repeat(64);
    let referenceCalls = 0;
    let copyCalls = 0;
    storage.api.canReferenceLocalFile = (file) => file?.path === '/Volumes/archive/huge.bin';
    storage.api.referenceBlob = async (file, meta, onProgress) => {
        referenceCalls++;
        assert.equal(file.path, '/Volumes/archive/huge.bin');
        assert.equal(meta.origin, 'owned');
        onProgress?.({ loaded: file.size, total: file.size });
        return { hash, size: file.size, storageKind: 'reference' };
    };
    storage.api.storeBlob = async () => {
        copyCalls++;
        return { hash };
    };

    const entity = {
        id: 'referenced-local',
        type: 'core:file',
        data: { name: 'huge.bin', state: 'transferring', transient: true },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const repaired = {
        id: 'older-broken-reference',
        type: 'core:file',
        data: { hash, name: 'huge.bin', state: 'unavailable' },
        updateVisualState(state) { this.data.state = state; }
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        entities: [entity, repaired],
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    manager.policy = normalizeFileDataPolicy({
        referenceLargeLocalFiles: true,
        localReferenceThresholdBytes: 16
    });

    const file = new Blob([new Uint8Array(32)]);
    Object.defineProperties(file, {
        name: { value: 'huge.bin' },
        path: { value: '/Volumes/archive/huge.bin' },
        lastModified: { value: 1 }
    });
    manager.files.set(entity.id, {
        id: entity.id,
        name: file.name,
        size: file.size,
        blob: file,
        preparing: true,
        referenceEligible: true,
        owner: 'local-key',
        spaceKey: 'personal:local-key:0'
    });
    const publicInfo = manager.getFileInfo(entity.id);
    assert.equal('blob' in publicInfo, false);
    assert.equal('path' in publicInfo, false);
    assert.equal('referenceEligible' in publicInfo, false);
    const publicBlob = manager.getFileBlob(entity.id);
    assert.equal(publicBlob.size, file.size);
    assert.equal('path' in publicBlob, false);

    const completed = waitFor(manager, 'file-spawned');
    manager._queueLocalIngest(entity.id, file);
    const event = await completed;
    assert.equal(event.storageKind, 'reference');
    assert.equal(referenceCalls, 1);
    assert.equal(copyCalls, 0);
    assert.equal(manager.files.get(entity.id).blob, null);
    assert.equal(manager.files.get(entity.id).storageKind, 'reference');
    assert.equal(manager.blobsByHash.has(hash), false);
    assert.equal(entity.data.hash, hash);
    assert.equal('path' in entity.data, false);
    assert.equal('storageKind' in entity.data, false);
    assert.equal(repaired.data.state, 'local');
});

test('a direct drop carries its trusted event coordinate into private reference metadata', async (t) => {
    const storage = makeStorage();
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    let resolvePosition;
    manager._getDropPosition = () => new Promise((resolve) => { resolvePosition = resolve; });

    const file = new Blob([new Uint8Array(4)]);
    Object.defineProperties(file, {
        name: { value: 'coordinate.bin' },
        lastModified: { value: 7 }
    });
    let observed = null;
    let dragStoreActive = true;
    manager.spawnFileEntity = async (candidate, position, options) => {
        observed = { candidate, position, options };
        return {};
    };

    const handling = manager._handleDrop({
        clientX: 10,
        clientY: 20,
        timeStamp: 123.5,
        dataTransfer: {
            items: [{
                kind: 'file',
                getAsFile: () => {
                    assert.equal(dragStoreActive, true);
                    return file;
                },
                webkitGetAsEntry: () => {
                    assert.equal(dragStoreActive, true);
                    return { isDirectory: false, fullPath: '/coordinate.bin' };
                }
            }]
        }
    });
    // `_handleDrop` has reached its first await. A real browser protects the
    // data store now; item access after this point would fail.
    dragStoreActive = false;
    resolvePosition({ x: 1, y: 2, z: 3 });
    await handling;

    assert.equal(observed.candidate, file);
    assert.deepEqual(observed.position, { x: 1, y: 2, z: 3 });
    assert.deepEqual(observed.options, {
        referenceEligible: true,
        referencePath: '/coordinate.bin',
        referenceCaptureKey: '123.5:0'
    });
});

test('explicit reference mode fails safely outside desktop instead of silently copying', async (t) => {
    const storage = makeStorage();
    let copyCalls = 0;
    storage.api.canReferenceLocalFile = () => false;
    storage.api.storeBlob = async () => {
        copyCalls++;
        return { hash: 'f'.repeat(64) };
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    manager.policy = normalizeFileDataPolicy({
        referenceLargeLocalFiles: true,
        localReferenceThresholdBytes: 1
    });
    const file = new Blob([new Uint8Array(2)]);
    Object.defineProperty(file, 'name', { value: 'browser-large.bin' });
    await assert.rejects(
        manager._storeFileBlob(file, { referenceEligible: true }),
        /available only in the Grid desktop app/);
    assert.equal(copyCalls, 0);
});

test('a reference request that deduplicates to a managed blob preserves copy mode', async (t) => {
    const storage = makeStorage();
    const hash = 'f'.repeat(64);
    storage.api.canReferenceLocalFile = () => true;
    storage.api.referenceBlob = async () => ({ hash, size: 32, storageKind: 'copy' });
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    manager.policy = normalizeFileDataPolicy({
        referenceLargeLocalFiles: true,
        localReferenceThresholdBytes: 1
    });
    const file = new Blob([new Uint8Array(32)]);
    Object.defineProperty(file, 'name', { value: 'already-managed.bin' });
    const stored = await manager._storeFileBlob(file, { referenceEligible: true });
    assert.equal(stored.storageKind, 'copy');
    assert.equal(manager.blobsByHash.has(hash), false);
});

for (const mode of ['stream', 'legacy', 'reference-dedup']) {
    test(`a ${mode} managed import survives changes to its original file`, async (t) => {
        const directory = await mkdtemp(join(tmpdir(), 'grid-file-cache-'));
        t.after(() => rm(directory, { recursive: true, force: true }));
        const path = join(directory, 'apartment.glb');
        const original = Buffer.from('original model bytes');
        await writeFile(path, original);
        const file = await openAsBlob(path);
        Object.defineProperty(file, 'name', { value: 'apartment.glb' });
        const hash = createHash('sha256').update(original).digest('hex');
        const storage = makeStorage();
        const persist = async () => {
            // Match storage's independent copy rather than retaining the File.
            storage.blobs.set(hash, new Uint8Array(await file.arrayBuffer()));
            return { hash, size: file.size, storageKind: 'copy' };
        };
        storage.api.loadBlob = async () => new Blob([storage.blobs.get(hash)]);
        if (mode === 'legacy') storage.api.saveBlob = async () => { await persist(); return true; };
        else storage.api.storeBlob = persist;
        if (mode === 'reference-dedup') {
            storage.api.canReferenceLocalFile = () => true;
            storage.api.referenceBlob = persist;
        }
        const entity = {
            id: 'copied-model', type: 'core:file',
            data: { name: file.name, state: 'transferring' },
            updateVisualState(state) { this.data.state = state; }
        };
        const manager = new FileManager(makeGrid({
            network: new NetworkHub().add('local-peer', 'local-key'),
            storage, entity, userKey: 'local-key'
        }));
        t.after(() => manager.destroy());
        manager.policy = normalizeFileDataPolicy({
            referenceLargeLocalFiles: mode === 'reference-dedup', localReferenceThresholdBytes: 1
        });
        manager.files.set(entity.id, {
            name: file.name, blob: file, preparing: true, referenceEligible: true
        });
        const completed = waitFor(manager, 'file-spawned');
        manager._queueLocalIngest(entity.id, file);
        await completed;
        await writeFile(path, 'changed source with a different length');
        await assert.rejects(file.arrayBuffer(), /could not be read|not readable|file/i);

        assert.equal(manager.files.get(entity.id).blob, null);
        assert.equal(await (await manager.ensureBlob(entity.id)).text(), original.toString());
        assert.equal(await (await manager.ensureBlob(null, { hash })).text(), original.toString(),
            'components resolve the saved copy by hash too');
        assert.deepEqual(await manager._readBlobChunk(hash, 0, original.length, original.length),
            new Uint8Array(original));
    });
}

test('a stale File-backed Blob from an older session falls back to durable storage', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'grid-stale-blob-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'apartment.glb');
    await writeFile(path, 'original model');
    const stale = new Blob([await openAsBlob(path)]);
    const hash = 'b'.repeat(64);
    const storage = makeStorage();
    let loads = 0;
    storage.api.loadBlob = async () => { loads++; return new Blob(['original model']); };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'), storage, userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    manager.blobsByHash.set(hash, stale);
    manager.files.set('old-file', { hash, blob: stale });
    await writeFile(path, 'source edited after import');

    assert.equal(await (await manager.ensureBlob('old-file')).text(), 'original model');
    assert.equal(manager.files.get('old-file').blob, null);
    assert.notEqual(manager.blobsByHash.get(hash), stale);
    assert.equal(await (await manager.ensureBlob(null, { hash })).text(), 'original model');
    assert.equal(loads, 1, 'the recovered stable Blob is shared');
});

test('a broken owned reference is unavailable and is never auto-downloaded as a peer file', async (t) => {
    const hash = '1'.repeat(64);
    const storage = makeStorage();
    storage.api.getBlobStatus = async () => ({
        storageKind: 'reference',
        referenced: true,
        available: false,
        broken: true,
        reason: 'source-changed'
    });
    const entity = {
        id: 'broken-reference',
        type: 'core:file',
        data: { hash, name: 'moved.bin', size: 8, owner: 'local-key', state: 'unavailable' },
        updateVisualState(state) { this.data.state = state; }
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        entity,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    manager.policy.autoDownload = 'always';
    assert.equal(await manager.maybeAutoDownload(entity.id), false);
    assert.equal(entity.data.state, 'unavailable');
    assert.equal(manager.autoDownloadQueue.size, 0);
});

test('opening a referenced file never turns its viewer Blob into a P2P provider cache', async (t) => {
    const hash = '2'.repeat(64);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const storage = makeStorage();
    let rangeReads = 0;
    storage.api.getBlobStatus = async () => ({
        storageKind: 'reference',
        referenced: true,
        available: true,
        broken: false,
        size: bytes.length
    });
    storage.api.loadBlob = async () => new Blob([bytes]);
    storage.api.loadBlobRange = async (_hash, start, end) => {
        rangeReads++;
        return new Blob([bytes.slice(start, end)]);
    };
    const entity = {
        id: 'viewed-reference',
        type: 'core:file',
        data: { hash, name: 'small.txt', size: bytes.length, mimeType: 'text/plain', state: 'local' }
    };
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        entity,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());

    const viewed = await manager.ensureBlob(entity.id, entity.data);
    assert.equal(await viewed.text(), '\u0001\u0002\u0003\u0004');
    assert.equal(manager.blobsByHash.has(hash), false);
    assert.deepEqual(
        await manager._readBlobChunk(hash, 0, bytes.length, bytes.length),
        bytes);
    assert.equal(rangeReads, 1);
    assert.equal(manager.blobsByHash.has(hash), false);
});

test('a referenced source changed during a range read is never returned to a peer', async (t) => {
    const hash = '3'.repeat(64);
    const bytes = new Uint8Array([9, 8, 7, 6]);
    const storage = makeStorage();
    let statusReads = 0;
    storage.api.getBlobStatus = async () => {
        statusReads++;
        return statusReads === 1
            ? {
                storageKind: 'reference',
                referenced: true,
                available: true,
                broken: false,
                size: bytes.length
            }
            : {
                storageKind: 'missing',
                referenced: true,
                available: false,
                broken: true,
                reason: 'source-changed',
                size: bytes.length
            };
    };
    storage.api.loadBlobRange = async () => new Blob([bytes]);
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());

    assert.equal(await manager._readBlobChunk(hash, 0, bytes.length, bytes.length), null);
    assert.equal(statusReads, 2);
});

test('a dropped directory appears before its large child finishes streaming', async (t) => {
    const storage = makeStorage();
    let finishStore;
    storage.api.storeBlob = (file, _meta, onProgress, signal) => new Promise((resolve, reject) => {
        onProgress?.({ loaded: Math.floor(file.size / 2), total: file.size });
        finishStore = resolve;
        signal?.addEventListener('abort', () => reject(
            Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());

    const file = new Blob([new Uint8Array(64)], { type: 'application/octet-stream' });
    Object.defineProperties(file, {
        name: { value: 'inside.bin' },
        lastModified: { value: 2 }
    });
    let read = false;
    const entry = {
        name: 'huge-folder',
        createReader: () => ({
            readEntries(callback) {
                if (read) callback([]);
                else {
                    read = true;
                    callback([{
                        name: file.name,
                        isDirectory: false,
                        file: (resolve) => resolve(file)
                    }]);
                }
            }
        })
    };

    manager.bobImportedFiles = false;
    const entity = await manager.spawnDirectoryEntity(entry, { x: 0, y: 1, z: 0 });
    assert.equal(entity.data.bob, false);
    manager.bobImportedFiles = true;
    assert.equal(entity.data.preparing, true);
    assert.equal(entity.data.transient, true);
    assert.deepEqual(entity.data.children, []);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(typeof finishStore, 'function');
    assert.equal(manager.getTransferSnapshot(entity.id)?.progress, 0.5);

    const completed = waitFor(manager, 'directory-spawned');
    finishStore({ hash: 'd'.repeat(64) });
    const result = await completed;
    assert.equal(result.fileCount, 1);
    assert.equal(entity.data.preparing, false);
    assert.equal(entity.data.transient, undefined);
    assert.equal(entity.data.children[0].bob, false, 'keep the drop-time setting during streaming');
    assert.equal(entity.data.children[0].name, 'inside.bin');
    assert.equal(entity.data.children[0].hash, 'd'.repeat(64));
});

test('directory ingest ignores Finder .DS_Store metadata', async (t) => {
    const storage = makeStorage();
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    const storedNames = [];
    manager._storeFileBlob = async (file) => {
        storedNames.push(file.name);
        return { hash: 'a'.repeat(64) };
    };
    manager._createShareCapability = async () => null;
    const file = new Blob(['hello']);
    Object.defineProperties(file, {
        name: { value: 'note.txt' },
        lastModified: { value: 1 }
    });
    let read = false;
    const entry = {
        createReader: () => ({
            readEntries(callback) {
                if (read) callback([]);
                else {
                    read = true;
                    callback([
                        {
                            name: '.DS_Store',
                            isDirectory: false,
                            file: () => assert.fail('.DS_Store should not be opened')
                        },
                        {
                            name: 'note.txt',
                            isDirectory: false,
                            file: (resolve) => resolve(file)
                        }
                    ]);
                }
            }
        })
    };
    const stats = {
        files: 0,
        stored: 0,
        skipped: 0,
        referenceSkipped: 0,
        totalBytes: 0,
        completedBytes: 0
    };

    const children = await manager._ingestDirectoryEntry(entry, stats, {
        owner: 'local-key',
        rollbackCandidates: []
    });

    assert.deepEqual(storedNames, ['note.txt']);
    assert.deepEqual(children.map((child) => child.name), ['note.txt']);
    assert.equal(stats.files, 1);
    assert.equal(stats.skipped, 0);
});

test('core.files reload reuses an in-flight direct storage operation and commits once', async (t) => {
    const storage = makeStorage();
    let storeCalls = 0;
    let releaseCalls = 0;
    let finishStore;
    let storageSignal;
    storage.api.releaseLocalFileReference = () => { releaseCalls++; return true; };
    storage.api.storeBlob = (_file, _meta, onProgress, signal) => {
        storeCalls++;
        storageSignal = signal;
        onProgress?.({ loaded: 7, total: 14 });
        return new Promise((resolve) => { finishStore = resolve; });
    };
    const grid = makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    });
    const first = new FileManager(grid);
    let replacement = null;
    t.after(() => replacement?.destroy());

    const file = new Blob([new Uint8Array(14)]);
    Object.defineProperties(file, {
        name: { value: 'reload-direct.bin' },
        lastModified: { value: 3 }
    });
    const entity = await first.spawnFileEntity(file, { x: 0, y: 1, z: 0 });
    const ingest = first.localIngests.get(entity.id);
    const originalController = ingest.controller;
    const originalWork = ingest.workPromise;
    assert.equal(storeCalls, 1);
    assert.equal(first.getTransferSnapshot(entity.id).progress, 0.5);

    first.destroy({ reloading: true });
    assert.equal(storageSignal.aborted, false);
    assert.equal(releaseCalls, 0);

    replacement = new FileManager(grid);
    replacement.files = first.files;
    replacement.blobsByHash = first.blobsByHash;
    replacement.localIngests = first.localIngests;
    ingest.state = 'queued';
    ingest.progressListener = null;
    replacement._drainLocalIngestQueue();
    assert.equal(storeCalls, 1);
    assert.equal(ingest.controller, originalController);
    assert.equal(ingest.workPromise, originalWork);

    const completed = waitFor(replacement, 'file-spawned');
    finishStore({ hash: '4'.repeat(64), size: file.size, storageKind: 'copy' });
    const event = await completed;
    assert.equal(event.hash, '4'.repeat(64));
    assert.equal(entity.data.hash, '4'.repeat(64));
    assert.equal(entity.data.preparing, false);
    assert.equal(entity.data.transient, undefined);
    assert.equal(replacement.localIngests.has(entity.id), false);
    assert.equal(storeCalls, 1);
    assert.equal(releaseCalls, 1);
});

test('core.files reload adopts a pending entity spawn without deleting shared file state', async (t) => {
    const storage = makeStorage();
    let storeCalls = 0;
    let finishStore;
    storage.api.storeBlob = () => {
        storeCalls++;
        return new Promise((resolve) => { finishStore = resolve; });
    };
    const grid = makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    });
    const entities = grid.modules.get('core.entities').api;
    const originalSpawn = entities.spawn;
    let releaseSpawn;
    const spawnGate = new Promise((resolve) => { releaseSpawn = resolve; });
    entities.spawn = async (...args) => {
        await spawnGate;
        return await originalSpawn(...args);
    };

    const first = new FileManager(grid);
    let replacement = null;
    t.after(() => replacement?.destroy());
    const file = new Blob(['pending-spawn']);
    Object.defineProperties(file, {
        name: { value: 'pending-spawn.bin' },
        lastModified: { value: 4 }
    });
    const originalSpawnCall = first.spawnFileEntity(file, { x: 0, y: 1, z: 0 });
    await new Promise((resolve) => setImmediate(resolve));
    const [[fileId, fileData]] = [...first.files];
    assert.ok(fileData.spawnPromise);
    assert.equal(first.localIngests.size, 0);

    first.destroy({ reloading: true });
    replacement = new FileManager(grid);
    replacement.files = first.files;
    replacement.blobsByHash = first.blobsByHash;
    replacement.localIngests = first.localIngests;
    replacement._adoptPendingFileSpawn(fileId, fileData);
    const completed = waitFor(replacement, 'file-spawned');

    releaseSpawn();
    const entity = await originalSpawnCall;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(entity.id, fileId);
    assert.equal(replacement.files.get(fileId), fileData);
    assert.equal(grid.modules.get('core.entities').api.get(fileId), entity);
    assert.equal(storeCalls, 1);

    finishStore({ hash: 'a'.repeat(64), size: file.size, storageKind: 'copy' });
    await completed;
    assert.equal(entity.data.hash, 'a'.repeat(64));
    assert.equal(entity.data.preparing, false);
    assert.equal(replacement.files.get(fileId).preparing, false);
});

test('core.files reload adopts a pending directory entity spawn', async (t) => {
    const storage = makeStorage();
    let storeCalls = 0;
    let finishStore;
    storage.api.storeBlob = () => {
        storeCalls++;
        return new Promise((resolve) => { finishStore = resolve; });
    };
    const grid = makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    });
    const entities = grid.modules.get('core.entities').api;
    const originalSpawn = entities.spawn;
    let releaseSpawn;
    const spawnGate = new Promise((resolve) => { releaseSpawn = resolve; });
    entities.spawn = async (...args) => {
        await spawnGate;
        return await originalSpawn(...args);
    };

    const file = new Blob(['pending-directory-child']);
    Object.defineProperties(file, {
        name: { value: 'child.bin' },
        lastModified: { value: 5 }
    });
    let read = false;
    const entry = {
        name: 'pending-directory',
        createReader: () => ({
            readEntries(callback) {
                if (read) callback([]);
                else {
                    read = true;
                    callback([{
                        name: file.name,
                        isDirectory: false,
                        file: (resolve) => resolve(file)
                    }]);
                }
            }
        })
    };

    const first = new FileManager(grid);
    let replacement = null;
    t.after(() => replacement?.destroy());
    const originalSpawnCall = first.spawnDirectoryEntity(entry, { x: 0, y: 1, z: 0 });
    await new Promise((resolve) => setImmediate(resolve));
    const [[dirId, pending]] = [...first.pendingDirectorySpawns];
    assert.ok(pending.spawnPromise);
    assert.equal(first.localIngests.size, 0);

    first.destroy({ reloading: true });
    replacement = new FileManager(grid);
    replacement.pendingDirectorySpawns = first.pendingDirectorySpawns;
    replacement.localIngests = first.localIngests;
    replacement._adoptPendingDirectorySpawn(pending);
    const completed = waitFor(replacement, 'directory-spawned');

    releaseSpawn();
    const entity = await originalSpawnCall;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(entity.id, dirId);
    assert.equal(grid.modules.get('core.entities').api.get(dirId), entity);
    assert.equal(replacement.pendingDirectorySpawns.size, 0);
    assert.equal(storeCalls, 1);

    finishStore({ hash: 'b'.repeat(64), size: file.size, storageKind: 'copy' });
    await completed;
    assert.equal(entity.data.preparing, false);
    assert.equal(entity.data.children[0].hash, 'b'.repeat(64));
});

test('core.files reload reuses an in-flight directory worker and commits its children', async (t) => {
    const storage = makeStorage();
    let storeCalls = 0;
    let finishStore;
    storage.api.storeBlob = () => {
        storeCalls++;
        return new Promise((resolve) => { finishStore = resolve; });
    };
    const grid = makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    });
    const first = new FileManager(grid);
    let replacement = null;
    t.after(() => replacement?.destroy());

    const file = new Blob(['directory-child']);
    Object.defineProperties(file, {
        name: { value: 'child.bin' },
        lastModified: { value: 4 }
    });
    let read = false;
    const entry = {
        name: 'reload-directory',
        createReader: () => ({
            readEntries(callback) {
                if (read) callback([]);
                else {
                    read = true;
                    callback([{
                        name: file.name,
                        isDirectory: false,
                        file: (resolve) => resolve(file)
                    }]);
                }
            }
        })
    };
    const entity = await first.spawnDirectoryEntity(entry, { x: 0, y: 1, z: 0 });
    await new Promise((resolve) => setImmediate(resolve));
    const ingest = first.localIngests.get(entity.id);
    const originalController = ingest.controller;
    const originalWork = ingest.workPromise;
    assert.equal(storeCalls, 1);

    first.destroy({ reloading: true });
    assert.equal(originalController.signal.aborted, false);
    replacement = new FileManager(grid);
    replacement.files = first.files;
    replacement.blobsByHash = first.blobsByHash;
    replacement.localIngests = first.localIngests;
    ingest.state = 'queued';
    ingest.progressListener = null;
    replacement._drainLocalIngestQueue();
    assert.equal(storeCalls, 1);
    assert.equal(ingest.controller, originalController);
    assert.equal(ingest.workPromise, originalWork);

    const completed = waitFor(replacement, 'directory-spawned');
    finishStore({ hash: '5'.repeat(64), size: file.size, storageKind: 'copy' });
    await completed;
    assert.equal(entity.data.preparing, false);
    assert.equal(entity.data.children.length, 1);
    assert.equal(entity.data.children[0].hash, '5'.repeat(64));
    assert.equal(replacement.localIngests.has(entity.id), false);
    assert.equal(storeCalls, 1);
});

test('real files unload aborts local ingest, releases authority, and rolls back late storage', async () => {
    const storage = makeStorage();
    const hash = '6'.repeat(64);
    let finishStore;
    let storageSignal;
    let cancelCalls = 0;
    let finishGc;
    const gcCalled = new Promise((resolve) => { finishGc = resolve; });
    const gcCalls = [];
    storage.api.storeBlob = (_file, _meta, _onProgress, signal) => {
        storageSignal = signal;
        return new Promise((resolve) => { finishStore = resolve; });
    };
    storage.api.cancelLocalFileReference = () => { cancelCalls++; return true; };
    storage.api.readFile = async () => ({ layers: {} });
    storage.api.listFiles = async () => [];
    storage.api.gcBlobs = async (keep, options) => {
        gcCalls.push({ keep: [...keep], options: structuredClone(options) });
        finishGc();
        return { deleted: options.rollback.length };
    };
    const grid = makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key'
    });
    const manager = new FileManager(grid);
    const file = new Blob(['late-storage']);
    Object.defineProperties(file, {
        name: { value: 'late-storage.bin' },
        lastModified: { value: 5 }
    });
    const entity = await manager.spawnFileEntity(file, { x: 0, y: 1, z: 0 });

    manager.destroy();
    assert.equal(storageSignal.aborted, true);
    assert.equal(cancelCalls, 1);
    assert.equal(manager.files.has(entity.id), false);
    assert.equal(grid.modules.get('core.entities').api.get(entity.id), null);

    finishStore({
        hash,
        size: file.size,
        storageKind: 'copy',
        rollbackToken: 'late-storage-generation'
    });
    await gcCalled;
    assert.equal(gcCalls.length, 1);
    assert.deepEqual(gcCalls[0].options, {
        rollback: [{ hash, rollbackToken: 'late-storage-generation' }]
    });
    assert.equal(gcCalls[0].keep.includes(hash), false);
});

test('real files unload removes prepared storage from keep before rollback', async () => {
    const storage = makeStorage();
    const hash = 'c'.repeat(64);
    let releaseSignature;
    let signingStartedResolve;
    const signingStarted = new Promise((resolve) => { signingStartedResolve = resolve; });
    let finishGc;
    const gcCalled = new Promise((resolve) => { finishGc = resolve; });
    const gcCalls = [];
    storage.api.storeBlob = async () => ({
        hash,
        size: 8,
        storageKind: 'copy',
        rollbackToken: 'prepared-storage-generation'
    });
    storage.api.readFile = async () => ({ layers: {} });
    storage.api.listFiles = async () => [];
    storage.api.gcBlobs = async (keep, options) => {
        gcCalls.push({ keep: [...keep], options: structuredClone(options) });
        finishGc();
        return { deleted: options.rollback.length };
    };
    const grid = makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        cryptoApi: {
            sign: async (data) => {
                signingStartedResolve();
                await new Promise((resolve) => { releaseSignature = resolve; });
                return { data, signer: 'local-key', signature: 'signed' };
            }
        }
    });
    const manager = new FileManager(grid);
    const file = new Blob(['prepared']);
    Object.defineProperties(file, {
        name: { value: 'prepared.bin' },
        lastModified: { value: 6 }
    });
    const entity = await manager.spawnFileEntity(file, { x: 0, y: 1, z: 0 });
    await signingStarted;
    assert.equal(manager.files.get(entity.id).preparedStorage.hash, hash);

    manager.destroy();
    await gcCalled;
    releaseSignature();
    assert.equal(gcCalls.length, 1);
    assert.deepEqual(gcCalls[0].options, {
        rollback: [{ hash, rollbackToken: 'prepared-storage-generation' }]
    });
    assert.equal(gcCalls[0].keep.includes(hash), false);
});

test('cancelled direct and directory ingests roll back only opaque storage generations', async (t) => {
    const makeGcStorage = () => {
        const storage = makeStorage();
        const calls = [];
        const waiters = [];
        storage.api.readFile = async () => ({ layers: {} });
        storage.api.listFiles = async () => [];
        storage.api.gcBlobs = async (keep, options) => {
            calls.push({ keep: [...keep], options: structuredClone(options) });
            waiters.shift()?.();
            return { deleted: options.rollback.length };
        };
        return {
            storage,
            calls,
            nextGc: () => new Promise((resolve) => waiters.push(resolve))
        };
    };

    const directHarness = makeGcStorage();
    const directHash = '7'.repeat(64);
    let releaseSignature;
    let signingStartedResolve;
    const signingStarted = new Promise((resolve) => { signingStartedResolve = resolve; });
    directHarness.storage.api.storeBlob = async () => ({
        hash: directHash,
        size: 8,
        storageKind: 'copy',
        created: true,
        rollbackToken: 'direct-generation-token'
    });
    const directManager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: directHarness.storage,
        userKey: 'local-key',
        cryptoApi: {
            sign: async (data) => {
                signingStartedResolve();
                await new Promise((resolve) => { releaseSignature = resolve; });
                return { data, signer: 'local-key', signature: 'signed' };
            }
        }
    }));
    t.after(() => directManager.destroy());
    const directFile = new Blob(['direct!!']);
    Object.defineProperties(directFile, {
        name: { value: 'direct.bin' },
        lastModified: { value: 1 }
    });
    const directEntity = await directManager.spawnFileEntity(
        directFile, { x: 0, y: 1, z: 0 });
    await signingStarted;
    const directGc = directHarness.nextGc();
    assert.equal(await directManager.cancelTransfer(directEntity.id), true);
    await directGc;
    releaseSignature();
    assert.deepEqual(directHarness.calls[0].options, {
        rollback: [{ hash: directHash, rollbackToken: 'direct-generation-token' }]
    });
    assert.equal(directHarness.calls[0].keep.includes(directHash), false);

    const directoryHarness = makeGcStorage();
    const directoryHash = '8'.repeat(64);
    let secondStartedResolve;
    const secondStarted = new Promise((resolve) => { secondStartedResolve = resolve; });
    directoryHarness.storage.api.storeBlob = async (file, _meta, _onProgress, signal) => {
        if (file.name === 'one.bin') {
            return {
                hash: directoryHash,
                size: file.size,
                storageKind: 'copy',
                created: true,
                rollbackToken: 'directory-generation-token'
            };
        }
        secondStartedResolve();
        await new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(
                Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
    };
    const directoryManager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: directoryHarness.storage,
        userKey: 'local-key'
    }));
    t.after(() => directoryManager.destroy());
    const files = ['one.bin', 'two.bin'].map((name) => {
        const file = new Blob([name]);
        Object.defineProperties(file, {
            name: { value: name },
            lastModified: { value: 1 }
        });
        return file;
    });
    let read = false;
    const entry = {
        name: 'cancel-folder',
        createReader: () => ({
            readEntries(callback) {
                if (read) callback([]);
                else {
                    read = true;
                    callback(files.map((file) => ({
                        name: file.name,
                        isDirectory: false,
                        file: (resolve) => resolve(file)
                    })));
                }
            }
        })
    };
    const directoryEntity = await directoryManager.spawnDirectoryEntity(
        entry, { x: 0, y: 1, z: 0 });
    await secondStarted;
    const directoryGc = directoryHarness.nextGc();
    assert.equal(await directoryManager.cancelTransfer(directoryEntity.id), true);
    await directoryGc;
    assert.deepEqual(directoryHarness.calls[0].options, {
        rollback: [{ hash: directoryHash, rollbackToken: 'directory-generation-token' }]
    });
    assert.equal(directoryHarness.calls[0].keep.includes(directoryHash), false);
});

test('folder import skips reference-sized children and copies smaller siblings', async (t) => {
    const storage = makeStorage();
    const copied = [];
    let referenceCalls = 0;
    storage.api.storeBlob = async (file) => {
        copied.push(file.name);
        return {
            hash: file.name === 'small.bin' ? '1'.repeat(64) : '2'.repeat(64),
            size: file.size,
            storageKind: 'copy'
        };
    };
    storage.api.canReferenceLocalFile = () => true;
    storage.api.referenceBlob = async () => {
        referenceCalls++;
        return { hash: '3'.repeat(64), storageKind: 'reference' };
    };
    const notifications = [];
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        userKey: 'local-key',
        notifications
    }));
    t.after(() => manager.destroy());
    manager.policy = normalizeFileDataPolicy({
        referenceLargeLocalFiles: true,
        localReferenceThresholdBytes: 8
    });

    const small = new Blob([new Uint8Array(4)]);
    const large = new Blob([new Uint8Array(8)]);
    Object.defineProperties(small, {
        name: { value: 'small.bin' }, lastModified: { value: 1 }
    });
    Object.defineProperties(large, {
        name: { value: 'large.bin' }, lastModified: { value: 1 }
    });
    const files = [small, large];
    const entry = {
        name: 'mixed-folder',
        createReader() {
            let read = false;
            return {
                readEntries(callback) {
                    if (read) callback([]);
                    else {
                        read = true;
                        callback(files.map((file) => ({
                            name: file.name,
                            isDirectory: false,
                            file: (resolve) => resolve(file)
                        })));
                    }
                }
            };
        }
    };

    const completed = waitFor(manager, 'directory-spawned');
    const entity = await manager.spawnDirectoryEntity(entry, { x: 0, y: 1, z: 0 });
    const event = await completed;
    assert.deepEqual(copied, ['small.bin']);
    assert.equal(referenceCalls, 0);
    assert.equal(event.fileCount, 2);
    assert.deepEqual(entity.data.children.map((child) => child.name), ['small.bin']);
    assert.match(notifications.at(-1)?.message || '', /skipped 1 large file/i);
    assert.match(notifications.at(-1)?.message || '', /drop individually/i);
});

// A folder whose spawn loop is still running owns entities that exist in the
// scene but are not yet listed in childEntities. Collapsing or destroying the
// folder has to account for them, or they stay in the world forever with
// nothing left to despawn them.
function makePendingFolder(children) {
    const spawned = [];
    const removed = [];
    const pending = [];
    const directory = Object.assign(Object.create(DirectoryEntity.prototype), {
        id: 'pending-expand-folder',
        data: { name: 'Pending', owner: 'local-key' },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        children,
        childEntities: [],
        childContainer: new THREE.Group(),
        platform: null,
        platformGrid: null,
        expanded: true,
        _emit() {},
        grid: {
            modules: {
                get: (id) => id === 'core.entities'
                    ? {
                        api: {
                            remove: (entityId) => removed.push(entityId),
                            spawn: (type, data) => new Promise((resolve) => {
                                const entity = { id: `spawned-${spawned.length}` };
                                spawned.push({ type, data, entity });
                                pending.push(() => resolve(entity));
                            })
                        }
                    }
                    : null
            }
        }
    });
    // Settle the spawn the loop is currently waiting on.
    const settle = async () => {
        pending.shift()?.();
        await new Promise((resolve) => setImmediate(resolve));
    };
    return { directory, spawned, removed, settle };
}

test('collapsing a folder mid-expand removes the child that spawns late', async () => {
    const { directory, spawned, removed, settle } = makePendingFolder([
        { cid: 'a', name: 'a.txt' },
        { cid: 'b', name: 'b.txt' },
        { cid: 'c', name: 'c.txt' }
    ]);

    const expansion = directory.expand();
    await settle(); // first child lands while the folder is still open
    assert.deepEqual(directory.childEntities, ['spawned-0']);
    assert.equal(spawned.length, 2, 'the second child is already in flight');

    directory.expanded = false;
    directory.collapse();
    assert.deepEqual(removed, ['spawned-0'],
        'collapse despawns what the loop had already handed over');

    await settle(); // the in-flight child resolves onto a collapsed folder
    await expansion;

    assert.equal(spawned.length, 2, 'the superseded loop stops spawning');
    assert.deepEqual(removed, ['spawned-0', 'spawned-1'],
        'the child that finished after the collapse is removed too');
    assert.deepEqual(directory.childEntities, []);
});

test('destroying a folder mid-expand leaves no orphaned children', async () => {
    const { directory, spawned, removed, settle } = makePendingFolder([
        { cid: 'a', name: 'a.txt' },
        { cid: 'b', name: 'b.txt' },
        { cid: 'c', name: 'c.txt' }
    ]);

    const expansion = directory.expand();
    await settle();
    assert.deepEqual(directory.childEntities, ['spawned-0']);

    directory.onDestroy();
    await settle();
    await expansion;

    assert.equal(spawned.length, 2, 'no child spawns onto a destroyed folder');
    assert.deepEqual(removed, ['spawned-0', 'spawned-1']);
    assert.deepEqual(directory.childEntities, []);
    assert.equal(directory.platform, null);

    // A re-expand after destroy would rebuild the platform and repopulate the
    // scene from a folder core.entities has already dropped.
    await directory.expand();
    assert.equal(spawned.length, 2);
    assert.equal(directory.platform, null);
});

test('overlapping folder refreshes spawn each child exactly once', async () => {
    const children = [{ cid: 'a', name: 'a.txt' }, { cid: 'b', name: 'b.txt' }];
    const { directory, spawned, removed, settle } = makePendingFolder(children);
    directory.updateCountLabel = () => {};

    const expansion = directory.expand();
    await settle();

    // Two adds land back to back while the first expansion is still spawning:
    // unserialized refreshes would interleave and duplicate the metadata.
    children.push({ cid: 'c', name: 'c.txt' });
    const first = directory._refreshExpanded();
    children.push({ cid: 'd', name: 'd.txt' });
    const second = directory._refreshExpanded();

    for (let i = 0; i < 12; i++) await settle();
    await Promise.all([expansion, first, second]);

    const live = spawned
        .filter(({ entity }) => !removed.includes(entity.id))
        .map(({ data }) => data.childId);
    assert.deepEqual(live, ['a', 'b', 'c', 'd'],
        'the last refresh owns the platform, with no leftovers from earlier runs');
    assert.deepEqual(
        directory.childEntities,
        spawned.filter(({ entity }) => !removed.includes(entity.id))
            .map(({ entity }) => entity.id),
        'every live child is tracked for despawn');
});

test('automatic downloads emit terminal events for unreachable and cached providers', async (t) => {
    const unreachable = {
        id: 'unreachable-auto-file',
        type: 'core:file',
        data: {
            name: 'unreachable.mp4',
            size: 10,
            hash: '4'.repeat(64),
            owner: 'missing-provider-key',
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; }
    };
    const unreachableManager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: makeStorage(),
        entity: unreachable,
        userKey: 'local-key'
    }));
    t.after(() => unreachableManager.destroy());
    unreachableManager.policy.autoDownload = 'always';
    const unavailable = waitFor(unreachableManager, 'transfer-unavailable');

    assert.equal(await unreachableManager.maybeAutoDownload(unreachable.id), true);
    const unavailableEvent = await unavailable;
    assert.equal(unavailableEvent.fileId, unreachable.id);
    assert.equal(unavailableEvent.state, 'unavailable');
    assert.equal(unavailableEvent.reason, 'provider-unreachable');

    const cachedHash = '5'.repeat(64);
    const cachedStorage = makeStorage();
    cachedStorage.blobs.set(cachedHash, new Uint8Array([1, 2, 3]));
    const cached = {
        id: 'cached-auto-file',
        type: 'core:file',
        data: {
            name: 'cached.mp4',
            size: 3,
            hash: cachedHash,
            owner: 'missing-provider-key',
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; }
    };
    const cachedManager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: cachedStorage,
        entity: cached,
        userKey: 'local-key'
    }));
    t.after(() => cachedManager.destroy());
    cachedManager.policy.autoDownload = 'always';
    const completed = waitFor(cachedManager, 'transfer-complete');

    assert.equal(await cachedManager.maybeAutoDownload(cached.id), true);
    const completedEvent = await completed;
    assert.equal(completedEvent.fileId, cached.id);
    assert.equal(completedEvent.state, 'available');
    assert.equal(cached.data.state, 'local');
});

test('same-hash entities joined during transfer startup share early terminal states', async (t) => {
    const makeEntities = (hash) => ['first', 'joined'].map((id) => ({
        id: `${id}-${hash[0]}`,
        type: 'core:file',
        data: {
            name: `${id}.mp4`, size: 3, hash,
            owner: 'provider-key', state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; }
    }));
    const runJoinedStartup = async ({ hash, storage, terminalEvent, terminalState }) => {
        const entities = makeEntities(hash);
        const manager = new FileManager(makeGrid({
            network: new NetworkHub().add('local-peer', 'local-key'),
            storage,
            entities,
            userKey: 'local-key'
        }));
        t.after(() => manager.destroy());

        let releaseBlobCheck;
        let blobCheckStartedResolve;
        const blobCheckStarted = new Promise((resolve) => { blobCheckStartedResolve = resolve; });
        const originalHasBlobFor = manager.hasBlobFor.bind(manager);
        manager.hasBlobFor = async (...args) => {
            blobCheckStartedResolve();
            await new Promise((resolve) => { releaseBlobCheck = resolve; });
            return await originalHasBlobFor(...args);
        };

        const terminal = waitFor(manager, terminalEvent);
        const firstStart = manager.requestTransfer(entities[0].id, 'provider-key');
        await blobCheckStarted;
        const joinedStart = await manager.requestTransfer(entities[1].id, 'provider-key');
        assert.equal(joinedStart.shared, true);
        releaseBlobCheck();
        const [result, snapshot] = await Promise.all([firstStart, terminal]);

        assert.deepEqual(snapshot.fileIds, entities.map(({ id }) => id));
        assert.deepEqual(entities.map(({ data }) => data.state), [terminalState, terminalState]);
        return result;
    };

    const cachedHash = '7'.repeat(64);
    const cachedStorage = makeStorage();
    cachedStorage.blobs.set(cachedHash, new Uint8Array([1, 2, 3]));
    const cachedResult = await runJoinedStartup({
        hash: cachedHash,
        storage: cachedStorage,
        terminalEvent: 'transfer-complete',
        terminalState: 'local'
    });
    assert.equal(cachedResult.cached, true);

    const unavailableHash = '8'.repeat(64);
    const unavailableStorage = makeStorage();
    unavailableStorage.api.getBlobStatus = async () => ({
        referenced: true,
        available: false,
        reason: 'referenced-source-unavailable'
    });
    const unavailableResult = await runJoinedStartup({
        hash: unavailableHash,
        storage: unavailableStorage,
        terminalEvent: 'transfer-unavailable',
        terminalState: 'unavailable'
    });
    assert.equal(unavailableResult.ok, false);
    assert.equal(unavailableResult.reason, 'referenced-source-unavailable');
});

test('automatic download admission ignores history and joins same-hash active transfers', async (t) => {
    const hash = '6'.repeat(64);
    const entities = [
        {
            id: 'historical-autoplay-video',
            type: 'core:file',
            data: {
                name: 'historical.mp4', size: 10, hash,
                owner: 'provider-key', state: 'remote'
            },
            updateVisualState(state) { this.data.state = state; }
        },
        {
            id: 'same-hash-autoplay-video',
            type: 'core:file',
            data: {
                name: 'same-hash.mp4', size: 10, hash,
                owner: 'provider-key', state: 'remote'
            },
            updateVisualState(state) { this.data.state = state; }
        }
    ];
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: makeStorage(),
        entities,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    manager.policy.autoDownload = 'always';

    manager.transfersByHash.set(hash, {
        requestId: 'failed-history',
        fileId: entities[0].id,
        fileIds: [entities[0].id],
        hash,
        provider: 'provider-key',
        automatic: true,
        state: 'failed',
        error: 'provider-unreachable',
        size: 10,
        updatedAt: Date.now()
    });
    manager._drainAutoDownloadQueue = async () => {};

    assert.equal(await manager.maybeAutoDownload(entities[0].id), true);
    assert.equal(manager.autoDownloadQueue.has(entities[0].id), true,
        'a terminal history record must not masquerade as an active admission');

    manager.autoDownloadQueue.clear();
    const active = {
        requestId: 'active-same-hash',
        fileId: entities[0].id,
        fileIds: [entities[0].id],
        hash,
        provider: 'provider-key',
        automatic: true,
        state: 'downloading',
        size: 10,
        updatedAt: Date.now()
    };
    manager.transfersByHash.set(hash, active);

    assert.equal(await manager.maybeAutoDownload(entities[1].id), true);
    assert.deepEqual(active.fileIds, [entities[0].id, entities[1].id]);
    assert.equal(entities[1].data.state, 'transferring');
    assert.equal(manager.autoDownloadQueue.size, 0);
});

test('automatic downloads queue after two active transfers', async (t) => {
    const entities = Array.from({ length: 3 }, (_, index) => ({
        id: `remote-${index}`,
        type: 'core:file',
        data: {
            name: `remote-${index}.bin`,
            size: 10,
            hash: String(index + 1).repeat(64),
            owner: 'provider-key',
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; }
    }));
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage: makeStorage(),
        entities,
        userKey: 'local-key'
    }));
    t.after(() => manager.destroy());
    manager.policy.autoDownload = 'always';

    const started = [];
    manager.requestTransfer = async (fileId, provider, { automatic } = {}) => {
        const entity = entities.find((item) => item.id === fileId);
        started.push(fileId);
        const transfer = {
            requestId: `request-${fileId}`,
            fileId,
            fileIds: [fileId],
            hash: entity.data.hash,
            provider,
            automatic,
            state: 'downloading',
            receivedSet: new Set(),
            receivedBytes: 0,
            total: 1,
            size: entity.data.size,
            chunkSize: CHUNK_BYTES,
            startedAt: Date.now(),
            updatedAt: Date.now()
        };
        manager.transfers.set(transfer.requestId, transfer);
        manager.transfersByHash.set(transfer.hash, transfer);
        return { ok: true, requestId: transfer.requestId };
    };

    await Promise.all(entities.map((entity) => manager.maybeAutoDownload(entity.id)));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(started, ['remote-0', 'remote-1']);
    assert.equal(manager.autoDownloadQueue.size, 1);
    assert.equal(manager.getTransferSnapshot('remote-2')?.state, 'queued');

    // A slot frees when a transfer reaches a terminal state, which is what
    // _completeTransfer/_failTransfer do — the record stays in transfersByHash
    // as history, and that is the map the shared concurrency count reads.
    manager.transfers.delete('request-remote-0');
    manager.transfersByHash.get(entities[0].data.hash).state = 'available';
    await manager._drainAutoDownloadQueue();
    assert.deepEqual(started, ['remote-0', 'remote-1', 'remote-2']);
    assert.equal(manager.autoDownloadQueue.size, 0);
});

test('large transfer pulls one bounded chunk at a time and resumes a durable partial', async (t) => {
    const bytes = new Uint8Array(CHUNK_BYTES + 37);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff;
    const hash = createHash('sha256').update(bytes).digest('hex');
    const fileId = 'remote-large-file';
    const providerKey = 'provider-public-key';
    const requesterKey = 'requester-public-key';
    const entity = {
        id: fileId,
        type: 'core:file',
        data: {
            id: fileId,
            name: 'large.bin',
            size: bytes.byteLength + 123,
            hash,
            owner: providerKey,
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const expandedDirectoryView = {
        id: 'runtime-expanded-child',
        type: 'core:file',
        data: {
            name: 'large.bin',
            size: bytes.byteLength + 123,
            hash,
            owner: providerKey,
            state: 'remote',
            transient: true,
            childId: fileId
        },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const providerEntity = {
        id: 'provider-large-file',
        type: 'core:file',
        data: {
            id: 'provider-large-file',
            name: 'large.bin',
            size: bytes.byteLength,
            hash,
            owner: providerKey,
            state: 'local'
        }
    };

    const hub = new NetworkHub();
    const providerStorage = makeStorage();
    const requesterStorage = makeStorage();
    const provider = new FileManager(makeGrid({
        network: hub.add('provider-peer', providerKey),
        storage: providerStorage,
        entity: providerEntity,
        userKey: providerKey
    }));
    const requester = new FileManager(makeGrid({
        network: hub.add('requester-peer', requesterKey),
        storage: requesterStorage,
        entities: [entity, expandedDirectoryView],
        userKey: requesterKey,
        context: { type: 'visiting', owner: providerKey, targetLayer: 0 }
    }));
    t.after(() => {
        provider.destroy();
        requester.destroy();
    });

    provider.blobsByHash.set(hash, new Blob([bytes]));
    provider._setupTransferHandlers();
    requester._setupTransferHandlers();

    let pausedOnce = false;
    requester.on('transfer-progress', (snapshot) => {
        if (!pausedOnce && snapshot.state === 'downloading' && snapshot.completedChunks === 1) {
            pausedOnce = true;
            void requester.pauseTransfer(fileId);
        }
    });

    const paused = waitFor(requester, 'transfer-paused');
    const firstStart = requester.requestTransfer(fileId, providerKey);
    const secondStart = requester.requestTransfer(fileId, providerKey);
    const [started, sharedStart] = await Promise.all([firstStart, secondStart]);
    assert.equal(started.ok, true);
    assert.equal(sharedStart.ok, true);
    assert.equal(sharedStart.shared, true);
    assert.equal(sharedStart.requestId, started.requestId);
    assert.ok(started.requestId);
    const pausedSnapshot = await paused;
    assert.equal(pausedSnapshot.completedChunks, 1);
    assert.deepEqual(
        (await requesterStorage.api.getPartial(hash)).completedRanges,
        [[0, 0]]);

    const completed = waitFor(requester, 'transfer-complete');
    const resumed = await requester.resumeTransfer(fileId);
    assert.equal(resumed.ok, true);
    const finalSnapshot = await completed;

    assert.equal(finalSnapshot.state, 'available');
    assert.equal(finalSnapshot.completedChunks, 2);
    assert.equal(finalSnapshot.progress, 1);
    assert.equal(entity.data.state, 'local');
    assert.equal(expandedDirectoryView.data.state, 'local');
    assert.equal(entity.data.size, bytes.byteLength);
    assert.equal(expandedDirectoryView.data.size, bytes.byteLength);
    assert.deepEqual(requesterStorage.blobs.get(hash), bytes);
    assert.equal(requesterStorage.maxChunkBytes, CHUNK_BYTES);
    assert.equal(hub.maxOutstandingChunkRequests, 1);
    assert.deepEqual(
        hub.messages
            .filter((message) => message.type === 'file-fetch-chunk-request')
            .map((message) => message.seq),
        [0, 1]);
    assert.ok(hub.messages
        .filter((message) => [
            'file-fetch-request', 'file-fetch-response', 'file-fetch-chunk', 'file-fetch-cancel'
        ]
            .includes(message.type))
        .every((message) => message.signed));
    assert.equal(hub.messages.filter((message) => message.type === 'file-fetch-request').length, 2);

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(provider.activeUploads.size, 0);
});

test('unverified declared size reserves one seeder until the manifest establishes one chunk',
    async (t) => {
        const bytes = new Uint8Array(Buffer.from('one authoritative chunk'));
        const hash = createHash('sha256').update(bytes).digest('hex');
        const hostKey = 'manifest-width-host-key';
        const requesterKey = 'manifest-width-requester-key';
        const firstExtraKey = 'manifest-width-extra-a';
        const secondExtraKey = 'manifest-width-extra-b';
        const fileId = 'manifest-width-file';
        const visiting = { type: 'visiting', owner: hostKey, targetLayer: 0 };
        const hub = new NetworkHub();
        hub.add('manifest-width-extra-a-peer', firstExtraKey);
        hub.add('manifest-width-extra-b-peer', secondExtraKey);

        let releaseManifest;
        let noteManifestAttempt;
        let manifestReleased = false;
        const manifestGate = new Promise((resolve) => {
            releaseManifest = () => {
                manifestReleased = true;
                resolve();
            };
        });
        const manifestAttempted = new Promise((resolve) => {
            noteManifestAttempt = resolve;
        });
        const hostNetwork = hub.add('manifest-width-host-peer', hostKey);
        const hostSend = hostNetwork.sendSignedToPeer;
        hostNetwork.sendSignedToPeer = async (peerId, type, payload) => {
            if (type === 'file-fetch-response' && payload?.ok) {
                noteManifestAttempt();
                await manifestGate;
            }
            return await hostSend(peerId, type, payload);
        };

        const host = new FileManager(makeGrid({
            network: hostNetwork,
            storage: makeStorage(),
            entity: {
                id: 'manifest-width-host-file',
                type: 'core:file',
                data: {
                    id: 'manifest-width-host-file',
                    name: 'manifest-width.bin',
                    size: bytes.byteLength,
                    hash,
                    owner: hostKey,
                    state: 'local'
                }
            },
            userKey: hostKey
        }));
        const requesterStorage = makeStorage();
        const requesterEntity = {
            id: fileId,
            type: 'core:file',
            data: {
                id: fileId,
                name: 'manifest-width.bin',
                size: CHUNK_BYTES * 3 + 1,
                hash,
                owner: hostKey,
                state: 'remote'
            },
            updateVisualState(state) { this.data.state = state; },
            setTransferProgress(progress) { this.progress = progress; }
        };
        const requester = new FileManager(makeGrid({
            network: hub.add('manifest-width-requester-peer', requesterKey),
            storage: requesterStorage,
            entity: requesterEntity,
            userKey: requesterKey,
            context: visiting,
            colocated: [firstExtraKey, secondExtraKey]
        }));
        t.after(() => {
            if (!manifestReleased) releaseManifest();
            host.destroy();
            requester.destroy();
        });

        host.blobsByHash.set(hash, new Blob([bytes]));
        host._setupTransferHandlers();
        requester._setupTransferHandlers();

        const completed = waitFor(requester, 'transfer-complete');
        assert.equal((await requester.requestTransfer(fileId, hostKey)).ok, true);
        await manifestAttempted;

        const initialRequests = hub.messages.filter((message) =>
            message.from === 'manifest-width-requester-peer' &&
            message.type === 'file-fetch-request');
        assert.deepEqual(initialRequests.map((message) => message.to),
            ['manifest-width-host-peer']);
        assert.equal(host.activeUploads.size, 1);

        releaseManifest();
        const snapshot = await completed;
        assert.equal(snapshot.totalChunks, 1);
        assert.equal(snapshot.totalBytes, bytes.byteLength);
        assert.deepEqual(requesterStorage.blobs.get(hash), bytes);
        assert.equal(hub.messages.filter((message) =>
            message.from === 'manifest-width-requester-peer' &&
            message.type === 'file-fetch-request').length, 1);
    });

test('one file pulls disjoint chunks from multiple complete seeders', async (t) => {
    const bytes = new Uint8Array(CHUNK_BYTES + 97);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 19 + 11) & 0xff;
    const hash = createHash('sha256').update(bytes).digest('hex');
    const hostKey = 'swarm-host-key';
    const seederKey = 'swarm-seeder-key';
    const requesterKey = 'swarm-requester-key';
    const fileId = 'swarm-file';
    const visiting = { type: 'visiting', owner: hostKey, targetLayer: 0 };
    const manifest = {
        id: fileId,
        name: 'swarm.bin',
        size: bytes.byteLength,
        hash,
        owner: hostKey
    };
    const localEntity = (id) => ({
        id,
        type: 'core:file',
        data: { ...manifest, id, state: 'local' }
    });

    const hub = new NetworkHub();
    const hostNetwork = hub.add('swarm-host-peer', hostKey);
    const sendFromHost = hostNetwork.sendSignedToPeer;
    hostNetwork.sendSignedToPeer = async (peerId, type, payload) => {
        // Let the fellow seeder finish its handshake before the host's first
        // chunk arrives, making the two in-flight assignments deterministic.
        if (type === 'file-fetch-chunk') {
            await new Promise((resolve) => setImmediate(resolve));
        }
        return await sendFromHost(peerId, type, payload);
    };
    const host = new FileManager(makeGrid({
        network: hostNetwork,
        storage: makeStorage(),
        entity: localEntity('swarm-host-file'),
        userKey: hostKey
    }));
    const seeder = new FileManager(makeGrid({
        network: hub.add('swarm-seeder-peer', seederKey),
        storage: makeStorage(),
        entity: localEntity('swarm-seeder-file'),
        userKey: seederKey,
        context: visiting,
        colocated: [requesterKey]
    }));
    const requesterStorage = makeStorage();
    const requesterEntity = {
        id: fileId,
        type: 'core:file',
        data: { ...manifest, state: 'remote' },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const requester = new FileManager(makeGrid({
        network: hub.add('swarm-requester-peer', requesterKey),
        storage: requesterStorage,
        entity: requesterEntity,
        userKey: requesterKey,
        context: visiting,
        colocated: [seederKey]
    }));
    t.after(() => {
        host.destroy();
        seeder.destroy();
        requester.destroy();
    });

    host.blobsByHash.set(hash, new Blob([bytes]));
    seeder.blobsByHash.set(hash, new Blob([bytes]));
    host._setupTransferHandlers();
    seeder._setupTransferHandlers();
    requester._setupTransferHandlers();

    const completed = waitFor(requester, 'transfer-complete');
    assert.equal((await requester.requestTransfer(fileId, hostKey)).ok, true);
    const snapshot = await completed;

    assert.equal(snapshot.state, 'available');
    assert.equal(snapshot.contributorCount, 2);
    assert.deepEqual(new Set(snapshot.providers), new Set([hostKey, seederKey]));
    assert.deepEqual(requesterStorage.blobs.get(hash), bytes);
    assert.ok(hub.maxOutstandingChunkRequests >= 2,
        'two peers hold different chunks in flight at the same time');
    assert.deepEqual(
        hub.messages
            .filter((message) =>
                message.from === 'swarm-requester-peer' &&
                message.type === 'file-fetch-chunk-request')
            .map((message) => [message.to, message.seq])
            .sort((a, b) => a[1] - b[1]),
        [
            ['swarm-host-peer', 0],
            ['swarm-seeder-peer', 1]
        ]);
    await hub.flush();
    assert.equal(host.activeUploads.size, 0);
    assert.equal(seeder.activeUploads.size, 0);
});

test('a failed swarm send remains retryable after another peer declines', async (t) => {
    const hash = createHash('sha256').update('mixed provider failures').digest('hex');
    const liveKey = 'mixed-failure-live-key';
    const offlineKey = 'mixed-failure-offline-key';
    const fileId = 'mixed-failure-file';
    const network = {
        on() {},
        off() {},
        getPeerById() { return null; },
        getPeerByPublicKey() { return null; },
        async sendSignedToPeer(peerId) {
            return peerId !== 'mixed-failure-offline-peer';
        }
    };
    const requester = new FileManager(makeGrid({
        network,
        storage: makeStorage(),
        entity: {
            id: fileId,
            type: 'core:file',
            data: {
                id: fileId,
                name: 'mixed-failure.bin',
                size: CHUNK_BYTES * 2,
                hash,
                owner: liveKey,
                state: 'remote'
            },
            updateVisualState(state) { this.data.state = state; },
            setTransferProgress(progress) { this.progress = progress; }
        },
        userKey: 'mixed-failure-requester-key'
    }));
    t.after(() => requester.destroy());

    const requestId = 'mixed-failure-aggregate';
    const liveSession = {
        requestId: 'mixed-failure-live-session',
        provider: liveKey,
        providerPeerId: 'mixed-failure-live-peer',
        state: 'ready',
        requestedSeq: null,
        contributedBytes: 0,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        timer: null
    };
    const transfer = {
        requestId,
        fileId,
        fileIds: [fileId],
        hash,
        provider: liveKey,
        recordedProvider: liveKey,
        providerPeerId: liveSession.providerPeerId,
        candidateProviders: [liveKey, offlineKey],
        remainingProviders: [],
        failedProviders: new Set(),
        providerSessions: new Map([[liveSession.requestId, liveSession]]),
        contributorProviders: new Set(),
        inFlightSeqs: new Map(),
        receivedSet: new Set(),
        completedRanges: [],
        receivedBytes: 0,
        total: 2,
        size: CHUNK_BYTES * 2,
        chunkSize: CHUNK_BYTES,
        sourceSpace: {
            type: 'personal',
            ownerPublicKey: liveKey,
            layerId: 0
        },
        automatic: true,
        state: 'downloading',
        error: null,
        lastProviderError: null,
        retryableProviderError: null,
        hasUnreachableProviders: false,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        controller: new AbortController(),
        partialSession: crypto.randomUUID()
    };
    liveSession.transfer = transfer;
    requester.transfers.set(requestId, transfer);
    requester.transfersByHash.set(hash, transfer);
    requester.transferSessions.set(liveSession.requestId, liveSession);

    const sent = await requester._startProviderSession(
        transfer,
        offlineKey,
        {
            id: 'mixed-failure-offline-peer',
            publicKey: offlineKey
        },
        { deferTerminal: true }
    );
    assert.equal(sent, false);
    assert.equal(transfer.retryableProviderError, 'provider is offline');
    assert.equal(requester._activeProviderSessions(transfer).length, 1);

    await requester._retireProviderSession(
        transfer,
        liveSession,
        'content not available on any peer'
    );

    assert.equal(transfer.state, 'failed');
    assert.equal(transfer.error, 'provider is offline');
    assert.ok(requester._providerWaits.has(hash));
    assert.ok(requester._providerWaits.get(hash).providers.includes(offlineKey));
});

test('a failed swarm peer only requeues its chunk onto a surviving peer', async (t) => {
    const bytes = new Uint8Array(CHUNK_BYTES + 41);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 13 + 5) & 0xff;
    const hash = createHash('sha256').update(bytes).digest('hex');
    const hostKey = 'swarm-failover-host-key';
    const seederKey = 'swarm-failover-seeder-key';
    const requesterKey = 'swarm-failover-requester-key';
    const fileId = 'swarm-failover-file';
    const visiting = { type: 'visiting', owner: hostKey, targetLayer: 0 };
    const manifest = {
        id: fileId,
        name: 'swarm-failover.bin',
        size: bytes.byteLength,
        hash,
        owner: hostKey
    };
    const providerEntity = (id) => ({
        id,
        type: 'core:file',
        data: { ...manifest, id, state: 'local' }
    });

    const hub = new NetworkHub();
    const hostNetwork = hub.add('swarm-failover-host-peer', hostKey);
    const hostSend = hostNetwork.sendSignedToPeer;
    hostNetwork.sendSignedToPeer = async (peerId, type, payload) => {
        if (type === 'file-fetch-chunk') {
            await new Promise((resolve) => setImmediate(resolve));
        }
        return await hostSend(peerId, type, payload);
    };
    const seederNetwork = hub.add('swarm-failover-seeder-peer', seederKey);
    const seederSend = seederNetwork.sendSignedToPeer;
    seederNetwork.sendSignedToPeer = async (peerId, type, payload) => {
        if (type === 'file-fetch-chunk') return false;
        return await seederSend(peerId, type, payload);
    };
    const host = new FileManager(makeGrid({
        network: hostNetwork,
        storage: makeStorage(),
        entity: providerEntity('swarm-failover-host-file'),
        userKey: hostKey
    }));
    const seeder = new FileManager(makeGrid({
        network: seederNetwork,
        storage: makeStorage(),
        entity: providerEntity('swarm-failover-seeder-file'),
        userKey: seederKey,
        context: visiting,
        colocated: [requesterKey]
    }));
    const requesterStorage = makeStorage();
    const requester = new FileManager(makeGrid({
        network: hub.add('swarm-failover-requester-peer', requesterKey),
        storage: requesterStorage,
        entity: {
            id: fileId,
            type: 'core:file',
            data: { ...manifest, state: 'remote' },
            updateVisualState(state) { this.data.state = state; },
            setTransferProgress(progress) { this.progress = progress; }
        },
        userKey: requesterKey,
        context: visiting,
        colocated: [seederKey]
    }));
    t.after(() => {
        host.destroy();
        seeder.destroy();
        requester.destroy();
    });
    host.blobsByHash.set(hash, new Blob([bytes]));
    seeder.blobsByHash.set(hash, new Blob([bytes]));
    host._setupTransferHandlers();
    seeder._setupTransferHandlers();
    requester._setupTransferHandlers();

    const failures = [];
    requester.on('transfer-failed', (snapshot) => failures.push(snapshot));
    const completed = waitFor(requester, 'transfer-complete');
    assert.equal((await requester.requestTransfer(fileId, hostKey)).ok, true);
    const snapshot = await completed;

    assert.equal(snapshot.state, 'available');
    assert.equal(snapshot.contributorCount, 1);
    assert.deepEqual(snapshot.providers, [hostKey]);
    assert.equal(failures.length, 0);
    assert.deepEqual(requesterStorage.blobs.get(hash), bytes);
    assert.deepEqual(
        hub.messages
            .filter((message) =>
                message.from === 'swarm-failover-requester-peer' &&
                message.type === 'file-fetch-chunk-request')
            .map((message) => [message.to, message.seq]),
        [
            ['swarm-failover-host-peer', 0],
            ['swarm-failover-seeder-peer', 1],
            ['swarm-failover-host-peer', 1]
        ]);
    await hub.flush();
    assert.equal(host.activeUploads.size, 0);
    assert.equal(seeder.activeUploads.size, 0);
});

test('a chunk-zero partial session race observes the durable winner without sharing its token',
    async (t) => {
    const bytes = new Uint8Array(Buffer.from('session-race-content'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const fileId = 'session-race-file';
    const providerKey = 'session-race-provider';
    const requesterKey = 'session-race-requester';
    const durableSession = '77777777-7777-4777-8777-777777777777';
    const hub = new NetworkHub();
    const requesterStorage = makeStorage();
    const savePartialChunk =
        requesterStorage.api.savePartialChunk.bind(requesterStorage.api);
    let saveAttempts = 0;
    let blobChecks = 0;
    const savedSessions = [];
    requesterStorage.api.hasBlob = async (savedHash) => {
        blobChecks++;
        if (blobChecks === 2) {
            requesterStorage.blobs.set(savedHash, new Uint8Array(bytes));
            requesterStorage.partials.delete(savedHash);
        }
        return requesterStorage.blobs.has(savedHash);
    };
    requesterStorage.api.savePartialChunk = async (savedHash, seq, chunk, meta) => {
        saveAttempts++;
        savedSessions.push(meta.session);
        if (saveAttempts === 1) {
            requesterStorage.partials.set(savedHash, {
                total: meta.total,
                size: meta.size,
                chunkSize: meta.chunkSize,
                session: durableSession,
                chunks: new Map()
            });
            return {
                success: false,
                error: 'Partial belongs to a different session',
                status: 409
            };
        }
        return await savePartialChunk(savedHash, seq, chunk, meta);
    };

    const providerEntity = {
        id: 'session-race-provider-file',
        type: 'core:file',
        data: {
            id: 'session-race-provider-file',
            name: 'race.bin',
            size: bytes.byteLength,
            hash,
            owner: providerKey,
            state: 'local'
        }
    };
    const requesterEntity = {
        id: fileId,
        type: 'core:file',
        data: {
            id: fileId,
            name: 'race.bin',
            size: bytes.byteLength,
            hash,
            owner: providerKey,
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const provider = new FileManager(makeGrid({
        network: hub.add('session-race-provider-peer', providerKey),
        storage: makeStorage(),
        entity: providerEntity,
        userKey: providerKey
    }));
    const requester = new FileManager(makeGrid({
        network: hub.add('session-race-requester-peer', requesterKey),
        storage: requesterStorage,
        entity: requesterEntity,
        userKey: requesterKey,
        context: { type: 'visiting', owner: providerKey, targetLayer: 0 }
    }));
    t.after(() => {
        provider.destroy();
        requester.destroy();
    });
    provider.blobsByHash.set(hash, new Blob([bytes]));
    provider._setupTransferHandlers();
    requester._setupTransferHandlers();

    const completed = waitFor(requester, 'transfer-complete');
    assert.equal((await requester.requestTransfer(fileId, providerKey)).ok, true);
    const finalSnapshot = await completed;

    assert.equal(finalSnapshot.state, 'available');
    assert.equal(requesterEntity.data.state, 'local');
    assert.equal(saveAttempts, 1);
    assert.equal(savedSessions.includes(durableSession), false);
    assert.deepEqual(requesterStorage.blobs.get(hash), bytes);
});

test('a chunk-zero loser restarts with its own token when the durable owner cancels',
    async (t) => {
    const bytes = new Uint8Array(Buffer.from('session-owner-cancel-content'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const fileId = 'session-owner-cancel-file';
    const providerKey = 'session-owner-cancel-provider';
    const requesterKey = 'session-owner-cancel-requester';
    const durableSession = '88888888-8888-4888-8888-888888888888';
    const hub = new NetworkHub();
    const requesterStorage = makeStorage();
    const savePartialChunk =
        requesterStorage.api.savePartialChunk.bind(requesterStorage.api);
    const getPartial = requesterStorage.api.getPartial.bind(requesterStorage.api);
    const savedSessions = [];
    let saveAttempts = 0;
    let competingReads = 0;
    requesterStorage.api.savePartialChunk = async (savedHash, seq, chunk, meta) => {
        saveAttempts++;
        savedSessions.push(meta.session);
        if (saveAttempts === 1) {
            requesterStorage.partials.set(savedHash, {
                total: meta.total,
                size: meta.size,
                chunkSize: meta.chunkSize,
                session: durableSession,
                chunks: new Map()
            });
            return {
                success: false,
                error: 'Partial belongs to a different session',
                status: 409
            };
        }
        assert.notEqual(meta.session, durableSession);
        return await savePartialChunk(savedHash, seq, chunk, meta);
    };
    requesterStorage.api.getPartial = async (savedHash) => {
        const partial = await getPartial(savedHash);
        if (partial?.session === durableSession && competingReads++ === 0) {
            queueMicrotask(() => requesterStorage.partials.delete(savedHash));
        }
        return partial;
    };

    const providerEntity = {
        id: 'session-owner-cancel-provider-file',
        type: 'core:file',
        data: {
            id: 'session-owner-cancel-provider-file',
            name: 'race.bin',
            size: bytes.byteLength,
            hash,
            owner: providerKey,
            state: 'local'
        }
    };
    const requesterEntity = {
        id: fileId,
        type: 'core:file',
        data: {
            id: fileId,
            name: 'race.bin',
            size: bytes.byteLength,
            hash,
            owner: providerKey,
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const provider = new FileManager(makeGrid({
        network: hub.add('session-owner-cancel-provider-peer', providerKey),
        storage: makeStorage(),
        entity: providerEntity,
        userKey: providerKey
    }));
    const requester = new FileManager(makeGrid({
        network: hub.add('session-owner-cancel-requester-peer', requesterKey),
        storage: requesterStorage,
        entity: requesterEntity,
        userKey: requesterKey,
        context: { type: 'visiting', owner: providerKey, targetLayer: 0 }
    }));
    t.after(() => {
        provider.destroy();
        requester.destroy();
    });
    provider.blobsByHash.set(hash, new Blob([bytes]));
    provider._setupTransferHandlers();
    requester._setupTransferHandlers();

    const completed = waitFor(requester, 'transfer-complete');
    assert.equal((await requester.requestTransfer(fileId, providerKey)).ok, true);
    const finalSnapshot = await completed;

    assert.equal(finalSnapshot.state, 'available');
    assert.equal(requesterEntity.data.state, 'local');
    assert.equal(saveAttempts, 2);
    assert.equal(savedSessions.includes(durableSession), false);
    assert.notEqual(savedSessions[0], savedSessions[1]);
    assert.deepEqual(requesterStorage.blobs.get(hash), bytes);
});

test('provider requires signed identified unblocked requests for current-space manifests', async (t) => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const outsideBytes = new Uint8Array([5, 6, 7, 8]);
    const outsideHash = createHash('sha256').update(outsideBytes).digest('hex');
    const providerKey = 'provider-security-key';
    const hub = new NetworkHub();
    const providerNetwork = hub.add('provider-peer', providerKey);
    const trustedNetwork = hub.add('trusted-peer', 'trusted-key');
    const blockedNetwork = hub.add('blocked-peer', 'blocked-key');
    const anonymousNetwork = hub.add('anonymous-peer', null);
    const providerStorage = makeStorage();
    const providerEntity = {
        id: 'shared-file',
        type: 'core:file',
        data: {
            id: 'shared-file', name: 'shared.bin', size: bytes.length,
            hash, owner: providerKey, state: 'local'
        }
    };
    const outsideEntity = {
        id: 'outside-file',
        type: 'core:file',
        data: {
            id: 'outside-file', name: 'outside.bin', size: outsideBytes.length,
            hash: outsideHash, owner: providerKey, state: 'local'
        }
    };
    const provider = new FileManager(makeGrid({
        network: providerNetwork,
        storage: providerStorage,
        entities: [providerEntity, outsideEntity],
        activeEntityIds: ['shared-file'],
        userKey: providerKey,
        blockedUsers: ['blocked-key']
    }));
    t.after(() => provider.destroy());
    provider.blobsByHash.set(hash, new Blob([bytes]));
    provider.blobsByHash.set(outsideHash, new Blob([outsideBytes]));
    provider._setupTransferHandlers();
    const providerSpace = {
        type: 'personal', ownerPublicKey: providerKey, layerId: 0
    };

    trustedNetwork.sendMessage('provider-peer', {
        type: 'file-fetch-request', requestId: 'raw_request_01', hash, space: providerSpace
    });
    await anonymousNetwork.sendSignedToPeer('provider-peer', 'file-fetch-request', {
        requestId: 'anonymous_01', hash, space: providerSpace
    });
    await blockedNetwork.sendSignedToPeer('provider-peer', 'file-fetch-request', {
        requestId: 'blocked_req_01', hash, space: providerSpace
    });
    await provider._transferHandlers['file-fetch-request']({
        payload: { requestId: 'wrong_signer_01', hash, space: providerSpace },
        fromPeerId: 'trusted-peer',
        signer: 'different-key',
        verified: true
    });
    await trustedNetwork.sendSignedToPeer('provider-peer', 'file-fetch-request', {
        requestId: 'unshared_req_01', hash: outsideHash, space: providerSpace
    });
    await hub.flush();

    assert.equal(provider.activeUploads.size, 0);
    const unsharedResponse = hub.messages.find((message) =>
        message.type === 'file-fetch-response' &&
        message.payload?.requestId === 'unshared_req_01');
    assert.equal(unsharedResponse?.signed, true);
    assert.equal(unsharedResponse?.payload?.ok, false);
    assert.equal(hub.messages.some((message) =>
        message.type === 'file-fetch-response' &&
        ['raw_request_01', 'anonymous_01', 'blocked_req_01', 'wrong_signer_01']
            .includes(message.payload?.requestId)), false);

    await trustedNetwork.sendSignedToPeer('provider-peer', 'file-fetch-request', {
        requestId: 'authorized_req_01', hash, space: providerSpace
    });
    await hub.flush();
    assert.equal(provider.activeUploads.size, 1);
    const accepted = hub.messages.find((message) =>
        message.type === 'file-fetch-response' &&
        message.payload?.requestId === 'authorized_req_01');
    assert.equal(accepted?.signed, true);
    assert.equal(accepted?.payload?.ok, true);

    // Raw cancellation cannot tear down an authenticated upload; signed
    // cancellation from the bound peer can.
    trustedNetwork.sendMessage('provider-peer', {
        type: 'file-fetch-cancel', requestId: 'authorized_req_01'
    });
    await hub.flush();
    assert.equal(provider.activeUploads.size, 1);
    await trustedNetwork.sendSignedToPeer('provider-peer', 'file-fetch-cancel', {
        requestId: 'authorized_req_01'
    });
    await hub.flush();
    assert.equal(provider.activeUploads.size, 0);
});

test('provider serves an inactive persisted owned layer only to an allowed visitor', async (t) => {
    const bytes = new Uint8Array([21, 22, 23]);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const providerKey = 'persisted-provider-key';
    const hub = new NetworkHub();
    const permissionChecks = [];
    const provider = new FileManager(makeGrid({
        network: hub.add('provider-peer', providerKey),
        storage: makeStorage(),
        userKey: providerKey,
        persistedLayers: {
            1: {
                layerInfo: { id: 1, owner: providerKey },
                entities: [{
                    id: 'cold-file',
                    type: 'core:file',
                    data: {
                        id: 'cold-file', name: 'cold.bin', size: bytes.length,
                        hash, owner: providerKey
                    }
                }]
            }
        },
        canUserVisitLayer: (publicKey, layerId) => {
            permissionChecks.push([publicKey, layerId]);
            return publicKey === 'allowed-key' && layerId === 1;
        }
    }));
    t.after(() => provider.destroy());
    provider.blobsByHash.set(hash, new Blob([bytes]));
    provider._setupTransferHandlers();
    const denied = hub.add('denied-peer', 'denied-key');
    const allowed = hub.add('allowed-peer', 'allowed-key');
    const space = { type: 'personal', ownerPublicKey: providerKey, layerId: 1 };

    await denied.sendSignedToPeer('provider-peer', 'file-fetch-request', {
        requestId: 'persisted_deny_01', hash, space
    });
    await allowed.sendSignedToPeer('provider-peer', 'file-fetch-request', {
        requestId: 'persisted_allow_01', hash, space
    });
    await hub.flush();

    assert.deepEqual(permissionChecks, [
        ['denied-key', 1],
        ['allowed-key', 1],
        ['allowed-key', 1]
    ]);
    assert.equal(hub.messages.find((message) =>
        message.type === 'file-fetch-response' &&
        message.payload?.requestId === 'persisted_deny_01')?.payload?.ok, false);
    assert.equal(hub.messages.find((message) =>
        message.type === 'file-fetch-response' &&
        message.payload?.requestId === 'persisted_allow_01')?.payload?.ok, true);
    assert.equal(provider.activeUploads.size, 1);
});

test('provider bounds uploads per peer and globally', async (t) => {
    const bytes = new Uint8Array([9, 8, 7]);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const providerKey = 'provider-limit-key';
    const hub = new NetworkHub();
    const provider = new FileManager(makeGrid({
        network: hub.add('provider-peer', providerKey),
        storage: makeStorage(),
        entity: {
            id: 'shared-file',
            type: 'core:file',
            data: {
                id: 'shared-file', name: 'shared.bin', size: bytes.length,
                hash, owner: providerKey
            }
        },
        userKey: providerKey
    }));
    t.after(() => provider.destroy());
    provider.blobsByHash.set(hash, new Blob([bytes]));
    provider._setupTransferHandlers();
    const providerSpace = {
        type: 'personal', ownerPublicKey: providerKey, layerId: 0
    };

    const firstPeer = hub.add('requester-0', 'requester-key-0');
    for (let i = 0; i < 3; i++) {
        await firstPeer.sendSignedToPeer('provider-peer', 'file-fetch-request', {
            requestId: `per_peer_req_0${i}`, hash, space: providerSpace
        });
    }
    await hub.flush();
    assert.equal(provider.activeUploads.size, 2);
    assert.equal(hub.messages.find((message) =>
        message.type === 'file-fetch-response' &&
        message.payload?.requestId === 'per_peer_req_02')?.payload?.ok, false);

    for (let i = 0; i < 2; i++) {
        await firstPeer.sendSignedToPeer('provider-peer', 'file-fetch-cancel', {
            requestId: `per_peer_req_0${i}`
        });
    }
    await hub.flush();
    assert.equal(provider.activeUploads.size, 0);

    for (let i = 0; i < 9; i++) {
        const peer = hub.add(`global-requester-${i}`, `global-key-${i}`);
        await peer.sendSignedToPeer('provider-peer', 'file-fetch-request', {
            requestId: `global_req_0${i}`, hash, space: providerSpace
        });
    }
    await hub.flush();
    assert.equal(provider.activeUploads.size, 8);
    const globalDenials = hub.messages.filter((message) =>
        message.type === 'file-fetch-response' &&
        message.payload?.requestId?.startsWith('global_req_') &&
        message.payload?.ok === false);
    assert.equal(globalDenials.length, 1);
    assert.match(globalDenials[0].payload.reason, /upload limit/i);
});

test('provider rate-limits repeated signed fetch requests', async (t) => {
    const providerKey = 'provider-rate-key';
    const hub = new NetworkHub();
    const provider = new FileManager(makeGrid({
        network: hub.add('provider-peer', providerKey),
        storage: makeStorage(),
        userKey: providerKey
    }));
    t.after(() => provider.destroy());
    provider._setupTransferHandlers();
    const requester = hub.add('rate-requester', 'rate-requester-key');
    const providerSpace = {
        type: 'personal', ownerPublicKey: providerKey, layerId: 0
    };

    for (let i = 0; i < 13; i++) {
        await requester.sendSignedToPeer('provider-peer', 'file-fetch-request', {
            requestId: `rate_request_${String(i).padStart(2, '0')}`,
            hash: 'e'.repeat(64),
            space: providerSpace
        });
    }
    await hub.flush();
    const responses = hub.messages.filter((message) =>
        message.type === 'file-fetch-response' && message.to === 'rate-requester');
    assert.equal(responses.length, 13);
    assert.equal(responses.every((message) => message.signed), true);
    assert.match(responses.find((message) =>
        message.payload?.requestId === 'rate_request_12').payload.reason,
    /too many file requests/i);
    assert.equal(provider.activeUploads.size, 0);
});

test('provider serves each missing chunk once within byte and lifetime budgets', async (t) => {
    const bytes = new Uint8Array(CHUNK_BYTES + 5);
    bytes.fill(17);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const providerKey = 'provider-budget-key';
    const hub = new NetworkHub();
    const provider = new FileManager(makeGrid({
        network: hub.add('provider-peer', providerKey),
        storage: makeStorage(),
        entity: {
            id: 'budget-file',
            type: 'core:file',
            data: {
                id: 'budget-file', name: 'budget.bin', size: bytes.length,
                hash, owner: providerKey
            }
        },
        userKey: providerKey
    }));
    t.after(() => provider.destroy());
    provider.blobsByHash.set(hash, new Blob([bytes]));
    provider._setupTransferHandlers();
    const requester = hub.add('budget-requester', 'budget-requester-key');
    const requestId = 'budget_request_01';
    await requester.sendSignedToPeer('provider-peer', 'file-fetch-request', {
        requestId,
        hash,
        haveRanges: [[0, 0]],
        space: { type: 'personal', ownerPublicKey: providerKey, layerId: 0 }
    });
    await hub.flush();
    const upload = provider.activeUploads.get(requestId);
    assert.deepEqual([...upload.servedSet], []);
    assert.equal(upload.remainingByteBudget, 5);

    requester.sendMessage('provider-peer', {
        type: 'file-fetch-chunk-request', requestId, seq: 0
    });
    requester.sendMessage('provider-peer', {
        type: 'file-fetch-chunk-request', requestId, seq: 1
    });
    await hub.flush();
    requester.sendMessage('provider-peer', {
        type: 'file-fetch-chunk-request', requestId, seq: 1
    });
    await hub.flush();

    const chunks = hub.messages.filter((message) =>
        message.type === 'file-fetch-chunk' && message.payload?.requestId === requestId);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].payload.data.length, 8);
    assert.deepEqual([...upload.servedSet], [1]);
    assert.equal(upload.remainingByteBudget, 0);

    provider._cancelUpload(upload);
    assert.equal(provider.activeUploads.has(requestId), false);
});

test('incoming chunks are length/alphabet checked before base64 decoding', async (t) => {
    const hash = 'c'.repeat(64);
    const providerKey = 'preflight-provider-key';
    const requesterKey = 'preflight-requester-key';
    const hub = new NetworkHub();
    hub.add('provider-peer', providerKey);
    const requester = new FileManager(makeGrid({
        network: hub.add('requester-peer', requesterKey),
        storage: makeStorage(),
        userKey: requesterKey
    }));
    t.after(() => requester.destroy());
    requester._setupTransferHandlers();
    const originalAtob = globalThis.atob;
    let atobCalls = 0;
    globalThis.atob = (...args) => {
        atobCalls++;
        return originalAtob(...args);
    };
    t.after(() => { globalThis.atob = originalAtob; });

    const tryInvalid = async (requestId, data) => {
        const transfer = {
            requestId,
            fileId: 'preflight-file',
            fileIds: ['preflight-file'],
            hash,
            provider: providerKey,
            providerPeerId: 'provider-peer',
            state: 'downloading',
            automatic: false,
            receivedSet: new Set(),
            receivedBytes: 0,
            total: 1,
            size: 1,
            chunkSize: CHUNK_BYTES,
            chunks: [],
            requestedSeq: 0,
            startedAt: Date.now(),
            updatedAt: Date.now()
        };
        requester.transfers.set(requestId, transfer);
        requester.transfersByHash.set(hash, transfer);
        await requester._transferHandlers['file-fetch-chunk']({
            payload: { requestId, seq: 0, data },
            fromPeerId: 'provider-peer',
            signer: providerKey,
            verified: true
        });
        assert.equal(transfer.state, 'failed');
    };

    await tryInvalid('preflight_large_01', 'AAAAAAAA');
    await tryInvalid('preflight_chars_01', '!!!!');
    await tryInvalid('preflight_type_01', new Uint8Array(4));
    assert.equal(atobCalls, 0);
});

test('requester rejects a signed manifest with a non-protocol chunk size', async (t) => {
    const hash = 'd'.repeat(64);
    const providerKey = 'manifest-provider-key';
    const hub = new NetworkHub();
    hub.add('provider-peer', providerKey);
    const requester = new FileManager(makeGrid({
        network: hub.add('requester-peer', 'manifest-requester-key'),
        storage: makeStorage(),
        userKey: 'manifest-requester-key'
    }));
    t.after(() => requester.destroy());
    requester._setupTransferHandlers();
    const transfer = {
        requestId: 'manifest_bad_size_01',
        fileId: 'manifest-file',
        fileIds: ['manifest-file'],
        hash,
        provider: providerKey,
        providerPeerId: 'provider-peer',
        state: 'queued',
        automatic: false,
        receivedSet: new Set(),
        receivedBytes: 0,
        size: 1,
        chunkSize: CHUNK_BYTES,
        chunks: [],
        startedAt: Date.now(),
        updatedAt: Date.now()
    };
    requester.transfers.set(transfer.requestId, transfer);
    requester.transfersByHash.set(hash, transfer);
    await requester._transferHandlers['file-fetch-response']({
        payload: {
            requestId: transfer.requestId,
            ok: true,
            size: 1,
            total: 1,
            chunkSize: 1024
        },
        fromPeerId: 'provider-peer',
        signer: providerKey,
        verified: true
    });
    assert.equal(transfer.state, 'failed');
    assert.match(transfer.error, /invalid transfer manifest/i);
});

test('a durable chunk finishing after pause or cancel cannot revive the transfer', async (t) => {
    for (const action of ['pause', 'cancel']) {
        await t.test(action, async (st) => {
            const bytes = new Uint8Array(CHUNK_BYTES + 17);
            bytes.fill(action === 'pause' ? 3 : 5);
            const hash = createHash('sha256').update(bytes).digest('hex');
            const providerKey = `provider-${action}-key`;
            const requesterKey = `requester-${action}-key`;
            const fileId = `${action}-race-file`;
            const hub = new NetworkHub();
            const providerStorage = makeStorage();
            const requesterStorage = makeStorage();
            let saveStartedResolve;
            let releaseSave;
            const saveStarted = new Promise((resolve) => { saveStartedResolve = resolve; });
            const saveGate = new Promise((resolve) => { releaseSave = resolve; });
            const savePartialChunk = requesterStorage.api.savePartialChunk.bind(requesterStorage.api);
            requesterStorage.api.savePartialChunk = async (...args) => {
                // Persist first, then hold the renderer-side response. This
                // models a storage request completing while the user pauses or
                // cancels, without creating an artificial delete/write race.
                const result = await savePartialChunk(...args);
                saveStartedResolve();
                await saveGate;
                return result;
            };

            const providerEntity = {
                id: `provider-${fileId}`,
                type: 'core:file',
                data: {
                    id: `provider-${fileId}`, name: 'race.bin', size: bytes.length,
                    hash, owner: providerKey
                }
            };
            const requesterEntity = {
                id: fileId,
                type: 'core:file',
                data: {
                    id: fileId,
                    name: 'race.bin',
                    size: bytes.length,
                    hash,
                    owner: providerKey,
                    state: 'remote'
                },
                updateVisualState(state) { this.data.state = state; },
                setTransferProgress(progress) { this.progress = progress; }
            };
            const provider = new FileManager(makeGrid({
                network: hub.add(`provider-${action}`, providerKey),
                storage: providerStorage,
                entity: providerEntity,
                userKey: providerKey
            }));
            const requester = new FileManager(makeGrid({
                network: hub.add(`requester-${action}`, requesterKey),
                storage: requesterStorage,
                entity: requesterEntity,
                userKey: requesterKey,
                context: { type: 'visiting', owner: providerKey, targetLayer: 0 }
            }));
            st.after(() => {
                releaseSave();
                provider.destroy();
                requester.destroy();
            });
            provider.blobsByHash.set(hash, new Blob([bytes]));
            provider._setupTransferHandlers();
            requester._setupTransferHandlers();

            const started = await requester.requestTransfer(fileId, providerKey);
            assert.equal(started.ok, true);
            await saveStarted;
            const retiredTransfer = requester.transfers.get(started.requestId);
            assert.equal(retiredTransfer?.state, 'downloading');

            const stopping = action === 'pause'
                ? requester.pauseTransfer(fileId)
                : requester.cancelTransfer(fileId);
            // State and identity are retired synchronously, before the signed
            // control message or any storage cleanup is awaited.
            assert.equal(retiredTransfer.state, action === 'pause' ? 'paused' : 'cancelled');
            assert.equal(requester.transfers.has(started.requestId), false);
            await stopping;
            releaseSave();
            await hub.flush();

            assert.equal(retiredTransfer.receivedSet, null);
            assert.deepEqual(hub.messages
                .filter((message) => message.type === 'file-fetch-chunk-request')
                .map((message) => message.seq), [0]);
            assert.equal(provider.activeUploads.size, 0);
            if (action === 'pause') {
                assert.deepEqual(
                    (await requesterStorage.api.getPartial(hash)).completedRanges,
                    [[0, 0]]);
            } else {
                assert.equal(await requesterStorage.api.getPartial(hash), null);
                assert.equal(requester.transfersByHash.has(hash), false);
            }
        });
    }
});

test('manual cleanup keeps current-space and paused hashes while targeting old cache', async () => {
    const currentHash = 'a'.repeat(64);
    const pausedHash = 'b'.repeat(64);
    const entity = {
        id: 'current-file',
        type: 'core:file',
        data: { hash: currentHash, size: 10, name: 'current.bin' }
    };
    const storage = makeStorage();
    const hub = new NetworkHub();
    const manager = new FileManager(makeGrid({
        network: hub.add('local-peer', 'local-key'),
        storage,
        entity,
        userKey: 'local-key'
    }));
    manager.policy.cleanupAfterDays = 14;
    manager.transfersByHash.set(pausedHash, {
        hash: pausedHash,
        state: 'paused'
    });

    await manager.clearOldRemoteData();
    assert.deepEqual(storage.cleanupCalls, [{
        keep: [currentHash, pausedHash],
        olderThanMs: 14 * 24 * 60 * 60 * 1000,
        targetRemoteBytes: 0
    }]);
});

test('a download parked on an offline provider resumes when that peer connects', async (t) => {
    const bytes = new Uint8Array(Buffer.from('bytes that arrive once the host is back online'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const hostKey = 'host-key';
    const requesterKey = 'requester-key';
    const fileId = 'parked-file';

    const hub = new NetworkHub();
    const requesterNetwork = hub.add('requester-peer', requesterKey);
    const entity = {
        id: fileId,
        type: 'core:file',
        data: {
            name: 'parked.bin',
            size: bytes.byteLength,
            hash,
            owner: hostKey,
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const requesterStorage = makeStorage();
    const requester = new FileManager(makeGrid({
        network: requesterNetwork,
        storage: requesterStorage,
        entity,
        userKey: requesterKey,
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 }
    }));
    t.after(() => requester.destroy());
    requester._setupTransferHandlers();

    const unavailable = waitFor(requester, 'transfer-unavailable');
    const first = await requester.requestTransfer(fileId, hostKey);
    assert.deepEqual(first, { ok: false, reason: 'provider-unreachable' });
    assert.equal((await unavailable).reason, 'provider-unreachable');
    assert.equal(requester._providerWaits.has(hash), true,
        'an offline provider parks the download instead of ending it');
    assert.equal(requester._providerWaits.get(hash).recordedProvider, hostKey,
        'a parked wait still starts from the manifest owner when it retries');

    const hostEntity = {
        id: 'host-file',
        type: 'core:file',
        data: {
            id: 'host-file',
            name: 'parked.bin',
            size: bytes.byteLength,
            hash,
            owner: hostKey,
            state: 'local'
        }
    };
    const host = new FileManager(makeGrid({
        network: hub.add('host-peer', hostKey),
        storage: makeStorage(),
        entity: hostEntity,
        userKey: hostKey
    }));
    t.after(() => host.destroy());
    host.blobsByHash.set(hash, new Blob([bytes]));
    host._setupTransferHandlers();

    const completed = waitFor(requester, 'transfer-complete');
    hub.emit('requester-peer', 'peer-joined', { id: 'host-peer', publicKey: hostKey });
    const finalSnapshot = await completed;

    assert.equal(finalSnapshot.state, 'available');
    assert.equal(entity.data.state, 'local');
    assert.deepEqual(requesterStorage.blobs.get(hash), bytes);
    assert.equal(requester._providerWaits.has(hash), false);
});

test('a visited host serves layer content whose uploader has left', async (t) => {
    const bytes = new Uint8Array(Buffer.from('a file another visitor dropped in the host layer'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const hostKey = 'host-key';
    const requesterKey = 'requester-key';
    const uploaderKey = 'departed-uploader-key';
    const fileId = 'left-behind-file';

    const hub = new NetworkHub();
    const entity = {
        id: fileId,
        type: 'core:file',
        data: {
            id: fileId,
            name: 'left-behind.bin',
            size: bytes.byteLength,
            hash,
            owner: uploaderKey,
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const hostEntity = {
        ...entity,
        data: { ...entity.data, state: 'local' },
        updateVisualState() {}
    };
    const host = new FileManager(makeGrid({
        network: hub.add('host-peer', hostKey),
        storage: makeStorage(),
        entity: hostEntity,
        userKey: hostKey
    }));
    const requesterStorage = makeStorage();
    const requester = new FileManager(makeGrid({
        network: hub.add('requester-peer', requesterKey),
        storage: requesterStorage,
        entity,
        userKey: requesterKey,
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 }
    }));
    t.after(() => {
        host.destroy();
        requester.destroy();
    });
    host.blobsByHash.set(hash, new Blob([bytes]));
    host._setupTransferHandlers();
    requester._setupTransferHandlers();

    const completed = waitFor(requester, 'transfer-complete');
    const started = await requester.requestTransfer(fileId, uploaderKey);
    assert.equal(started.ok, true);
    const finalSnapshot = await completed;

    assert.equal(finalSnapshot.state, 'available');
    assert.equal(finalSnapshot.provider, hostKey,
        'the reachable host stands in for the uploader that is gone');
    assert.deepEqual(requesterStorage.blobs.get(hash), bytes);
    assert.equal(requester.files.get(fileId)?.owner, uploaderKey,
        'standing in for a transfer never rewrites the recorded uploader');
});

test('a personal-layer owner retains a visitor upload as durable owned bytes', async (t) => {
    const bytes = new Uint8Array(Buffer.from('visitor upload retained by the layer owner'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const hostKey = 'retaining-host-key';
    const uploaderKey = 'visitor-uploader-key';
    const fileId = 'visitor-file-in-host-layer';
    const manifest = {
        id: fileId,
        name: 'visitor.bin',
        size: bytes.byteLength,
        hash,
        owner: uploaderKey
    };
    const hub = new NetworkHub();
    const uploader = new FileManager(makeGrid({
        network: hub.add('visitor-uploader-peer', uploaderKey),
        storage: makeStorage(),
        entity: {
            id: 'visitor-source-file',
            type: 'core:file',
            data: { ...manifest, id: 'visitor-source-file', state: 'local' }
        },
        userKey: uploaderKey,
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 },
        colocated: [hostKey]
    }));
    const hostStorage = makeStorage();
    const storedOrigins = [];
    const savePartialChunk = hostStorage.api.savePartialChunk;
    hostStorage.api.savePartialChunk = async (...args) => {
        storedOrigins.push(args[3]?.origin);
        return await savePartialChunk(...args);
    };
    const finalizePartial = hostStorage.api.finalizePartial;
    hostStorage.api.finalizePartial = async (...args) => {
        storedOrigins.push(args[1]?.origin);
        return await finalizePartial(...args);
    };
    const hostEntity = {
        id: fileId,
        type: 'core:file',
        data: { ...manifest, state: 'remote' },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const host = new FileManager(makeGrid({
        network: hub.add('retaining-host-peer', hostKey),
        storage: hostStorage,
        entity: hostEntity,
        userKey: hostKey
    }));
    t.after(() => {
        uploader.destroy();
        host.destroy();
    });
    uploader.blobsByHash.set(hash, new Blob([bytes]));
    uploader._setupTransferHandlers();
    host._setupTransferHandlers();

    const completed = waitFor(host, 'transfer-complete');
    assert.equal((await host.requestTransfer(fileId, uploaderKey)).ok, true);
    assert.equal((await completed).state, 'available');
    assert.deepEqual(hostStorage.blobs.get(hash), bytes);
    assert.deepEqual(new Set(storedOrigins), new Set(['owned']));
    assert.equal(host.files.get(fileId)?.owner, uploaderKey,
        'durable custodianship does not rewrite the original uploader');
});

test('a visitor drop reaches the layer owner who is standing in another layer', async (t) => {
    const bytes = new Uint8Array(Buffer.from('dropped into a layer its owner is not in'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const hostKey = 'away-host-key';
    const uploaderKey = 'dropping-visitor-key';
    const fileId = 'file-dropped-in-background-layer';
    // A real drop signs the capability for the layer the visitor is standing
    // in, so the host's request has to name layer 3 to be served at all.
    const manifest = {
        id: fileId,
        name: 'dropped.bin',
        size: bytes.byteLength,
        hash,
        owner: uploaderKey,
        shareCapability: {
            version: 1,
            data: {
                type: 'grid-file-share-v1',
                hash,
                owner: uploaderKey,
                space: { type: 'personal', ownerPublicKey: hostKey, layerId: 3 }
            },
            signature: 'signed-drop',
            signer: uploaderKey
        }
    };
    const hub = new NetworkHub();
    const uploader = new FileManager(makeGrid({
        network: hub.add('dropping-visitor-peer', uploaderKey),
        storage: makeStorage(),
        entity: {
            id: 'visitor-drop-source',
            type: 'core:file',
            data: { ...manifest, id: 'visitor-drop-source', state: 'local' }
        },
        userKey: uploaderKey,
        context: { type: 'visiting', owner: hostKey, targetLayer: 3 },
        cryptoApi: { async verify() { return true; } }
    }));
    const hostStorage = makeStorage();
    const hostEntity = {
        id: fileId,
        type: 'core:file',
        data: { ...manifest, state: 'remote' },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const host = new FileManager(makeGrid({
        network: hub.add('away-host-peer', hostKey),
        storage: hostStorage,
        entity: hostEntity,
        userKey: hostKey,
        // The host is at home in layer 0; layer 3 is only kept loaded.
        activeEntityIds: [],
        backgroundLayers: { 3: [fileId] }
    }));
    t.after(() => {
        uploader.destroy();
        host.destroy();
    });
    uploader.blobsByHash.set(hash, new Blob([bytes]));
    uploader._setupTransferHandlers();
    host._setupTransferHandlers();

    const completed = waitFor(host, 'transfer-complete');
    assert.equal((await host.maybeAutoDownload(fileId)), true);
    assert.equal((await completed).state, 'available');
    assert.deepEqual(hostStorage.blobs.get(hash), bytes);
    assert.equal(hostEntity.data.state, 'local');
});

test('a visitor drop reaches the owner while its destination layer is unloaded', async (t) => {
    const bytes = new Uint8Array(Buffer.from('accepted into an unloaded owner layer'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const hostKey = 'cold-layer-host-key';
    const uploaderKey = 'cold-layer-uploader-key';
    const fileId = 'cold-layer-visitor-file';
    const sourceSpace = {
        type: 'personal', ownerPublicKey: hostKey, layerId: 3
    };
    const manifest = {
        id: fileId,
        name: 'cold-layer.bin',
        size: bytes.byteLength,
        hash,
        owner: uploaderKey,
        shareCapability: {
            version: 1,
            data: {
                type: 'grid-file-share-v1',
                hash,
                owner: uploaderKey,
                space: sourceSpace
            },
            signature: 'signed-cold-layer-drop',
            signer: uploaderKey
        }
    };
    const hub = new NetworkHub();
    const uploader = new FileManager(makeGrid({
        network: hub.add('cold-layer-uploader-peer', uploaderKey),
        storage: makeStorage(),
        entity: {
            id: 'cold-layer-source',
            type: 'core:file',
            data: { ...manifest, id: 'cold-layer-source', state: 'local' }
        },
        userKey: uploaderKey,
        context: { type: 'visiting', owner: hostKey, targetLayer: 3 },
        cryptoApi: { async verify() { return true; } }
    }));
    const hostStorage = makeStorage();
    // The owner has only layer 0 loaded. Layer 3 exists solely as persisted
    // metadata, so there is deliberately no host FileEntity to trigger or
    // contextualize the download.
    const host = new FileManager(makeGrid({
        network: hub.add('cold-layer-host-peer', hostKey),
        storage: hostStorage,
        entities: [],
        userKey: hostKey,
        activeEntityIds: [],
        persistedLayers: {
            3: {
                layerInfo: { id: 3, owner: hostKey },
                entities: [{ id: fileId, type: 'core:file', data: { ...manifest } }]
            }
        }
    }));
    t.after(() => {
        uploader.destroy();
        host.destroy();
    });
    uploader.blobsByHash.set(hash, new Blob([bytes]));
    uploader._setupTransferHandlers();
    host._setupTransferHandlers();
    host.policy.autoDownload = 'never';

    assert.equal(await host.maybeAutoDownloadManifest({
        ...manifest,
        id: 'forged-custody-event',
        hash: 'f'.repeat(64)
    }, sourceSpace, { requiredCustody: true }), false,
    'an advisory event cannot bypass policy without an authoritative layer manifest');
    assert.equal(host.files.has('forged-custody-event'), false);

    const untrusted = await host.requestTransfer('untrusted-public-request', uploaderKey, {
        automatic: true,
        requiredCustody: true,
        manifest: {
            id: 'untrusted-public-request',
            name: 'untrusted.bin',
            size: 1,
            hash: 'e'.repeat(64),
            owner: uploaderKey
        }
    });
    assert.deepEqual(untrusted, { ok: false, reason: 'auto-download-disabled' },
        'the public transfer boundary revalidates custody instead of trusting its option');

    const shared = {
        requestId: 'shared-cold-transfer',
        fileId: 'preexisting-remote-file',
        fileIds: ['preexisting-remote-file'],
        hash,
        state: 'downloading',
        storageOrigin: 'remote',
        spaceKey: 'visiting:other-owner:2'
    };
    host.transfersByHash.set(hash, shared);
    host._downloadReservations.set(hash, bytes.byteLength);
    assert.equal(await host.maybeAutoDownloadManifest(
        manifest, sourceSpace, { requiredCustody: true }), true);
    assert.equal(shared.requiredCustody, true);
    assert.equal(shared.storageOrigin, 'owned');
    assert.equal(shared.spaceKey, 'personal:cold-layer-host-key:3');
    assert.equal(shared.fileIds.includes(fileId), true);
    assert.equal(host._downloadReservations.has(hash), false);
    host.transfersByHash.delete(hash);

    const completed = waitFor(host, 'transfer-complete');
    assert.equal(await host.maybeAutoDownloadManifest(
        manifest, sourceSpace, { requiredCustody: true }), true);
    assert.equal(host._downloadLayerRank([fileId]), 1,
        'an unloaded destination remains background work');
    assert.equal((await completed).state, 'available');
    assert.deepEqual(hostStorage.blobs.get(hash), bytes);
    assert.equal(host.files.get(fileId)?.requiredCustody, true);
    assert.deepEqual(host.files.get(fileId)?.sourceSpace, sourceSpace);
    assert.equal(host.transfersByHash.get(hash)?.storageOrigin, 'owned');
});

test('a background download yields a slot mid-transfer and still finishes', async (t) => {
    const hostKey = 'yielding-host-key';
    const backgroundKey = 'background-provider-key';
    const foregroundKey = 'foreground-provider-key';
    const capability = (hash, owner, layerId) => ({
        version: 1,
        data: {
            type: 'grid-file-share-v1',
            hash,
            owner,
            space: { type: 'personal', ownerPublicKey: hostKey, layerId }
        },
        signature: `signed-${hash.slice(0, 8)}`,
        signer: owner
    });
    // Two chunks each, so a transfer can be held open at exactly one chunk.
    const twoChunks = (seed) => {
        const bytes = new Uint8Array(CHUNK_BYTES + 41);
        for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + seed) & 0xff;
        return bytes;
    };
    const files = {
        b1: { bytes: twoChunks(1), owner: backgroundKey, layerId: 3 },
        b2: { bytes: twoChunks(2), owner: backgroundKey, layerId: 3 },
        a1: { bytes: twoChunks(3), owner: foregroundKey, layerId: 0 }
    };
    for (const [fileId, file] of Object.entries(files)) {
        file.hash = createHash('sha256').update(file.bytes).digest('hex');
        file.manifest = {
            id: fileId,
            name: `${fileId}.bin`,
            size: file.bytes.byteLength,
            hash: file.hash,
            owner: file.owner,
            shareCapability: capability(file.hash, file.owner, file.layerId)
        };
    }

    const hub = new NetworkHub();
    // Hold the second chunk of every background file until the yield has been
    // observed, so both background downloads are genuinely mid-transfer.
    const backgroundNetwork = hub.add('background-provider-peer', backgroundKey);
    const heldChunks = [];
    let holding = true;
    const sendSigned = backgroundNetwork.sendSignedToPeer;
    backgroundNetwork.sendSignedToPeer = async (peerId, type, payload) => {
        if (holding && type === 'file-fetch-chunk' && payload?.seq === 1) {
            heldChunks.push(() => sendSigned(peerId, type, payload));
            return true;
        }
        return await sendSigned(peerId, type, payload);
    };
    const releaseChunks = async () => {
        holding = false;
        const pending = heldChunks.splice(0, heldChunks.length);
        for (const send of pending) await send();
    };

    const makeProvider = (network, userKey, ids, context) => {
        const manager = new FileManager(makeGrid({
            network,
            storage: makeStorage(),
            entities: ids.map((fileId) => ({
                id: `${fileId}-source`,
                type: 'core:file',
                data: { ...files[fileId].manifest, id: `${fileId}-source`, state: 'local' }
            })),
            userKey,
            context,
            cryptoApi: { async verify() { return true; } }
        }));
        for (const fileId of ids) {
            manager.blobsByHash.set(files[fileId].hash, new Blob([files[fileId].bytes]));
        }
        manager._setupTransferHandlers();
        return manager;
    };
    const backgroundProvider = makeProvider(backgroundNetwork, backgroundKey, ['b1', 'b2'],
        { type: 'visiting', owner: hostKey, targetLayer: 3 });
    const foregroundProvider = makeProvider(
        hub.add('foreground-provider-peer', foregroundKey), foregroundKey, ['a1'],
        { type: 'visiting', owner: hostKey, targetLayer: 0 });

    const hostEntities = Object.entries(files).map(([fileId, file]) => ({
        id: fileId,
        type: 'core:file',
        data: { ...file.manifest, state: 'remote' },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    }));
    const hostStorage = makeStorage();
    const host = new FileManager(makeGrid({
        network: hub.add('yielding-host-peer', hostKey),
        storage: hostStorage,
        entities: hostEntities,
        userKey: hostKey,
        activeEntityIds: ['a1'],
        backgroundLayers: { 3: ['b1', 'b2'] }
    }));
    t.after(() => {
        backgroundProvider.destroy();
        foregroundProvider.destroy();
        host.destroy();
    });
    host._setupTransferHandlers();
    const spaces = host.grid.modules.get('core.spaces').api;
    const enterLayer = (layerId) => {
        spaces.getActiveLayer = () => layerId;
        spaces.getVisibleLayerIds = () => [layerId];
    };

    // Standing in layer 3, both of its files are foreground and take both slots.
    enterLayer(3);
    assert.equal(await host.maybeAutoDownload('b1'), true);
    assert.equal(await host.maybeAutoDownload('b2'), true);
    while (heldChunks.length < 2) await hub.flush();
    assert.equal(host._activeTransferCount(), 2);

    // Walk to layer 0 and want a file there. Both running downloads are now
    // background and holding every slot.
    const paused = waitFor(host, 'transfer-paused');
    const foregroundDone = waitFor(host, 'transfer-complete');
    enterLayer(0);
    assert.equal(await host.maybeAutoDownload('a1'), true);

    const yielded = await paused;
    assert.equal(await foregroundDone.then((snapshot) => snapshot.fileId), 'a1');
    assert.deepEqual(hostStorage.blobs.get(files.a1.hash), files.a1.bytes);
    assert.equal(yielded.completedChunks, 1, 'the yielded download keeps its partial');
    assert.deepEqual([...host.autoDownloadQueue.keys()], [yielded.fileId],
        'the yielded download is queued again, not dropped');

    // The held chunk lets the surviving background download finish, which frees
    // the slot the yielded one is waiting for.
    await releaseChunks();
    while (hostStorage.blobs.size < 3) await hub.flush();

    for (const [fileId, file] of Object.entries(files)) {
        assert.deepEqual(hostStorage.blobs.get(file.hash), file.bytes, `${fileId} bytes`);
    }
    assert.deepEqual(hostEntities.map((entity) => entity.data.state),
        ['local', 'local', 'local']);
    assert.equal(host.autoDownloadQueue.size, 0);
    // Resumed from the durable partial rather than restarting: chunk 0 of the
    // yielded file was fetched exactly once.
    const yieldedRequestIds = new Set(hub.messages
        .filter((message) => message.type === 'file-fetch-request' &&
            message.payload?.hash === yielded.hash)
        .map((message) => message.payload.requestId));
    assert.ok(yieldedRequestIds.size >= 2, 'the yielded download was requested again');
    assert.equal(
        hub.messages.filter((message) => message.type === 'file-fetch-chunk-request' &&
            yieldedRequestIds.has(message.payload?.requestId) && message.seq === 0).length,
        1);
});

test('a host refuses layer content to a peer that may not visit the layer', async (t) => {
    const bytes = new Uint8Array(Buffer.from('content a stranger must not be able to pull'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const hostKey = 'host-key';
    const strangerKey = 'stranger-key';
    const uploaderKey = 'departed-uploader-key';
    const fileId = 'guarded-file';

    const hub = new NetworkHub();
    const hostEntity = {
        id: fileId,
        type: 'core:file',
        data: {
            id: fileId,
            name: 'guarded.bin',
            size: bytes.byteLength,
            hash,
            owner: uploaderKey,
            state: 'local'
        }
    };
    const host = new FileManager(makeGrid({
        network: hub.add('host-peer', hostKey),
        storage: makeStorage(),
        entity: hostEntity,
        userKey: hostKey,
        canUserVisitLayer: () => false
    }));
    const stranger = new FileManager(makeGrid({
        network: hub.add('stranger-peer', strangerKey),
        storage: makeStorage(),
        entity: {
            id: fileId,
            type: 'core:file',
            data: {
                name: 'guarded.bin',
                size: bytes.byteLength,
                hash,
                owner: uploaderKey,
                state: 'remote'
            },
            updateVisualState(state) { this.data.state = state; },
            setTransferProgress(progress) { this.progress = progress; }
        },
        userKey: strangerKey,
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 }
    }));
    t.after(() => {
        host.destroy();
        stranger.destroy();
    });
    host.blobsByHash.set(hash, new Blob([bytes]));
    host._setupTransferHandlers();
    stranger._setupTransferHandlers();

    const failed = waitFor(stranger, 'transfer-failed');
    assert.equal((await stranger.requestTransfer(fileId, uploaderKey)).ok, true);
    assert.equal((await failed).error, 'content not available on this peer');
    assert.equal(stranger.blobsByHash.has(hash), false);
});

test('the default policy downloads a joined space instead of leaving placeholders', async (t) => {
    assert.equal(DEFAULT_FILE_DATA_POLICY.autoDownload, 'always',
        'a visitor who sees only placeholders has no way to know content is missing');

    const hash = 'd'.repeat(64);
    const entity = {
        id: 'joined-space-file',
        type: 'core:file',
        data: {
            name: 'joined.bin',
            size: 4096,
            hash,
            owner: 'host-key',
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; }
    };
    const storage = makeStorage();
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('local-peer', 'local-key'),
        storage,
        entity,
        userKey: 'local-key',
        context: { type: 'visiting', owner: 'host-key', targetLayer: 0 }
    }));
    t.after(() => manager.destroy());

    assert.equal(manager.policy.autoDownload, 'always');
    assert.equal(normalizeFileDataPolicy({}).autoDownload, 'always',
        'a stored policy that predates this field still syncs the space');
    assert.equal(await manager.maybeAutoDownload(entity.id), true);
});

test('blocking the uploader is not routed around by a reachable host', async (t) => {
    const hash = 'e'.repeat(64);
    const hostKey = 'host-key';
    const uploaderKey = 'blocked-uploader-key';
    const entity = {
        id: 'blocked-uploader-file',
        type: 'core:file',
        data: {
            name: 'blocked.bin',
            size: 8,
            hash,
            owner: uploaderKey,
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; }
    };
    const hub = new NetworkHub();
    hub.add('host-peer', hostKey);
    const notifications = [];
    const manager = new FileManager(makeGrid({
        network: hub.add('local-peer', 'local-key'),
        storage: makeStorage(),
        entity,
        userKey: 'local-key',
        blockedUsers: [uploaderKey],
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 },
        notifications
    }));
    t.after(() => manager.destroy());

    const result = await manager.requestTransfer(entity.id, uploaderKey);
    assert.deepEqual(result, { ok: false, reason: 'provider-blocked' });
    assert.equal(manager._providerWaits.has(hash), false,
        'a blocked provider is a decision, not something to retry later');
    assert.equal(notifications.at(-1)?.message, 'File provider is blocked');
});

test('a declining provider hands the download to another peer holding the file', async (t) => {
    const bytes = new Uint8Array(Buffer.from('bytes a fellow visitor already downloaded'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const hostKey = 'host-key';
    const seederKey = 'seeder-key';
    const requesterKey = 'requester-key';
    const uploaderKey = 'departed-uploader-key';
    const fileId = 'reseeded-file';
    const visiting = { type: 'visiting', owner: hostKey, targetLayer: 0 };
    const fileData = {
        id: fileId,
        name: 'reseeded.bin',
        size: bytes.byteLength,
        hash,
        owner: uploaderKey
    };

    const hub = new NetworkHub();
    // The host is reachable but has never held these bytes.
    const host = new FileManager(makeGrid({
        network: hub.add('host-peer', hostKey),
        storage: makeStorage(),
        entity: { id: fileId, type: 'core:file', data: { ...fileData, state: 'remote' } },
        userKey: hostKey
    }));
    // Another visitor downloaded it earlier and can re-seed it.
    const seeder = new FileManager(makeGrid({
        network: hub.add('seeder-peer', seederKey),
        storage: makeStorage(),
        entity: { id: fileId, type: 'core:file', data: { ...fileData, state: 'local' } },
        userKey: seederKey,
        context: visiting,
        colocated: [requesterKey, hostKey]
    }));
    const requesterStorage = makeStorage();
    const entity = {
        id: fileId,
        type: 'core:file',
        data: { ...fileData, state: 'remote' },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const requester = new FileManager(makeGrid({
        network: hub.add('requester-peer', requesterKey),
        storage: requesterStorage,
        entity,
        userKey: requesterKey,
        context: visiting,
        colocated: [seederKey, hostKey]
    }));
    t.after(() => {
        host.destroy();
        seeder.destroy();
        requester.destroy();
    });
    seeder.blobsByHash.set(hash, new Blob([bytes]));
    host._setupTransferHandlers();
    seeder._setupTransferHandlers();
    requester._setupTransferHandlers();

    const completed = waitFor(requester, 'transfer-complete');
    assert.equal((await requester.requestTransfer(fileId, uploaderKey)).ok, true);
    const finalSnapshot = await completed;

    assert.equal(finalSnapshot.state, 'available');
    assert.equal(finalSnapshot.provider, seederKey,
        'the walk moves past the host that declined to the peer that has it');
    assert.deepEqual(requesterStorage.blobs.get(hash), bytes);
    assert.ok(hub.messages.some((message) =>
        message.to === 'host-peer' && message.type === 'file-fetch-request'),
        'the more likely holders are still asked first');
});

test('re-seeding needs the peer and requester to be standing in the same space', async (t) => {
    const hash = 'a'.repeat(64);
    const hostKey = 'host-key';
    const seederKey = 'seeder-key';
    const binding = { type: 'personal', ownerPublicKey: hostKey, layerId: 0 };
    const storage = makeStorage();
    storage.blobs.set(hash, new Uint8Array([1, 2, 3]));
    const build = ({ context, colocated }) => {
        const manager = new FileManager(makeGrid({
            network: new NetworkHub().add('seeder-peer', seederKey),
            storage,
            entity: {
                id: 'reseed-candidate',
                type: 'core:file',
                data: {
                    id: 'reseed-candidate',
                    name: 'shared.bin',
                    hash,
                    size: 3,
                    owner: 'departed-uploader-key',
                    state: 'local'
                }
            },
            userKey: seederKey,
            context,
            colocated
        }));
        t.after(() => manager.destroy());
        return manager;
    };

    const inSpace = build({
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 },
        colocated: ['requester-key']
    });
    assert.equal(await inSpace._authorizeUploadHash(hash, 'requester-key', binding), true);
    assert.equal(await inSpace._authorizeUploadHash(hash, 'elsewhere-key', binding), false,
        'a requester who is not in this space gets nothing');
    assert.equal(await inSpace._authorizeUploadHash(hash, 'requester-key', {
        type: 'personal', ownerPublicKey: hostKey, layerId: 3
    }), false, 'the binding must name the layer we are actually in');

    const goneHome = build({
        context: { type: 'personal', owner: seederKey, targetLayer: 0 },
        colocated: ['requester-key']
    });
    assert.equal(await goneHome._authorizeUploadHash(hash, 'requester-key', binding), false,
        'leaving the room stops re-seeding its content');
});

test('re-seeding never releases a component asset without its owner capability', async (t) => {
    const hash = 'b'.repeat(64);
    const hostKey = 'host-key';
    const seederKey = 'seeder-key';
    const binding = { type: 'personal', ownerPublicKey: hostKey, layerId: 0 };
    const storage = makeStorage();
    storage.blobs.set(hash, new Uint8Array([4, 5, 6]));
    const manager = new FileManager(makeGrid({
        network: new NetworkHub().add('seeder-peer', seederKey),
        storage,
        userKey: seederKey,
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 },
        colocated: ['requester-key'],
        componentReferences: [{
            id: 'component:object:remote:model:asset',
            referenceId: 'component:object:remote:model:asset',
            assetReference: true,
            name: 'remote.glb',
            hash,
            size: 3,
            mimeType: 'model/gltf-binary',
            owner: 'departed-uploader-key'
        }],
        cryptoApi: { async verify() { return true; } }
    }));
    t.after(() => manager.destroy());

    assert.equal(await manager._authorizeUploadHash(hash, 'requester-key', binding), false);
});

test('a reconnecting host drains parked downloads instead of tripping its upload limit', async (t) => {
    const hostKey = 'host-key';
    const requesterKey = 'requester-key';
    const files = Array.from({ length: 5 }, (_, index) => {
        const bytes = new Uint8Array(Buffer.from(`parked file number ${index}`));
        return {
            id: `parked-${index}`,
            hash: createHash('sha256').update(bytes).digest('hex'),
            bytes
        };
    });

    const hub = new NetworkHub();
    const requesterNetwork = hub.add('requester-peer', requesterKey);
    const entities = files.map((file) => ({
        id: file.id,
        type: 'core:file',
        data: {
            id: file.id,
            name: `${file.id}.bin`,
            size: file.bytes.byteLength,
            hash: file.hash,
            owner: hostKey,
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    }));
    const requesterStorage = makeStorage();
    const requester = new FileManager(makeGrid({
        network: requesterNetwork,
        storage: requesterStorage,
        entities,
        userKey: requesterKey,
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 }
    }));
    t.after(() => requester.destroy());
    requester._setupTransferHandlers();

    for (const file of files) {
        assert.deepEqual(await requester.requestTransfer(file.id, hostKey),
            { ok: false, reason: 'provider-unreachable' });
    }
    assert.equal(requester._providerWaits.size, files.length);

    const host = new FileManager(makeGrid({
        network: hub.add('host-peer', hostKey),
        storage: makeStorage(),
        entities: entities.map((entity) => ({
            ...entity,
            data: { ...entity.data, state: 'local' },
            updateVisualState() {}
        })),
        userKey: hostKey
    }));
    t.after(() => host.destroy());
    for (const file of files) host.blobsByHash.set(file.hash, new Blob([file.bytes]));
    host._setupTransferHandlers();

    let peakConcurrent = 0;
    requester.on('transfer-started', () => {
        peakConcurrent = Math.max(peakConcurrent, requester._activeTransferCount());
    });
    const done = new Promise((resolve) => {
        const seen = new Set();
        requester.on('transfer-complete', (snapshot) => {
            seen.add(snapshot.hash);
            if (seen.size === files.length) resolve();
        });
    });

    hub.emit('requester-peer', 'peer-joined', { id: 'host-peer', publicKey: hostKey });
    await done;

    for (const file of files) {
        assert.deepEqual(requesterStorage.blobs.get(file.hash), file.bytes,
            `${file.id} arrived`);
    }
    assert.ok(peakConcurrent <= 2,
        `parked downloads stay within the provider's per-peer upload limit (saw ${peakConcurrent})`);
    assert.equal(requester._providerWaits.size, 0);
});

test('blocking the uploader mid-transfer stops a stand-in from finishing it', async (t) => {
    const bytes = new Uint8Array(Buffer.from('a file whose uploader gets blocked partway'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const hostKey = 'host-key';
    const uploaderKey = 'departed-uploader-key';
    const requesterKey = 'requester-key';
    const fileId = 'blocked-midway-file';
    const fileData = {
        id: fileId,
        name: 'midway.bin',
        size: bytes.byteLength,
        hash,
        owner: uploaderKey
    };

    const hub = new NetworkHub();
    const host = new FileManager(makeGrid({
        network: hub.add('host-peer', hostKey),
        storage: makeStorage(),
        entity: { id: fileId, type: 'core:file', data: { ...fileData, state: 'local' } },
        userKey: hostKey
    }));
    const blockedUsers = [];
    const entity = {
        id: fileId,
        type: 'core:file',
        data: { ...fileData, state: 'remote' },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const requesterStorage = makeStorage();
    const requester = new FileManager(makeGrid({
        network: hub.add('requester-peer', requesterKey),
        storage: requesterStorage,
        entity,
        userKey: requesterKey,
        blockedUsers,
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 }
    }));
    t.after(() => {
        host.destroy();
        requester.destroy();
    });
    host.blobsByHash.set(hash, new Blob([bytes]));
    host._setupTransferHandlers();
    requester._setupTransferHandlers();

    const failed = waitFor(requester, 'transfer-failed');
    assert.equal((await requester.requestTransfer(fileId, uploaderKey)).ok, true);
    const transfer = requester.transfersByHash.get(hash);
    assert.equal(transfer.provider, hostKey, 'the host is standing in for the uploader');
    // The user blocks the uploader while the stand-in transfer is in flight.
    blockedUsers.push(uploaderKey);

    assert.equal((await failed).error, 'provider is blocked');
    assert.equal(requesterStorage.blobs.has(hash), false);
});

test('a request that is never delivered ends up parked again, not dead', async (t) => {
    const hash = 'f'.repeat(64);
    const hostKey = 'host-key';
    const hub = new NetworkHub();
    const requesterNetwork = hub.add('requester-peer', 'requester-key');
    hub.add('host-peer', hostKey);
    // A socket that closed after the roster lookup still signs the payload.
    requesterNetwork.sendSignedToPeer = async () => ({ signature: 'signed-but-undelivered' });
    const entity = {
        id: 'undelivered-file',
        type: 'core:file',
        data: {
            name: 'undelivered.bin',
            size: 12,
            hash,
            owner: hostKey,
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const requester = new FileManager(makeGrid({
        network: requesterNetwork,
        storage: makeStorage(),
        entity,
        userKey: 'requester-key',
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 }
    }));
    t.after(() => requester.destroy());

    const started = await requester.requestTransfer(entity.id, hostKey);
    assert.equal(started.ok, true, 'a signed payload looks sent even with no open socket');
    assert.equal(requester._providerWaits.has(hash), false);

    // Nothing ever answers, so the inactivity deadline fires. That must leave
    // something for the next roster event to retry rather than a dead end.
    requester._failTransfer(started.requestId, 'transfer timed out');
    const wait = requester._providerWaits.get(hash);
    assert.ok(wait, 'an undelivered request is parked again once it times out');
    assert.equal(wait.recordedProvider, hostKey);
    assert.equal(requester.transfersByHash.get(hash)?.state, 'failed');
});

test('a block during the final chunk write stops the file from being published', async (t) => {
    const bytes = new Uint8Array(Buffer.from('bytes blocked while the last chunk lands'));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const hostKey = 'host-key';
    const uploaderKey = 'departed-uploader-key';
    const requesterKey = 'requester-key';
    const fileId = 'blocked-at-finalize';
    const fileData = {
        id: fileId,
        name: 'finalize.bin',
        size: bytes.byteLength,
        hash,
        owner: uploaderKey
    };

    const hub = new NetworkHub();
    const host = new FileManager(makeGrid({
        network: hub.add('host-peer', hostKey),
        storage: makeStorage(),
        entity: { id: fileId, type: 'core:file', data: { ...fileData, state: 'local' } },
        userKey: hostKey
    }));
    const blockedUsers = [];
    const requesterStorage = makeStorage();
    // Block the uploader while the durable write of the last chunk is pending.
    const savePartialChunk = requesterStorage.api.savePartialChunk;
    requesterStorage.api.savePartialChunk = async (...args) => {
        const result = await savePartialChunk(...args);
        blockedUsers.push(uploaderKey);
        return result;
    };
    const entity = {
        id: fileId,
        type: 'core:file',
        data: { ...fileData, state: 'remote' },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const requester = new FileManager(makeGrid({
        network: hub.add('requester-peer', requesterKey),
        storage: requesterStorage,
        entity,
        userKey: requesterKey,
        blockedUsers,
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 }
    }));
    t.after(() => {
        host.destroy();
        requester.destroy();
    });
    host.blobsByHash.set(hash, new Blob([bytes]));
    host._setupTransferHandlers();
    requester._setupTransferHandlers();

    const failed = waitFor(requester, 'transfer-failed');
    assert.equal((await requester.requestTransfer(fileId, uploaderKey)).ok, true);
    assert.equal((await failed).error, 'provider is blocked');
    assert.equal(await requester.hasBlobFor(hash), false,
        'a file blocked mid-write never becomes readable');
    assert.equal(entity.data.state, 'unavailable');
});

test('unloading during admission leaves no entity stuck showing progress', async (t) => {
    const hash = 'c'.repeat(64);
    const hostKey = 'host-key';
    const storage = makeStorage();
    let releaseAdmission;
    const blocked = new Promise((resolve) => { releaseAdmission = resolve; });
    const getBlobStatus = storage.api.getBlobStatus;
    storage.api.getBlobStatus = async (...args) => {
        await blocked;
        return getBlobStatus ? getBlobStatus(...args) : null;
    };
    const entity = {
        id: 'unloaded-mid-admission',
        type: 'core:file',
        data: {
            id: 'unloaded-mid-admission',
            name: 'midair.bin',
            size: 64,
            hash,
            owner: hostKey,
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; },
        setTransferProgress(progress) { this.progress = progress; }
    };
    const hub = new NetworkHub();
    hub.add('host-peer', hostKey);
    const manager = new FileManager(makeGrid({
        network: hub.add('local-peer', 'local-key'),
        storage,
        entity,
        userKey: 'local-key',
        context: { type: 'visiting', owner: hostKey, targetLayer: 0 }
    }));

    const pending = manager.requestTransfer(entity.id, hostKey);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(entity.data.state, 'transferring');
    assert.equal(manager.transfersByHash.get(hash)?.state, 'starting');

    const carried = [...manager.transfersByHash.values()]
        .filter((transfer) => transfer.state === 'starting')
        .map((transfer) => transfer.fileId);
    manager.destroy({ reloading: true });
    releaseAdmission();
    assert.deepEqual(await pending, { ok: false, reason: 'cancelled' });

    assert.deepEqual(carried, [entity.id],
        'a starting reservation is visible to onUnload so a reload can resume it');
    assert.equal(entity.data.state, 'remote',
        'entity.data.state outlives this module, so it must not keep saying transferring');
});

test('two drains share one concurrency count across queued and parked downloads', async (t) => {
    const hashes = Array.from({ length: 4 }, (_, index) => String(index + 1).repeat(64));
    const entities = hashes.map((hash, index) => ({
        id: `shared-${index}`,
        type: 'core:file',
        data: {
            id: `shared-${index}`,
            name: `shared-${index}.bin`,
            size: 10,
            hash,
            owner: 'provider-key',
            state: 'remote'
        },
        updateVisualState(state) { this.data.state = state; }
    }));
    const hub = new NetworkHub();
    hub.add('provider-peer', 'provider-key');
    const manager = new FileManager(makeGrid({
        network: hub.add('local-peer', 'local-key'),
        storage: makeStorage(),
        entities,
        userKey: 'local-key',
        context: { type: 'visiting', owner: 'provider-key', targetLayer: 0 }
    }));
    t.after(() => manager.destroy());
    manager.policy.autoDownload = 'always';

    // Two downloads are already holding the provider's upload slots, one of
    // them still in the synchronous `starting` reservation the old counter
    // could not see.
    manager.transfersByHash.set(hashes[0], {
        hash: hashes[0], fileId: entities[0].id, state: 'downloading', automatic: true
    });
    manager.transfers.set('request-0', manager.transfersByHash.get(hashes[0]));
    manager.transfersByHash.set(hashes[1], {
        hash: hashes[1], fileId: entities[1].id, state: 'starting', automatic: true
    });
    assert.equal(manager._activeTransferCount(), 2);

    const started = [];
    const realRequestTransfer = manager.requestTransfer.bind(manager);
    manager.requestTransfer = async (fileId, provider, options) => {
        started.push(fileId);
        return await realRequestTransfer(fileId, provider, options);
    };
    manager._recordProviderWait(hashes[3], [entities[3].id], 'provider-key',
        ['provider-key'], true);

    await manager.maybeAutoDownload(entities[2].id);
    await manager._drainAutoDownloadQueue();
    await manager._retryProviderWaits();

    assert.deepEqual(started, [],
        'neither drain admits work while the provider already has two');
    assert.equal(manager.autoDownloadQueue.size, 1);
    assert.equal(manager._providerWaits.size, 1);
});

test('component asset transfers use their granted space before entry and in background layers', (t) => {
    const manager = new FileManager(makeGrid({ userKey: 'visitor', storage: makeStorage(), network: {},
        context: { type: 'personal', owner: 'visitor', targetLayer: 0 } }));
    t.after(() => manager.destroy());
    const destination = { type: 'personal', ownerPublicKey: 'host', layerId: 7 };
    const hash = 'a'.repeat(64);
    manager.registerAssetReference('review-source', { hash, size: 10, owner: 'host',
        shareCapability: { data: { type: 'grid-file-share-v1', hash, owner: 'host', space: destination } } });
    assert.deepEqual(manager._transferSpaceBindingForFile('review-source'), destination);
    assert.equal(manager._spaceKeyForFile('review-source'), manager._spaceKeyForTransferBinding(destination));
    manager.unregisterAssetReference('review-source');
    assert.deepEqual(manager._transferSpaceBindingForFile('review-source'),
        { type: 'personal', ownerPublicKey: 'visitor', layerId: 0 });
});

test('image labels follow the displayed lower edge after fitting, resizing, rotating and showing a bezel', () => {
    const mesh = new THREE.Group();
    const imagePlane = new THREE.Mesh(new THREE.PlaneGeometry(.55,.4));
    const bezelMesh = new THREE.Mesh(new THREE.BoxGeometry(.65,.5,.05));
    imagePlane.position.z = .03;
    bezelMesh.visible = false;
    const sprite = new THREE.Object3D();
    mesh.add(imagePlane, bezelMesh, sprite);
    const tag = Object.assign(Object.create(NameTag.prototype), { sprite, baseHeight:.15, baseWidth:.6, radius:10 });
    let flatland = false;
    const api = {
        isFlatlandPresentationActive: () => flatland,
        getFlatlandPresentationMatrix: (_, matrix, target) => target.makeRotationX(-Math.PI/2).multiply(matrix)
    };
    const entity = { mesh, imagePlane, bezelMesh, data:{}, grid:{ modules:{ get:() => ({ api }) } } };
    const gap = () => {
        tag.update(entity);
        mesh.updateMatrixWorld(true);
        const surface = bezelMesh.visible ? bezelMesh : imagePlane;
        const bounds = new THREE.Box3().setFromObject(surface);
        const center = sprite.getWorldPosition(new THREE.Vector3());
        assert.ok(Math.abs(bounds.min.y - center.y - tag.baseHeight / 2 - .12) < 1e-6);
        assert.ok(Math.abs(sprite.getWorldScale(new THREE.Vector3()).y - .15) < 1e-6);
    };
    for (flatland of [false,true]) {
        for (const [width,height] of [[800,100],[100,800],[400,400]]) {
            FileEntity.prototype._fitImagePlane.call(entity, {width,height});
            for (const angle of [0,Math.PI/4,Math.PI/2]) {
                mesh.rotation.z = angle;
                for (const x of [1,8]) {
                    mesh.scale.set(x,2,1);
                    bezelMesh.visible = false;
                    gap();
                    bezelMesh.visible = true;
                    gap();
                }
            }
        }
    }
    for (const surface of [imagePlane,bezelMesh]) {
        surface.material.dispose();
        surface.geometry.dispose();
    }
});
