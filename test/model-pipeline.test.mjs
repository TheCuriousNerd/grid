// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { registerModelAttachmentSource, listModelAttachmentTargets } from '../src/modules/core/assets/ModelAttachmentTargets.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import createSpzModule from '../packages/spz/decoder.js';
import * as spark from '@sparkjsdev/spark';

import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import { VRM_AVATAR_CLIPS } from '../src/modules/core/assets/VRMAvatarAnimations.js';
import {
    BASIS_TRANSCODER_PATH,
    DRACO_DECODER_PATH,
    applyModelAssetOpacity,
    cloneModelAsset,
    configureModelLoaders,
    createModelGLTFLoader,
    disposeModelAsset,
    disposeModelAssetInstance,
    getModelAssetBounds,
    getModelAssetComplexity,
    hasModelAssetRuntime,
    isGaussianSplatModel,
    markGltfMaterialConvention,
    parseModelAsset,
    setModelAssetPose,
    updateModelAssetRuntime
} from '../src/modules/core/assets/ModelAssetLoader.js';
import {
    CURRENT_SPZ_VERSION,
    GAUSSIAN_SPLAT_RENDER_ORDER,
    createGaussianSplatRenderer,
    inspectGaussianSplatAsset,
    inspectSpzHeader,
    resolveDecodedNativeSplatState
} from '../src/modules/core/assets/GaussianSplatSupport.js';
import {
    gaussianSplatRenderLimit,
    isAppleMobileDevice,
    reduceGaussianSplatCloud,
    resolveGaussianSplatDevicePolicy
} from '../src/modules/core/assets/GaussianSplatPolicy.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { createSharedPlaybackState } from '../src/modules/core/components/SharedPlaybackReplication.js';
import {
    ModelAnimationComponentRuntime,
    createModelAnimationComponentDefinition
} from '../src/modules/core/components/builtins/ModelAnimationComponent.js';
import {
    ModelComponentRuntime,
    createModelComponentDefinition
} from '../src/modules/core/components/builtins/ModelComponent.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function waitForAsyncWork(turns = 4) {
    let promise = Promise.resolve();
    for (let index = 0; index < turns; index++) {
        promise = promise.then(() => new Promise((resolve) => setImmediate(resolve)));
    }
    return promise;
}

function makeComponent(type, properties, id = `${type}-1`) {
    return { id, type, version: 1, enabled: true, properties: { ...properties } };
}

function makeAnimationHarness(component, object, { manager = null } = {}) {
    let current = component;
    const statuses = [];
    const host = { target: { kind: 'object', id: object.id }, records: new Map() };
    const context = {
        grid: { modules: { get: () => null, emit() {} } },
        object,
        host,
        target: host.target,
        manager,
        getComponent: () => current,
        setStatus(state, message = '') {
            statuses.push({ state, message });
        }
    };
    return {
        context,
        statuses,
        setComponent(next) {
            current = next;
        }
    };
}

function makeSharedAnimationHarness(component, object, {
    authority = true,
    publishBaseline = async () => true,
    networkTime = () => 10_000,
    clockId = 'clock-model'
} = {}) {
    const harness = makeAnimationHarness(component, object);
    harness.context.replication = {
        isEnabled: () => true,
        isShared: () => true,
        isAuthority: () => authority,
        publishBaseline
    };
    harness.context.grid.modules.get = (id) => {
        if (id === 'core.spaces') {
            return { api: { getContext: () => ({ type: 'personal' }) } };
        }
        if (id === 'core.network') {
            return { api: {
                getNetworkTime: () => networkTime(),
                getClockDiagnostics: () => ({ synchronized: true, clockId })
            } };
        }
        return null;
    };
    return harness;
}

function animatedModel() {
    const model = new THREE.Group();
    model.name = 'AnimatedRoot';
    model.animations = [
        new THREE.AnimationClip('MoveX', 1, [
            new THREE.NumberKeyframeTrack('.position[x]', [0, 1], [0, 2])
        ]),
        new THREE.AnimationClip('MoveFarther', 1, [
            new THREE.NumberKeyframeTrack('.position[x]', [0, 1], [0, 4])
        ])
    ];
    return model;
}

function makeMinimalGLBBlob() {
    const json = JSON.stringify({
        asset: { version: '2.0' },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ name: 'GLBRoot' }]
    });
    const jsonBytes = new TextEncoder().encode(json);
    const paddedLength = (jsonBytes.length + 3) & ~3;
    const buffer = new ArrayBuffer(12 + 8 + paddedLength);
    const view = new DataView(buffer);
    view.setUint32(0, 0x46546C67, true); // magic: 'glTF'
    view.setUint32(4, 2, true); // container version
    view.setUint32(8, buffer.byteLength, true);
    view.setUint32(12, paddedLength, true);
    view.setUint32(16, 0x4E4F534A, true); // chunk type: 'JSON'
    const body = new Uint8Array(buffer, 20);
    body.set(jsonBytes);
    body.fill(0x20, jsonBytes.length); // glTF spec pads JSON chunks with spaces
    return new Blob([buffer], { type: 'model/gltf-binary' });
}

// Fixed samples generated with the former npm encoder. The decoder under
// test must never produce its own compatibility fixtures.
function makeMinimalSpzBlob({ shDegree = 4, version = CURRENT_SPZ_VERSION, numPoints = 1 } = {}) {
    const url = new URL('./fixtures/spz/v' + version + '-sh' + shDegree + '-' + numPoints + '.spz', import.meta.url);
    return new Blob([fs.readFileSync(url)], { type: 'model/vnd.spz' });
}

test('source-built SPZ decoder applies the Adobe coordinate extension and omits encoding', async () => {
    const spz = await createSpzModule();
    assert.equal(spz.LATEST_SPZ_HEADER_VERSION, CURRENT_SPZ_VERSION);
    assert.equal(spz.SpzHasExtensionSupport(), true);
    assert.equal(spz.saveSpzToBuffer, undefined);
    // Add an RDF coordinate record between the v4 header and stream table.
    const bytes = new Uint8Array(await makeMinimalSpzBlob().arrayBuffer());
    const extended = new Uint8Array(bytes.length + 12);
    extended.set(bytes.subarray(0, 32));
    extended.set(bytes.subarray(32), 44);
    extended[14] |= 2;
    const view = new DataView(extended.buffer);
    view.setUint32(16, 44, true);
    view.setUint32(32, 0xadbe0003, true);
    view.setUint32(36, 4, true);
    view.setUint32(40, 6, true);
    const cloud = spz.loadSpzFromBuffer(extended, { to: spz.CoordinateSystem.RUB });
    assert.deepEqual([...cloud.positions], [1, -2, -3]);
});

function gaussianPlyBlob() {
    return new Blob([`ply
format ascii 1.0
element vertex 1
property float x
property float y
property float z
property float scale_0
property float scale_1
property float scale_2
property float rot_0
property float rot_1
property float rot_2
property float rot_3
property float f_dc_0
property float f_dc_1
property float f_dc_2
property float opacity
end_header
0 0 0 0 0 0 1 0 0 0 0 0 0 0
`], { type: 'model/ply' });
}

function ordinaryPlyBlob() {
    return new Blob([`ply
format ascii 1.0
element vertex 3
property float x
property float y
property float z
element face 1
property list uchar int vertex_indices
end_header
0 0 0
1 0 0
0 1 0
3 0 1 2
`], { type: 'model/ply' });
}

function firstModelMaterial(model) {
    let material = null;
    model?.traverse?.((node) => {
        if (material || !node?.isMesh) return;
        material = Array.isArray(node.material) ? node.material[0] : node.material;
    });
    return material;
}

test('compressed-glTF decoder assets are checked in under public/decoders', () => {
    for (const file of [
        'decoders/draco/draco_decoder.js',
        'decoders/draco/draco_decoder.wasm',
        'decoders/draco/draco_wasm_wrapper.js',
        'decoders/basis/basis_transcoder.js',
        'decoders/basis/basis_transcoder.wasm'
    ]) {
        assert.ok(
            fs.existsSync(path.join(repoRoot, 'public', file)),
            `${file} ships with the app`
        );
    }
});

