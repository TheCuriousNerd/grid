// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { canvasTextData } from '../src/modules/core/ui/CanvasText.js';
import {
    TextSignComponentRuntime,
    createTextSignComponentDefinition,
    resolveTextSignCanvasSize,
    wrapTextLines
} from '../src/modules/core/components/builtins/TextSignComponent.js';
import {
    MATERIAL_SURFACE_ORIGINAL,
    MaterialSurfaceComponentRuntime,
    hueKeepingGlow,
    createMaterialSurfaceComponentDefinition
} from '../src/modules/core/components/builtins/MaterialSurfaceComponent.js';
import {
    MAX_PARTICLE_COUNT,
    ParticleEffectsComponentRuntime,
    createParticleEffectsComponentDefinition
} from '../src/modules/core/components/builtins/ParticleEffectsComponent.js';
import {
    ModelAnimationComponentRuntime,
    createModelAnimationComponentDefinition
} from '../src/modules/core/components/builtins/ModelAnimationComponent.js';
import {
    ModelComponentRuntime,
    createModelComponentDefinition
} from '../src/modules/core/components/builtins/ModelComponent.js';
import {
    cloneModelAsset,
    disposeModelAsset,
    disposeModelAssetInstance,
    parseModelAsset,
    unwrapMaterialSurfaceOverrides
} from '../src/modules/core/assets/ModelAssetLoader.js';

function makeComponent(type, properties, id = `${type}-1`) {
    return { id, type, version: 1, enabled: true, properties: { ...properties } };
}

function makeContext(component, object, { camera = null, host = null } = {}) {
    let current = component;
    const statuses = [];
    const resolvedHost = host || { target: { kind: 'object', id: object.id }, records: new Map() };
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.scene') return { camera };
                return null;
            }
        }
    };
    const context = {
        grid,
        object,
        host: resolvedHost,
        target: resolvedHost.target,
        component: current,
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
            context.component = next;
        }
    };
}

function fakeCanvasDocument(draws, measureText = value => ({ width: String(value).length * 45 })) {
    return {
        createElement(tag) {
            assert.equal(tag, 'canvas');
            const context = {
                font: '',
                textAlign: '',
                textBaseline: '',
                fillStyle: '',
                globalAlpha: 1,
                clearRect() {},
                fillRect() {},
                save() {},
                restore() {},
                measureText,
                fillText(value, x, y) {
                    draws.push({ value, x, y, alpha: this.globalAlpha, fillStyle: this.fillStyle });
                }
            };
            return {
                width: 0,
                height: 0,
                getContext(type) {
                    assert.equal(type, '2d');
                    return context;
                }
            };
        }
    };
}

test('visual component definitions expose authored properties and runtime actions', () => {
    const text = createTextSignComponentDefinition();
    const surface = createMaterialSurfaceComponentDefinition();
    const particles = createParticleEffectsComponentDefinition();
    const animation = createModelAnimationComponentDefinition();

    assert.equal(text.type, 'text-sign');
    assert.equal(text.propertySchema.text.multiline, true);
    assert.equal(text.propertySchema.text.rows, 4);
    assert.equal(text.propertySchema.billboard.type, 'boolean');
    assert.equal(surface.allowMultiple, false);
    assert.equal(surface.defaultProperties.tint, '#ffffff');
    assert.equal(particles.propertySchema.maxParticles.max, MAX_PARTICLE_COUNT);
    assert.equal(particles.propertySchema.directionX.editor, 'direction3d');
    assert.equal(particles.propertySchema.showGizmo.type, 'boolean');
    assert.equal(particles.propertySchema.showVolume.type, 'boolean');
    assert.deepEqual(
        particles.propertySchema.blending.options.map((option) => option.value),
        ['normal', 'additive', 'subtractive', 'multiply']
    );
    assert.deepEqual(Object.keys(particles.actions), [
        'start', 'stop', 'pause', 'resume', 'restart', 'burst', 'reset'
    ]);
    assert.deepEqual(Object.keys(animation.actions), ['play', 'pause', 'stop', 'toggle', 'restart']);
    assert.equal(animation.propertySchema.loop.options.length, 3);
});

