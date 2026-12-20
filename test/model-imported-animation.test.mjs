// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';
import { makeFBXFile, makeBVHFile } from './helpers/humanoid-motion-fixture.mjs';
import { makeVRMABlob } from './helpers/vrma-fixture.mjs';
import { parseModelAsset, getModelAssetHumanoidBones, getModelAssetExpressionManager, disposeModelAsset } from '../src/modules/core/assets/ModelAssetLoader.js';
import { ModelAnimationComponentRuntime, createModelAnimationComponentDefinition } from '../src/modules/core/components/builtins/ModelAnimationComponent.js';
import { importedEmoteClipName } from '../shared/avatar-emotes.js';
globalThis.ProgressEvent ||= class {};

async function setup(file, legacy = false) {
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())).toString('hex');
    const model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true, legacy }), { name: 'test.vrm' });
    const root = new THREE.Group(); root.add(model);
    const asset = { hash, name: file.name || 'test.vrma', size: file.size };
    const component = { id: 'motion', properties: { clip: 'Grid Avatar / Idle', animationAsset: asset, autoplay: true, syncPlayback: false, loop: 'repeat', speed: 1 } };
    const released = [], statuses = [];
    const context = { object: { mesh: root }, getComponent: () => component,
        resolveAsset: async () => ({ blob: file, referenceId: 'animation' }),
        releaseAsset: id => released.push(id), setStatus: (...value) => statuses.push(value) };
    const runtime = new ModelAnimationComponentRuntime(context);
    return { model, component, runtime, context, released, statuses, hash,
        cleanup() { runtime.destroy(); disposeModelAsset(model); } };
}

for (const legacy of [false, true]) for (const file of [makeFBXFile({ binary: true }), makeBVHFile(), makeVRMABlob()]) {
    test(`${file.name || 'VRMA'} plays on a model VRM ${legacy ? 0 : 1}, restores idle, and keeps the source model unchanged`, async () => {
        const h = await setup(file, legacy);
        try {
            const bones = new Map(getModelAssetHumanoidBones(h.model).map(({ name, node }) => [name, node]));
            const before = bones.get('head').quaternion.clone(), clips = [...h.model.animations];
            await h.runtime.start();
            assert.ok(bones.get('head').quaternion.angleTo(before) < 1e-6, 'baking restores the live rig');
            assert.deepEqual(h.model.animations, clips, 'the derived clip belongs to this runtime only');
            assert.ok(h.runtime.getEditorState().clips.includes(importedEmoteClipName(h.hash)));
            assert.equal(h.runtime.restart({ clip: importedEmoteClipName(h.hash) }), true);
            for (let i = 0; i < 4; i++) h.runtime.updateFrame(0.25);
            assert.ok(bones.get('head').quaternion.angleTo(before) > 0.7, 'the imported nod reaches the model');
            assert.ok(bones.get('hips').position.y < 0.8, 'vertical hip motion is scaled to the destination');
            if (!file.name && !legacy) assert.ok(getModelAssetExpressionManager(h.model).getValue('happy') > 0.6);
            h.runtime.restart({ clip: 'Grid Avatar / Idle' }); h.runtime.updateFrame(0.25);
            assert.ok(bones.get('head').quaternion.angleTo(before) < 0.15, 'Automatic can restore idle');
        } finally { h.cleanup(); }
        assert.deepEqual(h.released, ['animation']);
    });
}

test('changing an imported asset releases the old reference and removes its clip', async () => {
    const h = await setup(makeBVHFile());
    try {
        await h.runtime.start();
        const previous = JSON.stringify(h.component);
        h.component.properties.animationAsset = null;
        await h.runtime.update(h.component, previous);
        assert.ok(!h.runtime.getEditorState().clips.some(name => name.startsWith('Grid Imported / ')));
        assert.deepEqual(h.released, ['animation']);
    } finally { h.cleanup(); }
});

test('one-shot imports expose actual mixer completion for avatar emote consumers', async () => {
    const h = await setup(makeBVHFile());
    try {
        h.component.properties.loop = 'once';
        await h.runtime.start(); h.runtime.restart({ clip: importedEmoteClipName(h.hash) });
        h.runtime.updateFrame(0.25);
        assert.equal(h.runtime.getEditorState().playbackState, 'playing');
        for (let i = 0; i < 20; i++) h.runtime.updateFrame(0.25);
        assert.equal(h.runtime.getEditorState().playbackState, 'finished');
        assert.equal(h.runtime.getEditorState().activeClip, importedEmoteClipName(h.hash));
    } finally { h.cleanup(); }
});