test('every GLTF loader shares the Draco/KTX2/meshopt decoder singletons', () => {
    const first = createModelGLTFLoader();
    const second = createModelGLTFLoader();
    assert.notEqual(first, second);
    assert.ok(first.dracoLoader, 'a Draco decoder is attached');
    assert.equal(first.dracoLoader, second.dracoLoader);
    assert.equal(first.dracoLoader.decoderPath, DRACO_DECODER_PATH);
    assert.ok(first.ktx2Loader, 'a KTX2 transcoder is attached');
    assert.equal(first.ktx2Loader, second.ktx2Loader);
    assert.equal(first.ktx2Loader.transcoderPath, BASIS_TRANSCODER_PATH);
    assert.ok(first.meshoptDecoder, 'the meshopt decoder is attached');
    assert.equal(first.meshoptDecoder, second.meshoptDecoder);
    assert.equal(typeof first.meshoptDecoder.decodeGltfBuffer, 'function');

    const manager = new AssetManager({ modules: { get: () => null } });
    try {
        assert.equal(manager.gltfLoader.dracoLoader, first.dracoLoader,
            'the AssetManager URL cache uses the same decoder wiring');
        assert.equal(manager.gltfLoader.ktx2Loader, first.ktx2Loader);
        assert.equal(manager.gltfLoader.meshoptDecoder, first.meshoptDecoder);
    } finally {
        manager.destroy();
    }
});

test('KTX2 textures fail with a clear message until a renderer is configured', () => {
    const loader = createModelGLTFLoader();
    let captured = null;
    loader.ktx2Loader.load('missing.ktx2', () => {
        assert.fail('an unconfigured KTX2 loader must not resolve textures');
    }, undefined, (error) => {
        captured = error;
    });
    assert.match(captured?.message || '', /KTX2 compressed textures/);
    assert.match(captured?.message || '', /renderer/);

    assert.equal(configureModelLoaders({}), false, 'a missing renderer is reported');
    const fakeRenderer = {
        extensions: { has: () => false },
        capabilities: { isWebGL2: true }
    };
    assert.equal(configureModelLoaders({ renderer: fakeRenderer }), true);
    assert.ok(loader.ktx2Loader.workerConfig, 'detectSupport ran against the renderer');
});

test('parseModelAsset still parses a plain uncompressed GLB with decoders attached', async () => {
    const previousProgressEvent = globalThis.ProgressEvent;
    globalThis.ProgressEvent ||= class ProgressEvent {
        constructor(type, init = {}) {
            this.type = type;
            Object.assign(this, init);
        }
    };
    let parsed = null;
    try {
        parsed = await parseModelAsset(makeMinimalGLBBlob(), { name: 'minimal.glb' });
        assert.ok(parsed?.isObject3D);
        assert.equal(parsed.getObjectByName('GLBRoot')?.name, 'GLBRoot');
        assert.deepEqual(parsed.animations, []);
        assert.equal(hasModelAssetRuntime(parsed), false);
        assert.equal(updateModelAssetRuntime(parsed, 0.05), false);
    } finally {
        disposeModelAsset(parsed);
        if (previousProgressEvent === undefined) delete globalThis.ProgressEvent;
        else globalThis.ProgressEvent = previousProgressEvent;
    }
});

test('PLY sniffing selects Gaussian data without stealing ordinary mesh PLY', async () => {
    const gaussian = await inspectGaussianSplatAsset(gaussianPlyBlob(), {
        name: 'field.ply',
        mimeType: 'model/ply'
    });
    assert.deepEqual(gaussian, {
        isGaussianSplat: true,
        format: 'ply',
        splatCount: 1,
        shDegree: 0,
        compressed: false
    });

    const ordinary = await inspectGaussianSplatAsset(ordinaryPlyBlob(), {
        name: 'triangle.ply',
        mimeType: 'model/ply'
    });
    assert.equal(ordinary.isGaussianSplat, false);
    assert.equal(ordinary.splatCount, 3);

    let parsed = null;
    try {
        parsed = await parseModelAsset(ordinaryPlyBlob(), {
            name: 'triangle.ply',
            mimeType: 'model/ply'
        });
        assert.equal(isGaussianSplatModel(parsed), false);
        assert.equal(getModelAssetComplexity(parsed).vertices, 3);
    } finally {
        disposeModelAsset(parsed);
    }
});

test('Apple mobile splat policy bounds retained work and reduces decoder output deterministically', () => {
    assert.equal(isAppleMobileDevice({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X)',
        platform: 'iPhone',
        maxTouchPoints: 5
    }), true);
    assert.equal(isAppleMobileDevice({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)',
        platform: 'MacIntel',
        maxTouchPoints: 5
    }), true, 'desktop-mode iPadOS remains constrained');
    assert.equal(isAppleMobileDevice({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)',
        platform: 'MacIntel',
        maxTouchPoints: 0
    }), false);

    const policy = resolveGaussianSplatDevicePolicy({
        constrained: true,
        maxWorkingSetBytes: 1024
    });
    assert.equal(policy.accumExtSplats, false);
    assert.equal(gaussianSplatRenderLimit(4, policy), 1);

    const cloud = {
        numPoints: 4,
        shDegree: 1,
        positions: new Float32Array([
            0, 0, 0,
            1, 0, 0,
            2, 0, 0,
            3, 0, 0
        ]),
        scales: new Float32Array(12),
        rotations: new Float32Array(16),
        alphas: new Float32Array([0, 1, 2, 3]),
        colors: new Float32Array(12),
        sh: new Float32Array(4 * 9)
    };
    const reduced = reduceGaussianSplatCloud(cloud, 2);
    assert.equal(reduced.sourceNumPoints, 4);
    assert.equal(reduced.numPoints, 2);
    assert.deepEqual([...reduced.positions], [1, 0, 0, 3, 0, 0]);
    assert.deepEqual([...reduced.alphas], [1, 3]);
    assert.ok(reduced.scales[0] > 0, 'sampled kernels expand enough to close preview gaps');

    const clampedZero = reduceGaussianSplatCloud(cloud, 0);
    assert.equal(clampedZero.numPoints, 1,
        'an explicit zero limit clamps to one instead of disabling reduction');
});

test('decoded mobile policy preserves existing LOD and uses actual SH for unknown counts', () => {
    const devicePolicy = resolveGaussianSplatDevicePolicy({
        constrained: true,
        maxWorkingSetBytes: 8 * 192
    });
    const lowSh = resolveDecodedNativeSplatState({
        splats: {
            getNumSplats: () => 8,
            getNumSh: () => 0
        }
    }, {
        splatCount: null,
        shDegree: null
    }, devicePolicy);
    assert.equal(lowSh.renderLimit, 8,
        'the post-decode limit uses SH0 instead of the unknown-input SH4 fallback');
    assert.equal(lowSh.sourceCount, 8,
        'null inspection metadata does not override the decoded source count');
    assert.equal(lowSh.exceedsDeviceBudget, false);

    const intrinsicLod = resolveDecodedNativeSplatState({
        splats: {
            getNumSplats: () => 0,
            getNumSh: () => 0,
            lodSplats: {
                getNumSplats: () => 11,
                getNumSh: () => 0
            }
        }
    }, {
        splatCount: null,
        shDegree: null
    }, devicePolicy);
    assert.equal(intrinsicLod.decodedCount, 11,
        'LOD-only sources report their actual decoded source rather than a target cap');
    assert.equal(intrinsicLod.sourceCount, 11);
    assert.equal(intrinsicLod.hasDecodedLod, true);
    assert.equal(intrinsicLod.exceedsDeviceBudget, false,
        'a precomputed LOD source remains eligible even above the per-frame target');
    assert.equal(intrinsicLod.mobileOptimized, true);
});

test('the shared Gaussian pass establishes depth before authorable transparent draws', async () => {
    const renderer = await createGaussianSplatRenderer({}, {
        transparent: false,
        depthTest: false,
        depthWrite: false
    });
    try {
        assert.equal(renderer.material.transparent, true,
            'caller options cannot move the shared pass into the opaque list');
        assert.equal(renderer.material.depthTest, true,
            'caller options cannot bypass existing opaque and punch depth');
        assert.equal(renderer.material.depthWrite, true,
            'caller options cannot remove the splat depth used by later transparent draws');
        assert.equal(renderer.renderOrder, GAUSSIAN_SPLAT_RENDER_ORDER);
        assert.ok(renderer.renderOrder < -10_000,
            'the shared pass renders before the complete authorable render-order range');
    } finally {
        renderer.dispose();
    }
});

