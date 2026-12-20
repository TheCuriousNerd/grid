// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export function makeGLBAnimationFile(mutate = () => {}) {
    const values = new Float32Array([0, 1, 2, 0, 0, 0, 1, 0.38268343, 0, 0, 0.9238795, 0, 0, 0, 1,
        0, 1, 0, 0, 0.7, 0, 0, 1, 0]);
    const doc = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 4] }],
        nodes: [{ name: 'pelvis', translation: [0, 1, 0], children: [1] }, { name: 'spine_01', translation: [0, 0.3, 0], children: [2] },
            { name: 'neck_01', translation: [0, 0.2, 0], children: [3] }, { name: 'Head', translation: [0, 0.1, 0] }, { name: 'Mannequin', mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 99999 } }] }],
        images: [{ uri: 'https://invalid.example/never-fetch.png' }],
        buffers: [{ byteLength: values.byteLength }],
        bufferViews: [[0, 12], [12, 48], [60, 36]].map(([byteOffset, byteLength]) => ({ buffer: 0, byteOffset, byteLength })),
        accessors: ['SCALAR', 'VEC4', 'VEC3'].map((type, bufferView) => ({ bufferView, componentType: 5126, count: 3, type })),
        animations: ['Nod', 'Crouch'].map(name => ({ name, samplers: [{ input: 0, output: 1 }, { input: 0, output: 2 }],
            channels: [{ sampler: 0, target: { node: 3, path: 'rotation' } }, { sampler: 1, target: { node: 0, path: 'translation' } }] })) };
    mutate(doc, values);
    const json = new TextEncoder().encode(JSON.stringify(doc)), padded = Math.ceil(json.length / 4) * 4;
    const bytes = new Uint8Array(28 + padded + values.byteLength), view = new DataView(bytes.buffer);
    view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, bytes.length, true);
    view.setUint32(12, padded, true); view.setUint32(16, 0x4e4f534a, true);
    bytes.fill(32, 20, 20 + padded); bytes.set(json, 20);
    view.setUint32(20 + padded, values.byteLength, true); view.setUint32(24 + padded, 0x004e4942, true);
    bytes.set(new Uint8Array(values.buffer), 28 + padded);
    return new File([bytes], 'Humanoid library.glb', { type: 'model/gltf-binary' });
}
