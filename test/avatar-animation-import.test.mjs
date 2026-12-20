// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { makeFBXFile, makeBVHFile } from './helpers/humanoid-motion-fixture.mjs';
import { makeGLBAnimationFile } from './helpers/glb-animation-fixture.mjs';
import { readGLBAnimationLibrary } from '../src/modules/core/presence/AvatarGLBAnimation.js';
import { exportMotionVRMA } from '../src/modules/core/presence/AvatarAnimationExport.js';
import { loadEmoteClip } from '../src/modules/core/presence/AvatarEmoteClip.js';
import { humanoidMotionBone, retargetHumanoidMotion } from '../src/modules/core/presence/AvatarHumanoidMotion.js';
import { normalizeVMCFrame } from '../shared/vmc.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';
import { parseModelAsset, createModelAssetEmoteLayer, getModelAssetHumanoidBones, disposeModelAsset } from '../src/modules/core/assets/ModelAssetLoader.js';
globalThis.ProgressEvent ||= class {};

for (const options of [{}, { binary: true }, { binary: true, compressed: false }]) {
    test(`FBX ${JSON.stringify(options)} imports actual skeletal tracks`, async () => {
        const clip = await loadEmoteClip(makeFBXFile(options));
        assert.equal(clip.duration, 2);
        const frame = clip.sample(1, 'full'); assert.ok(normalizeVMCFrame(frame));
        assert.ok(Math.abs(frame.hips[1] + 0.3) < 1e-6);
        assert.deepEqual([frame.hips[0], frame.hips[2]], [0, 0]);
        assert.ok(new THREE.Quaternion().fromArray(frame.bones.find(([name]) => name === 'head')[1])
            .angleTo(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 4)) < 1e-6);
        assert.equal(clip.sample(1).hips, null);
    });
}
test('FBX permits an empty exporter default take beside the actual animation', async () => {
    const file = makeFBXFile({ binary: true, mutate(nodes) {
        nodes.find(n => n.name === 'Objects').children.push({ name: 'AnimationStack', props: [90, 'Empty default', ''], children: [] },
            { name: 'AnimationLayer', props: [91, 'Empty layer', ''], children: [] });
        nodes.find(n => n.name === 'Connections').children.push({ name: 'C', props: ['OO', 91, 90], children: [] });
    } });
    assert.equal((await loadEmoteClip(file)).duration, 2);
});

const libraryNod = exportMotionVRMA((await readGLBAnimationLibrary(makeGLBAnimationFile())).load(0), 'GLB nod');
for (const legacy of [false, true]) for (const file of [makeFBXFile({ binary: true }), makeBVHFile(), libraryNod]) {
    test(`${file.name} retargets onto VRM ${legacy ? 0 : 1} and releases its pose`, async () => {
        const model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true, legacy }), { name: 'test.vrm' });
        const layer = createModelAssetEmoteLayer(model);
        try {
            const clip = await loadEmoteClip(file), bones = new Map(getModelAssetHumanoidBones(model).map(({ name, node }) => [name, node]));
            const head = bones.get('head'), before = head.quaternion.clone(), leg = bones.get('leftUpperLeg').quaternion.clone();
            for (let i = 0; i < 60; i++) { layer.restore(); layer.apply({ ...clip.sample(1), id: 'test-import', weight: 1, body: 'upper' }, 1 / 60); }
            assert.ok(head.quaternion.angleTo(before) > 0.7, 'nod reaches the destination head');
            assert.ok(bones.get('leftUpperLeg').quaternion.angleTo(leg) < 1e-6, 'upper-body import preserves locomotion');
            for (let i = 0; i < 90; i++) { layer.restore(); layer.apply(null, 1 / 60); }
            layer.restore(); assert.ok(head.quaternion.angleTo(before) < 1e-6);
        } finally { layer.restore(); disposeModelAsset(model); }
    });
}
for (const rootOffset of [0, 100]) test(`BVH root offset ${rootOffset} preserves nod, hip height and upper-body mask`, async () => {
    const clip = await loadEmoteClip(makeBVHFile({ rootOffset }));
    assert.equal(clip.duration, 2);
    const frame = clip.sample(1, 'full'); assert.ok(normalizeVMCFrame(frame));
    assert.ok(Math.abs(frame.hips[1] + 0.3) < 1e-6); assert.ok(Math.abs(clip.sample(0, 'full').hips[1]) < 1e-6);
    assert.ok(frame.bones.some(([name]) => name === 'leftUpperLeg'));
    assert.equal(clip.sample(1).bones.some(([name]) => name === 'leftUpperLeg'), false);
    assert.equal(clip.sample(1).hips, null); assert.deepEqual(frame.expressions, []);
});