test('the shared Gaussian pass uses compact accumulation and a bounded LOD target on iOS', async () => {
    const renderer = await createGaussianSplatRenderer({}, {
        devicePolicy: {
            constrained: true,
            maxWorkingSetBytes: 1024 * 1024
        }
    });
    try {
        assert.equal(renderer.accumExtSplats, false);
        assert.equal(renderer.lodSplatCount, 2048);
        assert.deepEqual(renderer.userData.gridGaussianSplatDevicePolicy, {
            constrained: true,
            accumExtSplats: false,
            lodSplatCount: 2048
        });
    } finally {
        renderer.dispose();
    }
});

test('current SPZ v4 keeps degree-4 SH, bounds, opacity, and splat budgets', async () => {
    const blob = await makeMinimalSpzBlob();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const header = inspectSpzHeader(bytes);
    assert.equal(header.validSignature, true);
    assert.equal(header.legacy, false);
    assert.equal(header.version, CURRENT_SPZ_VERSION);
    assert.equal(header.splatCount, 1);
    assert.equal(header.shDegree, 4);

    const inspection = await inspectGaussianSplatAsset(blob, {
        name: 'radiance.spz',
        mimeType: 'model/vnd.spz'
    });
    assert.equal(inspection.isGaussianSplat, true);
    assert.equal(inspection.spzVersion, CURRENT_SPZ_VERSION);
    assert.equal(inspection.splatCount, 1);
    assert.equal(inspection.shDegree, 4);

    await assert.rejects(
        () => parseModelAsset(blob, {
            name: 'radiance.spz',
            mimeType: 'model/vnd.spz',
            maxSplats: 0
        }),
        /has 1 splats.*limit is 0/
    );

    let parsed = null;
    try {
        parsed = await parseModelAsset(blob, {
            name: 'radiance.spz',
            mimeType: 'model/vnd.spz',
            maxSplats: 1
        });
        assert.equal(isGaussianSplatModel(parsed), true);
        assert.equal(parsed.userData.gridGaussianSplat.format, 'spz');
        assert.equal(parsed.userData.gridGaussianSplat.spzVersion, CURRENT_SPZ_VERSION);
        assert.equal(parsed.userData.gridGaussianSplat.antialiased, true);
        assert.equal(parsed.userData.gridGaussianSplat.coordinateSystem, 'RUB');
        assert.equal(parsed.splats.getNumSplats(), 1);
        assert.equal(parsed.splats.getNumSh(), 4);
        assert.equal(parsed.maxSh, 4);
        assert.notEqual(parsed.splats.extra.gridSh4A[0], 0,
            'degree-4 coefficients are retained in the shader-backed source');

        const shaderCompilation = new spark.dyno.Compilation();
        const shaderProbe = spark.dyno.dynoBlock(
            { index: 'int', viewOrigin: 'vec3' },
            { gsplat: spark.dyno.Gsplat },
            ({ index, viewOrigin }) => ({
                gsplat: parsed.splats.fetchSplat({ index, viewOrigin })
            })
        );
        const shaderSteps = shaderProbe.compile({
            inputs: { index: 'probeIndex', viewOrigin: 'probeViewOrigin' },
            outputs: { gsplat: 'probeGsplat' },
            compile: shaderCompilation
        });
        const shaderSource = [...shaderCompilation.globals, ...shaderSteps].join('\n');
        assert.match(shaderSource,
            /unpackSplatExt\(packed1, packed2, center, scales, quaternion, rgba\)/,
            'Safari-safe shader decoding uses local out parameters');
        assert.doesNotMatch(shaderSource,
            /unpackSplatExt\([^;]*(?:\.center|\.scales|\.quaternion|\.rgba)/s,
            'shader decoding never passes struct members through out parameters');

        assert.deepEqual(getModelAssetComplexity(parsed), {
            vertices: 0,
            splats: 1,
            total: 1,
            unit: 'splats'
        });

        const bounds = getModelAssetBounds(parsed);
        assert.equal(bounds.isEmpty(), false);
        assert.ok(Math.abs(bounds.getCenter(new THREE.Vector3()).x - 1) < 0.01);
        assert.ok(Math.abs(bounds.getCenter(new THREE.Vector3()).y - 2) < 0.01);
        assert.ok(Math.abs(bounds.getCenter(new THREE.Vector3()).z - 3) < 0.01);

        assert.equal(applyModelAssetOpacity(parsed, 0.25), 1);
        assert.equal(parsed.opacity, 0.25);
        assert.throws(() => cloneModelAsset(parsed), /independent renderer-backed instances/);
    } finally {
        disposeModelAsset(parsed);
    }
});

test('current SPZ reduces before building its renderer-backed source on constrained devices', async () => {
    const blob = await makeMinimalSpzBlob({ numPoints: 3 });
    let parsed = null;
    try {
        parsed = await parseModelAsset(blob, {
            name: 'mobile-radiance.spz',
            mimeType: 'model/vnd.spz',
            maxSplats: 3,
            gaussianSplatDevicePolicy: {
                constrained: true,
                maxWorkingSetBytes: 704
            }
        });
        assert.equal(parsed.splats.getNumSplats(), 1);
        assert.equal(parsed.userData.gridGaussianSplat.splatCount, 3,
            'source complexity still honors the authored/user budget');
        assert.equal(parsed.userData.gridGaussianSplat.renderedSplatCount, 1);
        assert.equal(parsed.userData.gridGaussianSplat.mobileOptimized, true);
    } finally {
        disposeModelAsset(parsed);
    }
});

test('legacy gzip SPZ v1-v3 decode with their full degree-3 SH payloads', async () => {
    for (const version of [1, 2, 3]) {
        const blob = await makeMinimalSpzBlob({ version, shDegree: 3 });
        const header = inspectSpzHeader(new Uint8Array(await blob.arrayBuffer()));
        assert.equal(header.validSignature, true, `v${version} gzip signature`);
        assert.equal(header.legacy, true, `v${version} legacy container`);

        const inspection = await inspectGaussianSplatAsset(blob, {
            name: `legacy-v${version}.spz`,
            mimeType: 'model/vnd.spz'
        });
        assert.equal(inspection.legacySpz, true);
        assert.equal(inspection.splatCount, null,
            'legacy counts stay compressed until the bounded decoder runs');

        let parsed = null;
        try {
            parsed = await parseModelAsset(blob, {
                name: `legacy-v${version}.spz`,
                mimeType: 'model/vnd.spz',
                maxSplats: 1
            });
            assert.equal(isGaussianSplatModel(parsed), true);
            assert.equal(parsed.splats.getNumSplats(), 1);
            assert.equal(parsed.splats.getNumSh(), 3);
            assert.equal(parsed.maxSh, 3);
            assert.equal(parsed.userData.gridGaussianSplat.antialiased, true);
            const bounds = getModelAssetBounds(parsed);
            assert.equal(bounds.isEmpty(), false);
            if (version >= 2) {
                const center = bounds.getCenter(new THREE.Vector3());
                assert.ok(center.distanceTo(new THREE.Vector3(1, 2, 3)) < 0.02,
                    `v${version} coordinates survive decode`);
            }
        } finally {
            disposeModelAsset(parsed);
        }
    }
});

test('AssetManager gives SPZ leases independent renderer-backed sources', async () => {
    const manager = new AssetManager({ modules: { get: () => null } });
    const blob = await makeMinimalSpzBlob({ shDegree: 1 });
    let first = null;
    let second = null;
    try {
        first = await manager.acquireModelAsset('same-spz', blob, {
            name: 'field.spz',
            mimeType: 'model/vnd.spz'
        });
        second = await manager.acquireModelAsset('same-spz', blob, {
            name: 'field.spz',
            mimeType: 'model/vnd.spz'
        });
        assert.notEqual(first.model, second.model);
        assert.notEqual(first.model.splats, second.model.splats);
        assert.equal(manager.modelAssets.size, 0,
            'live splat sources never enter the clone-template cache');
        await assert.rejects(
            () => manager.acquireModelAssetNode('same-spz', blob, {}, { nodePath: '0' }),
            /continuous radiance field/
        );
        await assert.rejects(
            () => manager.describeModelAsset('same-spz', blob, {}),
            /do not contain an unpackable mesh hierarchy/
        );

        first.release();
        assert.equal(first.model, null);
        assert.equal(second.model.splats.getNumSplats(), 1,
            'releasing one standalone lease leaves the other source live');
    } finally {
        first?.release();
        second?.release();
        manager.destroy();
    }
});

test('parseModelAsset loads VRM 1.0 MToon and keeps its live runtime clone-safe', async () => {
    const previousProgressEvent = globalThis.ProgressEvent;
    globalThis.ProgressEvent ||= class ProgressEvent {
        constructor(type, init = {}) {
            this.type = type;
            Object.assign(this, init);
        }
    };
    let parsed = null;
    let clone = null;
    try {
        parsed = await parseModelAsset(makeMinimalVRMBlob(), {
            name: 'avatar.vrm',
            mimeType: 'model/gltf-binary'
        });
        const material = firstModelMaterial(parsed);

        assert.ok(parsed?.isObject3D);
        assert.equal(parsed.getObjectByName('head')?.name, 'head');
        assert.equal(material?.isMToonMaterial, true);
        assert.equal(hasModelAssetRuntime(parsed), true);
        const upperArm = parsed.getObjectByName('leftUpperArm');
        const authoredArm = upperArm.quaternion.clone();
        assert.equal(setModelAssetPose(parsed, 'relaxed'), true);
        assert.ok(upperArm.quaternion.angleTo(authoredArm) > 1,
            'the real VRM humanoid lowers its arm');
        const relaxedArm = upperArm.quaternion.clone();
        assert.equal(setModelAssetPose(parsed, 'relaxed'), true);
        assert.ok(upperArm.quaternion.angleTo(relaxedArm) < 1e-6,
            'reapplying the pose does not accumulate rotation');
        upperArm.rotation.x += 0.3;
        const animatedArm = upperArm.quaternion.clone();
        updateModelAssetRuntime(parsed, 0);
        assert.ok(upperArm.quaternion.angleTo(animatedArm) < 1e-6,
            'later raw-bone animation is not overwritten by humanoid updates');
        assert.equal(setModelAssetPose(parsed, 'authored'), true);
        assert.ok(upperArm.quaternion.angleTo(authoredArm) < 1e-6,
            'restoring the authored pose preserves the imported rig');
        assert.equal(setModelAssetPose(new THREE.Group(), 'relaxed'), false);

        for (const name of Object.values(VRM_AVATAR_CLIPS)) {
            assert.ok(parsed.animations.some(clip => clip.name === name));
        }
        const mixer = new THREE.AnimationMixer(parsed);
        const idle = mixer.clipAction(THREE.AnimationClip.findByName(parsed.animations, VRM_AVATAR_CLIPS.idle));
        idle.play();
        mixer.update(0.5);
        const head = parsed.getObjectByName('head');
        const startHead = head.quaternion.clone();
        assert.ok(parsed.getObjectByName('rightLowerLeg').quaternion.angleTo(new THREE.Quaternion()) > 0.05,
            'the standing pose keeps a knee softly bent');
        assert.ok(parsed.getObjectByName('leftLowerArm').quaternion.angleTo(new THREE.Quaternion()) > 0.15,
            'the standing pose does not lock the elbows');
        for (const track of idle.getClip().tracks.filter(track => track.name.endsWith('.quaternion'))) {
            const first = new THREE.Quaternion().fromArray(track.values, 0);
            const last = new THREE.Quaternion().fromArray(track.values, track.values.length - 4);
            assert.ok(first.angleTo(last) < 0.001, 'the idle loop closes without a pose snap');
        }
        mixer.update(0.7);
        assert.ok(head.quaternion.angleTo(startHead) > 0.005, 'idle moves the humanoid head');
        const animatedHead = head.quaternion.clone();
        updateModelAssetRuntime(parsed, 0);
        // Float32 animation keys need not have exactly unit length; angleTo
        // assumes unit inputs even when comparing a quaternion to itself.
        assert.ok(head.quaternion.equals(animatedHead), 'VRM constraints keep the mixer pose exactly');
        let face;
        parsed.traverse(node => { if (node.isMesh && node.morphTargetDictionary?.blink !== undefined) face = node; });
        assert.ok(face, 'optimized morphs remain bound to VRM expressions');
        mixer.setTime(2.32);
        updateModelAssetRuntime(parsed, 0);
        assert.ok(face.morphTargetInfluences[face.morphTargetDictionary.blink] > 0.99, 'idle closes the eyes');
        mixer.setTime(3);
        updateModelAssetRuntime(parsed, 0);
        assert.equal(face.morphTargetInfluences[face.morphTargetDictionary.blink], 0, 'eyes reopen');
        mixer.stopAllAction();
        mixer.uncacheRoot(parsed);

        const hiddenRuntimeSymbol = Object.getOwnPropertySymbols(parsed).find((symbol) => {
            const descriptor = Object.getOwnPropertyDescriptor(parsed, symbol);
            return descriptor?.enumerable === false
                && typeof descriptor.value?.update === 'function';
        });
        assert.ok(hiddenRuntimeSymbol,
            'the cyclic controller stays on a non-enumerable runtime property');
        assert.equal(hiddenRuntimeSymbol, Symbol.for('grid.modelAsset.runtime'),
            'the runtime remains discoverable across core.assets hot reloads');
        assert.doesNotThrow(() => structuredClone(parsed.userData),
            'serializable scene metadata must not capture the cyclic VRM controller');

        clone = cloneModelAsset(parsed);
        assert.equal(hasModelAssetRuntime(clone), false,
            'an ordinary scene clone must not retain a controller bound to the source bones');
        assert.doesNotThrow(() => structuredClone(clone.userData));

        assert.equal(material.uvAnimationScrollXOffset, 0);
        assert.equal(updateModelAssetRuntime(parsed, 0.05), true);
        assert.ok(Math.abs(material.uvAnimationScrollXOffset - 0.025) < 1e-9,
            'VRM.update advances MToon material animation');

        const reloadedLoader = await import(
            '../src/modules/core/assets/ModelAssetLoader.js?test=vrm-runtime-reload'
        );
        assert.equal(reloadedLoader.hasModelAssetRuntime(parsed), true,
            'a replacement core.assets module finds the existing runtime');
        assert.equal(reloadedLoader.updateModelAssetRuntime(parsed, 0.05), true);
        reloadedLoader.disposeModelAsset(parsed);
        assert.equal(hasModelAssetRuntime(parsed), false,
            'a replacement core.assets module disposes the existing runtime');
        parsed = null;
    } finally {
        disposeModelAssetInstance(clone);
        disposeModelAsset(parsed);
        if (previousProgressEvent === undefined) delete globalThis.ProgressEvent;
        else globalThis.ProgressEvent = previousProgressEvent;
    }
});

test('AssetManager gives full VRM leases independent controllers and materials', async () => {
    const previousProgressEvent = globalThis.ProgressEvent;
    globalThis.ProgressEvent ||= class ProgressEvent {
        constructor(type, init = {}) {
            this.type = type;
            Object.assign(this, init);
        }
    };
    const manager = new AssetManager({ modules: { get: () => null } });
    let first = null;
    let second = null;
    try {
        const blob = makeMinimalVRMBlob();
        first = await manager.acquireModelAsset('same-vrm', blob, {
            name: 'avatar.vrm',
            mimeType: 'model/gltf-binary'
        });
        second = await manager.acquireModelAsset('same-vrm', blob, {
            name: 'avatar.vrm',
            mimeType: 'model/gltf-binary'
        });

        const firstMaterial = firstModelMaterial(first.model);
        const secondMaterial = firstModelMaterial(second.model);
        assert.notEqual(first.model, second.model);
        assert.notEqual(first.model.getObjectByName('hips'), second.model.getObjectByName('hips'));
        assert.notEqual(firstMaterial, secondMaterial);
        assert.equal(hasModelAssetRuntime(first.model), true);
        assert.equal(hasModelAssetRuntime(second.model), true);
        assert.equal(manager.modelAssets.size, 0,
            'full VRMs do not use the static shared-template cache');

        assert.equal(updateModelAssetRuntime(first.model, 0.05), true);
        assert.ok(Math.abs(firstMaterial.uvAnimationScrollXOffset - 0.025) < 1e-9);
        assert.equal(secondMaterial.uvAnimationScrollXOffset, 0,
            'advancing one lease must not mutate another avatar');

        first.release();
        assert.equal(first.model, null);
        assert.equal(hasModelAssetRuntime(second.model), true,
            'releasing one independently parsed avatar leaves the other live');
    } finally {
        first?.release();
        second?.release();
        manager.destroy();
        if (previousProgressEvent === undefined) delete globalThis.ProgressEvent;
        else globalThis.ProgressEvent = previousProgressEvent;
    }
});

test('AssetManager detects VRM metadata inside generically named GLB assets', async () => {
    const previousProgressEvent = globalThis.ProgressEvent;
    globalThis.ProgressEvent ||= class ProgressEvent {
        constructor(type, init = {}) {
            this.type = type;
            Object.assign(this, init);
        }
    };
    const manager = new AssetManager({ modules: { get: () => null } });
    let lease = null;
    try {
        lease = await manager.acquireModelAsset('misnamed-vrm', makeMinimalVRMBlob(), {
            name: 'avatar.glb',
            mimeType: 'model/gltf-binary'
        });
        assert.equal(hasModelAssetRuntime(lease.model), true,
            'embedded VRM metadata selects a standalone live lease');
        assert.equal(manager.modelAssets.size, 0,
            'a content-defined VRM never enters the shared clone cache');
    } finally {
        lease?.release();
        manager.destroy();
        if (previousProgressEvent === undefined) delete globalThis.ProgressEvent;
        else globalThis.ProgressEvent = previousProgressEvent;
    }
});

test('animation speed clamps accept reverse playback', () => {
    const definition = createModelAnimationComponentDefinition();
    assert.equal(definition.propertySchema.speed.min, -8);
    assert.equal(definition.propertySchema.speed.max, 8);

    const root = new THREE.Group();
    const model = animatedModel();
    root.add(model);
    const object = { id: 'reverse-host', mesh: root };
    const component = makeComponent('model-animation', {
        clip: 'MoveX', speed: -1, loop: 'repeat', autoplay: true, crossFade: 0, onFinished: []
    });
    const harness = makeAnimationHarness(component, object);
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();
    runtime.updateFrame(0.25);
    assert.equal(runtime.mixer.timeScale, -1);
    assert.ok(Math.abs(model.position.x - 1.5) < 1e-6,
        'a negative speed plays the repeat loop backwards from its end');

    harness.setComponent(makeComponent('model-animation', {
        ...component.properties, speed: -9001
    }));
    runtime.updateFrame(0.25);
    assert.equal(runtime.mixer.timeScale, -8, 'authored speeds clamp at -8');
    runtime.destroy();
});

test('getEditorState exposes the clips/activeClip/playing inspector contract', () => {
    const root = new THREE.Group();
    root.add(animatedModel());
    const object = { id: 'editor-state-host', mesh: root };
    const component = makeComponent('model-animation', {
        clip: '', speed: 1, loop: 'repeat', autoplay: true, crossFade: 0, onFinished: []
    });
    const harness = makeAnimationHarness(component, object);
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();
    assert.deepEqual(runtime.getEditorState(), {
        clips: ['MoveX', 'MoveFarther'],
        activeClip: 'MoveX',
        playbackState: 'playing',
        playing: true
    });
    runtime.pause();
    assert.equal(runtime.getEditorState().playing, false);
    assert.ok(Array.isArray(runtime.getEditorState().clips));
    assert.ok(runtime.getEditorState().clips.every((name) => typeof name === 'string'));
    runtime.destroy();
});

test('clip stays a free-text string behind the runtime-enum editor', () => {
    const definition = createModelAnimationComponentDefinition();
    assert.equal(definition.propertySchema.clip.type, 'string');
    assert.equal(definition.propertySchema.clip.editor, 'runtime-enum');
    assert.equal(definition.propertySchema.clip.runtimeOptions, 'clips');
    assert.equal(definition.version, 1, 'new optional properties do not bump the version');

    const registry = new ComponentRegistry();
    registry.register(definition);
    const prepared = registry.prepare({
        id: 'anim-free-text',
        type: 'model-animation',
        version: 1,
        properties: { clip: 'NotInAnyLoadedModel' }
    }, 'object');
    assert.equal(prepared.errors.length, 0);
    assert.equal(prepared.component.properties.clip, 'NotInAnyLoadedModel',
        'a saved clip name outside the discovered list is preserved');
    assert.deepEqual(prepared.component.properties.onFinished, []);

    const root = new THREE.Group();
    root.add(animatedModel());
    const object = { id: 'free-text-host', mesh: root };
    const harness = makeAnimationHarness(makeComponent('model-animation', {
        clip: 'NotInAnyLoadedModel', speed: 1, loop: 'repeat', autoplay: true,
        crossFade: 0, onFinished: []
    }), object);
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();
    assert.equal(runtime.action.getClip().name, 'MoveX',
        'an unknown clip name falls back to the first clip instead of failing');
    runtime.destroy();
});

test('onFinished actions validate through the shared trigger-action contract', () => {
    const registry = new ComponentRegistry();
    registry.register(createModelAnimationComponentDefinition());
    const invalid = registry.prepare({
        id: 'anim-invalid-actions',
        type: 'model-animation',
        version: 1,
        properties: { onFinished: [{ type: 'reformat-disk' }] }
    }, 'object');
    assert.ok(invalid.errors.length > 0);
    assert.ok(invalid.errors.every((error) => error.path.startsWith('properties.onFinished')));

    const valid = registry.prepare({
        id: 'anim-valid-actions',
        type: 'model-animation',
        version: 1,
        properties: {
            onFinished: [{
                type: 'emit-message',
                target: { kind: 'object', objectId: 'self' },
                message: 'door-opened'
            }]
        }
    }, 'object');
    assert.equal(valid.errors.length, 0);
});

test('a finished one-shot clip runs onFinished actions and emits a chainable message', async () => {
    const executed = [];
    const messages = [];
    const manager = {
        executeTriggerAction(host, action, event) {
            executed.push({ host, action, event });
            return true;
        },
        emitMessage(target, name, payload, source) {
            messages.push({ target: { ...target }, name, payload, source });
            return true;
        }
    };
    const root = new THREE.Group();
    root.add(animatedModel());
    const object = { id: 'finished-host', mesh: root };
    const onFinished = [{
        type: 'emit-message',
        target: { kind: 'object', objectId: 'self' },
        message: 'animation-done'
    }];
    const component = makeComponent('model-animation', {
        clip: 'MoveX', speed: 1, loop: 'once', autoplay: true, crossFade: 0, onFinished
    });
    const harness = makeAnimationHarness(component, object, { manager });
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();
    for (let frame = 0; frame < 5; frame++) runtime.updateFrame(0.25);
    assert.equal(runtime.playbackState, 'finished');
    await waitForAsyncWork();

    assert.equal(executed.length, 1);
    assert.equal(executed[0].host, harness.context.host);
    assert.deepEqual(executed[0].action, onFinished[0]);
    assert.equal(executed[0].event.type, 'animation-finished');
    assert.equal(executed[0].event.clip, 'MoveX');
    assert.equal(executed[0].event.animationComponentId, component.id);

    assert.equal(messages.length, 1);
    assert.equal(messages[0].name, 'animation-finished');
    assert.deepEqual(messages[0].target, { kind: 'object', id: object.id });
    assert.equal(messages[0].payload.clip, 'MoveX');
    assert.equal(messages[0].payload.componentId, component.id);
    runtime.destroy();
});

test('play accepts transient clip/fade/speed args and restart accepts a clip', () => {
    const root = new THREE.Group();
    root.add(animatedModel());
    const object = { id: 'transient-host', mesh: root };
    const component = makeComponent('model-animation', {
        clip: 'MoveX', speed: 1, loop: 'repeat', autoplay: true, crossFade: 0.2, onFinished: []
    });
    const harness = makeAnimationHarness(component, object);
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();
    assert.equal(runtime.action.getClip().name, 'MoveX');

    assert.equal(runtime.play({ clip: 'MoveFarther', fadeSeconds: 0, speed: 2 }), true);
    assert.equal(runtime.action.getClip().name, 'MoveFarther',
        'play {clip} switches the running clip');
    assert.equal(runtime.mixer.timeScale, 2, 'play {speed} overrides the authored speed');
    assert.equal(harness.context.getComponent().properties.clip, 'MoveX',
        'transient playback never mutates authored properties');
    runtime.updateFrame(0.1);
    assert.equal(runtime.mixer.timeScale, 2, 'the transient speed survives frame updates');

    // No-arg invocations keep working and keep the transient selection.
    assert.equal(runtime.play(), true);
    assert.equal(runtime.action.getClip().name, 'MoveFarther');

    assert.equal(runtime.restart({ clip: 'MoveX' }), true);
    assert.equal(runtime.action.getClip().name, 'MoveX');
    assert.equal(runtime.action.time, 0);
    assert.equal(runtime.playbackState, 'playing');

    // Editing the authored properties clears the matching transient override.
    const next = makeComponent('model-animation', {
        ...component.properties, clip: 'MoveFarther', speed: 3
    });
    harness.setComponent(next);
    runtime.update(next, JSON.stringify(component));
    assert.equal(runtime.action.getClip().name, 'MoveFarther');
    runtime.updateFrame(0.1);
    assert.equal(runtime.mixer.timeScale, 3,
        'an authored speed edit supersedes the transient speed');
    runtime.destroy();
});

test('unsynchronized model animation preserves authored cross-fades', () => {
    const root = new THREE.Group();
    root.add(animatedModel());
    const component = makeComponent('model-animation', {
        clip: 'MoveX', speed: 1, loop: 'repeat', autoplay: true,
        syncPlayback: false, crossFade: 1, onFinished: []
    });
    const harness = makeAnimationHarness(component, { id: 'local-cross-fade', mesh: root });
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();

    const previous = runtime.action;
    assert.equal(runtime.play({ clip: 'MoveFarther', fadeSeconds: 1 }), true);
    const selected = runtime.action;
    runtime.updateFrame(0.25);

    assert.equal(previous.isRunning(), true,
        'the outgoing local action remains active for its authored fade');
    assert.ok(previous.getEffectiveWeight() > 0 && previous.getEffectiveWeight() < 1);
    assert.ok(selected.getEffectiveWeight() > 0 && selected.getEffectiveWeight() < 1);
    runtime.destroy();
});

test('shared model clip switches hard-cut authority and clear stale follower blends', async (t) => {
    t.mock.method(globalThis.performance, 'now', () => 1_000);
    const properties = {
        clip: 'MoveX', speed: 1, loop: 'repeat', autoplay: true,
        syncPlayback: true, crossFade: 1, onFinished: []
    };
    const authorityRoot = new THREE.Group();
    authorityRoot.add(animatedModel());
    const authorityHarness = makeSharedAnimationHarness(
        makeComponent('model-animation', properties),
        { id: 'shared-fade-authority', mesh: authorityRoot }
    );
    const authority = new ModelAnimationComponentRuntime(authorityHarness.context);
    authority.start();
    await authority.onReplicationRegistered();
    const initialState = authority.captureReplicatedState();
    const authorityPrevious = authority.action;

    assert.equal(authority.play({ clip: 'MoveFarther', fadeSeconds: 1 }), true);
    authority.mixer.update(0);
    assert.equal(authorityPrevious.isRunning(), false,
        'shared authority does not start a local-only cross-fade');
    assert.equal(authority.action.getEffectiveWeight(), 1);
    const switchedState = authority.captureReplicatedState();
    assert.equal('fadeRemaining' in switchedState, false,
        'shared baselines do not advertise an under-specified blend phase');

    const followerRoot = new THREE.Group();
    followerRoot.add(animatedModel());
    const followerHarness = makeSharedAnimationHarness(
        makeComponent('model-animation', properties),
        { id: 'shared-fade-follower', mesh: followerRoot },
        { authority: false }
    );
    const follower = new ModelAnimationComponentRuntime(followerHarness.context);
    follower.start();
    assert.equal(follower.applyReplicatedState(initialState), true);
    const followerPrevious = follower.action;

    // Simulate blend state scheduled by an older sample/implementation. The
    // next authoritative clip sample must normalize both actions instead of
    // leaving a partial weight or time warp behind.
    const followerSelected = follower.mixer.clipAction(
        follower.clips.find((clip) => clip.name === 'MoveFarther'),
        follower.source
    );
    followerSelected.reset().play();
    followerPrevious.crossFadeTo(followerSelected, 1, true);
    follower.mixer.update(0.25);
    assert.ok(followerSelected.getEffectiveWeight() > 0
        && followerSelected.getEffectiveWeight() < 1);

    assert.equal(follower.applyReplicatedState(switchedState), true);
    follower.mixer.update(0);
    assert.equal(follower.action, followerSelected);
    assert.equal(followerPrevious.isRunning(), false);
    assert.equal(followerSelected.isRunning(), true);
    assert.equal(followerSelected.getEffectiveWeight(), 1);
    assert.equal(followerSelected.getEffectiveTimeScale(), 1,
        'the selected action cannot retain cross-fade warping');
    assert.ok(Math.abs(followerSelected.time - authority.action.time) < 1e-9);

    follower.destroy();
    authority.destroy();
});

test('reverse ping-pong autoplay publishes an immediate end-aligned baseline', async (t) => {
    t.mock.method(globalThis.performance, 'now', () => 1_000);
    const root = new THREE.Group();
    root.add(animatedModel());
    const component = makeComponent('model-animation', {
        clip: 'MoveX', speed: -1, loop: 'ping-pong', autoplay: true,
        syncPlayback: true, crossFade: 0, onFinished: []
    });
    const baselines = [];
    const harness = makeSharedAnimationHarness(component, {
        id: 'reverse-ping-pong-shared', mesh: root
    }, {
        publishBaseline: async (state) => { baselines.push(structuredClone(state)); return true; }
    });
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();
    await runtime.onReplicationRegistered();

    assert.equal(baselines.length, 1);
    assert.equal(baselines[0].playing, true);
    assert.equal(baselines[0].direction, -1);
    assert.equal(baselines[0].time, 1,
        'reverse ping-pong starts at the clip end before the first mixer frame');
    assert.equal(baselines[0].cycle, 0,
        'the private Three.js -1 loop sentinel never enters the wire baseline');
    assert.equal(baselines[0].clockId, 'clock-model');
    assert.equal(baselines[0].phaseAge, 0);
    runtime.destroy();
});

test('model animation preserves delayed-source distance and ping-pong parity across rebuilds', () => {
    const delayedRoot = new THREE.Group();
    const delayedComponent = makeComponent('model-animation', {
        clip: 'MoveX', speed: 2, loop: 'repeat', autoplay: true,
        syncPlayback: false, crossFade: 0, onFinished: []
    });
    const delayedHarness = makeAnimationHarness(delayedComponent, {
        id: 'delayed-animation-source', mesh: delayedRoot
    });
    const delayed = new ModelAnimationComponentRuntime(delayedHarness.context);
    delayed.start();
    for (let frame = 0; frame < 4; frame++) delayed.updateFrame(0.25);
    assert.equal(delayed.pendingSourceDistance, 2);
    assert.equal(delayed.captureReplicatedState().pendingDistance, 2);

    delayedRoot.add(animatedModel());
    delayed.updateFrame(0);
    assert.equal(delayed.playbackCycle, 2);
    assert.equal(delayed.action._loopCount, 2);
    assert.ok(Math.abs(delayed.action.time) < 1e-9,
        'late source discovery consumes accumulated distance instead of restarting');
    delayed.destroy();

    const rebuildRoot = new THREE.Group();
    const firstModel = animatedModel();
    rebuildRoot.add(firstModel);
    const rebuildComponent = makeComponent('model-animation', {
        clip: 'MoveX', speed: 1, loop: 'ping-pong', autoplay: true,
        syncPlayback: false, crossFade: 0, onFinished: []
    });
    const rebuildHarness = makeAnimationHarness(rebuildComponent, {
        id: 'rebuilt-animation-source', mesh: rebuildRoot
    });
    const rebuilt = new ModelAnimationComponentRuntime(rebuildHarness.context);
    rebuilt.start();
    for (let frame = 0; frame < 5; frame++) rebuilt.updateFrame(0.25);
    assert.equal(rebuilt.action._loopCount, 1);
    const beforePose = firstModel.position.x;
    const beforeTime = rebuilt.action.time;

    const replacement = animatedModel();
    rebuildRoot.remove(firstModel);
    rebuildRoot.add(replacement);
    rebuilt.updateFrame(0);
    assert.equal(rebuilt.action._loopCount, 1,
        'source rebuild retains the odd ping-pong leg');
    assert.ok(Math.abs(rebuilt.action.time - beforeTime) < 1e-9);
    assert.ok(Math.abs(replacement.position.x - beforePose) < 1e-9,
        'the replacement model samples the same mirrored pose');
    rebuilt.destroy();
});

test('shared model animation preserves post-receipt delay while a foreign-clock source loads', (t) => {
    let monotonic = 1_000;
    t.mock.method(globalThis.performance, 'now', () => monotonic);
    const root = new THREE.Group();
    const component = makeComponent('model-animation', {
        clip: 'MoveX', speed: 1, loop: 'repeat', autoplay: false,
        syncPlayback: true, crossFade: 0, onFinished: []
    });
    const harness = makeSharedAnimationHarness(component, {
        id: 'foreign-clock-delayed-model', mesh: root
    }, {
        authority: false,
        networkTime: () => 50_000,
        clockId: 'clock-follower'
    });
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();
    const state = createSharedPlaybackState({
        time: 0.2,
        playing: true,
        direction: 1,
        rate: 1,
        cycle: 0,
        transportRevision: 4,
        sampledAt: 10_000,
        clockSynchronized: true,
        clockId: 'clock-authority',
        phaseAge: 0,
        sourcePending: false,
        pendingDistance: 0,
        status: 'playing',
        clip: 'MoveX'
    });

    assert.equal(runtime.applyReplicatedState(state), true);
    assert.equal(runtime.mixer, null);
    monotonic += 500;
    runtime.updateFrame(0);
    assert.ok(Math.abs(runtime.pendingSourceDistance - 0.5) < 1e-9);

    root.add(animatedModel());
    runtime.updateFrame(0);
    assert.ok(Math.abs(runtime.action.time - 0.7) < 1e-9,
        'source readiness includes receiver-side wait without comparing foreign clocks');
    assert.equal(runtime.playbackState, 'playing');
    runtime.destroy();
});

test('replicated model commands reject null and array argument payloads without mutation', () => {
    const root = new THREE.Group();
    root.add(animatedModel());
    const component = makeComponent('model-animation', {
        clip: 'MoveX', speed: 1, loop: 'repeat', autoplay: false,
        syncPlayback: false, crossFade: 0, onFinished: []
    });
    const harness = makeAnimationHarness(component, { id: 'command-shape-model', mesh: root });
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();
    const before = runtime.captureReplicatedState();

    for (const args of [null, [], 'play']) {
        assert.equal(runtime.validateReplicatedCommand('play', args), false);
        assert.equal(runtime.executeReplicatedCommand('play', args), false);
        assert.equal(runtime.executeReplicatedCommand('pause', args), false);
    }
    assert.equal(runtime.playbackState, before.status);
    assert.equal(runtime.transportRevision, before.transportRevision);
    runtime.destroy();
});

test('shared model animation advances by monotonic wall time rather than a stalled frame delta', async (t) => {
    let monotonic = 1_000;
    t.mock.method(globalThis.performance, 'now', () => monotonic);
    const root = new THREE.Group();
    root.add(animatedModel());
    const component = makeComponent('model-animation', {
        clip: 'MoveX', speed: 1, loop: 'repeat', autoplay: true,
        syncPlayback: true, crossFade: 0, onFinished: []
    });
    const harness = makeSharedAnimationHarness(component, {
        id: 'wall-clock-model', mesh: root
    });
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();
    await runtime.onReplicationRegistered();

    runtime.updateFrame(999);
    assert.equal(runtime.action.time, 0,
        'a synthetic frame delta cannot jump synchronized playback');
    monotonic += 250;
    runtime.updateFrame(0);
    assert.ok(Math.abs(runtime.action.time - 0.25) < 1e-9);
    runtime.destroy();
});

function makeModelRuntimeHarness({
    properties = {},
    importedGeometry = null,
    importedModel = null
} = {}) {
    const defaults = createModelComponentDefinition().defaultProperties;
    const asset = {
        hash: 'a'.repeat(64), name: 'scaled.glb', mimeType: 'model/gltf-binary', size: 128
    };
    let component = {
        id: 'model-1',
        type: 'model',
        version: 3,
        enabled: true,
        properties: { ...defaults, asset, ...properties }
    };
    const leases = [];
    let ensureSplatRendererCalls = 0;
    const modules = new Map([
        ['core.files', {
            api: {
                getModelPreviewLimitBytes: () => 1024,
                getAuthoritativeFileSize: async () => asset.size
            }
        }],
        ['core.assets', {
            api: {
                acquireModelAsset: async () => {
                    const model = importedModel || new THREE.Mesh(
                        (importedGeometry || new THREE.BoxGeometry(2, 2, 2)).clone(),
                        new THREE.MeshStandardMaterial());
                    const lease = { model, released: 0, release() { this.released++; } };
                    leases.push(lease);
                    return lease;
                }
            }
        }],
        ['core.scene', {
            api: {
                async ensureGaussianSplatRenderer() { ensureSplatRendererCalls++; }
            }
        }]
    ]);
    const object = {
        id: 'model-host',
        mesh: new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()),
        nameTag: { refreshBounds() {} }
    };
    const context = {
        object,
        getComponent: () => component,
        setStatus() {},
        resolveAsset: async () => ({ blob: new Blob(['model']), referenceId: 'model-ref' }),
        releaseAsset() {},
        grid: { modules: { get: (id) => modules.get(id) || null } }
    };
    return {
        context,
        object,
        leases,
        get ensureSplatRendererCalls() { return ensureSplatRendererCalls; },
        get component() { return component; },
        setProperties(nextProperties) {
            const previous = component;
            component = { ...component, properties: { ...component.properties, ...nextProperties } };
            return previous;
        }
    };
}