function addGround(h) {
    const modules = new Map();
    // The tiny parser fixture only has a head triangle; include body bounds
    // so ground calibration represents a full avatar with soles at y=0.
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.3, 1.7, 0.2));
    body.position.y = 0.85; h.model.add(body);
    const floorY = new THREE.Box3().setFromObject(h.model).min.y;
    const ground = { id: 'floor', enabled: true, position: { x: 0, y: floorY, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, metadata: { walkable: true } };
    modules.set('core.physics', { api: { getProxy: () => ground, raycast: query => [{ proxyId: 'floor',
        point: { x: query.origin.x, y: floorY, z: query.origin.z }, normal: { x: 0, y: 1, z: 0 } }] } });
    modules.set('core.spaces', { api: { getActiveLayer: () => 1 } });
    modules.set('core.presence', { api: { getTrackingSettings: () => ({ footPlanting: true, locomotionSmoothing: 0.5 }) } });
    h.context.grid = { modules: { get: id => modules.get(id) } };
    return { floorY, modules, advance(frames, speed = 0) {
        for (let i = 0; i < frames; i++) { h.context.object.mesh.position.z += speed / 60; h.runtime.updateFrame(1 / 60); }
    } };
}

test('automatic model locomotion reuses player cadence and IK, settles on stop, and yields to emotes', async () => {
    const h = await setup(makeBVHFile());
    const { advance } = addGround(h);
    h.component.properties.avatarLocomotion = true;
    h.component.properties.avatarFootPlanting = true;
    try {
        await h.runtime.start();
        advance(1); advance(120, 2);
        let state = h.runtime.getEditorState();
        assert.equal(state.locomotion.mode, 'walk'); assert.equal(state.activeClip, 'Grid Avatar / Walk');
        assert.ok(Math.abs(state.locomotion.speed - 2) < 0.001);
        const expected = h.runtime.avatarLocomotion.planting.cadence(2, 'walk');
        assert.ok(Math.abs(state.locomotion.cadence - expected) < 0.01, `same cadence formula as the player: ${JSON.stringify({expected, state:state.locomotion})}`);
        assert.equal(state.locomotion.footPlanting.active, true);
        advance(90);
        state = h.runtime.getEditorState(); assert.equal(state.locomotion.mode, 'idle');
        assert.ok(state.locomotion.footPlanting.feet.every(foot => foot.error < 0.1), 'stopped feet settle');
        const previous = JSON.stringify(h.component);
        h.component.properties.avatarLocomotion = false;
        await h.runtime.update(h.component, previous);
        h.runtime.restart({ clip: importedEmoteClipName(h.hash) });
        advance(20);
        assert.equal(h.runtime.getEditorState().activeClip, importedEmoteClipName(h.hash));
        assert.equal(h.runtime.getEditorState().locomotion.footPlanting.active, true, 'emotes retain ground support');
        const manual = JSON.stringify(h.component); h.component.properties.avatarLocomotion = true;
        await h.runtime.update(h.component, manual); h.runtime.restart({ clip: 'Grid Avatar / Idle' });
        advance(60, 2);
        assert.equal(h.runtime.getEditorState().locomotion.mode, 'walk');
        h.context.object.mesh.position.z += 100; advance(1);
        assert.equal(h.runtime.getEditorState().locomotion.mode, 'idle', 'teleporting is not a giant stride');
        const beforeHeight = h.runtime.avatarLocomotion.height;
        h.context.object.mesh.scale.setScalar(2); advance(1);
        assert.ok(h.runtime.avatarLocomotion.height > beforeHeight * 1.8, 'scaled rigs rebuild their contacts');
    } finally { h.cleanup(); }
});

