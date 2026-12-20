// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const REQUIRED_VRM_HUMAN_BONES = [
    'hips', 'spine', 'head',
    'leftUpperLeg', 'leftLowerLeg', 'leftFoot',
    'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
    'leftUpperArm', 'leftLowerArm', 'leftHand',
    'rightUpperArm', 'rightLowerArm', 'rightHand'
];

/**
 * A complete, tiny VRM 1.0 fixture: one triangle, the required humanoid bones,
 * and one MToon material with a visible time-dependent UV scroll. Keeping this
 * synthetic avoids checking a large third-party avatar into the repository.
 */
export function makeMinimalVRMBlob({ hierarchy = false, legacy = false, customExpressions = false, facePresets = false, fullBodyBounds = false, fingers = false } = {}) {
    const binary = new ArrayBuffer(80);
    new Float32Array(binary, 0, 9).set(fullBodyBounds ? [0, -1.6, 0, 1, 0.1, 0, 0, 0.1, 0] : [
        0, 0, 0,
        1, 0, 0,
        0, 1, 0
    ]);
    new Uint16Array(binary, 36, 3).set([0, 1, 2]);
    new Float32Array(binary, 44, 9).set([0, 0.1, 0, 0, 0.1, 0, 0, 0.1, 0]);

    const nodes = REQUIRED_VRM_HUMAN_BONES.map((name, index) => ({
        name,
        translation: [0, index * 0.01, 0]
    }));
    if (hierarchy) {
        const poses = [[0,0.9,0],[0,0.3,0],[0,0.4,0],[0.14,-0.05,0],[0,-0.4,0],[0,-0.4,0],[-0.14,-0.05,0],[0,-0.4,0],[0,-0.4,0],[0.2,0.2,0],[0.3,0,0],[0.25,0,0],[-0.2,0.2,0],[-0.3,0,0],[-0.25,0,0]];
        nodes.forEach((node, index) => { node.translation = poses[index]; });
        for (const [index, children] of [[0,[1,3,6]],[1,[2,9,12]],[3,[4]],[4,[5]],[6,[7]],[7,[8]],[9,[10]],[10,[11]],[12,[13]],[13,[14]]]) nodes[index].children = children;
    }
    nodes[2].mesh = 0;
    const boneNames = [...REQUIRED_VRM_HUMAN_BONES];
    if (fingers && hierarchy) {
        let parent = 14;
        for (const [joint, translation] of [['Proximal', [-0.07, -0.008, 0.018]], ['Intermediate', [-0.035, 0, 0]], ['Distal', [-0.025, 0, 0]]]) {
            const name = `rightIndex${joint}`, id = nodes.length;
            nodes[parent].children = [id];
            nodes.push({ name, translation }); boneNames.push(name); parent = id;
        }
    }

    const json = {
        asset: { version: '2.0' },
        extensionsUsed: ['VRMC_vrm', 'VRMC_materials_mtoon'],
        extensions: {
            VRMC_vrm: {
                specVersion: '1.0',
                meta: {
                    name: 'Grid Test Avatar',
                    authors: ['Grid'],
                    licenseUrl: 'https://vrm.dev/licenses/1.0/'
                },
                humanoid: {
                    humanBones: Object.fromEntries(
                        boneNames.map((name, node) => [name, { node }])
                    )
                },
                expressions: { preset: {
                    blink: { morphTargetBinds: [{ node: 2, index: 0, weight: 1 }] },
                    happy: { morphTargetBinds: [{ node: 2, index: 0, weight: 0.5 }] }
                } }
            }
        },
        scene: 0,
        scenes: [{ nodes: hierarchy ? [0] : REQUIRED_VRM_HUMAN_BONES.map((_name, index) => index) }],
        nodes,
        buffers: [{ byteLength: binary.byteLength }],
        bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
            { buffer: 0, byteOffset: 36, byteLength: 6, target: 34963 },
            { buffer: 0, byteOffset: 44, byteLength: 36, target: 34962 }
        ],
        accessors: [
            {
                bufferView: 0,
                componentType: 5126,
                count: 3,
                type: 'VEC3',
                min: fullBodyBounds ? [0, -1.6, 0] : [0, 0, 0],
                max: fullBodyBounds ? [1, 0.1, 0] : [1, 1, 0]
            },
            { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
            { bufferView: 2, componentType: 5126, count: 3, type: 'VEC3' }
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0, targets: [{ POSITION: 2 }] }] }],
        materials: [{
            name: 'Avatar MToon',
            pbrMetallicRoughness: {
                baseColorFactor: [0.2, 0.4, 0.8, 1],
                metallicFactor: 0,
                roughnessFactor: 1
            },
            extensions: {
                VRMC_materials_mtoon: {
                    specVersion: '1.0',
                    uvAnimationScrollXSpeedFactor: 0.5
                }
            }
        }]
    };

    if (customExpressions) {
        json.extensions.VRMC_vrm.expressions.custom = {
            JawOpen: { morphTargetBinds: [{ node: 2, index: 0, weight: 1 }] }
        };
    }
    if (facePresets) {
        for (const name of ['aa', 'ou', 'blinkLeft', 'blinkRight', 'sad']) {
            json.extensions.VRMC_vrm.expressions.preset[name] = { morphTargetBinds: [{ node: 2, index: 0, weight: 1 }] };
        }
    }
    if (legacy) {
        // VRM0's facing/bone X/Z basis is the half turn of VRM1.
        for (const node of nodes) { node.translation[0] *= -1; node.translation[2] *= -1; }
        const modern = json.extensions.VRMC_vrm;
        delete json.extensions.VRMC_vrm;
        json.extensionsUsed = ['VRM', 'VRMC_materials_mtoon'];
        json.extensions.VRM = { specVersion: '0.0', exporterVersion: 'Grid QA',
            meta: { title: 'Legacy test avatar', author: 'Grid', allowedUserName: 'Everyone',
                violentUssageName: 'Disallow', sexualUssageName: 'Disallow', commercialUssageName: 'Disallow', licenseName: 'CC0' },
            humanoid: { humanBones: Object.entries(modern.humanoid.humanBones).map(([bone, info]) => ({ bone, node: info.node, useDefaultValues: true })) },
            ...(customExpressions || facePresets ? { blendShapeMaster: { blendShapeGroups: [
                ...(customExpressions ? [{ name: 'JawOpen', presetName: 'unknown', binds: [{ mesh: 0, index: 0, weight: 100 }] }] : []),
                ...(facePresets ? ['a', 'u', 'blink_l', 'blink_r', 'joy', 'sorrow'].map(name => ({ name, presetName: name,
                    binds: [{ mesh: 0, index: 0, weight: 100 }] })) : [])
            ] } } : {}) };
    }
    const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
    const jsonLength = (jsonBytes.length + 3) & ~3;
    const binaryLength = (binary.byteLength + 3) & ~3;
    const buffer = new ArrayBuffer(12 + 8 + jsonLength + 8 + binaryLength);
    const view = new DataView(buffer);
    view.setUint32(0, 0x46546C67, true); // magic: 'glTF'
    view.setUint32(4, 2, true);
    view.setUint32(8, buffer.byteLength, true);
    view.setUint32(12, jsonLength, true);
    view.setUint32(16, 0x4E4F534A, true); // chunk type: 'JSON'

    const jsonChunk = new Uint8Array(buffer, 20, jsonLength);
    jsonChunk.set(jsonBytes);
    jsonChunk.fill(0x20, jsonBytes.length);

    const binaryHeader = 20 + jsonLength;
    view.setUint32(binaryHeader, binaryLength, true);
    view.setUint32(binaryHeader + 4, 0x004E4942, true); // chunk type: 'BIN\0'
    new Uint8Array(buffer, binaryHeader + 8, binary.byteLength).set(new Uint8Array(binary));
    return new Blob([buffer], { type: 'model/gltf-binary' });
}