test('text sign renders, wraps, billboards, updates, raycast-tags, and disposes its visual', () => {
    const previousDocument = globalThis.document;
    const previousOffscreenCanvas = globalThis.OffscreenCanvas;
    const draws = [];
    globalThis.document = fakeCanvasDocument(draws);
    // Exercise the ordinary Electron/browser canvas path even on Node builds
    // that eventually gain an OffscreenCanvas global.
    globalThis.OffscreenCanvas = undefined;
    try {
        const root = new THREE.Group();
        const object = { id: 'sign-host', mesh: root, nameTag: { refreshBounds() {} } };
        const camera = new THREE.PerspectiveCamera();
        camera.position.set(5, 2, 0);
        const component = makeComponent('text-sign', {
            text: 'A useful sign with several words',
            fontSize: 72,
            color: '#ffffff',
            backgroundColor: '#000000',
            backgroundOpacity: 0.5,
            alignment: 'left',
            billboard: true,
            width: 2,
            height: 0.75,
            offsetX: 1,
            offsetY: 2,
            offsetZ: 3
        });
        const harness = makeContext(component, object, { camera });
        const runtime = new TextSignComponentRuntime(harness.context);
        runtime.start();

        assert.equal(runtime.mesh.userData.entityId, object.id);
        assert.equal(runtime.mesh.userData.componentId, component.id);
        assert.equal(runtime.mesh.userData.materialSurfaceIgnore, true);
        assert.deepEqual(runtime.root.position.toArray(), [1, 2, 3]);
        assert.deepEqual(runtime.root.scale.toArray(), [2, 0.75, 1]);
        assert.deepEqual(
            { width: runtime.canvas.width, height: runtime.canvas.height },
            resolveTextSignCanvasSize(2, 0.75)
        );
        assert.ok(Math.abs(
            runtime.canvas.width / runtime.canvas.height - 2 / 0.75
        ) < 0.01, 'the text raster follows the authored sign aspect ratio');
        assert.ok(draws.length > 1, 'long text wrapped over multiple canvas lines');
        runtime.updateFrame();
        const worldQuaternion = runtime.root.getWorldQuaternion(new THREE.Quaternion());
        const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(worldQuaternion);
        const expectedForward = new THREE.Vector3(4, 0, -3).normalize();
        assert.ok(forward.dot(expectedForward) > 0.999999);

        const next = makeComponent('text-sign', {
            ...component.properties,
            text: 'Updated',
            color: '#ffffff80',
            backgroundColor: '#00000080',
            billboard: false,
            width: 3
        });
        harness.setComponent(next);
        runtime.update(next);
        assert.equal(draws.at(-1).value, 'Updated');
        assert.ok(Math.abs(draws.at(-1).alpha - 128 / 255) < 1e-9);
        assert.equal(draws.at(-1).fillStyle, '#ffffff');
        assert.equal(runtime.root.scale.x, 3);
        assert.ok(Math.abs(
            runtime.canvas.width / runtime.canvas.height - 3 / 0.75
        ) < 0.01, 'resizing the sign also resizes its raster without stretching glyphs');
        assert.equal(runtime.root.quaternion.equals(new THREE.Quaternion()), true);

        let geometryDisposals = 0;
        let materialDisposals = 0;
        let textureDisposals = 0;
        runtime.geometry.addEventListener('dispose', () => geometryDisposals++);
        runtime.material.addEventListener('dispose', () => materialDisposals++);
        runtime.texture.addEventListener('dispose', () => textureDisposals++);
        runtime.destroy();
        runtime.destroy();
        assert.equal(root.children.length, 0);
        assert.deepEqual([geometryDisposals, materialDisposals, textureDisposals], [1, 1, 1]);
    } finally {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousOffscreenCanvas === undefined) delete globalThis.OffscreenCanvas;
        else globalThis.OffscreenCanvas = previousOffscreenCanvas;
    }
});

test('canvas text sizes the sign for all wrapped lines at the minimum font size', t => {
    const { document, OffscreenCanvas } = globalThis;
    t.after(() => Object.assign(globalThis, { document, OffscreenCanvas }));
    const draws = [];
    globalThis.OffscreenCanvas = undefined;
    globalThis.document = fakeCanvasDocument(draws, function (value) {
        return { width: value.length * Number(this.font.match(/(\d+)px/)[1]) };
    });
    const session = {
        camera:new THREE.OrthographicCamera(-4,4,3,-3,0.1,100),
        canvas:{getBoundingClientRect:()=>({height:600})},
        points:[new THREE.Vector3(0,0,-1)], orientation:new THREE.Quaternion(), preferences:{color:'#ffffff'}
    };
    const text = 'W'.repeat(237) + 'END';
    const [component] = canvasTextData(session, text).components;
    const { context } = makeContext(component, { id:'canvas-sign', mesh:new THREE.Group() });
    const sign = new TextSignComponentRuntime(context);
    sign.start();
    t.after(() => sign.destroy());
    assert.equal(draws.map(line => line.value).join(''), text);
    assert.equal(component.properties.fontSize, 8);
    assert.ok(draws.length > 1);
    assert.equal(sign.material.polygonOffset, true, 'words win against the coplanar surface they sit on');
    assert.ok(sign.material.polygonOffsetFactor < 0 && sign.material.polygonOffsetUnits < 0);
});

test('a fitted sign grows with its text and keeps its lower edge still', t => {
    const { document, OffscreenCanvas } = globalThis;
    t.after(() => Object.assign(globalThis, { document, OffscreenCanvas }));
    const draws = [];
    globalThis.OffscreenCanvas = undefined;
    globalThis.document = fakeCanvasDocument(draws, function (value) {
        return { width: value.length * Number(this.font.match(/(\d+)px/)[1]) * 0.55 };
    });
    const definition = createTextSignComponentDefinition();
    const start = { ...definition.defaultProperties, ...definition.startProperties };
    const measure = (properties) => {
        draws.length = 0;
        const { context } = makeContext(makeComponent('text-sign', properties),
            { id: 'fitted', mesh: new THREE.Group() });
        const sign = new TextSignComponentRuntime(context);
        sign.start();
        t.after(() => sign.destroy());
        const { x: width, y: height } = sign.root.scale;
        return { width, height, bottom: sign.root.position.y - height / 2, text: draws.map((d) => d.value).join(' ') };
    };
    const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

    const word = measure({ ...start, text: 'Hi' });
    const long = 'Welcome to my workshop, please ring the bell and wait for someone to come and open the door';
    const sentence = measure({ ...start, text: long });
    assert.equal(sentence.text, long, 'nothing is cut off');
    assert.ok(sentence.width > word.width && sentence.height > word.height);
    assert.ok(sentence.width < 4, 'a long line wraps instead of stretching across the room');
    near(word.bottom, 0.75);
    near(sentence.bottom, 0.75);
    assert.ok(measure({ ...start, text: 'Hi', fontSize: 192 }).height > word.height);
    for (const count of [20, 40, 80]) {
        const list = Array.from({ length: count }, (_, index) => `Hello ${index}`);
        assert.equal(measure({ ...start, text: list.join('\n') }).text, list.join(' '), `${count} lines all show`);
    }

    const saved = measure({ ...definition.defaultProperties, text: long });
    assert.deepEqual([saved.width, saved.height], [1.5, 0.5], 'signs people already made keep their size');
    const { autoSize: _, ...older } = definition.defaultProperties;
    assert.equal(measure({ ...older, text: long }).width, 1.5);
});

