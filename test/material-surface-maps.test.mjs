import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
    MATERIAL_SURFACE_TEXTURE_SLOTS,
    MaterialSurfaceComponentRuntime,
    createMaterialSurfaceComponentDefinition
} from '../src/modules/core/components/builtins/MaterialSurfaceComponent.js';

const defaults = createMaterialSurfaceComponentDefinition().defaultProperties;

function makeComponent(properties, id = 'material-surface-1') {
    return {
        id,
        type: 'material-surface',
        version: 1,
        enabled: true,
        properties: { ...defaults, ...properties }
    };
}

function makeContext(component, object) {
    let current = component;
    const statuses = [];
    const releases = [];
    const resolutions = [];
    const context = {
        grid: { modules: { get: () => null } },
        object,
        component: current,
        getComponent: () => current,
        setStatus(state, message = '') {
            statuses.push({ state, message });
        },
        async resolveAsset(asset, property) {
            resolutions.push({ asset, property });
            return { blob: new Blob([property]), referenceId: `ref:${property}` };
        },
        releaseAsset(referenceId) {
            releases.push(referenceId);
        }
    };
    return {
        context,
        statuses,
        releases,
        resolutions,
        setComponent(next) {
            current = next;
            context.component = next;
        }
    };
}

function withFakeObjectUrls(run) {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let counter = 0;
    const created = [];
    const revoked = [];
    URL.createObjectURL = () => {
        const url = `blob:material-surface-${++counter}`;
        created.push(url);
        return url;
    };
    URL.revokeObjectURL = (url) => revoked.push(url);
    const restore = () => {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
    };
    return run({ created, revoked }).finally(restore);
}

function imageAsset(fill, name) {
    return { hash: fill.repeat(64), name, mimeType: 'image/png', size: 64 };
}

test('material surface exposes texture map slots and transparency schema', () => {
    const definition = createMaterialSurfaceComponentDefinition();
    for (const slot of MATERIAL_SURFACE_TEXTURE_SLOTS) {
        assert.equal(definition.defaultProperties[slot.property], null);
        assert.equal(definition.propertySchema[slot.property].type, 'asset');
        assert.equal(definition.propertySchema[slot.property].assetKind, 'image/');
    }
    assert.deepEqual(
        MATERIAL_SURFACE_TEXTURE_SLOTS.map((slot) => slot.materialKey),
        ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap']
    );
    assert.equal(definition.defaultProperties.transparencyMode, 'inherit');
    assert.equal(definition.defaultProperties.alphaCutoff, 0.5);
    assert.deepEqual(
        definition.propertySchema.transparencyMode.options.map((option) => option.value),
        ['inherit', 'opaque', 'cutout', 'fade']
    );
    assert.deepEqual(
        definition.propertySchema.alphaCutoff.visibleWhen,
        { property: 'transparencyMode', equals: 'cutout' }
    );
    assert.deepEqual(
        [defaults.tilingX, defaults.tilingY, defaults.offsetX, defaults.offsetY],
        [1, 1, 0, 0]
    );
    assert.equal(defaults.normalScale, 1);
    assert.equal(defaults.aoIntensity, 1);
});

test('transparency modes drive alphaTest/transparent/depthWrite and inherit restores', async () => {
    const original = new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.8 });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
    const object = { id: 'transparency-host', mesh };
    const component = makeComponent({});
    const harness = makeContext(component, object);
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();

    const override = mesh.material;
    assert.notEqual(override, original);
    assert.equal(override.transparent, true, 'inherit keeps the authored transparent flag');
    assert.equal(override.depthWrite, true);
    assert.equal(override.alphaTest, 0);
    assert.ok(Math.abs(override.opacity - 0.8) < 1e-9);

    const setProperties = (properties) => harness.setComponent(makeComponent(properties));

    setProperties({ transparencyMode: 'opaque', opacity: 0.5 });
    let version = override.version;
    runtime.updateFrame();
    assert.equal(override.transparent, false, 'opaque overrides opacity-driven transparency');
    assert.equal(override.depthWrite, true);
    assert.equal(override.alphaTest, 0);
    assert.ok(Math.abs(override.opacity - 0.4) < 1e-9,
        'authored opacity still multiplies even when forced opaque');
    assert.ok(override.version > version, 'the transparent flip recompiles the material');

    const previous = JSON.stringify(harness.context.getComponent());
    setProperties({ transparencyMode: 'cutout', alphaCutoff: 0.35 });
    version = override.version;
    await runtime.update(harness.context.getComponent(), previous);
    assert.equal(override.alphaTest, 0.35);
    assert.equal(override.transparent, false);
    assert.equal(override.depthWrite, true);
    assert.ok(override.version > version, 'crossing alphaTest zero recompiles the material');

    setProperties({ transparencyMode: 'cutout', alphaCutoff: 0.6 });
    version = override.version;
    runtime.updateFrame();
    assert.equal(override.alphaTest, 0.6, 'the cutoff value updates per frame');
    assert.equal(override.version, version,
        'a nonzero-to-nonzero cutoff change is only a uniform update');

    setProperties({ transparencyMode: 'fade' });
    runtime.updateFrame();
    assert.equal(override.transparent, true, 'fade forces the blended path even at full opacity');
    assert.equal(override.alphaTest, 0);
    assert.equal(override.depthWrite, true);
    assert.ok(Math.abs(override.opacity - 0.8) < 1e-9);

    setProperties({ transparencyMode: 'fade', opacity: 0.5 });
    runtime.updateFrame();
    assert.equal(override.depthWrite, false, 'faded opacity keeps the depth-write rule');

    setProperties({});
    runtime.updateFrame();
    assert.equal(override.transparent, true);
    assert.equal(override.depthWrite, true);
    assert.equal(override.alphaTest, 0);
    assert.ok(Math.abs(override.opacity - 0.8) < 1e-9, 'inherit restores the original behavior');

    runtime.destroy();
    assert.equal(mesh.material, original);
    mesh.geometry.dispose();
    original.dispose();
});

