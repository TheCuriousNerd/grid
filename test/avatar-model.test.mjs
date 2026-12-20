// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { getAvatarModelHeight, normalizeAvatarModel, playerAvatarMotion } from '../shared/avatar-model.js';
import { validateAvatarBlob, acquireAvatarModel } from '../src/modules/core/presence/AvatarModel.js';
import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import { AvatarEntity } from '../src/modules/core/presence/entities/AvatarEntity.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';
import { getModelAssetEyePosition } from '../src/modules/core/assets/ModelAssetLoader.js';

async function selection(blob) {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    return { kind: 'vrm', hash: [...bytes].map(v => v.toString(16).padStart(2, '0')).join(''), size: blob.size, height: 1.8 };
}
async function mutateBlob(mutator) {
    const source = await makeMinimalVRMBlob().arrayBuffer();
    const sourceView = new DataView(source);
    const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(source, 20, sourceView.getUint32(12, true))));
    const bin = source.slice(20 + sourceView.getUint32(12, true));
    mutator(doc, new DataView(bin, 8));
    const json = new TextEncoder().encode(JSON.stringify(doc));
    const length = (json.length + 3) & ~3;
    const bytes = new ArrayBuffer(20 + length + bin.byteLength), view = new DataView(bytes);
    view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, bytes.byteLength, true);
    view.setUint32(12, length, true); view.setUint32(16, 0x4e4f534a, true);
    new Uint8Array(bytes, 20, length).fill(32); new Uint8Array(bytes, 20, json.length).set(json);
    new Uint8Array(bytes, 20 + length).set(new Uint8Array(bin));
    return new Blob([bytes]);
}

test('metadata is bounded and disc reset clears the selected hash', () => {
    assert.equal(normalizeAvatarModel({ kind: 'vrm', hash: 'https://evil' }).kind, 'disc');
    assert.equal(normalizeAvatarModel({ kind: 'vrm', hash: 'a'.repeat(64), size: 2e9 }).kind, 'disc');
    assert.deepEqual(normalizeAvatarModel({ kind: 'disc', hash: 'a'.repeat(64), height: 90 }), { kind: 'disc', height: 2.4, scale: 1, animate: true });
});
test('avatar scale defaults to 1, is bounded independently of base height, and survives appearance serialization', () => {
    const model = { kind: 'vrm', hash: 'a'.repeat(64), size: 100, height: 1.8 };
    for (const scale of [undefined, null, NaN, Infinity, '2']) assert.equal(normalizeAvatarModel({ ...model, scale }).scale, 1);
    assert.equal(normalizeAvatarModel({ ...model, scale: -1 }).scale, 0.25);
    assert.equal(normalizeAvatarModel({ ...model, scale: 100 }).scale, 4);
    const saved = JSON.parse(JSON.stringify(normalizeAvatarModel({ ...model, scale: 1.5 })));
    assert.equal(normalizeAvatarModel(saved).scale, 1.5);
    assert.equal(saved.height, 1.8);
    assert.equal(getAvatarModelHeight(saved), 2.7);
});