test('retargeting handles rotated rest joints and folds unmapped animated ancestors into their child', () => {
    const root = new THREE.Group(), hips = new THREE.Bone(), spacer = new THREE.Bone(), head = new THREE.Bone();
    hips.name = 'mixamorig:Hips'; hips.position.y = 100; root.add(hips);
    spacer.name = 'ExtraNeck'; spacer.rotation.z = Math.PI / 3; hips.add(spacer);
    head.name = 'mixamorig:Head'; head.position.y = 50; spacer.add(head);
    const rest = spacer.quaternion.clone(), turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 4);
    const source = new THREE.AnimationClip('nod', 1, [new THREE.QuaternionKeyframeTrack('ExtraNeck.quaternion', [0, 1], [...rest.toArray(), ...rest.clone().multiply(turn).toArray()])]);
    const clip = retargetHumanoidMotion(root, source);
    assert.ok(new THREE.Quaternion().fromArray(clip.sample(0).bones[0][1]).angleTo(new THREE.Quaternion()) < 1e-7);
    const expected = rest.clone().multiply(turn).multiply(rest.clone().invert());
    assert.ok(new THREE.Quaternion().fromArray(clip.sample(1).bones[0][1]).angleTo(expected) < 1e-6);
    assert.ok(spacer.quaternion.angleTo(rest) < 1e-7, 'sampling leaves the source reference pose intact');
});

test('standard humanoid aliases keep fingers and namespaced Mixamo joints', () => {
    for (const [name, expected] of [['mixamorig:LeftForeArm', 'leftLowerArm'], ['mixamorig1RightUpLeg', 'rightUpperLeg'],
        ['J_Bip_L_UpperArm', 'leftUpperArm'], ['lShin', 'leftLowerLeg'], ['mixamorigLeftHandThumb1', 'leftThumbMetacarpal'],
        ['mixamorigRightHandThumb2', 'rightThumbProximal'], ['leftThumbProximal', 'leftThumbProximal'], ['rPinky3', 'rightLittleDistal']]) {
        assert.equal(humanoidMotionBone(name), expected, name);
    }
    assert.equal(humanoidMotionBone('Camera'), null);
    for (const [name, expected] of [['spine_01', 'spine'], ['spine_02', 'chest'], ['spine_03', 'upperChest'], ['Spine01', 'chest'],
        ['neck_01', 'neck'], ['clavicle_l', 'leftShoulder'], ['thigh_r', 'rightUpperLeg'], ['ball_l', 'leftToes'],
        ['index_02_l', 'leftIndexIntermediate'], ['thumb_01_r', 'rightThumbMetacarpal']]) assert.equal(humanoidMotionBone(name), expected, name);
});

test('GLB library extracts one portable VRMA without loading its meshes or external images', async () => {
    const library = await readGLBAnimationLibrary(makeGLBAnimationFile());
    assert.deepEqual(library.choices, [{ index: 0, label: 'Nod' }, { index: 1, label: 'Crouch' }]);
    assert.throws(() => library.load(-1), /Choose an animation/);
    const motion = library.load(0), file = exportMotionVRMA(motion, 'Nod');
    assert.equal(file.name, 'Nod.vrma'); assert.ok(file.size < 100000);
    const loaded = await loadEmoteClip(file);
    for (const time of [0, 0.5, 1, 1.5, 2]) {
        const source = motion.sample(time, 'full'), result = loaded.sample(time, 'full');
        assert.ok(new THREE.Quaternion().fromArray(source.bones[0][1]).angleTo(new THREE.Quaternion().fromArray(result.bones[0][1])) < 1e-5);
        assert.ok(Math.abs(result.hips[1] - source.hips[1]) < 1e-6);
    }
    assert.equal(loaded.sample(1).hips, null);
});