test('the Model component requests the shared renderer only for splat attachments', async () => {
    const meshHarness = makeModelRuntimeHarness();
    const meshRuntime = new ModelComponentRuntime(meshHarness.context);
    await meshRuntime.start();
    assert.equal(meshHarness.ensureSplatRendererCalls, 0);
    await meshRuntime.destroy();

    const splat = new THREE.Object3D();
    splat.userData.gridGaussianSplat = { format: 'spz', splatCount: 1 };
    splat.getBoundingBox = () => new THREE.Box3(
        new THREE.Vector3(-1, -1, -1),
        new THREE.Vector3(1, 1, 1)
    );
    const splatHarness = makeModelRuntimeHarness({ importedModel: splat });
    const splatRuntime = new ModelComponentRuntime(splatHarness.context);
    await splatRuntime.start();
    assert.equal(splatHarness.ensureSplatRendererCalls, 1);
    assert.equal(splat.parent?.name, 'grid-model-source:model-1');
    await splatRuntime.destroy();
});

test('model scaleMode native honors the multiplier while fit stays the default', async () => {
    const definition = createModelComponentDefinition();
    assert.equal(definition.version, 3, 'scale and shadow options do not bump the version');
    assert.equal(definition.defaultProperties.scaleMode, 'fit');
    assert.equal(definition.defaultProperties.scaleMultiplier, 1);
    assert.equal(definition.propertySchema.scaleMultiplier.min, 0.001);
    assert.equal(definition.propertySchema.scaleMultiplier.max, 1000);

    const fitHarness = makeModelRuntimeHarness();
    const fitRuntime = new ModelComponentRuntime(fitHarness.context);
    await fitRuntime.start();
    assert.ok(Math.abs(fitHarness.leases[0].model.scale.x - 0.5) < 1e-9,
        'fit mode normalizes a 2-unit model to fitSize 1');
    await fitRuntime.destroy();

    const nativeHarness = makeModelRuntimeHarness({
        properties: { scaleMode: 'native', scaleMultiplier: 2 }
    });
    const nativeRuntime = new ModelComponentRuntime(nativeHarness.context);
    await nativeRuntime.start();
    assert.ok(Math.abs(nativeHarness.leases[0].model.scale.x - 2) < 1e-9,
        'native mode skips fit normalization and applies the multiplier');
    await nativeRuntime.destroy();
});