test('scaled VRM leases change actual size and label height without changing the foot origin or other leases', async () => {
    globalThis.ProgressEvent ||= class {};
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob(), meta = await selection(blob);
    const grid = { modules: { get: id => id === 'core.assets' ? { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } } : null } };
    const original = await acquireAvatarModel(grid, meta, blob);
    try {
        for (const scale of [0.25, 0.5, 2, 4, 1]) {
            const model = { ...meta, scale };
            const lease = await acquireAvatarModel(grid, model, blob);
            try {
                const box = new THREE.Box3().setFromObject(lease.group);
                assert.ok(Math.abs(box.getSize(new THREE.Vector3()).y - 1.8 * scale) < 1e-6);
                assert.ok(Math.abs(box.min.y) < 1e-6, 'resizing stays anchored at the feet');
                assert.ok(Math.abs(new THREE.Box3().setFromObject(original.group).getSize(new THREE.Vector3()).y - 1.8) < 1e-6);
                const entity = Object.create(AvatarEntity.prototype);
                Object.assign(entity, { data: { avatarModel: model }, _avatarLease: lease, nameLabel: new THREE.Object3D() });
                entity.setNameLabel({ placement: 'above', distance: 0.2 });
                assert.ok(Math.abs(entity.nameLabel.position.y - (1.8 * scale + 0.3025)) < 1e-6);
                entity.setNameLabel({ placement: 'below', distance: 0.2 });
                assert.ok(Math.abs(entity.nameLabel.position.y + 0.3025) < 1e-6);
            } finally { lease.release(); }
        }
    } finally { original.release(); assets.destroy(); }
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
        const details = {};
        const eye = getModelAssetEyePosition(lease.group, details);
        assert.ok(eye && Number.isFinite(eye.y), 'real VRM exposes eye or head position');
        assert.equal(details.source, 'humanoid-head', 'the fixture has a head bone and no optional eye bones');
        lease.group.position.set(3, 2, 1);
        const movedEye = getModelAssetEyePosition(lease.group);
        assert.ok(movedEye.distanceTo(eye.clone().add(new THREE.Vector3(3, 2, 1))) < 1e-7,
            'eye position includes live avatar world transforms');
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
    await new Promise(resolve => setTimeout(resolve, 0));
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


test('texture budgets accept detailed avatars with headroom and reject count, dimensions and decoded expansion', async () => {
    async function textured(count, width, height) {
        return mutateBlob((doc, data) => {
            data.setUint32(0, 0x89504e47); data.setUint32(12, 0x49484452);
            data.setUint32(16, width); data.setUint32(20, height);
            const bufferView = doc.bufferViews.length;
            doc.bufferViews.push({ buffer: 0, byteOffset: 0, byteLength: 24 });
            doc.images = Array.from({ length: count }, () => ({ bufferView, mimeType: 'image/png' }));
            doc.textures = Array.from({ length: count }, (_, source) => ({ source }));
        });
    }
    await validateAvatarBlob(await textured(35, 1024, 1280)); // comparable to Aster decoded footprint
    await validateAvatarBlob(await textured(64, 1024, 1024)); // upper boundary
    await assert.rejects(validateAvatarBlob(await textured(129, 8, 8)), /textures budget/);
    await assert.rejects(validateAvatarBlob(await textured(17, 2048, 2048)), /texture budget/);
    await assert.rejects(validateAvatarBlob(await textured(1, 8192, 8)), /texture budget/);
});


test('VRM 0 and 1 locomotion lower both arms in their opposite normalized bases', async () => {
    const { createVRMAvatarAnimations, VRM_AVATAR_CLIPS } = await import('../src/modules/core/assets/VRMAvatarAnimations.js');
    const clipsFor = legacy => {
        const bones = new Map(['leftUpperArm', 'leftLowerArm', 'leftHand', 'rightUpperArm'].map(name => [name, new THREE.Object3D()]));
        const humanoid = {
            getNormalizedPose: () => ({}), getRawPose: () => ({}), setRawPose() {}, update() {},
            resetNormalizedPose() { for (const bone of bones.values()) bone.quaternion.identity(); },
            getRawBoneNode: name => bones.get(name),
            getNormalizedBoneNode: name => bones.get(name),
            setNormalizedPose(pose) { for (const [name, value] of Object.entries(pose)) bones.get(name)?.quaternion.fromArray(value.rotation); }
        };
        return { bones, clips: createVRMAvatarAnimations({ humanoid, scene: new THREE.Group(), meta: { metaVersion: legacy ? '0' : '1' } }) };
    };
    for (const legacy of [false, true]) {
        const { bones, clips } = clipsFor(legacy);
        for (const mode of ['idle', 'walk', 'run', 'jump']) {
            const clip = clips.find(clip => clip.name === VRM_AVATAR_CLIPS[mode]);
            for (const side of ['left', 'right']) {
                const track = clip.tracks.find(track => track.name === bones.get(side + 'UpperArm').uuid + '.quaternion');
                const q = new THREE.Quaternion().fromArray(track.values);
                const restDirection = (side === 'left' ? 1 : -1) * (legacy ? -1 : 1);
                const arm = new THREE.Vector3(restDirection, 0, 0).applyQuaternion(q);
                assert.ok(arm.y < -0.85, `${legacy ? 'VRM0' : 'VRM1'} ${mode} ${side} arm points down`);
            }
        }
    }
});

test('local fade preserves authored materials, remote leases and hidden VRM updates', async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob(), meta = await selection(blob);
    const grid = { modules: { get: () => ({ api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }) } };
    const local = await acquireAvatarModel(grid, meta, blob);
    const remote = await acquireAvatarModel(grid, meta, blob);
    const materials = lease => {
        const result = new Set();
        lease.group.traverse(object => { for (const m of Array.isArray(object.material) ? object.material : [object.material]) if (m) result.add(m); });
        return [...result];
    };
    const authored = materials(local).map(m => ({ m, opacity: m.opacity, transparent: m.transparent, depthWrite: m.depthWrite }));
    assert.ok(authored.length);
    local.setOpacity(0.5);
    for (const { m, opacity, transparent, depthWrite } of authored) {
        assert.equal(m.opacity, opacity); assert.equal(m.transparent, transparent); assert.equal(m.depthWrite, depthWrite);
        const shader = { uniforms: {}, fragmentShader: 'void main() { gl_FragColor = vec4(1.0); }' };
        m.onBeforeCompile(shader);
        assert.equal(shader.uniforms.gridAvatarOpacity.value, 0.5);
        assert.match(shader.fragmentShader, /gl_FragCoord.xy/);
        assert.match(shader.fragmentShader, /discard/);
    }
    assert.ok(materials(remote).every(m => m.opacity === 1 && m.transparent === false));
    local.setOpacity(0);
    assert.equal(local.group.visible, false);
    const runtime = local.group.children[0][Symbol.for('grid.modelAsset.runtime')];
    const update = runtime.update;
    let ticks = 0;
    const rig = new THREE.Group(); rig.add(local.group); rig.position.set(7, 3, 9);
    runtime.update = delta => {
        ticks++;
        assert.deepEqual(local.group.getWorldPosition(new THREE.Vector3()).toArray(), [7, 3, 9], 'runtime sees the current body rig world transform');
        return update.call(runtime, delta);
    };
    local.update(0.016, 'walk');
    assert.equal(ticks, 1, 'hidden avatars continue their existing VRM simulation');
    runtime.update = update;
    assert.equal(local.group.visible, false);
    local.setOpacity(1);
    assert.equal(local.group.visible, true);
    for (const { m, opacity, transparent, depthWrite } of authored) {
        assert.equal(m.opacity, opacity); assert.equal(m.transparent, transparent); assert.equal(m.depthWrite, depthWrite);
    }
    local.release(); remote.release(); assets.destroy();
});

test('first-person VRM handoffs keep one local entity and model lease until a real selection change', async () => {
    const { PresenceManager } = await import('../src/modules/core/presence/PresenceManager.js');
    let mode = 'third', opacity = 1, spawned = 0, removed = 0;
    const entity = { id: 'avatar-local-self', mesh: new THREE.Group(), setPresence() {}, setLocalAvatarOpacity(value) { this.opacity = value; } };
    const entities = { api: { spawn: async () => { spawned++; return entity; }, get: () => entity, remove: () => { removed++; } } };
    const scene = { api: { getCameraMode: () => mode, getLocalAvatarOpacity: () => opacity, getPlayerPose: () => ({ position: { x: 0, y: 0, z: 0 }, rotation: { y: 0 } }) } };
    const manager = new PresenceManager({ modules: { get: id => id === 'core.scene' ? scene : id === 'core.entities' ? entities : null } });
    manager.localPresence = { publicKey: 'local', avatarModel: { kind: 'vrm' } };
    await manager._ensureSelfAvatar();
    for (let cycle = 0; cycle < 3; cycle++) {
        for (const alpha of [1, 0.5, 0]) { opacity = alpha; manager.update(); assert.equal(entity.opacity, alpha); }
        mode = 'first'; manager._syncSelfAvatarVisibility(); manager.update();
        assert.equal(manager.selfAvatar, entity);
        mode = 'third'; opacity = 0.5; manager._syncSelfAvatarVisibility(); manager.update();
        assert.equal(manager.selfAvatar, entity);
    }
    assert.equal(spawned, 1); assert.equal(removed, 0);
    mode = 'first'; manager.localPresence.avatarModel = { kind: 'disc' }; manager._syncSelfAvatarVisibility();
    assert.equal(manager.selfAvatar, entity, 'first-person discs remain stable attachment targets'); assert.equal(removed, 0);
});

