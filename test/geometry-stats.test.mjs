// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    collectGeometryStats,
    estimateTextureBytes,
    formatApproximateBytes,
    formatGeometryCount,
    formatWorldSize,
    hasGeometryStats
} from '../src/modules/core/ui/GeometryStats.js';

function texture(width, height, extra = {}) {
    const value = new THREE.Texture();
    value.image = { width, height };
    Object.assign(value, extra);
    return value;
}

test('counts triangles and vertices of a simple mesh', () => {
    const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial()
    );
    const stats = collectGeometryStats(mesh);

    assert.equal(stats.triangles, 12);
    assert.equal(stats.vertices, 24);
    assert.equal(stats.meshes, 1);
    assert.equal(stats.objects, 1);
    assert.equal(stats.materials, 1);
    assert.equal(stats.geometries, 1);
    assert.equal(stats.truncated, false);
    assert.ok(hasGeometryStats(stats));
});

test('counts Gaussian splats and includes their renderer-owned bounds', () => {
    const splats = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial()
    );
    splats.userData.gridGaussianSplat = {
        format: 'spz',
        splatCount: 125_000,
        shDegree: 4
    };
    splats.getBoundingBox = () => new THREE.Box3(
        new THREE.Vector3(-1, -2, -3),
        new THREE.Vector3(1, 2, 3)
    );
    splats.position.set(10, 0, 0);
    splats.scale.setScalar(2);

    const stats = collectGeometryStats(splats);
    assert.equal(stats.splats, 125_000);
    assert.equal(stats.vertices, 0);
    assert.equal(stats.triangles, 0);
    assert.equal(stats.meshes, 0);
    assert.equal(stats.geometries, 0);
    assert.equal(stats.materials, 0);
    assert.equal(stats.objects, 1);
    assert.deepEqual(stats.size, { x: 4, y: 8, z: 12 });
    assert.equal(hasGeometryStats(stats), true);
    splats.geometry.dispose();
    splats.material.dispose();
});

test('sums a hierarchy and reports shared geometry and materials once', () => {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = new THREE.MeshStandardMaterial();
    const root = new THREE.Group();
    for (let i = 0; i < 3; i++) {
        const mesh = new THREE.Mesh(geometry, material);
        mesh.position.x = i;
        root.add(mesh);
    }
    const stats = collectGeometryStats(root);

    assert.equal(stats.meshes, 3);
    assert.equal(stats.triangles, 36);
    assert.equal(stats.vertices, 72);
    assert.equal(stats.geometries, 1);
    assert.equal(stats.materials, 1);
});

test('skips hidden descendants but measures a hidden root', () => {
    const root = new THREE.Group();
    const placeholder = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    placeholder.visible = false;
    const model = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    root.add(placeholder, model);

    assert.equal(collectGeometryStats(root).triangles, 12);

    root.visible = false;
    assert.equal(collectGeometryStats(root).triangles, 12);
});

test('ignores name tags, media controls, and invisible picking proxies', () => {
    const root = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());

    const nameTag = new THREE.Sprite(new THREE.SpriteMaterial());
    const mediaButton = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    mediaButton.userData.mediaAction = 'toggle';
    const hitProxy = new THREE.Mesh(
        new THREE.BoxGeometry(),
        new THREE.MeshBasicMaterial({ visible: false })
    );
    root.add(nameTag, mediaButton, hitProxy);

    const stats = collectGeometryStats(root);
    assert.equal(stats.meshes, 1);
    assert.equal(stats.triangles, 12);
    assert.equal(stats.materials, 1);
});

test('multiplies instanced meshes by their live instance count', () => {
    const instanced = new THREE.InstancedMesh(
        new THREE.BoxGeometry(),
        new THREE.MeshBasicMaterial(),
        10
    );
    instanced.count = 4;
    const stats = collectGeometryStats(instanced);

    assert.equal(stats.triangles, 48);
    assert.equal(stats.vertices, 96);
    assert.equal(stats.meshes, 1);
    assert.equal(stats.instancedCopies, 3);
});

test('honours an authored draw range', () => {
    const geometry = new THREE.BoxGeometry();
    geometry.setDrawRange(30, 30);
    const stats = collectGeometryStats(
        new THREE.Mesh(geometry, new THREE.MeshBasicMaterial()));

    assert.equal(stats.triangles, 2);
    assert.equal(stats.vertices, 6);

    const pointsGeometry = new THREE.BufferGeometry();
    pointsGeometry.setAttribute('position',
        new THREE.BufferAttribute(new Float32Array(15), 3));
    pointsGeometry.setDrawRange(3, 1);
    const points = collectGeometryStats(
        new THREE.Points(pointsGeometry, new THREE.PointsMaterial()));
    assert.equal(points.vertices, 1);
});

test('lines and points contribute vertices but no triangles', () => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12), 3));
    const stats = collectGeometryStats(
        new THREE.Line(geometry, new THREE.LineBasicMaterial()));

    assert.equal(stats.triangles, 0);
    assert.equal(stats.vertices, 4);
    assert.equal(stats.meshes, 0);
    assert.equal(stats.objects, 1);
});