for (const legacy of [false, true]) test(`VRM ${legacy ? 0 : 1} model IK holds feet through an imported hip drop without taking over playback`, async () => {
    const h = await setup(makeFBXFile(), legacy);
    const { advance } = addGround(h);
    h.component.properties.avatarFootPlanting = true;
    try {
        await h.runtime.start(); advance(1);
        let rig = h.runtime.avatarLocomotion;
        const footPositions = () => rig.planting.legs.map(leg => leg.foot.getWorldPosition(new THREE.Vector3()));
        const standing = footPositions();
        h.runtime.restart({ clip: importedEmoteClipName(h.hash) });
        advance(60);
        assert.equal(h.runtime.getEditorState().activeClip, importedEmoteClipName(h.hash));
        assert.ok(Math.abs(h.runtime.action.time - 1) < 0.02, 'IK does not change emote speed');
        assert.ok(rig.planting.hips.position.y < 0.8, 'the authored hip drop remains');
        assert.ok(footPositions().every((foot, i) => foot.distanceTo(standing[i]) < 0.02), `feet stay at their support points: ${JSON.stringify({ standing, feet: footPositions(), status: rig.planting.getStatus() })}`);
        assert.equal(rig.planting.getStatus().active, true);
        h.runtime.pause(); advance(10);
        assert.ok(footPositions().every((foot, i) => foot.distanceTo(standing[i]) < 0.02), 'paused emotes keep their supports');
        h.runtime.play();
        let before = JSON.stringify(h.component); h.component.properties.avatarFootPlanting = false;
        await h.runtime.update(h.component, before); advance(1);
        assert.ok(footPositions().some((foot, i) => foot.y < standing[i].y - 0.1), 'disabling IK restores the free-leg animation');
        before = JSON.stringify(h.component); h.component.properties.avatarFootPlanting = true;
        await h.runtime.update(h.component, before); advance(1);
        rig = h.runtime.avatarLocomotion;
        assert.ok(footPositions().every((foot, i) => foot.distanceTo(standing[i]) < 0.02), 'enabling IK mid-emote calibrates from standing');
        const previous = JSON.stringify(h.component);
        h.component.properties.animationAsset = null;
        await h.runtime.update(h.component, previous);
        advance(60);
        assert.equal(h.runtime.avatarLocomotion, rig, 'changing clips keeps the calibrated rest frame');
        assert.ok(footPositions().every((foot, i) => foot.distanceTo(standing[i]) < 0.02));
        const enabled = JSON.stringify(h.component); h.component.properties.avatarFootPlanting = false;
        await h.runtime.update(h.component, enabled); advance(1);
        assert.equal(h.runtime.avatarLocomotion, null, 'turning IK off releases the rig');
    } finally { h.cleanup(); }
});

test('unload during an asset read releases the late reference and never installs a clip', async () => {
    const h = await setup(makeFBXFile());
    try {
        let finish;
        h.context.resolveAsset = () => new Promise(resolve => { finish = resolve; });
        const pending = h.runtime.start(); h.runtime.destroy();
        finish({ blob: makeFBXFile(), referenceId: 'late' }); await pending;
        assert.equal(h.runtime.mixer, null); assert.equal(h.runtime.importedMotion, null);
        assert.deepEqual(h.released, ['late']);
    } finally { h.cleanup(); }
});

test('imported assets reject unsupported formats, oversize metadata and mismatched content', async () => {
    const definition = createModelAnimationComponentDefinition();
    for (const asset of [{ hash: 'a'.repeat(64), name: 'bad.png', size: 100 }, { hash: 'a'.repeat(64), name: 'big.fbx', size: 9 * 1024 * 1024 }]) {
        assert.ok(definition.validate({ properties: { animationAsset: asset } }).length);
    }
    const h = await setup(makeBVHFile());
    try {
        h.component.properties.animationAsset.hash = '0'.repeat(64);
        await assert.rejects(h.runtime.start(), /integrity/);
        assert.deepEqual(h.released, ['animation']);
    } finally { h.cleanup(); }
});

test('a pending imported clip never silently plays the first embedded animation', async () => {
    const h = await setup(makeBVHFile());
    try {
        h.component.properties.animationAsset = null;
        h.runtime.start();
        assert.equal(h.runtime.play({ clip: importedEmoteClipName(h.hash) }), false);
        assert.equal(h.runtime.action, null);
        h.runtime.updateFrame(0.25);
        assert.equal(h.runtime.pendingSourceDistance, 0.25);
    } finally { h.cleanup(); }
});

test('a late visitor loads the selected asset and restores the shared imported clip and phase', async () => {
    const owner = await setup(makeBVHFile()), visitor = await setup(makeBVHFile());
    try {
        await owner.runtime.start(); owner.runtime.restart({ clip: importedEmoteClipName(owner.hash) });
        for (let i = 0; i < 4; i++) owner.runtime.updateFrame(0.25);
        owner.component.properties.syncPlayback = true;
        const state = owner.runtime.captureReplicatedState();
        visitor.component.properties.syncPlayback = true;
        visitor.context.replication = { isEnabled: () => true, isShared: () => true, isAuthority: () => false };
        assert.equal(visitor.runtime.applyReplicatedState(state), true);
        await visitor.runtime.start();
        assert.equal(visitor.runtime.getEditorState().activeClip, state.clip);
        assert.ok(Math.abs(visitor.runtime.action.time - 1) < 0.1);
        visitor.runtime.mixer.update(0);
        const head = getModelAssetHumanoidBones(visitor.model).find(bone => bone.name === 'head').node;
        assert.ok(head.quaternion.angleTo(new THREE.Quaternion()) > 0.7);
    } finally { owner.cleanup(); visitor.cleanup(); }
});