test('viewer-local opacity cannot hide a remote avatar', () => {
    const local = Object.create(AvatarEntity.prototype), remote = Object.create(AvatarEntity.prototype);
    for (const [entity, localUser] of [[local, true], [remote, false]]) {
        Object.assign(entity, { data: { localUser }, mesh: new THREE.Group(), _avatarLease: { setOpacity(value) { this.opacity = value; } } });
        entity.setLocalAvatarOpacity(0);
    }
    assert.equal(local.mesh.visible, false); assert.equal(local._avatarLease.opacity, 0);
    assert.equal(remote.mesh.visible, true); assert.equal(remote._avatarLease.opacity, undefined);
});

test('remote presence ticks and layer refreshes cannot reveal paused avatars', async () => {
    const { PresenceManager } = await import('../src/modules/core/presence/PresenceManager.js');
    const manager = new PresenceManager({ modules: { get: () => null } });
    const entity = { mesh: new THREE.Group(), setPresence(value) { this.latest = value; } };
    manager.avatarEntities.set('peer', entity);
    manager.remotePresences.set('peer', { publicKey: 'peer' });
    manager._isColocated = () => true;
    manager._paused = true; entity.mesh.visible = false;
    manager._updateAvatar('peer', { publicKey: 'peer', name: 'Updated while paused' });
    assert.equal(entity.mesh.visible, false, 'a network tick must not undo disable');
    assert.equal(entity.latest.name, 'Updated while paused', 'presence metadata still stays current');
    manager._refreshAvatarVisibility();
    assert.equal(entity.mesh.visible, false, 'a layer event must not undo disable');
    manager._paused = false; manager._refreshAvatarVisibility();
    assert.equal(entity.mesh.visible, true, 'enable can restore colocated avatars');
});

for (const local of [true, false]) test(`pending ${local ? 'local' : 'remote'} avatar spawn stays hidden and releases its model when presence is disabled`, async () => {
    const { PresenceManager } = await import('../src/modules/core/presence/PresenceManager.js');
    let complete;
    const entity = { id: local ? 'avatar-local-self' : 'avatar-peer', mesh: new THREE.Group(), pauseAvatarModel(value) { this.paused = value; } };
    const entities = { api: { spawn: () => new Promise(resolve => { complete = resolve; }) } };
    const scene = { api: { getCameraMode: () => 'third' } };
    const manager = new PresenceManager({ modules: { get: id => id === 'core.entities' ? entities : id === 'core.scene' ? scene : null } });
    manager.localPresence = { publicKey: 'local', avatarModel: { kind: 'vrm' } };
    manager._isColocated = () => true;
    const pending = local ? manager._ensureSelfAvatar() : manager._spawnAvatar({ publicKey: 'peer' });
    manager._paused = true;
    complete(entity); await pending;
    assert.equal(entity.mesh.visible, false, 'a spawn finishing after disable must not become visible');
    assert.equal(entity.paused, true, 'VRM resources must be paused too');
    assert.equal(local ? manager.selfAvatar : manager.avatarEntities.get('peer'), entity, 'enable retains a tracked instance to resume');
});

test('remote spawn completing after unload is removed instead of leaving a ghost avatar', async () => {
    const { PresenceManager } = await import('../src/modules/core/presence/PresenceManager.js');
    let complete, removed;
    const entity = { id: 'avatar-peer', mesh: new THREE.Group() };
    const entities = { api: { spawn: () => new Promise(resolve => { complete = resolve; }), get: () => entity, remove: id => { removed = id; } } };
    const manager = new PresenceManager({ modules: { get: id => id === 'core.entities' ? entities : null } });
    manager._isColocated = () => true;
    const pending = manager._spawnAvatar({ publicKey: 'peer' });
    manager.destroy(); complete(entity); await pending;
    assert.equal(removed, entity.id);
    assert.equal(manager.avatarEntities.size, 0);
});

test('run animation completes its cycle with matching boundary bone poses', async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob();
    const grid = { modules: { get: () => ({ api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }) } };
    const lease = await acquireAvatarModel(grid, await selection(blob), blob);
    try {
        const run = lease.group.children[0].animations.find(clip => clip.name === 'Grid Avatar / Run');
        for (const track of run.tracks.filter(track => track.name.endsWith('.quaternion'))) {
            assert.ok(Math.abs(track.times.at(-1) - run.duration) < 1e-7, 'last bone sample reaches the end of the clip');
            const first = new THREE.Quaternion().fromArray(track.values);
            const last = new THREE.Quaternion().fromArray(track.values, track.values.length - 4);
            assert.ok(1 - Math.abs(first.dot(last)) < 1e-7, 'loop boundary preserves the same bone pose');
        }
    } finally { lease.release(); assets.destroy(); }
});

test('short locomotion clips keep expression keys sorted and inside their duration', async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob();
    const grid = { modules: { get: () => ({ api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }) } };
    const lease = await acquireAvatarModel(grid, await selection(blob), blob);
    try {
        for (const clip of lease.group.children[0].animations.filter(clip => clip.name.startsWith('Grid Avatar / '))) {
            for (const track of clip.tracks) {
                for (let i = 1; i < track.times.length; i++) {
                    assert.ok(track.times[i] >= track.times[i - 1], `${clip.name}: expression/bone keys are in time order`);
                    assert.ok(track.times[i] <= clip.duration + 1e-7, `${clip.name}: no key extends beyond the loop`);
                }
            }
        }
    } finally { lease.release(); assets.destroy(); }
});

