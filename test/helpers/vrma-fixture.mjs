// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export function makeVRMABlob(mutate = () => {}) {
    const binary = new Float32Array([
        0, 1, 2,
        0, 0, 0, 1, 0.38268343, 0, 0, 0.9238795, 0, 0, 0, 1,
        0, 1, 0, 0.2, 0.7, 0.3, 0, 1, 0,
        0, 0, 0, 0.7, 0, 0, 0, 0, 0
    ]);
    const doc = {
        asset: { version: '2.0' }, extensionsUsed: ['VRMC_vrm_animation'],
        extensions: { VRMC_vrm_animation: { specVersion: '1.0',
            humanoid: { humanBones: { hips: { node: 0 }, spine: { node: 1 }, head: { node: 2 } } },
            expressions: { preset: { happy: { node: 3 } } } } },
        scene: 0, scenes: [{ nodes: [0, 3] }],
        nodes: [{ name: 'hips', translation: [0, 1, 0], children: [1] },
            { name: 'spine', translation: [0, 0.3, 0], children: [2] },
            { name: 'head', translation: [0, 0.3, 0] }, { name: 'happy' }],
        buffers: [{ byteLength: binary.byteLength }],
        bufferViews: [[0, 12], [12, 48], [60, 36], [96, 36]].map(([byteOffset, byteLength]) => ({ buffer: 0, byteOffset, byteLength })),
        accessors: ['SCALAR', 'VEC4', 'VEC3', 'VEC3'].map((type, bufferView) => ({ type, bufferView, componentType: 5126, count: 3 })),
        animations: [{ name: 'Test nod', samplers: [1, 2, 3].map(output => ({ input: 0, output, interpolation: 'LINEAR' })),
            channels: [{ sampler: 0, target: { node: 2, path: 'rotation' } },
                { sampler: 1, target: { node: 0, path: 'translation' } }, { sampler: 2, target: { node: 3, path: 'translation' } }] }]
    };
    mutate(doc, binary);
    const json = new TextEncoder().encode(JSON.stringify(doc));
    const padded = Math.ceil(json.length / 4) * 4, data = new ArrayBuffer(28 + padded + binary.byteLength), view = new DataView(data);
    view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, data.byteLength, true);
    view.setUint32(12, padded, true); view.setUint32(16, 0x4e4f534a, true);
    new Uint8Array(data, 20, padded).fill(32); new Uint8Array(data, 20, json.length).set(json);
    view.setUint32(20 + padded, binary.byteLength, true); view.setUint32(24 + padded, 0x004e4942, true);
    new Uint8Array(data, 28 + padded).set(new Uint8Array(binary.buffer));
    return new Blob([data], { type: 'model/gltf-binary' });
}