test('model runtime updates after attachment transforms and before pre-render tasks', () => {
    const harness = makeModelRuntimeHarness();
    const runtime = new ModelComponentRuntime(harness.context);
    assert.equal(runtime.updatePriority, 90);
    assert.ok(runtime.updatePriority > 50, 'VRM runs after parent attachment priority');
    assert.ok(runtime.updatePriority < 100, 'VRM remains before pre-render tasks');
});

test('bounding-box selection skips model triangles and restores exact picking without reloading', async () => {
    const harness = makeModelRuntimeHarness({ properties: { picking: 'bounds' } });
    const runtime = new ModelComponentRuntime(harness.context);
    await runtime.start();
    const imported = harness.leases[0].model;
    let expensiveCalls = 0;
    const saved = runtime.meshRaycasts.get(imported);
    runtime.meshRaycasts.set(imported, (...args) => { expensiveCalls++; return saved.apply(imported, args); });
    runtime.root.updateMatrixWorld(true);
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, -1));
    const hits = ray.intersectObjects([imported, runtime.hitProxy], false);
    assert.equal(expensiveCalls, 0);
    assert.ok(hits.length > 0, 'the existing hit box remains selectable');
    assert.equal(hits[0].object.userData.entityId, runtime.object.id);
    const previous = harness.setProperties({ picking: 'geometry' });
    await runtime.update(harness.component, JSON.stringify(previous));
    ray.intersectObject(imported, false);
    assert.equal(expensiveCalls, 1);
    assert.equal(harness.leases.length, 1);
    await runtime.destroy();
});