test('VRM selection hides only disc visuals and retains speaking/gaze through appearance rebuild and fallback', async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob(), meta = await selection(blob);
    const grid = { modules: { get: id => id === 'core.assets'
        ? { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }
        : id === 'core.files' ? { api: { ensureBlob: async () => blob } } : null } };
    const avatar = new AvatarEntity('vrm-indicators', 'core:avatar', { avatarModel: meta }, grid);
    avatar.createNameLabel = () => new THREE.Sprite(new THREE.SpriteMaterial());
    const visibleObjects = () => {
        const objects = new Set();
        avatar.mesh.traverseVisible(object => objects.add(object));
        return objects;
    };
    try {
        await avatar.onCreate();
        const deadline = performance.now() + 1000;
        while (avatar._avatarLoading && performance.now() < deadline) await new Promise(resolve => setImmediate(resolve));
        assert.ok(avatar._avatarLease, avatar._avatarError || 'VRM loads');
        avatar.setPresence({ speaking: true, audioLevel: 0.7, gaze: { target: { x: 1, y: 0, z: 1 } } });
        avatar.onUpdate(0.016);
        for (const rebuild of [false, true]) {
            if (rebuild) avatar._buildDiscVisuals(new THREE.Color('#6366f1'));
            const visible = visibleObjects();
            assert.equal(visible.has(avatar.gazeRay), true, 'gaze has a visible ancestry');
            assert.ok(avatar.speakingRings.children.some(ring => visible.has(ring) && ring.material.opacity > 0), 'speaking rings render');
            assert.equal(visible.has(avatar._discVisuals), false, 'procedural disc stays hidden even after appearance rebuild');
        }
        avatar.setAvatarModel({ kind: 'disc' });
        const visible = visibleObjects();
        assert.equal(visible.has(avatar._discVisuals), true, 'returning to the disc restores its visuals');
        assert.equal(visible.has(avatar.gazeRay), true);
        assert.equal(visible.has(avatar.speakingRings.children[0]), true);
    } finally { avatar.onDestroy(); assets.destroy(); }
});

test('larger own-avatar limits accept complex rigs while peer defaults reject them', async () => {
    const { AVATAR_LIMIT_DEFAULTS, normalizeAvatarLimits } = await import('../shared/avatar-limits.js');
    const blob = await mutateBlob(doc => {
        while (doc.nodes.length < 1200) doc.nodes.push({ name: 'extra' });
        doc.accessors[0].count = 3_000_000;
    });
    await assert.rejects(validateAvatarBlob(blob), /nodes budget/);
    await validateAvatarBlob(blob, AVATAR_LIMIT_DEFAULTS.own);
    assert.equal(normalizeAvatarModel({ kind: 'vrm', hash: 'a'.repeat(64), size: 100 * 1024 * 1024 }).kind, 'vrm');
    assert.equal(normalizeAvatarLimits({ bytes: 2e9 }, true).bytes, 1024 ** 3);
    let downloads = 0;
    const grid = { modules: { get: id => id === 'core.files'
        ? { api: { ensureBlob() { downloads++; } } } : null } };
    await assert.rejects(acquireAvatarModel(grid, { kind: 'vrm', hash: 'a'.repeat(64), size: 100 * 1024 * 1024 }), /32 MiB/);
    assert.equal(downloads, 0, 'peer file-size budget is enforced before fetching bytes');
});

test('fallback metadata is bounded, nonrecursive, and rejects the primary hash', () => {
    const primary = { kind: 'vrm', hash: 'a'.repeat(64), size: 100 };
    const alternate = { kind: 'vrm', hash: 'b'.repeat(64), size: 80, name: 'Light.vrm' };
    const normalized = normalizeAvatarModel({ ...primary, fallback: { ...alternate, fallback: primary, url: 'https://example.com' } });
    assert.deepEqual(normalized.fallback, { ...alternate, height: 1.7, scale: 1, animate: true });
    assert.equal(normalizeAvatarModel({ ...primary, fallback: primary }).fallback, undefined);
    assert.equal(normalizeAvatarModel({ ...primary, fallback: { ...alternate, size: 2e9 } }).fallback, undefined);
});

test('over-budget primary falls back before download; both models obey the viewer limits', async () => {
    const { acquireAvatarModelWithFallback } = await import('../src/modules/core/presence/AvatarModel.js');
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob(), light = await selection(blob);
    const primary = { ...light, hash: 'a'.repeat(64), size: 100 * 1024 * 1024, fallback: light, animate: false, scale: 2 };
    const requested = [];
    const grid = { modules: { get: id => id === 'core.assets'
        ? { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }
        : id === 'core.files' ? { api: { ensureBlob: async (_, meta) => { requested.push(meta.hash); return blob; } } } : null } };
    try {
        const lease = await acquireAvatarModelWithFallback(grid, primary);
        assert.deepEqual(requested, [light.hash], 'never fetch the oversized primary');
        assert.ok(Math.abs(new THREE.Box3().setFromObject(lease.group).getSize(new THREE.Vector3()).y - 3.6) < 1e-6,
            'the fallback inherits the selected avatar scale');
        lease.release();
        requested.length = 0;
        await assert.rejects(acquireAvatarModelWithFallback(grid, {
            ...primary, fallback: { ...light, size: 90 * 1024 * 1024 }
        }), /32 MiB/);
        assert.deepEqual(requested, [], 'an oversized fallback is also rejected before transfer');
        const direct = await acquireAvatarModelWithFallback(grid, { ...light, fallback: primary });
        assert.deepEqual(requested, [light.hash], 'successful primary never loads the alternate');
        direct.release();
    } finally { assets.destroy(); }
});