test('counts each texture once and estimates its footprint', () => {
    const map = texture(256, 256);
    const normalMap = texture(256, 256);
    const first = new THREE.MeshStandardMaterial({ map, normalMap });
    const second = new THREE.MeshStandardMaterial({ map });
    const root = new THREE.Group();
    root.add(
        new THREE.Mesh(new THREE.BoxGeometry(), first),
        new THREE.Mesh(new THREE.BoxGeometry(), second)
    );

    const stats = collectGeometryStats(root);
    assert.equal(stats.materials, 2);
    assert.equal(stats.textures, 2);
    // 256 * 256 * 4 bytes, plus a third for the mip chain, twice over.
    assert.equal(stats.textureBytes, 2 * Math.round((256 * 256 * 4 * 4) / 3));
});

test('scans a shared material for textures only once', () => {
    const material = new THREE.MeshStandardMaterial();
    let reads = 0;
    Object.defineProperty(material, 'reviewMap', {
        configurable: true,
        enumerable: true,
        get() {
            reads++;
            return null;
        }
    });
    const root = new THREE.Group();
    root.add(
        new THREE.Mesh(new THREE.BoxGeometry(), material),
        new THREE.Mesh(new THREE.BoxGeometry(), material),
        new THREE.Mesh(new THREE.BoxGeometry(), material)
    );

    collectGeometryStats(root);
    assert.equal(reads, 1);
});

test('shader material uniforms are searched for textures', () => {
    const material = new THREE.ShaderMaterial({
        uniforms: { tDiffuse: { value: texture(8, 8) }, uTime: { value: 0 } }
    });
    const stats = collectGeometryStats(
        new THREE.Mesh(new THREE.BoxGeometry(), material));

    assert.equal(stats.textures, 1);
});

test('estimateTextureBytes reads compressed mip levels and skips mipless maps', () => {
    const compressed = new THREE.CompressedTexture([], 4, 4);
    compressed.mipmaps = [{ data: { byteLength: 64 } }, { data: { byteLength: 16 } }];
    assert.equal(estimateTextureBytes(compressed), 80);

    assert.equal(estimateTextureBytes(texture(16, 16, { generateMipmaps: false })), 1024);
    assert.equal(estimateTextureBytes(null), 0);
});

test('reports skinning and morph targets', () => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    geometry.morphAttributes.position = [
        new THREE.BufferAttribute(new Float32Array(9), 3),
        new THREE.BufferAttribute(new Float32Array(9), 3)
    ];
    const bones = [new THREE.Bone(), new THREE.Bone()];
    const skeleton = new THREE.Skeleton(bones);
    const skinned = new THREE.SkinnedMesh(geometry, new THREE.MeshStandardMaterial());
    skinned.bind(skeleton);

    const stats = collectGeometryStats(skinned);
    assert.equal(stats.skinnedMeshes, 1);
    assert.equal(stats.bones, 2);
    assert.equal(stats.morphTargets, 2);
});

test('bounds are world space and exclude chrome', () => {
    const root = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    root.add(mesh);
    root.scale.set(2, 2, 2);

    const tag = new THREE.Sprite(new THREE.SpriteMaterial());
    tag.position.y = 50;
    root.add(tag);

    const stats = collectGeometryStats(root);
    assert.equal(Math.round(stats.size.x), 2);
    assert.equal(Math.round(stats.size.y), 2);
    assert.equal(Math.round(stats.size.z), 2);
    assert.equal(formatWorldSize(stats.size), '2 × 2 × 2 m');
});

test('bounds refresh after a live position buffer changes', () => {
    const geometry = new THREE.BufferGeometry();
    const position = new THREE.BufferAttribute(new Float32Array([
        0, 0, 0,
        0, 0, 0,
        0, 0, 0
    ]), 3);
    geometry.setAttribute('position', position);
    const points = new THREE.Points(geometry, new THREE.PointsMaterial());

    assert.equal(collectGeometryStats(points).size.x, 0);
    position.setXYZ(1, 4, 0, 0);
    position.setXYZ(2, -2, 0, 0);
    position.needsUpdate = true;

    assert.equal(collectGeometryStats(points).size.x, 6);
});

test('a graph past the node budget reports a partial count', () => {
    const root = new THREE.Group();
    let parent = root;
    for (let i = 0; i < 12; i++) {
        const child = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
        parent.add(child);
        parent = child;
    }

    const stats = collectGeometryStats(root, { nodeBudget: 5 });
    assert.equal(stats.truncated, true);
    assert.ok(stats.triangles > 0);
    assert.ok(stats.triangles < 12 * 12);
});

test('an object with no geometry has nothing to report', () => {
    const stats = collectGeometryStats(new THREE.Group());
    assert.equal(hasGeometryStats(stats), false);
    assert.equal(stats.size, null);
    assert.equal(hasGeometryStats(collectGeometryStats(null)), false);
});

test('formatters stay compact', () => {
    assert.equal(formatGeometryCount(12345), (12345).toLocaleString());
    assert.equal(formatGeometryCount(Number.NaN), '0');
    assert.equal(formatApproximateBytes(0), null);
    assert.equal(formatApproximateBytes(512), '512 bytes');
    assert.equal(formatApproximateBytes(1024 * 1024 * 12.5), '12.5 MB');
    assert.equal(formatWorldSize(null), null);
    assert.equal(formatWorldSize({ x: 1.234, y: 0.5, z: 120.4 }), '1.23 × 0.5 × 120 m');
});