test('loaded maps get tiling/offset/color spaces and survive authored-material edits', async () => {
    await withFakeObjectUrls(async ({ created, revoked }) => {
        const original = new THREE.MeshStandardMaterial();
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
        const object = { id: 'maps-host', mesh };
        const component = makeComponent({
            albedoMap: imageAsset('a', 'albedo.png'),
            emissiveMap: imageAsset('b', 'emissive.png'),
            aoMap: imageAsset('c', 'ao.png'),
            normalMap: imageAsset('d', 'normal.png'),
            normalScale: 2,
            aoIntensity: 2.5,
            tilingX: 2,
            tilingY: 3,
            offsetX: 0.25,
            offsetY: -0.5
        });
        const harness = makeContext(component, object);
        const runtime = new MaterialSurfaceComponentRuntime(harness.context);
        runtime._loadTexture = async () => new THREE.Texture();
        assert.equal(await runtime.start(), true);

        const override = mesh.material;
        assert.ok(override.map?.isTexture, 'the albedo map reaches the override material');
        assert.equal(override.map.colorSpace, THREE.SRGBColorSpace);
        assert.equal(override.emissiveMap.colorSpace, THREE.SRGBColorSpace);
        assert.equal(override.aoMap.colorSpace, THREE.NoColorSpace);
        assert.equal(override.normalMap.colorSpace, THREE.NoColorSpace);
        assert.equal(override.aoMap.channel, 0, 'occlusion samples the primary UV channel');
        assert.equal(override.aoMapIntensity, 2.5);
        assert.deepEqual(override.normalScale.toArray(), [2, 2]);
        for (const texture of [override.map, override.emissiveMap, override.aoMap, override.normalMap]) {
            assert.deepEqual(texture.repeat.toArray(), [2, 3]);
            assert.deepEqual(texture.offset.toArray(), [0.25, -0.5]);
            assert.equal(texture.wrapS, THREE.RepeatWrapping);
            assert.equal(texture.wrapT, THREE.RepeatWrapping);
        }
        assert.equal(original.map, null, 'the authored material is never mutated');
        assert.equal(created.length, 4);
        assert.deepEqual([...revoked].sort(), [...created].sort(),
            'decoded maps do not retain their temporary object URLs');

        // An authored-material edit resyncs the override without wiping slots.
        const albedoTexture = override.map;
        original.color.set('#123456');
        original.needsUpdate = true;
        runtime.updateFrame();
        assert.equal(override.map, albedoTexture, 'version resync re-applies the loaded maps');
        assert.equal(override.color.getHexString(), '123456');

        // Retuning tiling back to the defaults unwraps without reloading.
        const resolutionsBefore = harness.resolutions.length;
        const previous = JSON.stringify(harness.context.getComponent());
        harness.setComponent(makeComponent({
            ...harness.context.getComponent().properties,
            tilingX: 1,
            tilingY: 1,
            offsetX: 0,
            offsetY: 0
        }));
        await runtime.update(harness.context.getComponent(), previous);
        assert.equal(override.map.wrapS, THREE.ClampToEdgeWrapping);
        assert.equal(override.map.wrapT, THREE.ClampToEdgeWrapping);
        assert.deepEqual(override.map.repeat.toArray(), [1, 1]);
        assert.equal(harness.resolutions.length, resolutionsBefore,
            'unchanged assets are not resolved again');

        // Clearing a slot disposes its texture, releases its reference, and
        // restores the authored map on the override.
        let albedoDisposals = 0;
        albedoTexture.addEventListener('dispose', () => albedoDisposals++);
        const beforeClear = JSON.stringify(harness.context.getComponent());
        harness.setComponent(makeComponent({
            ...harness.context.getComponent().properties,
            albedoMap: null,
            normalMap: null
        }));
        await runtime.update(harness.context.getComponent(), beforeClear);
        assert.equal(albedoDisposals, 1);
        assert.ok(harness.releases.includes('ref:albedoMap'));
        assert.ok(harness.releases.includes('ref:normalMap'));
        assert.equal(override.map, null, 'the override falls back to the authored map');
        assert.deepEqual(override.normalScale.toArray(), original.normalScale.toArray(),
            'normal strength returns to the authored value without a normal map');

        runtime.destroy();
        assert.equal(mesh.material, original);
        mesh.geometry.dispose();
        original.dispose();
    });
});