for (const [label, mutate] of [
    ['external buffers', doc => { doc.buffers[0].uri = 'file:///private/data'; }],
    ['cycles', doc => { doc.nodes[3].children = [0]; }],
    ['multiple parents', doc => { doc.nodes[4].children = [1]; }],
    ['offset overflow', doc => { doc.bufferViews[1].byteOffset = 1e10; }],
    ['oversized accessor', doc => { doc.accessors[1].count = 100000000; }],
    ['sparse motion', doc => { doc.accessors[1].sparse = {}; }],
    ['duplicate tracks', doc => { doc.animations[0].channels.push(doc.animations[0].channels[0]); }],
    ['unsupported interpolation', doc => { doc.animations[0].samplers[0].interpolation = 'CUBICSPLINE'; }],
    ['nonfinite keys', (_doc, data) => { data[5] = Infinity; }],
    ['unordered keys', (_doc, data) => { data[2] = 0; }],
    ['overlong motion', (_doc, data) => { data[2] = 70; }],
    ['animated scale', doc => { doc.animations[0].channels[1].target.path = 'scale'; }]
]) test(`GLB animation rejects ${label}`, async () => {
    await assert.rejects(async () => (await readGLBAnimationLibrary(makeGLBAnimationFile(mutate))).load(0));
});

for (const binary of [false, true]) {
    for (const [label, mutate] of [
        ['meshes', nodes => nodes.find(n => n.name === 'Objects').children.push({ name: 'Geometry', props: [99, '', 'Mesh'], children: [] })],
        ['external textures', nodes => nodes.find(n => n.name === 'Objects').children.push({ name: 'Texture', props: [99, 'https://example.com/image.png', ''], children: [] })],
        ['multiple takes', nodes => nodes.find(n => n.name === 'Objects').children.push({ name: 'AnimationStack', props: [99, 'Second', ''], children: [] })],
        ['skeleton cycles', nodes => nodes.find(n => n.name === 'Connections').children.push({ name: 'C', props: ['OO', 1, 3], children: [] })],
        ['invalid numbers', nodes => { nodes.find(n => n.name === 'Objects').children.find(n => n.name === 'AnimationCurve').children[1].props[0].values[1] = NaN; }]
    ]) test(`FBX ${binary ? 'binary' : 'ASCII'} refuses ${label}`, async () => {
        await assert.rejects(loadEmoteClip(makeFBXFile({ binary, mutate })));
    });
}
test('compressed FBX arrays cannot expand past their declared size', async () => {
    await assert.rejects(loadEmoteClip(makeFBXFile({ binary: true, mutate(nodes) {
        nodes.find(n => n.name === 'Objects').children.find(n => n.name === 'AnimationCurve').children[1].props[0].count = 2;
    } })), /compressed FBX array size/);
});
for (const [label, mutate] of [
    ['missing frames', text => text.replace('Frames: 3', 'Frames: 30')],
    ['overlong motion', text => text.replace('Frame Time: 1', 'Frame Time: 40')],
    ['unknown channels', text => text.replace('Zrotation', 'Wrotation')],
    ['invalid numbers', text => text.replace('0 45 0', '0 NaN 0')],
    ['truncated hierarchy', text => text.slice(0, text.indexOf('MOTION'))]
]) test(`BVH refuses ${label}`, async () => { await assert.rejects(loadEmoteClip(makeBVHFile({ mutate }))); });