test('invalid primary uses a valid fallback and invalid alternate leaves disc visuals intact', async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const lightBlob = makeMinimalVRMBlob(), light = await selection(lightBlob);
    const badBlob = await mutateBlob(doc => { doc.accessors[0].count = 3_000_000; });
    const primary = { ...await selection(badBlob), fallback: light };
    const grid = { modules: { get: id => id === 'core.assets'
        ? { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }
        : id === 'core.files' ? { api: { ensureBlob: async (_, meta) => meta.hash === light.hash ? lightBlob : badBlob } } : null } };
    const entity = Object.create(AvatarEntity.prototype);
    Object.assign(entity, { data: {}, mesh: new THREE.Group(), discGroup: new THREE.Group(),
        _discVisuals: new THREE.Group(), setNameLabel() {}, grid });
    const settle = async () => { for (let i = 0; entity._avatarLoading && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5)); };
    try {
        entity.setAvatarModel(primary); await settle();
        assert.ok(entity._avatarLease, entity._avatarError);
        assert.equal(entity._discVisuals.visible, false);
        entity.setAvatarModel({ ...primary, fallback: { ...light, hash: 'b'.repeat(64) } }); await settle();
        assert.equal(entity._avatarLease, null);
        assert.equal(entity._discVisuals.visible, true);
        assert.match(entity._avatarError, /mismatch/);
    } finally { entity.pauseAvatarModel(true); assets.destroy(); }
});

async function fallbackAvatar(t, primaryValue = null) {
    globalThis.ProgressEvent ||= class { constructor(type, options) { this.type = type; Object.assign(this, options); } };
    globalThis.window ||= { innerWidth: 1000, innerHeight: 700 };
    const assets = new AssetManager({ modules: { get: () => null } });
    const lightBlob = makeMinimalVRMBlob(), light = await selection(lightBlob);
    const primaryBlob = await mutateBlob(doc => { doc.asset.generator = 'Retry primary'; });
    const primary = { ...await selection(primaryBlob), ...primaryValue, fallback: light };
    const state = { available: false, reads: [], released: [], pending: null };
    const grid = { modules: { get: id => id === 'core.assets'
        ? { api: { acquireModelAsset: async (...args) => {
            const lease = await assets.acquireModelAsset(...args);
            return { ...lease, release() { state.released.push(args[0]); lease.release(); } };
        } } }
        : id === 'core.files' ? { api: { ensureBlob: async (_, meta) => {
            state.reads.push(meta.hash);
            if (meta.hash === light.hash) return lightBlob;
            if (state.pending) return state.pending;
            return state.available ? primaryBlob : null;
        } } } : null } };
    const avatar = new AvatarEntity('retry-primary', 'core:avatar', { avatarModel: primary }, grid);
    avatar.createNameLabel = () => new THREE.Sprite(new THREE.SpriteMaterial());
    t.after(() => { avatar.onDestroy(); assets.destroy(); });
    const settle = async () => {
        const deadline = performance.now() + 1500;
        while (avatar._avatarLoading && performance.now() < deadline) await new Promise(resolve => setImmediate(resolve));
        assert.equal(avatar._avatarLoading, false, avatar._avatarError);
    };
    await avatar.onCreate(); await settle();
    return { avatar, state, primary, primaryBlob, light, settle };
}

test('fallback stays visible during bounded primary retries and is replaced after bytes arrive', async t => {
    const { avatar, state, primary, primaryBlob, light, settle } = await fallbackAvatar(t);
    const fallback = avatar._avatarLease;
    assert.ok(fallback, avatar._avatarError);
    avatar.onUpdate(9); await settle();
    avatar.setPresence({ avatarModel: primary });
    assert.deepEqual(state.reads, [primary.hash, light.hash], 'unchanged presence does not restart loading');
    avatar.onUpdate(1); await settle();
    assert.equal(avatar._avatarLease, fallback);
    assert.equal(fallback.group.parent, avatar.mesh, 'failed retry leaves fallback mounted');
    assert.equal(avatar._discVisuals.visible, false);
    assert.deepEqual(state.reads, [primary.hash, light.hash, primary.hash], 'retry does not reload fallback');
    assert.equal(fallback.retryPrimary, true);

    let finishTransfer;
    state.pending = new Promise(resolve => { finishTransfer = resolve; });
    avatar.onUpdate(10);
    avatar.onUpdate(20);
    assert.equal(avatar._avatarLease, fallback, 'pending transfer keeps the visible fallback');
    assert.equal(avatar._avatarLoading, true);
    finishTransfer(primaryBlob);
    await settle();
    assert.notEqual(avatar._avatarLease, fallback);
    assert.equal(fallback.group.parent, null, 'successful replacement releases fallback');
    assert.equal(avatar._avatarLease.retryPrimary, undefined);
    const reads = state.reads.length;
    avatar.onUpdate(30); await settle();
    assert.equal(state.reads.length, reads, 'successful primary stops retries');
});

test('fallback does not retry permanent budget or integrity failures', async t => {
    for (const primaryValue of [{ size: 100 * 1024 * 1024 }, { hash: 'a'.repeat(64) }]) {
        const { avatar, state, settle } = await fallbackAvatar(t, primaryValue);
        if (!primaryValue.size) {
            state.available = true;
            avatar.onUpdate(10); await settle();
        }
        assert.ok(avatar._avatarLease);
        assert.equal(avatar._avatarLease.retryPrimary, false);
        const reads = state.reads.length;
        avatar.onUpdate(30); await settle();
        assert.equal(state.reads.length, reads);
    }
});

test('pause during a primary retry releases fallback and discards the late primary', async t => {
    const { avatar, state, primary, primaryBlob, settle } = await fallbackAvatar(t);
    const fallback = avatar._avatarLease;
    let finishTransfer;
    state.pending = new Promise(resolve => { finishTransfer = resolve; });
    avatar.onUpdate(10);
    avatar.pauseAvatarModel(true);
    const children = [...avatar.mesh.children];
    finishTransfer(primaryBlob);
    const deadline = performance.now() + 1500;
    while (!state.released.includes(`avatar:${primary.hash}`) && performance.now() < deadline) {
        await new Promise(resolve => setImmediate(resolve));
    }
    await settle();
    assert.equal(avatar._avatarLease, null);
    assert.equal(fallback.group.parent, null);
    assert.ok(state.released.includes(`avatar:${primary.hash}`), 'late primary lease was released');
    assert.deepEqual(avatar.mesh.children, children, 'late primary never mounts');
    const reads = state.reads.length;
    avatar.onUpdate(30);
    assert.equal(state.reads.length, reads, 'paused avatar never retries');
});