test('materials without a texture slot are skipped per-slot without errors', async () => {
    await withFakeObjectUrls(async () => {
        const original = new THREE.MeshBasicMaterial();
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
        const object = { id: 'basic-host', mesh };
        const component = makeComponent({
            albedoMap: imageAsset('a', 'albedo.png'),
            normalMap: imageAsset('b', 'normal.png'),
            roughnessMap: imageAsset('c', 'roughness.png'),
            metalnessMap: imageAsset('d', 'metalness.png'),
            emissiveMap: imageAsset('e', 'emissive.png'),
            aoMap: imageAsset('f', 'ao.png'),
            aoIntensity: 3
        });
        const harness = makeContext(component, object);
        const runtime = new MaterialSurfaceComponentRuntime(harness.context);
        runtime._loadTexture = async () => new THREE.Texture();
        assert.equal(await runtime.start(), true);

        const override = mesh.material;
        assert.ok(override.map?.isTexture);
        assert.ok(override.aoMap?.isTexture, 'basic materials do support occlusion maps');
        assert.equal(override.aoMapIntensity, 3);
        for (const key of ['normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap']) {
            assert.equal(key in override, false, `basic materials gain no '${key}' property`);
        }
        assert.deepEqual(harness.statuses.at(-1), { state: 'ready', message: '' });

        runtime.destroy();
        assert.equal(mesh.material, original);
        mesh.geometry.dispose();
        original.dispose();
    });
});

test('destroy disposes loaded textures and releases their asset references', async () => {
    await withFakeObjectUrls(async () => {
        const original = new THREE.MeshStandardMaterial();
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
        const object = { id: 'release-host', mesh };
        const component = makeComponent({
            albedoMap: imageAsset('a', 'albedo.png'),
            roughnessMap: imageAsset('b', 'roughness.png')
        });
        const harness = makeContext(component, object);
        const runtime = new MaterialSurfaceComponentRuntime(harness.context);
        runtime._loadTexture = async () => new THREE.Texture();
        assert.equal(await runtime.start(), true);

        const disposals = [];
        for (const texture of [mesh.material.map, mesh.material.roughnessMap]) {
            assert.ok(texture?.isTexture);
            texture.addEventListener('dispose', () => disposals.push(texture));
        }
        assert.deepEqual(harness.releases, [], 'live textures retain their asset references');

        runtime.destroy();
        runtime.destroy();
        assert.equal(mesh.material, original);
        assert.equal(disposals.length, 2);
        assert.deepEqual([...harness.releases].sort(), ['ref:albedoMap', 'ref:roughnessMap']);

        mesh.geometry.dispose();
        original.dispose();
    });
});

test('added maps follow the material texture convention, including textureless glTF imports', async () => {
    await withFakeObjectUrls(async () => {
        // A textureless glTF material carries the model loader's convention
        // stamp; a map added through the component must not flip its UVs.
        const gltfOriginal = new THREE.MeshStandardMaterial();
        gltfOriginal.userData.gridTextureFlipY = false;
        const gltfMesh = new THREE.Mesh(new THREE.BoxGeometry(), gltfOriginal);
        const gltfComponent = makeComponent({ albedoMap: imageAsset('a', 'albedo.png') });
        const gltfHarness = makeContext(gltfComponent, { id: 'gltf-host', mesh: gltfMesh });
        const gltfRuntime = new MaterialSurfaceComponentRuntime(gltfHarness.context);
        gltfRuntime._loadTexture = async () => new THREE.Texture();
        assert.equal(await gltfRuntime.start(), true);
        assert.equal(gltfMesh.material.map.flipY, false,
            'the convention stamp wins when the slot and base map are both empty');
        gltfRuntime.destroy();
        gltfMesh.geometry.dispose();
        gltfOriginal.dispose();

        // Unmarked textureless materials keep three's default orientation.
        const plainOriginal = new THREE.MeshStandardMaterial();
        const plainMesh = new THREE.Mesh(new THREE.BoxGeometry(), plainOriginal);
        const plainComponent = makeComponent({ albedoMap: imageAsset('b', 'albedo.png') });
        const plainHarness = makeContext(plainComponent, { id: 'plain-host', mesh: plainMesh });
        const plainRuntime = new MaterialSurfaceComponentRuntime(plainHarness.context);
        plainRuntime._loadTexture = async () => new THREE.Texture();
        assert.equal(await plainRuntime.start(), true);
        assert.equal(plainMesh.material.map.flipY, true);
        plainRuntime.destroy();
        plainMesh.geometry.dispose();
        plainOriginal.dispose();
    });
});
