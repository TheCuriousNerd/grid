import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { normalizeAvatarModel, playerAvatarMotion } from '../shared/avatar-model.js';
import { validateAvatarBlob, acquireAvatarModel } from '../src/modules/core/presence/AvatarModel.js';
import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import { AvatarEntity } from '../src/modules/core/presence/entities/AvatarEntity.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';

async function selection(blob) {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    return { kind: 'vrm', hash: [...bytes].map(v => v.toString(16).padStart(2, '0')).join(''), size: blob.size, height: 1.8 };
}
async function mutateBlob(mutator) {
    const source = await makeMinimalVRMBlob().arrayBuffer();
    const sourceView = new DataView(source);
    const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(source, 20, sourceView.getUint32(12, true))));
    mutator(doc);
    const json = new TextEncoder().encode(JSON.stringify(doc));
    const length = (json.length + 3) & ~3;
    const bin = source.slice(20 + sourceView.getUint32(12, true));
    const bytes = new ArrayBuffer(20 + length + bin.byteLength), view = new DataView(bytes);
    view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, bytes.byteLength, true);
    view.setUint32(12, length, true); view.setUint32(16, 0x4e4f534a, true);
    new Uint8Array(bytes, 20, length).fill(32); new Uint8Array(bytes, 20, json.length).set(json);
    new Uint8Array(bytes, 20 + length).set(new Uint8Array(bin));
    return new Blob([bytes]);
}

test('metadata is bounded and disc reset clears the selected hash', () => {
    assert.equal(normalizeAvatarModel({ kind: 'vrm', hash: 'https://evil' }).kind, 'disc');
    assert.equal(normalizeAvatarModel({ kind: 'vrm', hash: 'a'.repeat(64), size: 40e6 }).kind, 'disc');
    assert.deepEqual(normalizeAvatarModel({ kind: 'disc', hash: 'a'.repeat(64), height: 90 }), { kind: 'disc', height: 2.4, animate: true });
});
test('motion reflects actual grounded movement, sprint speed, airborne and flight state', () => {
    const scene = { walkMode: true, walkGrounded: true, moveSpeed: 6, velocity: new THREE.Vector3() };
    assert.equal(playerAvatarMotion(scene), 'idle');
    scene.velocity.x = 6; assert.equal(playerAvatarMotion(scene), 'walk');
    scene.velocity.x = 15; assert.equal(playerAvatarMotion(scene), 'run');
    scene.walkGrounded = false; assert.equal(playerAvatarMotion(scene), 'jump');
    scene.walkMode = false; assert.equal(playerAvatarMotion(scene), 'fly');
    scene.viewMode = 'flatland'; assert.equal(playerAvatarMotion(scene), 'run');
});
test('avatar validator rejects external fetches, compressed expansion, excessive geometry and cyclic rigs before loading', async () => {
    await validateAvatarBlob(makeMinimalVRMBlob());
    for (const mutate of [d => { d.buffers[0].uri = 'https://example.com/private'; },
        d => { d.extensionsUsed.push('KHR_draco_mesh_compression'); },
        d => { d.accessors[0].count = 3_000_000; },
        d => { d.nodes[0].children = [0]; },
        d => { d.images = [{ uri: 'file:///secret' }]; }]) {
        await assert.rejects(validateAvatarBlob(await mutateBlob(mutate)));
    }
    await assert.rejects(validateAvatarBlob(new Blob(['bad'])));
});
test('real VRM controller blends movement clips and leases release independently and idempotently', async () => {
    globalThis.ProgressEvent ||= class { constructor(type, options) { this.type = type; Object.assign(this, options); } };
    globalThis.window ||= { innerWidth: 1000, innerHeight: 700 };
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob(), meta = await selection(blob);
    const grid = { modules: { get: id => id === 'core.assets' ? { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } } : { api: { ensureBlob: async () => blob } } } };
    for (let i = 0; i < 3; i++) {
        const lease = await acquireAvatarModel(grid, meta);
        for (const state of ['idle', 'walk', 'run', 'jump', 'idle']) for (let frame = 0; frame < 20; frame++) lease.update(0.016, state);
        assert.ok(lease.group.children[0].animations.some(clip => clip.name === 'Grid Avatar / Run'));
        lease.release(); lease.release();
        assert.equal(lease.group.parent, null);
    }
    await assert.rejects(acquireAvatarModel(grid, { ...meta, hash: 'b'.repeat(64) }), /hash mismatch/);
    assets.destroy();
});
test('avatar unload and selection races discard stale async model resources', async () => {
    let resolveLoad, releases = 0;
    const blob = makeMinimalVRMBlob(), meta = await selection(blob);
    const model = new THREE.Group(); model.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
    // Runtime-less result must release rather than silently replacing the disc.
    const entity = Object.create(AvatarEntity.prototype);
    Object.assign(entity, { data: {}, mesh: new THREE.Group(), discGroup: new THREE.Group(), setNameLabel() {},
        grid: { modules: { get: id => id === 'core.files' ? { api: { ensureBlob: () => new Promise(resolve => { resolveLoad = resolve; }) } } : { api: { acquireModelAsset: async () => ({ model, release() { releases++; } }) } } } } });
    entity.setAvatarModel(meta);
    entity.setAvatarModel({ kind: 'disc' });
    resolveLoad(blob);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(releases, 1); assert.equal(entity._avatarLease, null); assert.equal(entity.discGroup.visible, true);
});

test('legacy VRM 0.x imports use the same independent controller path', async () => {
    const blob = await mutateBlob(doc => {
        const modern = doc.extensions.VRMC_vrm;
        delete doc.extensions.VRMC_vrm;
        doc.extensionsUsed = doc.extensionsUsed.map(name => name === 'VRMC_vrm' ? 'VRM' : name);
        doc.extensions.VRM = { specVersion: '0.0', exporterVersion: 'Grid QA',
            meta: { title: 'Legacy test avatar', author: 'Grid', allowedUserName: 'Everyone', violentUssageName: 'Disallow', sexualUssageName: 'Disallow', commercialUssageName: 'Disallow', licenseName: 'CC0' },
            humanoid: { humanBones: Object.entries(modern.humanoid.humanBones).map(([bone, info]) => ({ bone, node: info.node, useDefaultValues: true })) } };
    });
    const assets = new AssetManager({ modules: { get: () => null } });
    const grid = { modules: { get: () => ({ api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }) } };
    const lease = await acquireAvatarModel(grid, await selection(blob), blob);
    lease.update(0.1, 'walk'); lease.release(); assets.destroy();
});

test('presence adopts replacement avatars by stable id after entity reconciliation', async () => {
    const { PresenceManager } = await import('../src/modules/core/presence/PresenceManager.js');
    let updates = 0;
    const replacement = { id: 'avatar-local-self', setPresence() { updates++; } };
    const registry = new Map([[replacement.id, replacement]]);
    const manager = new PresenceManager({ modules: { get: id => id === 'core.entities' ? { api: { get: id => registry.get(id) } } : null } });
    manager.localPresence = { publicKey: 'local' };
    manager.selfAvatar = { id: replacement.id, _avatarDestroyed: true };
    manager.update();
    assert.equal(manager.selfAvatar, replacement);
    assert.equal(updates, 2); // appearance adoption plus current motion
});