test('context import validates VRMs, deduplicates the avatar list, and never equips or removes the source', async () => {
    const { importVrmAvatarFile } = await import('../src/modules/core/ui/AvatarImport.js');
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob(), meta = { ...await selection(blob), name: 'Menu.vrm', cid: 'existing' };
    const source = { id: 'world-file', type: 'core:file', data: { ...meta } };
    const inventory = [], writes = [], reads = [];
    const profile = { avatarModel: { kind: 'disc' } };
    const saved = new Map();
    const grid = { storage: { get: (key, fallback) => saved.get(key) ?? fallback, set: (key, value) => saved.set(key, value) },
        modules: { get: id => id === 'core.assets' ? { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }
        : id === 'core.entities' ? { api: { get: key => key === source.id ? source : null } }
        : id === 'core.files' ? { api: { ensureBlob: async key => { reads.push(key); return blob; } } }
        : id === 'core.users' ? { api: { getCurrentUser: () => profile, updateProfile: () => assert.fail('import must not equip') } }
        : id === 'core.inventory' ? { api: {
            getItems: () => inventory,
            readFiles: async () => [{ meta, blob }],
            addFile: async file => { writes.push(file); inventory.push(meta); return meta; }
        } } : null } };
    try {
        await importVrmAvatarFile(grid, { kind: 'world', entityId: source.id });
        assert.equal(writes.length, 1); assert.equal(writes[0].name, 'Menu.vrm');
        assert.deepEqual(reads, [source.id]);
        const { setAvatarListed, hiddenAvatarHashes } = await import('../src/modules/core/ui/AvatarPickerState.js');
        setAvatarListed(grid, meta.hash, false);
        await importVrmAvatarFile(grid, { kind: 'world', entityId: source.id });
        assert.equal(hiddenAvatarHashes(grid).has(meta.hash), false, 'world import restores a removed Cyberdeck entry');
        setAvatarListed(grid, meta.hash, false);
        await importVrmAvatarFile(grid, { kind: 'inventory', record: { cid: meta.cid, path: [] } });
        assert.equal(hiddenAvatarHashes(grid).has(meta.hash), false, 'Inventory import restores it without copying the file');
        setAvatarListed(grid, meta.hash, false);
        await importVrmAvatarFile(grid, { kind: 'local', file: meta });
        assert.equal(hiddenAvatarHashes(grid).has(meta.hash), false);
        assert.equal(writes.length, 1, 'existing inventory entries are reused');
        const { prepareVrmAvatar } = await import('../src/modules/core/ui/AvatarImport.js');
        inventory.splice(0, inventory.length, { cid: 'models', isDirectory: true, children: [meta] });
        setAvatarListed(grid, meta.hash, false);
        const restored = await prepareVrmAvatar(grid, source.data, blob, { store: true });
        assert.deepEqual(restored.path, ['models'], 'native/world drops reuse nested Inventory records');
        assert.equal(restored.meta, meta);
        assert.equal(writes.length, 1, 'restoring a removed avatar never duplicates its existing file');
        assert.equal(hiddenAvatarHashes(grid).has(meta.hash), false);
        assert.equal(profile.avatarModel.kind, 'disc');
        assert.deepEqual(source.data, meta);
        const stopped = await importVrmAvatarFile(grid, { kind: 'world', entityId: source.id }, { isCurrent: () => false });
        assert.equal(stopped, null);
        source.data.hash = 'b'.repeat(64);
        await assert.rejects(importVrmAvatarFile(grid, { kind: 'world', entityId: source.id }), /hash mismatch/);
        assert.equal(writes.length, 1, 'invalid bytes never reach inventory');
    } finally { assets.destroy(); }
});

test('space Users policy suppresses local and remote VRM downloads and restores the latest selection', async () => {
    const { PresenceManager } = await import('../src/modules/core/presence/PresenceManager.js');
    const { spaceRequiresIdentityDiscs } = await import('../src/modules/core/presence/SpaceAvatarPolicy.js');
    let activeLayer = 2;
    let componentState = 'active';
    const users = { type: 'space-users', enabled: true, properties: { forceIdentityDiscs: true } };
    const layers = new Map([[2, [users]], [3, []]]);
    let downloads = 0;
    const broadcasts = [];
    const sceneApi = { getCameraMode: () => 'third' };
    const grid = { modules: {
        getState: () => componentState,
        get: (id) => ({ api: {
            'core.spaces': { getActiveLayer: () => activeLayer, getSpaceComponents: (layer) => layers.get(layer) },
            'core.scene': sceneApi,
            'core.files': { ensureBlob: async () => { downloads++; return null; } },
            'core.network': { getConnectionStatus: () => 'connected', broadcast: (message) => broadcasts.push(message) }
        }[id] || {} })
    } };
    const primary = { kind: 'vrm', hash: 'a'.repeat(64), size: 1024, height: 1.7 };
    const latest = { ...primary, hash: 'b'.repeat(64) };
    const makeAvatar = (localUser) => {
        const avatar = Object.create(AvatarEntity.prototype);
        Object.assign(avatar, { grid, data: { localUser }, mesh: new THREE.Group(),
            discGroup: new THREE.Group(), _discVisuals: new THREE.Group(), setNameLabel() {} });
        avatar.setAvatarModel(primary);
        return avatar;
    };
    const local = makeAvatar(true);
    const remote = makeAvatar(false);
    const manager = new PresenceManager(grid);
    manager.localPresence = { avatarModel: normalizeAvatarModel(primary), avatarDisc: { style: 'classic' } };
    manager.selfAvatar = local;
    manager.avatarEntities.set('peer', remote);
    manager._syncSpaceAvatarPolicy();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(downloads, 0, 'both initial local and remote VRMs are blocked before fetching bytes');
    assert.equal(local.discGroup.visible, true);
    assert.equal(remote.discGroup.visible, true);
    assert.equal(manager.getLocalPresence().avatarModel.kind, 'disc');
    manager._broadcastAppearance(grid.modules.get('core.network'), 1, { full: true });
    assert.equal(broadcasts[0].payload.avatarModel.kind, 'disc');
    assert.equal(manager.localPresence.avatarModel.hash, primary.hash, 'saved selection is retained locally');

    local.setAvatarModel(latest);
    remote.setAvatarModel(latest);
    manager.localPresence.avatarModel = normalizeAvatarModel(latest);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(downloads, 0, 'profile and presence changes cannot bypass the space policy');

    activeLayer = 3;
    manager._syncSpaceAvatarPolicy();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(downloads, 2, 'leaving retries the latest avatar for local and remote users');
    assert.equal(local.data.avatarModel.hash, latest.hash);
    assert.equal(remote.data.avatarModel.hash, latest.hash);
    assert.equal(manager.getLocalPresence().avatarModel.hash, latest.hash);
    assert.equal(manager._appearanceDirty, true);

    activeLayer = 2;
    let released = 0;
    local._avatarLease = { release() { released++; } };
    manager._syncSpaceAvatarPolicy();
    assert.equal(released, 1, 'entering releases an existing VRM lease');
    assert.equal(local._discVisuals.visible, true);
    users.enabled = false;
    assert.equal(spaceRequiresIdentityDiscs(grid), false);
    users.enabled = true;
    componentState = 'disabled';
    assert.equal(spaceRequiresIdentityDiscs(grid), false);
    componentState = 'active';
    layers.set(2, []);
    assert.equal(spaceRequiresIdentityDiscs(grid), false, 'removing Users removes the policy');
    local.pauseAvatarModel(true);
    remote.pauseAvatarModel(true);
});