for (const binary of [false, true]) for (const zUp of [false, true]) {
    test(`FBX library ${binary ? 'binary' : 'ASCII'} ${zUp ? 'Z' : 'Y'}-up extracts independent portable takes`, async () => {
        const { readFBXAnimationLibrary } = await import('../src/modules/core/presence/AvatarFBXAnimation.js');
        const { makeFBXLibraryFile } = await import('./helpers/humanoid-motion-fixture.mjs');
        const library = await readFBXAnimationLibrary(makeFBXLibraryFile({ binary, zUp }));
        assert.deepEqual(library.choices.map(c => c.label), ['Test Nod', 'Second nod']);
        await assert.rejects(library.load(-1), /Choose an animation/);
        const a = await library.load(0), b = await library.load(1);
        assert.equal(a.duration, 2); assert.equal(b.duration, 2, 'absolute timeline offsets do not inflate take duration');
        const angle = motion => new THREE.Quaternion().fromArray(motion.sample(1).bones.find(([name]) => name === 'head')[1]);
        assert.ok(angle(a).angleTo(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 4)) < 1e-6);
        assert.ok(angle(b).angleTo(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 6)) < 1e-6);
        assert.ok(Math.abs(a.sample(1, 'full').hips[1] + 0.3) < 1e-6);
        const exported = await loadEmoteClip(exportMotionVRMA(b, library.choices[1].label));
        assert.ok(angle(exported).angleTo(angle(b)) < 1e-6);
    });
}

test('FBX library ignores mesh/texture payloads and external URLs without resource resolution', async t => {
    const { readFBXAnimationLibrary } = await import('../src/modules/core/presence/AvatarFBXAnimation.js');
    const { makeFBXLibraryFile } = await import('./helpers/humanoid-motion-fixture.mjs');
    let fetched = 0; const fetch = globalThis.fetch; t.after(() => { globalThis.fetch = fetch; });
    globalThis.fetch = () => { fetched++; throw new Error('Unexpected resource request'); };
    for (const binary of [false, true]) {
        const library = await readFBXAnimationLibrary(makeFBXLibraryFile({ binary, mutate(nodes) {
            nodes.find(n => n.name === 'Objects').children.push(
                { name: 'Geometry', props: [999, 'Mesh', 'Mesh'], children: [{ name: 'Vertices', props: [{ type: 'f', count: 999999999, values: [NaN] }], children: [] }] },
                { name: 'Texture', props: [998, 'Texture', ''], children: [{ name: 'FileName', props: ['file:///private/data.png'], children: [] }] });
        } }));
        assert.equal((await library.load(0)).duration, 2);
    }
    assert.equal(fetched, 0);
});

test('FBX library honors declared take ranges with interpolated endpoints', async () => {
    const { readFBXAnimationLibrary } = await import('../src/modules/core/presence/AvatarFBXAnimation.js');
    const library = await readFBXAnimationLibrary(makeFBXFile({ binary: true, mutate(nodes) {
        const take = nodes.find(n => n.name === 'Objects').children.find(n => n.name === 'AnimationStack');
        take.children = [{ name: 'Properties70', props: [], children: ['LocalStart', 'LocalStop'].map((name, i) =>
            ({ name: 'P', props: [name, 'KTime', '', '', (i ? 1.5 : 0.5) * 46186158000], children: [] })) }];
    } }));
    const clip = await library.load(0); assert.equal(clip.duration, 1);
    for (const time of [0, 1]) {
        const head = clip.sample(time).bones.find(([n]) => n === 'head')[1];
        assert.ok(new THREE.Quaternion().fromArray(head).angleTo(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 8)) < 1e-6);
    }
});

for (const binary of [false, true]) for (const [label, mutate] of [
    ['cycles', nodes => nodes.find(n => n.name === 'Connections').children.push({ name: 'C', props: ['OO', 1, 3], children: [] })],
    ['invalid keys', nodes => { nodes.find(n => n.name === 'Objects').children.find(n => n.name === 'AnimationCurve').children[1].props[0].values[1] = NaN; }],
    ['multiple layers', nodes => {
        nodes.find(n => n.name === 'Objects').children.push({ name: 'AnimationLayer', props: [80, 'Other', ''], children: [] });
        nodes.find(n => n.name === 'Connections').children.push({ name: 'C', props: ['OO', 80, 10], children: [] });
    }],
    ['duplicate axes', nodes => nodes.find(n => n.name === 'Connections').children.push({ name: 'C', props: ['OP', 14, 12, 'd|Y'], children: [] })],
    ['missing target', nodes => { const c = nodes.find(n => n.name === 'Connections').children; c.splice(c.findIndex(n => n.props[1] === 12 && n.props[2] === 3), 1); }],
    ['incomplete rotation channels', nodes => { const c = nodes.find(n => n.name === 'Connections').children; c.splice(c.findIndex(n => n.props[1] === 17), 1); }]
]) test(`FBX library ${binary ? 'binary' : 'ASCII'} rejects ${label} before playback`, async () => {
    const { readFBXAnimationLibrary } = await import('../src/modules/core/presence/AvatarFBXAnimation.js');
    await assert.rejects(async () => (await readFBXAnimationLibrary(makeFBXFile({ binary, mutate }))).load(0));
});