test('text sign line wrapping preserves authored line breaks', () => {
    const context = { measureText: (value) => ({ width: String(value).length * 10 }) };
    assert.deepEqual(
        wrapTextLines(context, 'First line\nSecond line\n\nFourth line', 500, 20),
        ['First line', 'Second line', '', 'Fourth line']
    );
});

test('text wrapping preserves explicit blank lines and splits oversized tokens', () => {
    const context = { measureText: (value) => ({ width: String(value).length * 10 }) };
    assert.deepEqual(wrapTextLines(context, 'one two\n\nabcdefgh', 35, 10), [
        'one', 'two', '', 'abc', 'def', 'gh'
    ]);
});

test('material surface clones shared inputs, styles late meshes, and restores exact pointers', async () => {
    const root = new THREE.Group();
    const shared = new THREE.MeshStandardMaterial({
        color: '#808080', emissive: '#010203', roughness: 0.8, metalness: 0.1, opacity: 0.8
    });
    const first = new THREE.Mesh(new THREE.BoxGeometry(), shared);
    const second = new THREE.Mesh(new THREE.BoxGeometry(), shared);
    root.add(first, second);
    const ignored = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    ignored.userData.materialSurfaceIgnore = true;
    root.add(ignored);
    const object = { id: 'surface-host', mesh: root };
    const component = makeComponent('material-surface', {
        tint: '#ff0000',
        emissive: '#001100',
        emissiveIntensity: 2,
        overrideRoughness: true,
        roughness: 0.25,
        overrideMetalness: true,
        metalness: 0.75,
        opacity: 0.5,
        wireframe: true,
        doubleSided: true
    });
    const harness = makeContext(component, object);
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();

    assert.notEqual(first.material, shared);
    assert.notEqual(second.material, shared);
    assert.notEqual(first.material, second.material, 'each assignment owns its temporary clone');
    assert.equal(first.material[MATERIAL_SURFACE_ORIGINAL], shared);
    assert.equal(shared.color.getHexString(), '808080', 'the source material was not mutated');
    assert.equal(first.material.color.getHexString(), '800000');
    assert.equal(first.material.roughness, 0.25);
    assert.equal(first.material.metalness, 0.75);
    assert.equal(first.material.opacity, 0.4);
    assert.equal(first.material.side, THREE.DoubleSide);
    assert.equal(first.material.wireframe, true);
    assert.equal(ignored.material[MATERIAL_SURFACE_ORIGINAL], undefined);

    const lateOriginal = new THREE.MeshStandardMaterial({ color: '#00ff00', opacity: 0.5 });
    const late = new THREE.Mesh(new THREE.SphereGeometry(), lateOriginal);
    root.add(late);
    runtime.updateFrame();
    assert.notEqual(late.material, lateOriginal);
    assert.equal(late.material.color.getHexString(), '000000');
    assert.equal(late.material.opacity, 0.25);

    let firstOverrideDisposals = 0;
    first.material.addEventListener('dispose', () => firstOverrideDisposals++);
    runtime.destroy();
    runtime.destroy();
    assert.equal(first.material, shared);
    assert.equal(second.material, shared);
    assert.equal(late.material, lateOriginal);
    assert.equal(firstOverrideDisposals, 1);

    first.geometry.dispose();
    second.geometry.dispose();
    ignored.geometry.dispose();
    ignored.material.dispose();
    late.geometry.dispose();
    shared.dispose();
    lateOriginal.dispose();
});

test('material surface opacity re-syncs opacity-gated shadow casting on the host entity', async () => {
    const original = new THREE.MeshStandardMaterial({ color: '#ffffff' });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
    mesh.castShadow = true;
    // Mirrors PrimitiveEntity/CubeEntity: shadow casting follows the live
    // material's rendered alpha with a 0.15 threshold.
    const object = {
        id: 'shadow-host',
        mesh,
        _syncShadowCasting() {
            const material = mesh.material;
            const opacity = material.transparent === true ? material.opacity : 1;
            mesh.castShadow = opacity >= 0.15;
        }
    };
    const component = makeComponent('material-surface', { opacity: 0.05 });
    const harness = makeContext(component, object);
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();
    assert.equal(mesh.castShadow, false, 'near-invisible override stops casting');

    component.properties.opacity = 1;
    runtime.updateFrame();
    assert.equal(mesh.castShadow, true, 'restored opacity casts again');

    component.properties.opacity = 0.02;
    runtime.updateFrame();
    assert.equal(mesh.castShadow, false);
    runtime.destroy();
    assert.equal(mesh.castShadow, true, 'destroy restores the base-material policy');

    mesh.geometry.dispose();
    original.dispose();
});