test('switching scale settings rebuilds the model while shadows use the fast path', async () => {
    const harness = makeModelRuntimeHarness();
    const runtime = new ModelComponentRuntime(harness.context);
    await runtime.start();
    assert.equal(harness.leases.length, 1);
    const imported = harness.leases[0].model;
    assert.equal(imported.castShadow, true, 'imported meshes cast shadows by default');
    assert.equal(imported.receiveShadow, true);
    assert.equal(runtime.hitProxy.castShadow, false,
        'the invisible hit proxy never casts shadows');

    // Shadow toggles ride the material-settings fast path: same lease.
    let previous = harness.setProperties({ castShadow: false, receiveShadow: false });
    await runtime.update(harness.component, JSON.stringify(previous));
    assert.equal(harness.leases.length, 1, 'no reload for a shadow toggle');
    assert.equal(imported.castShadow, false);
    assert.equal(imported.receiveShadow, false);

    // Scale mode changes invalidate the fitted geometry and rebuild.
    previous = harness.setProperties({ scaleMode: 'native', scaleMultiplier: 3 });
    await runtime.update(harness.component, JSON.stringify(previous));
    assert.equal(harness.leases.length, 2, 'a scale mode change reloads the model');
    assert.equal(harness.leases[0].released, 1);
    assert.ok(Math.abs(harness.leases[1].model.scale.x - 3) < 1e-9);
    assert.equal(harness.leases[1].model.castShadow, false,
        'shadow settings re-apply after a rebuild');
    await runtime.destroy();
    assert.equal(harness.leases[1].released, 1);
});