test('identity disc exemptions are per avatar, independent by role, and update live', async () => {
    const { spaceRequiresIdentityDiscs } = await import('../src/modules/core/presence/SpaceAvatarPolicy.js');
    const { PresenceManager } = await import('../src/modules/core/presence/PresenceManager.js');
    const properties = { forceIdentityDiscs: true, exemptIdentityDiscAdmins: false, exemptIdentityDiscEditors: false };
    const roles = new Map([['owner', 4], ['admin', 3], ['editor', 2], ['viewer', 1]]);
    let localKey = 'viewer';
    const grid = { modules: { get: (id) => ({ api: {
        'core.users': { getCurrentUser: () => ({ publicKey: localKey }) },
        'core.spaces': { getActiveLayer: () => 7,
            getSpaceComponents: () => [{ type: 'space-users', properties }],
            getAvatarPermissionLevel: (publicKey, layer) => { assert.equal(layer, 7); return roles.get(publicKey); } }
    }[id] || {} }) } };
    for (const admins of [false, true]) for (const editors of [false, true]) {
        properties.exemptIdentityDiscAdmins = admins;
        properties.exemptIdentityDiscEditors = editors;
        assert.equal(spaceRequiresIdentityDiscs(grid, 'owner'), !admins);
        assert.equal(spaceRequiresIdentityDiscs(grid, 'admin'), !admins);
        assert.equal(spaceRequiresIdentityDiscs(grid, 'editor'), !editors);
        assert.equal(spaceRequiresIdentityDiscs(grid, 'viewer'), true);
        assert.equal(spaceRequiresIdentityDiscs(grid, 'unknown'), true);
        assert.equal(spaceRequiresIdentityDiscs(grid), true, 'the local viewer does not inherit a remote exemption');
    }
    localKey = 'owner';
    assert.equal(spaceRequiresIdentityDiscs(grid), false);
    assert.equal(spaceRequiresIdentityDiscs(grid, null), true, 'an unknown remote avatar cannot inherit the local owner exemption');
    localKey = 'viewer';
    const manager = new PresenceManager(grid);
    manager.localPresence = { avatarModel: { kind: 'disc' } };
    const changes = [];
    const remote = { data: { publicKey: 'editor', avatarModel: { kind: 'vrm' } },
        setAvatarModel() {
            this._identityDiscPolicyRequired = spaceRequiresIdentityDiscs(grid, this.data.publicKey);
            changes.push(this._identityDiscPolicyRequired);
        } };
    manager.avatarEntities.set('editor', remote);
    manager._syncSpaceAvatarPolicy();
    assert.deepEqual(changes, [false]);
    roles.set('editor', 1);
    manager._syncSpaceAvatarPolicy();
    assert.deepEqual(changes, [false, true], 'a demotion reapplies policy even when the viewer policy stays the same');
    roles.set('editor', 2);
    manager._syncSpaceAvatarPolicy();
    assert.deepEqual(changes, [false, true, false]);
});

test('specific identity-disc exemptions use complete identities and apply live without role privileges', async () => {
    const { normalizeAvatarExemptUsers, MAX_AVATAR_EXEMPT_USERS } = await import('../shared/avatar-role-levels.js');
    const { spaceRequiresIdentityDiscs } = await import('../src/modules/core/presence/SpaceAvatarPolicy.js');
    const { PresenceManager } = await import('../src/modules/core/presence/PresenceManager.js');
    const key = `04${'a'.repeat(128)}`;
    const other = `04${'b'.repeat(128)}`;
    assert.deepEqual(normalizeAvatarExemptUsers([key, key.toUpperCase(), 'Alex', key.slice(0, 20), null]), [key]);
    assert.deepEqual(normalizeAvatarExemptUsers(key), []);
    assert.ok(normalizeAvatarExemptUsers(Array.from({ length: 300 }, (_, index) =>
        `04${index.toString(16).padStart(128, '0')}`)).length <= MAX_AVATAR_EXEMPT_USERS);
    let active = 1;
    const properties = { forceIdentityDiscs: true, identityDiscExemptUsers: [] };
    const grid = { modules: { get: (id) => ({ api: {
        'core.users': { getCurrentUser: () => ({ publicKey: key }) },
        'core.spaces': { getActiveLayer: () => active,
            getSpaceComponents: () => [{ type: 'space-users', properties: active === 1 ? properties : { forceIdentityDiscs: true } }],
            getAvatarPermissionLevel: () => 1 }
    }[id] || {} }) } };
    const manager = new PresenceManager(grid);
    manager.localPresence = { avatarModel: { kind: 'disc' } };
    const changes = [];
    const remote = { data: { publicKey: key, avatarModel: { kind: 'vrm' } }, setAvatarModel() {
        this._identityDiscPolicyRequired = spaceRequiresIdentityDiscs(grid, key);
        changes.push(this._identityDiscPolicyRequired);
    } };
    manager.avatarEntities.set(key, remote);
    manager._syncSpaceAvatarPolicy();
    properties.identityDiscExemptUsers = [key];
    manager._syncSpaceAvatarPolicy();
    assert.deepEqual(changes, [true, false]);
    assert.equal(spaceRequiresIdentityDiscs(grid), false, 'the named local user is also exempt');
    assert.equal(spaceRequiresIdentityDiscs(grid, other), true);
    assert.equal(spaceRequiresIdentityDiscs(grid, null), true);
    active = 2;
    assert.equal(spaceRequiresIdentityDiscs(grid, key), true, 'the exception cannot leak into another space');
    active = 1;
    properties.identityDiscExemptUsers = [];
    manager._syncSpaceAvatarPolicy();
    assert.deepEqual(changes, [true, false, true], 'removing the individual exception reapplies the disc rule');
});