test('material surface combines source and authored emissive intensity independently', async () => {
    const original = new THREE.MeshStandardMaterial({
        emissive: '#204060',
        emissiveIntensity: 0.25
    });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
    const component = makeComponent('material-surface', {
        ...createMaterialSurfaceComponentDefinition().defaultProperties,
        emissive: '#4080c0',
        emissiveIntensity: 2
    });
    const harness = makeContext(component, { id: 'emissive-host', mesh });
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();

    const expected = original.emissive.clone().multiplyScalar(original.emissiveIntensity)
        .add(new THREE.Color('#4080c0').multiplyScalar(2));
    assert.ok(Math.max(
        Math.abs(mesh.material.emissive.r - expected.r),
        Math.abs(mesh.material.emissive.g - expected.g),
        Math.abs(mesh.material.emissive.b - expected.b)
    ) < 1e-9);
    assert.equal(mesh.material.emissiveIntensity, 1);
    assert.equal(original.emissiveIntensity, 0.25, 'the source material remains untouched');

    runtime.destroy();
    assert.equal(mesh.material, original);
    mesh.geometry.dispose();
    original.dispose();
});

test('a glow that keeps its color grows with strength without passing its ceiling', () => {
    for (const hex of ['#00ff40', '#ff0000', '#0040ff', '#ff8000', '#ffffff']) {
        const color = new THREE.Color(hex);
        let last = 0;
        for (const strength of [0.1, 0.5, 1, 4]) {
            const glow = hueKeepingGlow(color, strength);
            const peak = Math.max(color.r, color.g, color.b) * glow.strength;
            assert.ok(peak > last, `${hex} gets brighter at ${strength}`);
            assert.ok(peak <= 1.35, `${hex} stays under the ceiling at ${strength}`);
            last = peak;
        }
    }
    const green = new THREE.Color('#00ff40');
    assert.ok(hueKeepingGlow(green, 100).strength <= 0.6, 'greens bleach soonest');
    assert.deepEqual(hueKeepingGlow(new THREE.Color('#000000'), 4), { strength: 0, surface: 1 });
});

test('a glow leaves materials that cannot glow at their own color', async () => {
    const definition = createMaterialSurfaceComponentDefinition();
    const original = new THREE.MeshBasicMaterial({ color: '#8040c0' });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
    const component = makeComponent('material-surface', {
        ...definition.defaultProperties, ...definition.startProperties,
        emissive: '#00ff40', emissiveIntensity: 100
    });
    const runtime = new MaterialSurfaceComponentRuntime(
        makeContext(component, { id: 'unlit-host', mesh }).context);
    await runtime.start();
    assert.equal(mesh.material.color.getHexString(), '8040c0');
    runtime.destroy();
    mesh.geometry.dispose();
    original.dispose();
});

test('material surface glow can light nearby objects and cleans up its light', async () => {
    const definition = createMaterialSurfaceComponentDefinition();
    assert.equal(definition.defaultProperties.glowKeepsColor, false, 'saved glows look the same');
    assert.equal(definition.startProperties.glowKeepsColor, true);
    assert.equal(definition.defaultProperties.glowLight, false);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    const component = makeComponent('material-surface', {
        ...definition.defaultProperties, emissive: '#00ff40', emissiveIntensity: 4
    });
    const lights = () => mesh.children.filter((child) => child.isPointLight);
    const runtime = new MaterialSurfaceComponentRuntime(
        makeContext(component, { id: 'glow-host', mesh }).context);
    await runtime.start();
    assert.equal(lights().length, 0);

    component.properties.glowLight = true;
    await runtime.update();
    await runtime.update();
    assert.equal(lights().length, 1, 'updates reuse one light');
    assert.equal(lights()[0].color.getHexString(), '00ff40');

    component.properties.emissive = '#000000';
    await runtime.update();
    assert.equal(lights().length, 0, 'black means no glow and no light');

    component.properties.emissive = '#00ff40';
    await runtime.update();
    runtime.destroy();
    assert.equal(lights().length, 0);
});

test('material surface color alpha multiplies tint opacity and emissive contribution', async () => {
    const original = new THREE.MeshStandardMaterial({
        color: '#ffffff',
        opacity: 0.8,
        emissive: '#000000'
    });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
    const component = makeComponent('material-surface', {
        ...createMaterialSurfaceComponentDefinition().defaultProperties,
        tint: '#ffffff80',
        emissive: '#ff000080',
        emissiveIntensity: 2
    });
    const harness = makeContext(component, { id: 'alpha-surface', mesh });
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();

    assert.ok(Math.abs(mesh.material.opacity - 0.8 * 128 / 255) < 1e-9);
    assert.equal(mesh.material.transparent, true);
    assert.equal(mesh.material.depthWrite, false);
    assert.ok(Math.abs(mesh.material.emissive.r - 2 * 128 / 255) < 1e-9);
    assert.equal(mesh.material.emissive.g, 0);
    assert.equal(mesh.material.emissive.b, 0);

    runtime.destroy();
    mesh.geometry.dispose();
    original.dispose();
});

