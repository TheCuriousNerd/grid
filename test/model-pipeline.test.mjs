import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import {
    BASIS_TRANSCODER_PATH,
    DRACO_DECODER_PATH,
    configureModelLoaders,
    createModelGLTFLoader,
    disposeModelAsset,
    markGltfMaterialConvention,
    parseModelAsset
} from '../src/modules/core/assets/ModelAssetLoader.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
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
    } finally {
        disposeModelAsset(parsed);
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

function makeModelRuntimeHarness({ properties = {}, importedGeometry = null } = {}) {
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
                    const model = new THREE.Mesh(
                        (importedGeometry || new THREE.BoxGeometry(2, 2, 2)).clone(),
                        new THREE.MeshStandardMaterial()
                    );
                    const lease = { model, released: 0, release() { this.released++; } };
                    leases.push(lease);
                    return lease;
                }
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
        get component() { return component; },
        setProperties(nextProperties) {
            const previous = component;
            component = { ...component, properties: { ...component.properties, ...nextProperties } };
            return previous;
        }
    };
}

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