test('markGltfMaterialConvention stamps every material so textureless imports keep glTF UVs', () => {
    const group = new THREE.Group();
    const single = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    const multiA = new THREE.MeshStandardMaterial();
    const multiB = new THREE.MeshStandardMaterial();
    const multi = new THREE.Mesh(new THREE.BoxGeometry(), [multiA, multiB]);
    group.add(single, multi);

    markGltfMaterialConvention(group);
    assert.equal(single.material.userData.gridTextureFlipY, false);
    assert.equal(multiA.userData.gridTextureFlipY, false);
    assert.equal(multiB.userData.gridTextureFlipY, false);

    // Material.copy JSON-clones userData, so per-lease clones and
    // appearance-component overrides inherit the convention marker.
    const clone = single.material.clone();
    assert.equal(clone.userData.gridTextureFlipY, false);

    clone.dispose();
    single.material.dispose();
    single.geometry.dispose();
    multiA.dispose();
    multiB.dispose();
    multi.geometry.dispose();
});


test('Model component registers loaded bones and clears only its own source on teardown', async () => {
    const model = new THREE.Group(), bone = new THREE.Bone(); bone.name = 'Hand'; model.add(bone);
    const harness = makeModelRuntimeHarness({ importedModel: model });
    const runtime = new ModelComponentRuntime(harness.context);
    await runtime.start();
    assert.equal(listModelAttachmentTargets(harness.object).length, 1);
    await runtime.destroy();
    assert.deepEqual(listModelAttachmentTargets(harness.object), []);
    const next = new THREE.Group(); next.add(new THREE.Bone());
    registerModelAttachmentSource(harness.object, next, next);
    await runtime.destroy();
    assert.equal(listModelAttachmentTargets(harness.object).length, 1, 'late old cleanup leaves replacement bones live');
});