test('model disposal unwraps temporary surface clones exactly once and preserves model ownership', () => {
    const host = new THREE.Group();
    const original = new THREE.MeshStandardMaterial();
    const model = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
    model.add(mesh);
    host.add(model);
    const clone = original.clone();
    clone[MATERIAL_SURFACE_ORIGINAL] = original;
    mesh.material = clone;
    let cloneDisposals = 0;
    let originalDisposals = 0;
    clone.addEventListener('dispose', () => cloneDisposals++);
    original.addEventListener('dispose', () => originalDisposals++);

    assert.equal(unwrapMaterialSurfaceOverrides(model), 1);
    assert.equal(mesh.material, original);
    assert.equal(cloneDisposals, 1);
    assert.equal(unwrapMaterialSurfaceOverrides(model), 0);
    assert.equal(cloneDisposals, 1);

    disposeModelAssetInstance(model);
    assert.equal(originalDisposals, 1);
    assert.equal(model.parent, null);
    mesh.geometry.dispose();
});

test('Model visibility keeps the underlying material when Material Surface is authored first', async () => {
    const baseGeometry = new THREE.BoxGeometry();
    const baseMaterial = new THREE.MeshStandardMaterial();
    const base = new THREE.Mesh(baseGeometry, baseMaterial);
    const object = { id: 'surface-model-host', mesh: base, nameTag: { refreshBounds() {} } };
    const surfaceComponent = makeComponent('material-surface', {
        tint: '#ffffff', emissive: '#000000', emissiveIntensity: 1,
        overrideRoughness: false, roughness: 0.5,
        overrideMetalness: false, metalness: 0,
        opacity: 1, wireframe: false, doubleSided: false
    });
    const surfaceHarness = makeContext(surfaceComponent, object);
    const surface = new MaterialSurfaceComponentRuntime(surfaceHarness.context);
    await surface.start();
    const temporaryBaseMaterial = base.material;
    assert.notEqual(temporaryBaseMaterial, baseMaterial);

    const importedGeometry = new THREE.BoxGeometry();
    const importedMaterial = new THREE.MeshStandardMaterial();
    const importedModel = new THREE.Mesh(importedGeometry, importedMaterial);
    const asset = {
        hash: 'a'.repeat(64), name: 'animated.glb', mimeType: 'model/gltf-binary', size: 128
    };
    let modelComponent = makeComponent('model', {
        asset,
        showModel: true,
        modelUpAxis: 'auto',
        fitSize: 1,
        center: true,
        replaceBaseVisual: true,
        offsetX: 0,
        offsetY: 0,
        offsetZ: 0,
        rotationX: 0,
        rotationY: 0,
        rotationZ: 0,
        opacity: 1,
        wireframe: false,
        doubleSided: false
    }, 'model-1');
    const modelContext = {
        object,
        getComponent: () => modelComponent,
        setStatus() {},
        resolveAsset: async () => ({ blob: new Blob(['model']), referenceId: 'model-ref' }),
        releaseAsset() {},
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.files') {
                        return { api: {
                            getModelPreviewLimitBytes: () => 1024,
                            getAuthoritativeFileSize: async () => 128
                        } };
                    }
                    if (id === 'core.assets') {
                        return { api: {
                            acquireModelAsset: async () => ({ model: importedModel, release() {} })
                        } };
                    }
                    return null;
                }
            }
        }
    };
    const model = new ModelComponentRuntime(modelContext);
    await model.start();
    assert.equal(model.hiddenMaterials[0].material, baseMaterial,
        'Model retains the source material rather than a disposable surface clone');
    surface.updateFrame();
    assert.equal(base.material.visible, false);

    surface.destroy();
    assert.equal(base.material, baseMaterial);
    assert.equal(baseMaterial.visible, false);
    const previous = modelComponent;
    modelComponent = makeComponent('model', {
        ...previous.properties,
        showModel: false
    }, previous.id);
    modelComponent.version = previous.version;
    await model.update(modelComponent, JSON.stringify(previous));
    assert.equal(baseMaterial.visible, true,
        'Model can still restore the base after the surface component is removed');

    await model.destroy();
    baseGeometry.dispose();
    baseMaterial.dispose();
    importedGeometry.dispose();
    importedMaterial.dispose();
});

test('Model base replacement preserves Text Sign component visuals', async () => {
    const previousDocument = globalThis.document;
    const previousOffscreenCanvas = globalThis.OffscreenCanvas;
    globalThis.document = fakeCanvasDocument([]);
    globalThis.OffscreenCanvas = undefined;
    const baseGeometry = new THREE.BoxGeometry();
    const baseMaterial = new THREE.MeshStandardMaterial();
    const importedGeometry = new THREE.BoxGeometry();
    const importedMaterial = new THREE.MeshStandardMaterial();
    const importedModel = new THREE.Mesh(importedGeometry, importedMaterial);
    const object = {
        id: 'model-sign-host',
        mesh: new THREE.Mesh(baseGeometry, baseMaterial),
        nameTag: { refreshBounds() {} }
    };
    const signComponent = makeComponent('text-sign', {
        ...createTextSignComponentDefinition().defaultProperties,
        text: 'Still visible'
    }, 'sign-1');
    const signHarness = makeContext(signComponent, object);
    const sign = new TextSignComponentRuntime(signHarness.context);
    let model = null;
    try {
        sign.start();
        const signMaterial = sign.material;
        const asset = {
            hash: 'e'.repeat(64), name: 'display.glb', mimeType: 'model/gltf-binary', size: 128
        };
        const modelComponent = makeComponent('model', {
            ...createModelComponentDefinition().defaultProperties,
            asset
        }, 'model-1');
        const modules = new Map([
            ['core.files', { api: {
                getModelPreviewLimitBytes: () => 1024,
                getAuthoritativeFileSize: async () => asset.size
            } }],
            ['core.assets', { api: {
                acquireModelAsset: async () => ({ model: importedModel, release() {} })
            } }]
        ]);
        model = new ModelComponentRuntime({
            object,
            getComponent: () => modelComponent,
            setStatus() {},
            resolveAsset: async () => ({ blob: new Blob(['model']), referenceId: 'model-reference' }),
            releaseAsset() {},
            grid: { modules: { get: (id) => modules.get(id) || null } }
        });
        await model.start();

        assert.equal(baseMaterial.visible, false, 'the entity base visual is replaced');
        assert.equal(signMaterial.visible, true, 'the foreign component subtree remains visible');
        await model.destroy();
        model = null;
        assert.equal(signMaterial.visible, true);
    } finally {
        await model?.destroy?.();
        sign.destroy();
        baseGeometry.dispose();
        baseMaterial.dispose();
        importedGeometry.dispose();
        importedMaterial.dispose();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousOffscreenCanvas === undefined) delete globalThis.OffscreenCanvas;
        else globalThis.OffscreenCanvas = previousOffscreenCanvas;
    }
});