test('FBX library bounds file size and decompression before allocating animation data', async () => {
    const { readFBXAnimationLibrary } = await import('../src/modules/core/presence/AvatarFBXAnimation.js');
    await assert.rejects(readFBXAnimationLibrary({ size: 64 * 1024 * 1024 + 1, arrayBuffer: () => { throw new Error('Must not read oversized file'); } }), /64 MiB/);
    await assert.rejects(async () => (await readFBXAnimationLibrary(makeFBXFile({ binary: true, mutate(nodes) {
        nodes.find(n => n.name === 'Objects').children.find(n => n.name === 'AnimationCurve').children[1].props[0].count = 2;
    } }))).load(0), /compressed FBX array size/);
});

test('FBX 7.5 wide offsets and an omitted default LocalStart preserve both takes', async () => {
    const { readFBXAnimationLibrary } = await import('../src/modules/core/presence/AvatarFBXAnimation.js');
    const { makeFBXLibraryFile } = await import('./helpers/humanoid-motion-fixture.mjs');
    const library = await readFBXAnimationLibrary(makeFBXLibraryFile({ version: 7500, mutate(nodes) {
        nodes.find(n => n.name === 'Objects').children.find(n => n.name === 'AnimationStack').children = [
            { name: 'Properties70', props: [], children: [{ name: 'P', props: ['LocalStop', 'KTime', 'Time', '', 92372316000], children: [] }] }
        ];
    } }));
    assert.equal(library.choices.length, 2); assert.equal((await library.load(0)).duration, 2); assert.equal((await library.load(1)).duration, 2);
});

test('FBX take endpoints that round to an existing Float32 key do not duplicate key times', async () => {
    const { readFBXAnimationLibrary } = await import('../src/modules/core/presence/AvatarFBXAnimation.js');
    const stop = Math.round(46186158000 * 23 / 30);
    const library = await readFBXAnimationLibrary(makeFBXFile({ binary: true, mutate(nodes) {
        const objects = nodes.find(n => n.name === 'Objects').children;
        for (const curve of objects.filter(n => n.name === 'AnimationCurve')) curve.children[0].props[0].values = [0, Math.round(stop / 2), stop];
        objects.find(n => n.name === 'AnimationStack').children = [{ name: 'Properties70', props: [], children: [
            { name: 'P', props: ['LocalStop', 'KTime', 'Time', '', stop], children: [] }
        ] }];
    } }));
    const clip = await library.load(0); assert.equal(clip.duration, Math.fround(23 / 30));
    assert.ok(clip.sample(clip.duration / 2).bones[0][1][0] > 0.3);
});

test('FBX coordinate-conversion groups do not consume the 256-node source budget', async () => {
    const { readFBXAnimationLibrary } = await import('../src/modules/core/presence/AvatarFBXAnimation.js');
    const { makeFBXLibraryFile } = await import('./helpers/humanoid-motion-fixture.mjs');
    const library = await readFBXAnimationLibrary(makeFBXLibraryFile({ zUp: true, mutate(nodes) {
        const objects = nodes.find(n => n.name === 'Objects').children;
        for (let i = 0; i < 253; i++) objects.push({ name: 'Model', props: [1000 + i, 'Extra' + i, 'Null'], children: [] });
    } }));
    assert.equal((await library.load(0)).duration, 2);
});