test('Model Bones display follows the live skeleton without reacquiring assets or authoring the pose', async () => {
    const model = new THREE.Group(), shoulder = new THREE.Bone(), hand = new THREE.Bone();
    shoulder.name = 'Shoulder'; hand.name = 'Hand'; hand.position.x = 1;
    shoulder.add(hand); model.add(shoulder);
    const h = makeModelRuntimeHarness({ importedModel: model });
    const sceneModule = h.context.grid.modules.get('core.scene'); sceneModule.scene = new THREE.Scene();
    sceneModule.scene.add(h.object.mesh);
    const runtime = new ModelComponentRuntime(h.context);
    await runtime.start(); assert.equal(runtime.boneHelper, null);
    const initial = JSON.stringify([shoulder.position, shoulder.quaternion, hand.position, hand.quaternion]);
    let before = h.setProperties({ boneDisplay: 'show' });
    await runtime.update(h.component, JSON.stringify(before));
    const helper = runtime.boneHelper;
    assert.ok(helper?.isSkeletonHelper);
    assert.equal(helper.parent, sceneModule.scene);
    assert.equal(helper.material.depthTest, false);
    assert.equal(helper.raycast(), undefined, 'skeleton lines never steal entity picks');
    sceneModule.scene.updateMatrixWorld(true);
    const attr = helper.geometry.getAttribute('position');
    const endpoint = new THREE.Vector3().fromBufferAttribute(attr, 0).applyMatrix4(helper.matrixWorld);
    assert.ok(endpoint.distanceTo(hand.getWorldPosition(new THREE.Vector3())) < 1e-7);
    shoulder.rotation.z = 0.4; sceneModule.scene.updateMatrixWorld(true);
    const moved = new THREE.Vector3().fromBufferAttribute(attr, 0).applyMatrix4(helper.matrixWorld);
    assert.ok(moved.distanceTo(hand.getWorldPosition(new THREE.Vector3())) < 1e-7);
    shoulder.rotation.z = 0;
    sceneModule.scene = new THREE.Scene(); runtime.updateFrame(0);
    assert.equal(helper.parent, sceneModule.scene, 'helper reattaches to the replacement scene');
    h.object.mesh.visible = false; runtime.updateFrame(0); assert.equal(helper.visible, false);
    h.object.mesh.visible = true; runtime.updateFrame(0); assert.equal(helper.visible, true);
    let disposed = 0; helper.geometry.addEventListener('dispose', () => disposed++);
    before = h.setProperties({ boneDisplay: 'hide' }); await runtime.update(h.component, JSON.stringify(before));
    assert.equal(runtime.boneHelper, null); assert.equal(helper.parent, null); assert.equal(disposed, 1);
    assert.equal(h.leases.length, 1);
    assert.equal(h.leases[0].released, 0);
    assert.equal(JSON.stringify([shoulder.position, shoulder.quaternion, hand.position, hand.quaternion]), initial);
    assert.equal(listModelAttachmentTargets(h.object).length, 2, 'hidden bones stay in the attachment API');
    before = h.setProperties({ boneDisplay: 'show' }); await runtime.update(h.component, JSON.stringify(before));
    const shown = runtime.boneHelper;
    await runtime.destroy(); assert.equal(shown.parent, null); assert.equal(h.leases[0].released, 1);
});