test('particle effects are bounded, action-driven, animated, tagged, and disposed once', () => {
    const root = new THREE.Group();
    const object = { id: 'particle-host', mesh: root };
    const component = makeComponent('particle-effects', {
        autoplay: false,
        rate: 20,
        maxParticles: 5,
        burstCount: 3,
        lifetime: 0.1,
        speed: 1,
        spread: 0,
        gravity: -1,
        directionX: 0,
        directionY: 1,
        directionZ: 0,
        startColor: '#ffffff80',
        endColor: '#00000000',
        startSize: 0.1,
        endSize: 0.01,
        offsetX: 1,
        offsetY: 2,
        offsetZ: 3,
        showGizmo: true,
        showVolume: true
    });
    const harness = makeContext(component, object);
    const runtime = new ParticleEffectsComponentRuntime(harness.context);
    runtime.start();

    assert.equal(runtime.points.userData.entityId, object.id);
    assert.equal(runtime.points.frustumCulled, false);
    assert.deepEqual(runtime.points.position.toArray(), [1, 2, 3]);
    assert.equal(runtime.directionGizmo.parent, root);
    assert.equal(runtime.volumeGizmo.parent, root);
    assert.equal(runtime.directionGizmo.userData.componentGizmo, true);

    let previous = JSON.stringify(component);
    component.properties.spread = 120;
    runtime.update(component, previous);
    assert.equal(runtime.directionGizmo.userData.componentGizmoShape, 'solid-angle');
    assert.ok(runtime.directionGizmo.userData.componentGizmoAngle > Math.PI / 2);
    const wideExtent = runtime.directionGizmo.getObjectByName('grid-component-angular-extent');
    const widePositions = wideExtent.geometry.getAttribute('position');
    let minimumAxialPosition = Infinity;
    for (let index = 1; index < widePositions.array.length; index += 3) {
        minimumAxialPosition = Math.min(minimumAxialPosition, widePositions.array[index]);
    }
    assert.ok(minimumAxialPosition < 0,
        'a spread above 90 degrees visibly reaches behind the emitter');

    previous = JSON.stringify(component);
    component.properties.spread = 180;
    runtime.update(component, previous);
    assert.equal(runtime.directionGizmo.userData.componentGizmoShape, 'sphere');
    assert.equal(runtime.directionGizmo.children.some((child) => child.type === 'ArrowHelper'), false,
        'a spherical emitter does not retain a misleading preferred-direction arrow');
    const sphericalExtent = runtime.directionGizmo
        .getObjectByName('grid-component-angular-extent');
    assert.equal(sphericalExtent.userData.componentGizmo, true);
    assert.equal(sphericalExtent.geometry.boundingBox?.isEmpty(), true);
    const gizmoHits = [];
    sphericalExtent.raycast({}, gizmoHits);
    assert.deepEqual(gizmoHits, [], 'the angular helper remains non-pickable');
    const sphericalPositions = sphericalExtent.geometry.getAttribute('position');
    let maximumRadius = 0;
    for (let index = 0; index < sphericalPositions.count; index++) {
        maximumRadius = Math.max(maximumRadius, new THREE.Vector3().fromBufferAttribute(
            sphericalPositions,
            index
        ).length());
    }
    assert.ok(Math.abs(maximumRadius - 0.5) < 1e-6,
        'the 180-degree helper is a sphere at the estimated travel radius');
    let gizmoGeometryDisposals = 0;
    sphericalExtent.geometry.addEventListener('dispose', () => gizmoGeometryDisposals++);

    previous = JSON.stringify(component);
    component.properties.spread = 0;
    runtime.update(component, previous);
    assert.equal(runtime.burst({ count: 20 }), true);
    assert.equal(runtime.particles.length, 5);
    assert.equal(runtime.points.renderOrder, 0,
        'particles retain normal transparent ordering around signs and overlays');
    assert.equal(runtime.material.depthTest, true);
    assert.equal(runtime.geometry.drawRange.count, 5);
    assert.ok(Math.abs(runtime.geometry.getAttribute('aAlpha').getX(0) - 128 / 255) < 1e-6,
        'authored start-color alpha reaches the particle shader');
    runtime.startEmission();
    runtime.updateFrame(0.05);
    assert.equal(runtime.particles.length, 5, 'continuous emission respects the authored cap');
    assert.ok(runtime.particles.some((particle) => particle.position.y > 0));
    runtime.updateFrame(0.25);
    assert.equal(runtime.particles.length, 0, 'expired particles are compacted out');
    runtime.burst({ count: 2 });
    runtime.reset();
    assert.equal(runtime.geometry.drawRange.count, 0);
    runtime.stopEmission();
    const idleVersions = ['position', 'color', 'aSize', 'aAlpha']
        .map((name) => runtime.geometry.getAttribute(name).version);
    runtime.updateFrame(0.1);
    assert.deepEqual(
        ['position', 'color', 'aSize', 'aAlpha']
            .map((name) => runtime.geometry.getAttribute(name).version),
        idleVersions,
        'a stopped empty emitter does not upload unchanged buffers'
    );

    let geometryDisposals = 0;
    let materialDisposals = 0;
    runtime.geometry.addEventListener('dispose', () => geometryDisposals++);
    runtime.material.addEventListener('dispose', () => materialDisposals++);
    runtime.destroy();
    runtime.destroy();
    assert.equal(root.children.length, 0);
    assert.deepEqual([geometryDisposals, materialDisposals], [1, 1]);
    assert.equal(gizmoGeometryDisposals, 1);
});