test('forcing identity discs during a primary retry releases fallback and rejects the late primary', async t => {
    const { avatar, state, primary, primaryBlob, settle } = await fallbackAvatar(t);
    const fallback = avatar._avatarLease;
    const originalGet = avatar.grid.modules.get;
    let forced = false;
    avatar.grid.modules.get = (id) => id === 'core.spaces' ? { api: {
        getActiveLayer: () => 7,
        getSpaceComponents: () => [{ type: 'space-users', properties: { forceIdentityDiscs: forced } }]
    } } : originalGet(id);
    let finishTransfer;
    state.pending = new Promise(resolve => { finishTransfer = resolve; });
    avatar.onUpdate(10);
    forced = true;
    avatar.setAvatarModel(primary);
    finishTransfer(primaryBlob);
    const deadline = performance.now() + 1500;
    while (!state.released.includes(`avatar:${primary.hash}`) && performance.now() < deadline) {
        await new Promise(resolve => setImmediate(resolve));
    }
    await settle();
    assert.equal(avatar._avatarLease, null);
    assert.equal(fallback.group.parent, null);
    assert.equal(avatar._discVisuals.visible, true);
    assert.ok(state.released.includes(`avatar:${primary.hash}`));
    const reads = state.reads.length;
    avatar.onUpdate(30);
    assert.equal(state.reads.length, reads, 'forced-disc policy stops primary retries');
});


test('Medium peer defaults admit standard morph-heavy VRoid rigs while Low rejects them', async () => {
    const { AVATAR_QUALITY_PRESETS, AVATAR_LIMIT_DEFAULTS, avatarQualityPreset } = await import('../shared/avatar-limits.js');
    const blob = await mutateBlob(doc => {
        const primitive = doc.meshes[0].primitives[0];
        primitive.targets = Array.from({ length: 976 }, () => ({ POSITION: primitive.attributes.POSITION }));
        doc.accessors[0].count = 1_373_951;
    });
    await validateAvatarBlob(blob);
    await assert.rejects(validateAvatarBlob(blob, AVATAR_QUALITY_PRESETS.low), /rig budget/);
    assert.equal(avatarQualityPreset(AVATAR_LIMIT_DEFAULTS.remote), 'medium');
    assert.equal(avatarQualityPreset(AVATAR_LIMIT_DEFAULTS.own, true), 'high');
});


test('avatar bone sources and display helpers share the live lease and clean up on selection changes', async t => {
    const { listModelAttachmentTargets } = await import('../src/modules/core/assets/ModelAttachmentTargets.js');
    const { avatar } = await fallbackAvatar(t);
    let scene = new THREE.Scene();
    const get = avatar.grid.modules.get;
    avatar.grid.modules.get = id => id === 'core.scene' ? { scene } : get(id);
    const lease = avatar._avatarLease;
    assert.ok(listModelAttachmentTargets(avatar).length);
    avatar.setBoneDisplay('show');
    const helper = avatar._boneHelper; assert.ok(helper); assert.equal(helper.parent, scene);
    scene = new THREE.Scene(); avatar.setBoneDisplay('show');
    assert.equal(avatar._boneHelper, helper); assert.equal(helper.parent, scene);
    assert.equal(avatar._avatarLease, lease);
    avatar.setBoneDisplay('hide'); assert.equal(helper.parent, null); assert.equal(avatar._boneHelper, null);
    assert.ok(listModelAttachmentTargets(avatar).length, 'hidden bones remain available');
    avatar.setBoneDisplay('show'); avatar.setAvatarModel({ kind: 'disc' });
    assert.equal(avatar._boneHelper, null); assert.equal(listModelAttachmentTargets(avatar).length, 0);
});


test('replicated identity disc crouch shrinks the assembly, lowers it, and returns to its authored standing pose', async () => {
    const avatar = new AvatarEntity('crouch-disc', 'core:avatar', { avatarDisc: { bob: 0 } }, { modules: { get: () => null } });
    avatar.createNameLabel = () => new THREE.Sprite(new THREE.SpriteMaterial());
    try {
        await avatar.onCreate();
        avatar.setPresence({ motion: 'crouch' });
        avatar.onUpdate(1 / 60);
        assert.ok(avatar.discGroup.scale.x < 1 && avatar.discGroup.scale.x > 0.82, 'entry is eased');
        for (let i = 0; i < 90; i++) avatar.onUpdate(1 / 60);
        assert.ok(Math.abs(avatar.discGroup.scale.x - 0.82) < 1e-6);
        assert.ok(Math.abs(avatar.discGroup.position.y - 0.22) < 0.021);
        assert.equal(avatar.mesh.scale.x, 1, 'posture never changes the player root');
        avatar.setPresence({ motion: 'idle' });
        for (let i = 0; i < 90; i++) avatar.onUpdate(1 / 60);
        assert.ok(Math.abs(avatar.discGroup.scale.x - 1) < 1e-6);
        assert.ok(Math.abs(avatar.discGroup.position.y - 0.3) < 0.021);
    } finally { avatar.onDestroy(); }
});
