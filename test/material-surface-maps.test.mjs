// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
    MATERIAL_SURFACE_SHADER_PRESETS,
    MATERIAL_SURFACE_TEXTURE_SLOTS,
    MAX_MATERIAL_SHADER_SOURCE_LENGTH,
    MaterialSurfaceComponentRuntime,
    createMaterialSurfaceComponentDefinition
} from '../src/modules/core/components/builtins/MaterialSurfaceComponent.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';

const definition = createMaterialSurfaceComponentDefinition();
const defaults = definition.defaultProperties;

for (const preset of ['marble', 'contours', 'energy-grid', 'plasma', 'stone', 'dirt', 'grass', 'water', 'wood', 'floorboards']) {
    test(`procedural ${preset} works without assets or custom-source permission and restores materials`, async () => {
        const original = new THREE.MeshStandardMaterial();
        const mesh = new THREE.Mesh(new THREE.SphereGeometry(), original);
        const component = makeComponent({ mode: 'surface-shader', shaderPreset: preset });
        const harness = makeContext(component, { id: 'procedural', mesh }, { allowCustomShaders: false });
        const runtime = new MaterialSurfaceComponentRuntime(harness.context);
        await runtime.start();
        const shader = {
            uniforms: {}, vertexShader: THREE.ShaderLib.standard.vertexShader,
            fragmentShader: THREE.ShaderLib.standard.fragmentShader
        };
        mesh.material.onBeforeCompile(shader, {});
        const recipe = MATERIAL_SURFACE_SHADER_PRESETS[preset];
        assert.ok(shader.fragmentShader.includes(recipe.surfaceBody || recipe.body));
        if (recipe.surfaceBody) {
            assert.ok(shader.fragmentShader.indexOf(recipe.surfaceBody) < shader.fragmentShader.indexOf('#include <lights_physical_fragment>'));
            assert.match(shader.fragmentShader, recipe.analyticGradient
                ? /normal = gridNaturalNormalGradient\(/ : /normal = gridNaturalNormal\(/);
        }
        assert.equal(harness.resolutions.length, 0);
        assert.equal(harness.statuses.at(-1).state, 'ready');
        assert.equal(shader.uniforms.gridScale.value, 1);
        assert.ok(shader.uniforms.gridColorA.value.equals(new THREE.Color(recipe.palette?.[0] || '#18c7ff')));
        assert.ok(shader.fragmentShader.indexOf(MATERIAL_SURFACE_SHADER_PRESETS[preset].body)
            < shader.fragmentShader.indexOf('#include <tonemapping_fragment>'));
        await runtime.destroy();
        assert.equal(mesh.material, original);
        mesh.geometry.dispose(); original.dispose();
    });
}

test('natural palettes, relief and direction are live uniforms; unlit materials retain color-only fallback', async () => {
    for (const lit of [true, false]) {
        const original = lit ? new THREE.MeshStandardMaterial() : new THREE.MeshBasicMaterial();
        const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), original);
        const component = makeComponent({ mode: 'surface-shader', shaderPreset: 'wood' });
        const harness = makeContext(component, { id: 'wood', mesh }, { allowCustomShaders: false });
        const runtime = new MaterialSurfaceComponentRuntime(harness.context);
        await runtime.start();
        const source = lit ? THREE.ShaderLib.standard : THREE.ShaderLib.basic;
        const shader = { uniforms: {}, vertexShader: source.vertexShader, fragmentShader: source.fragmentShader };
        mesh.material.onBeforeCompile(shader, {});
        const version = mesh.material.version, key = mesh.material.customProgramCacheKey();
        assert.equal(shader.uniforms.gridMapping.value, 1, 'natural surfaces default to constant density');
        for (const [shaderMapping, expected] of [['world', 2], ['object', 0], ['sized', 1]]) {
            harness.setComponent(makeComponent({ ...component.properties, shaderMapping }));
            await runtime.update();
            assert.equal(shader.uniforms.gridMapping.value, expected);
            assert.equal(mesh.material.version, version, 'coordinate changes do not rebuild materials');
            assert.equal(mesh.material.customProgramCacheKey(), key);
        }
        if (!lit) {
            assert.match(shader.fragmentShader, /outgoingLight \*= mix\(vec3\(1.0\), gridSurfaceColor/);
            assert.doesNotMatch(shader.fragmentShader, /normal = gridNaturalNormal\(/);
        }
        harness.setComponent(makeComponent({ ...component.properties, shaderUsePresetPalette: false,
            shaderColorA: '#ffeebb', shaderRotation: 90, shaderRelief: 0 }));
        await runtime.update();
        assert.equal(mesh.material.version, version);
        assert.equal(mesh.material.customProgramCacheKey(), key);
        assert.ok(shader.uniforms.gridColorA.value.equals(new THREE.Color('#ffeebb')));
        assert.equal(shader.uniforms.gridRotation.value, Math.PI / 2);
        assert.equal(shader.uniforms.gridRelief.value, 0);
        await runtime.destroy(); mesh.geometry.dispose(); original.dispose();
    }
});

test('mineral relief uses explicit gradients without differentiating filtered noise', async () => {
    for (const preset of ['stone', 'dirt']) {
        for (const lit of [true, false]) {
            const original = lit ? new THREE.MeshStandardMaterial() : new THREE.MeshBasicMaterial();
            const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
            const component = makeComponent({ mode: 'surface-shader', shaderPreset: preset });
            const harness = makeContext(component, { id: preset, mesh }, { allowCustomShaders: false });
            const runtime = new MaterialSurfaceComponentRuntime(harness.context);
            await runtime.start();
            const source = THREE.ShaderLib[lit ? 'standard' : 'basic'];
            const shader = { uniforms: {}, vertexShader: source.vertexShader, fragmentShader: source.fragmentShader };
            mesh.material.onBeforeCompile(shader, {});
            const main = shader.fragmentShader.slice(shader.fragmentShader.indexOf('void main()'));
            assert.doesNotMatch(main, /gridNaturalNormal\(/, 'filtered noise must never enter the screen-differentiated height path');
            if (lit) assert.match(main, /dot\(gridSurfaceGradient, dFdx\(gridLocalPosition\)\)/);
            else assert.doesNotMatch(main, /gridNaturalNormalGradient\(/, 'unlit fallback has no normal perturbation');
            const version = mesh.material.version;
            harness.setComponent(makeComponent({ ...component.properties, shaderRelief: 0, shaderRotation: 90, shaderScale: 4 }));
            await runtime.update();
            assert.equal(mesh.material.version, version, 'relief and coordinate changes stay uniform-only');
            assert.equal(shader.uniforms.gridRelief.value, 0);
            assert.equal(shader.uniforms.gridScale.value, 4);
            assert.equal(shader.uniforms.gridRotation.value, Math.PI / 2);
            runtime.destroy();
            assert.equal(mesh.material, original);
            mesh.geometry.dispose(); original.dispose();
        }
    }
});

test('water sheen runs after lighting only on lit materials and is removed when changing presets', async () => {
    for (const [Material, library] of [
        [THREE.MeshStandardMaterial, 'standard'], [THREE.MeshPhysicalMaterial, 'physical'],
        [THREE.MeshPhongMaterial, 'phong'], [THREE.MeshLambertMaterial, 'lambert'],
        [THREE.MeshBasicMaterial, 'basic']
    ]) {
        const original = new Material();
        const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), original);
        const component = makeComponent({ mode: 'surface-shader', shaderPreset: 'water' });
        const harness = makeContext(component, { id: 'water', mesh }, { allowCustomShaders: false });
        const runtime = new MaterialSurfaceComponentRuntime(harness.context);
        await runtime.start();
        const compile = () => {
            const source = THREE.ShaderLib[library];
            const shader = { uniforms: {}, vertexShader: source.vertexShader, fragmentShader: source.fragmentShader };
            mesh.material.onBeforeCompile(shader, {});
            return shader;
        };
        const shader = compile();
        const sheen = MATERIAL_SURFACE_SHADER_PRESETS.water.lightingBody;
        if (library === 'basic') {
            assert.ok(!shader.fragmentShader.includes(sheen), 'unlit shader cannot reference lit-only view/normal variables');
            assert.match(shader.fragmentShader, /outgoingLight \*= mix/);
        } else {
            const position = shader.fragmentShader.indexOf(sheen);
            assert.ok(position > shader.fragmentShader.indexOf('#include <lights_fragment_end>'));
            assert.ok(position < shader.fragmentShader.indexOf('#include <opaque_fragment>'));
        }
        const waterKey = mesh.material.customProgramCacheKey();
        assert.ok(waterKey.includes('waterView'), 'lighting source participates in the program key');
        harness.setComponent(makeComponent({ ...component.properties, shaderPreset: 'wood' }));
        await runtime.update();
        assert.notEqual(mesh.material.customProgramCacheKey(), waterKey);
        assert.ok(!compile().fragmentShader.includes(sheen));
        runtime.destroy();
        assert.equal(mesh.material, original);
        mesh.geometry.dispose(); original.dispose();
    }
});

test('procedural palette, scale, speed and intensity update uniforms without program churn', async () => {
    const original = new THREE.MeshStandardMaterial();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
    const component = makeComponent({ mode: 'surface-shader', shaderPreset: 'plasma' });
    const harness = makeContext(component, { id: 'tunable', mesh }, { allowCustomShaders: false });
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();
    const material = mesh.material;
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.standard.vertexShader,
        fragmentShader: THREE.ShaderLib.standard.fragmentShader };
    material.onBeforeCompile(shader, {});
    const hook = material.onBeforeCompile, key = material.customProgramCacheKey(), version = material.version;
    harness.setComponent(makeComponent({ ...component.properties, shaderScale: 3, shaderSpeed: 2,
        shaderColorA: '#ff4400', shaderColorB: '#ffdd88', shaderIntensity: 0.6 }));
    await runtime.update();
    runtime.updateFrame(0.125);
    assert.equal(material.onBeforeCompile, hook);
    assert.equal(material.customProgramCacheKey(), key);
    assert.equal(material.version, version);
    assert.deepEqual([shader.uniforms.gridScale.value, shader.uniforms.gridIntensity.value,
        shader.uniforms.gridTime.value, shader.uniforms.gridDeltaTime.value], [3, 0.6, 0.25, 0.25]);
    assert.ok(shader.uniforms.gridColorA.value.equals(new THREE.Color('#ff4400')));
    harness.setComponent(makeComponent({ ...harness.context.getComponent().properties, shaderSpeed: 0 }));
    await runtime.update(); runtime.updateFrame(0.125);
    assert.equal(shader.uniforms.gridTime.value, 0);
    assert.equal(shader.uniforms.gridDeltaTime.value, 0);
    // Preset changes do need a new program, unlike the controls above.
    harness.setComponent(makeComponent({ ...component.properties, shaderPreset: 'marble' }));
    await runtime.update();
    assert.notEqual(material.customProgramCacheKey(), key);
    assert.ok(material.version > version);
    await runtime.destroy(); mesh.geometry.dispose(); original.dispose();
});

function makeComponent(properties, id = 'material-surface-1') {
    return {
        id,
        type: 'material-surface',
        version: definition.version,
        enabled: true,
        properties: { ...defaults, ...properties }
    };
}

function makeContext(component, object, { allowCustomShaders = true } = {}) {
    let current = component;
    let customShadersAllowed = allowCustomShaders;
    const statuses = [];
    const releases = [];
    const resolutions = [];
    const listeners = new Map();
    const modules = {
        get(id) {
            if (id !== 'core.storage') return null;
            return {
                api: {
                    async getUserSettings() {
                        return { allowCustomShaders: customShadersAllowed };
                    }
                }
            };
        },
        on(event, handler) {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(handler);
        },
        off(event, handler) {
            listeners.get(event)?.delete(handler);
        }
    };
    const context = {
        grid: { modules },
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
        },
        setCustomShaderPermission(value) {
            customShadersAllowed = value === true;
            for (const handler of [...(listeners.get('settings:changed') || [])]) {
                handler({ key: 'allowCustomShaders', value: customShadersAllowed });
            }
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
    assert.equal(definition.version, 3);
    assert.equal(defaults.mode, 'standard');
    assert.deepEqual(
        definition.propertySchema.mode.options.map((option) => option.value),
        ['standard', 'surface-shader']
    );
    assert.deepEqual(
        definition.propertySchema.shaderPreset.options.map((option) => option.value),
        Object.keys(MATERIAL_SURFACE_SHADER_PRESETS)
    );
    for (const input of [
        'gridTime', 'gridDeltaTime', 'gridIntensity', 'gridLocalPosition', 'gridUv'
    ]) {
        assert.match(definition.propertySchema.shaderFragmentBody.description, new RegExp(input));
    }
});

test('material surface v1 migrates to standard mode and custom statements are bounded', () => {
    const registry = new ComponentRegistry();
    registry.register(definition);
    const legacy = {
        id: 'legacy-surface',
        type: 'material-surface',
        version: 1,
        enabled: true,
        properties: {
            tint: '#123456',
            opacity: 0.75,
            mode: 'surface-shader',
            shaderPreset: 'pulse',
            shaderIntensity: 4,
            shaderFragmentBody: 'outgoingLight = vec3(0.0);'
        }
    };
    const migrated = registry.prepare(legacy, 'object');
    assert.equal(migrated.errors.length, 0);
    assert.equal(migrated.migrated, true);
    assert.equal(migrated.component.version, 3);
    assert.equal(migrated.component.properties.mode, 'standard');
    // v2 -> v3 must leave a saved record looking exactly as it did: no slot
    // selectors means every material, and both replace flags off keeps the
    // multiply/add behaviour.
    assert.deepEqual(migrated.component.properties.materialSlots, []);
    assert.equal(migrated.component.properties.overrideBaseColor, false);
    assert.equal(migrated.component.properties.overrideEmissive, false);
    assert.equal(migrated.component.properties.shaderPreset, 'custom');
    assert.equal(migrated.component.properties.shaderIntensity, 1);
    assert.equal(migrated.component.properties.shaderFragmentBody, '');
    assert.equal(migrated.component.properties.tint, '#123456');
    assert.equal(migrated.component.properties.opacity, 0.75);

    const errorsFor = (shaderFragmentBody) => registry.prepare({
        ...migrated.component,
        properties: { ...migrated.component.properties, mode: 'surface-shader', shaderFragmentBody }
    }, 'object').errors.map((error) => error.message).join('; ');
    assert.match(errorsFor('x'.repeat(MAX_MATERIAL_SHADER_SOURCE_LENGTH + 1)), /at most 4096/);
    assert.match(errorsFor('void main() { outgoingLight = vec3(1.0); }'), /main/);
    assert.match(errorsFor('#define BRIGHT 1\noutgoingLight *= float(BRIGHT);'), /preprocessor/);
    assert.match(errorsFor('for (int i = 0; i < 2; i++) outgoingLight *= 0.9;'), /loops/);
    assert.match(errorsFor('while (gridTime > 0.0) { break; }'), /loops/);
    assert.match(errorsFor('do { outgoingLight *= 0.9; } while (false);'), /loops/);
    assert.match(errorsFor('return;'), /exit/);
    assert.match(errorsFor('ret\\\nurn;'), /exit/);
    assert.match(errorsFor('discard;'), /exit/);
    assert.match(errorsFor('gl_FragColor = vec4(1.0);'), /framebuffer/);
    assert.match(errorsFor('gl_Frag\\\nColor = vec4(1.0);'), /framebuffer/);
    assert.match(errorsFor('gl_FragDepthEXT = 0.5;'), /framebuffer/);
    assert.match(errorsFor('pc_fragColor = vec4(1.0);'), /framebuffer/);
    assert.match(errorsFor('} outgoingLight = vec3(0.0); {'), /balanced/);
    assert.match(errorsFor('if (gridTime > 0.0) { outgoingLight *= 0.5;'), /balanced/);
    assert.equal(errorsFor('if (gridTime > 0.0) { outgoingLight *= 0.5; }'), '');
    assert.equal(errorsFor('// for and main are harmless in comments\noutgoingLight *= 1.1;'), '');
});

test('surface shader injects after authored hooks, caches by source, and updates uniforms', async () => {
    const original = new THREE.MeshStandardMaterial({ color: '#ffffff' });
    original.onBeforeCompile = (shader) => {
        shader.fragmentShader = shader.fragmentShader.replace(
            'void main()',
            '// authored material hook\nvoid main()'
        );
    };
    original.customProgramCacheKey = () => 'authored-key';
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
    const component = makeComponent({
        mode: 'surface-shader',
        shaderPreset: 'pulse',
        shaderIntensity: 1.5,
        shaderFragmentBody: 'outgoingLight += vec3(gridIntensity * 0.01);'
    });
    const harness = makeContext(component, { id: 'shader-host', mesh });
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();

    const override = mesh.material;
    const shader = {
        uniforms: {},
        vertexShader: `
void main() {
    vec3 transformed = position;
    #include <project_vertex>
}`,
        fragmentShader: `
void main() {
    vec4 diffuseColor = vec4(1.0);
    vec3 outgoingLight = vec3(1.0);
    #include <opaque_fragment>
}`
    };
    override.onBeforeCompile(shader, {});
    assert.match(shader.fragmentShader, /authored material hook/);
    assert.match(shader.fragmentShader, /float gridPulse/);
    assert.match(shader.fragmentShader, /outgoingLight \+= vec3\(gridIntensity \* 0\.01\)/);
    assert.ok(
        shader.fragmentShader.indexOf('outgoingLight +=')
        < shader.fragmentShader.indexOf('#include <opaque_fragment>')
    );
    assert.match(shader.vertexShader, /vGridMaterialLocalPosition = transformed/);
    assert.match(shader.vertexShader, /vGridMaterialUv = uv/);
    assert.deepEqual(
        [shader.uniforms.gridTime.value, shader.uniforms.gridDeltaTime.value,
            shader.uniforms.gridIntensity.value],
        [0, 0, 1.5]
    );
    const firstCacheKey = override.customProgramCacheKey();
    assert.match(firstCacheKey, /^\["grid-material-surface-v7","authored-key","pulse",/);

    runtime.updateFrame(0.125);
    assert.deepEqual(
        [shader.uniforms.gridTime.value, shader.uniforms.gridDeltaTime.value],
        [0.125, 0.125]
    );

    const before = JSON.stringify(harness.context.getComponent());
    harness.setComponent(makeComponent({
        ...component.properties,
        shaderIntensity: 2.25,
        shaderFragmentBody: 'outgoingLight *= 0.75;'
    }));
    await runtime.update(harness.context.getComponent(), before);
    assert.notEqual(override.customProgramCacheKey(), firstCacheKey);

    const nextShader = {
        uniforms: {},
        vertexShader: shader.vertexShader.replace(
            /\/\/ GRID material surface inputs[\s\S]*?void main\(\)/,
            'void main()'
        ).replace(
            /vGridMaterialLocalPosition = transformed;[\s\S]*?#include <project_vertex>/,
            '#include <project_vertex>'
        ),
        fragmentShader: `
void main() {
    vec4 diffuseColor = vec4(1.0);
    vec3 outgoingLight = vec3(1.0);
    #include <opaque_fragment>
}`
    };
    override.onBeforeCompile(nextShader, {});
    assert.match(nextShader.fragmentShader, /outgoingLight \*= 0\.75/);
    assert.equal(nextShader.uniforms.gridIntensity.value, 2.25);

    const standardBefore = JSON.stringify(harness.context.getComponent());
    harness.setComponent(makeComponent({ ...harness.context.getComponent().properties, mode: 'standard' }));
    await runtime.update(harness.context.getComponent(), standardBefore);
    assert.equal(override.onBeforeCompile, original.onBeforeCompile);
    assert.equal(override.customProgramCacheKey, original.customProgramCacheKey);

    runtime.destroy();
    assert.equal(mesh.material, original);
    mesh.geometry.dispose();
    original.dispose();
});

test('custom shader source is locally blocked without hiding presets or erasing authored data', async () => {
    const customSource = 'outgoingLight += vec3(0.123);';
    const component = makeComponent({
        mode: 'surface-shader',
        shaderPreset: 'pulse',
        shaderFragmentBody: customSource
    });
    const original = new THREE.MeshStandardMaterial();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
    const harness = makeContext(component, { id: 'shader-consent-host', mesh }, {
        allowCustomShaders: false
    });
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();

    const compile = () => {
        const shader = {
            uniforms: {},
            vertexShader: `void main() {
    vec3 transformed = position;
    #include <project_vertex>
}`,
            fragmentShader: `void main() {
    vec4 diffuseColor = vec4(1.0);
    vec3 outgoingLight = vec3(1.0);
    #include <opaque_fragment>
}`
        };
        mesh.material.onBeforeCompile(shader, {});
        return shader.fragmentShader;
    };

    const blockedShader = compile();
    assert.match(blockedShader, /float gridPulse/, 'the built-in preset remains available');
    assert.doesNotMatch(blockedShader, /0\.123/, 'authored GLSL is not executed without local consent');
    assert.equal(harness.context.getComponent().properties.shaderFragmentBody, customSource,
        'the authored component data remains intact');
    assert.equal(harness.statuses.at(-1).state, 'warning');
    assert.match(harness.statuses.at(-1).message, /Settings > Graphics > Visual Effects/);

    harness.setCustomShaderPermission(true);
    assert.match(compile(), /0\.123/, 'enabling the local setting activates the retained source');
    assert.deepEqual(harness.statuses.at(-1), { state: 'ready', message: '' });

    const hookAfterConsent = mesh.material.onBeforeCompile;
    runtime.destroy();
    harness.setCustomShaderPermission(false);
    assert.equal(mesh.material, original);
    assert.equal(mesh.material.onBeforeCompile, original.onBeforeCompile);
    assert.notEqual(hookAfterConsent, original.onBeforeCompile);
    mesh.geometry.dispose();
    original.dispose();
});

test('surface shader cache keys retain complete source and cannot alias old 32-bit collisions', async () => {
    const firstSource = '//u9e\noutgoingLight*=1.;';
    const secondSource = '//122n0\noutgoingLight*=1.;';
    const legacyHash = (source) => {
        const value = `custom\u0000${source}`;
        let hash = 2166136261;
        for (let index = 0; index < value.length; index++) {
            hash ^= value.charCodeAt(index);
            hash = Math.imul(hash, 16777619);
        }
        return hash >>> 0;
    };
    assert.equal(legacyHash(firstSource), legacyHash(secondSource),
        'fixture demonstrates the removed 32-bit collision');

    const original = new THREE.MeshStandardMaterial();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
    const component = makeComponent({
        mode: 'surface-shader',
        shaderPreset: 'custom',
        shaderFragmentBody: firstSource
    });
    const harness = makeContext(component, { id: 'shader-key-host', mesh });
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();
    const firstKey = mesh.material.customProgramCacheKey();
    assert.match(firstKey, /u9e/);

    harness.setComponent(makeComponent({
        ...component.properties,
        shaderFragmentBody: secondSource
    }));
    await runtime.update();
    const secondKey = mesh.material.customProgramCacheKey();
    assert.match(secondKey, /122n0/);
    assert.notEqual(secondKey, firstKey);

    runtime.destroy();
    mesh.geometry.dispose();
    original.dispose();
});

test('surface shader reaches late meshes and teardown restores exact material pointers', async () => {
    const root = new THREE.Group();
    const original = new THREE.MeshStandardMaterial();
    const first = new THREE.Mesh(new THREE.BoxGeometry(), original);
    root.add(first);
    const component = makeComponent({ mode: 'surface-shader', shaderPreset: 'hologram' });
    const harness = makeContext(component, { id: 'late-shader-host', mesh: root });
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();

    const firstOverride = first.material;
    assert.notEqual(firstOverride, original);
    assert.match(firstOverride.customProgramCacheKey(), /grid-material-surface-v7/);
    assert.match(firstOverride.customProgramCacheKey(), /hologram/);

    const lateOriginal = new THREE.MeshBasicMaterial();
    const late = new THREE.Mesh(new THREE.SphereGeometry(), lateOriginal);
    root.add(late);
    runtime.updateFrame(0.016);
    assert.notEqual(late.material, lateOriginal);
    assert.match(late.material.customProgramCacheKey(), /grid-material-surface-v7/);
    assert.match(late.material.customProgramCacheKey(), /hologram/);

    let firstDisposals = 0;
    let lateDisposals = 0;
    firstOverride.addEventListener('dispose', () => firstDisposals++);
    late.material.addEventListener('dispose', () => lateDisposals++);
    runtime.destroy();
    runtime.destroy();
    assert.equal(first.material, original);
    assert.equal(late.material, lateOriginal);
    assert.deepEqual([firstDisposals, lateDisposals], [1, 1]);

    first.geometry.dispose();
    late.geometry.dispose();
    original.dispose();
    lateOriginal.dispose();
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