function animatedModel(name = 'MoveX', endValue = 2) {
    const model = new THREE.Group();
    model.name = 'AnimatedRoot';
    model.animations = [new THREE.AnimationClip(name, 1, [
        new THREE.NumberKeyframeTrack('.position[x]', [0, 1], [0, endValue])
    ])];
    return model;
}

test('model animation discovers clips, updates mixers, changes clips, and exposes controls', () => {
    const root = new THREE.Group();
    const model = animatedModel('MoveX', 2);
    model.animations.push(new THREE.AnimationClip('MoveFarther', 1, [
        new THREE.NumberKeyframeTrack('.position[x]', [0, 1], [0, 4])
    ]));
    root.add(model);
    const object = { id: 'animated-host', mesh: root };
    const component = makeComponent('model-animation', {
        clip: 'MoveX', speed: 1, loop: 'repeat', autoplay: true, crossFade: 0
    });
    const harness = makeContext(component, object);
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();

    assert.equal(runtime.source, model);
    assert.equal(runtime.action.getClip().name, 'MoveX');
    runtime.updateFrame(0.5);
    // Component frame deltas are capped at 250 ms so a suspended tab cannot
    // fast-forward an entire authored scene on its first resumed frame.
    assert.ok(model.position.x > 0.49 && model.position.x < 0.51);
    runtime.pause();
    const pausedAt = model.position.x;
    runtime.updateFrame(0.25);
    assert.equal(model.position.x, pausedAt);
    runtime.play();

    const next = makeComponent('model-animation', {
        ...component.properties, clip: 'MoveFarther', loop: 'once'
    });
    harness.setComponent(next);
    runtime.update(next, JSON.stringify(component));
    assert.equal(runtime.action.getClip().name, 'MoveFarther');
    assert.equal(runtime.action.loop, THREE.LoopOnce);
    assert.equal(runtime.action.clampWhenFinished, true);
    assert.equal(runtime.restart(), true);
    assert.equal(runtime.stop(), true);
    assert.equal(runtime.playbackState, 'stopped');
    assert.equal(runtime.toggle(), true);
    assert.equal(runtime.playbackState, 'playing');
    runtime.destroy();
    assert.equal(runtime.mixer, null);
});

test('one-shot model animation reports completion and Toggle restarts from the beginning', () => {
    const root = new THREE.Group();
    const model = animatedModel('OneShot', 2);
    root.add(model);
    const object = { id: 'one-shot-host', mesh: root };
    const component = makeComponent('model-animation', {
        clip: 'OneShot', speed: 1, loop: 'once', autoplay: true, crossFade: 0
    });
    const harness = makeContext(component, object);
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();

    for (let frame = 0; frame < 4; frame++) runtime.updateFrame(0.25);
    assert.equal(runtime.playbackState, 'finished');
    assert.match(harness.statuses.at(-1).message, /finished/);
    assert.ok(Math.abs(model.position.x - 2) < 1e-9);

    assert.equal(runtime.toggle(), true);
    assert.equal(runtime.playbackState, 'playing');
    assert.equal(runtime.action.time, 0);
    runtime.updateFrame(0.25);
    assert.ok(model.position.x > 0 && model.position.x < 2,
        'Toggle restarts a completed one-shot instead of remaining clamped at its end');
    runtime.destroy();
});

test('overlaid model animation stays live without firing inactive-layer completion effects', async () => {
    const root = new THREE.Group();
    const model = animatedModel('OverlayOneShot', 2);
    root.add(model);
    const object = { id: 'overlay-one-shot-host', mesh: root };
    const component = makeComponent('model-animation', {
        clip: 'OverlayOneShot',
        speed: 1,
        loop: 'once',
        autoplay: true,
        crossFade: 0,
        onFinished: [{ id: 'finished-action', type: 'test-action' }]
    });
    let hostActive = false;
    const actions = [];
    const messages = [];
    const harness = makeContext(component, object);
    harness.context.isHostActive = () => hostActive;
    harness.context.manager = {
        async executeTriggerAction(_host, action, event) {
            actions.push({ action, event });
            return true;
        },
        emitMessage(target, name, payload, source) {
            messages.push({ target, name, payload, source });
            return true;
        }
    };
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();

    for (let frame = 0; frame < 4; frame++) runtime.updateFrame(0.25);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runtime.playbackState, 'finished');
    assert.ok(Math.abs(model.position.x - 2) < 1e-9,
        'the overlaid animation still presents its final pose');
    assert.deepEqual(actions, []);
    assert.deepEqual(messages, []);

    hostActive = true;
    runtime.restart();
    for (let frame = 0; frame < 4; frame++) runtime.updateFrame(0.25);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(actions.length, 1);
    assert.equal(actions[0].event.type, 'animation-finished');
    assert.deepEqual(messages.map(({ name }) => name), ['animation-finished']);
    runtime.destroy();
});

test('Model Animation aborts an in-flight completion sequence when its host becomes overlaid', async () => {
    const component = makeComponent('model-animation', {
        onFinished: [
            { id: 'wait', type: 'wait', seconds: 60 },
            { id: 'tail', type: 'test-action' }
        ]
    });
    const object = { id: 'delayed-overlay-host', mesh: new THREE.Group() };
    let hostActive = true;
    let aborted = 0;
    const executed = [];
    const messages = [];
    const harness = makeContext(component, object);
    harness.context.isHostActive = () => hostActive;
    harness.context.manager = {
        executeTriggerAction(_host, action, event) {
            executed.push(action.id);
            if (action.id !== 'wait') return true;
            return new Promise((resolve) => {
                event._actionSignal.addEventListener('abort', () => {
                    aborted++;
                    resolve(false);
                }, { once: true });
            });
        },
        emitMessage(...args) {
            messages.push(args);
            return true;
        }
    };
    const runtime = new ModelAnimationComponentRuntime(harness.context);

    const pending = runtime._handleFinished({
        action: { getClip: () => ({ name: 'Delayed' }) }
    });
    assert.deepEqual(executed, ['wait']);
    hostActive = false;
    assert.equal(runtime.setHostActive(false), true);
    await pending;

    assert.equal(aborted, 1);
    assert.deepEqual(executed, ['wait'],
        'deactivation cancels the wait before its authored tail can run');
    assert.deepEqual(messages, []);
    runtime.destroy();
});

test('model animation binds a late model and leased clones preserve clips and tracks', () => {
    const root = new THREE.Group();
    const object = { id: 'late-animation-host', mesh: root };
    const component = makeComponent('model-animation', {
        clip: '', speed: 1, loop: 'repeat', autoplay: true, crossFade: 0.2
    });
    const harness = makeContext(component, object);
    const runtime = new ModelAnimationComponentRuntime(harness.context);
    runtime.start();
    assert.equal(runtime.source, null);
    assert.equal(runtime.pause(), true);
    assert.equal(runtime.playbackState, 'paused');
    assert.equal(runtime.play(), true);
    assert.equal(runtime.playbackState, 'playing');

    const source = animatedModel('LateClip', 3);
    const leasedClone = cloneModelAsset(source);
    assert.notEqual(leasedClone, source);
    assert.equal(leasedClone.animations.length, 1);
    assert.equal(leasedClone.animations[0], source.animations[0]);
    assert.equal(leasedClone.animations[0].tracks[0], source.animations[0].tracks[0]);
    root.add(leasedClone);
    runtime.updateFrame(0.3);
    assert.equal(runtime.source, leasedClone);
    assert.equal(runtime.action.getClip().name, 'LateClip');
    runtime.destroy();
    disposeModelAssetInstance(leasedClone);
});

test('glTF parsing preserves loader animation clips on the cloneable scene root', async () => {
    const previousProgressEvent = globalThis.ProgressEvent;
    globalThis.ProgressEvent ||= class ProgressEvent {
        constructor(type, init = {}) {
            this.type = type;
            Object.assign(this, init);
        }
    };
    const samples = new Float32Array([
        0, 1, // keyframe times
        0, 0, 0, // first translation
        1, 0, 0 // second translation
    ]);
    const bytes = Buffer.from(samples.buffer).toString('base64');
    const gltf = {
        asset: { version: '2.0' },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ name: 'AnimatedNode' }],
        buffers: [{ uri: `data:application/octet-stream;base64,${bytes}`, byteLength: 32 }],
        bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: 8 },
            { buffer: 0, byteOffset: 8, byteLength: 24 }
        ],
        accessors: [
            { bufferView: 0, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
            { bufferView: 1, componentType: 5126, count: 2, type: 'VEC3' }
        ],
        animations: [{
            name: 'Move',
            samplers: [{ input: 0, output: 1, interpolation: 'LINEAR' }],
            channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }]
        }]
    };
    let parsed = null;
    let clone = null;
    try {
        parsed = await parseModelAsset(
            new Blob([JSON.stringify(gltf)], { type: 'model/gltf+json' }),
            { name: 'animated.gltf' }
        );
        assert.equal(parsed.animations.length, 1);
        assert.equal(parsed.animations[0].name, 'Move');
        assert.equal(parsed.animations[0].tracks.length, 1);
        clone = cloneModelAsset(parsed);
        assert.equal(clone.animations[0], parsed.animations[0]);
        assert.equal(clone.animations[0].tracks[0], parsed.animations[0].tracks[0]);
    } finally {
        disposeModelAssetInstance(clone);
        disposeModelAsset(parsed);
        if (previousProgressEvent === undefined) delete globalThis.ProgressEvent;
        else globalThis.ProgressEvent = previousProgressEvent;
    }
});
