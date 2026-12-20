// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    PostProcessAssetManager,
    ShaderAssetManager,
    compileShaderAssetPlan,
    hashPostProcessAsset,
    hashShaderAsset,
    normalizePostProcessAsset,
    normalizeShaderAsset
} from '../src/modules/core/scene/ShaderAssetManager.js';
import {
    ShaderAssetComponentRuntime,
    createShaderAssetComponentDefinition
} from '../src/modules/core/components/builtins/ShaderAssetComponent.js';
import { PostProcessStackComponentRuntime } from '../src/modules/core/components/builtins/RenderingFamilyComponents.js';

function shaderAsset(overrides = {}) {
    return {
        version: 1,
        name: 'Pulse',
        stage: 'surface',
        vertexBody: 'transformed.y += uStrength;',
        fragmentBody: 'outgoingLight *= 1.0 + uStrength;',
        uniforms: [{ name: 'uStrength', type: 'float', default: 0.25, min: 0, max: 2 }],
        materialSlots: [],
        compatibility: 'three-0.160',
        fallback: 'original',
        ...overrides
    };
}

/**
 * Authored GLSL only compiles for a user who enabled Custom shaders, so every
 * runtime harness has to say which way that local consent is set.
 */
function moduleFor(id, sceneModule, { allowCustomShaders = true } = {}) {
    if (id === 'core.scene') return sceneModule;
    if (id === 'core.storage') {
        return { api: { getUserSettings: async () => ({ allowCustomShaders }) } };
    }
    return null;
}

test('shader assets normalize bounded source, uniform defaults, selectors, and compatibility', () => {
    const asset = normalizeShaderAsset(shaderAsset({
        materialSlots: ['Mesh[0]#0', { path: 'Mesh[0]', materialIndex: 0 }]
    }));
    assert.equal(asset.uniforms[0].default, 0.25);
    assert.equal(asset.materialSlots.length, 2);
    assert.equal(compileShaderAssetPlan(asset).stage, 'surface');
    assert.throws(() => normalizeShaderAsset(shaderAsset({
        fragmentBody: 'for (int i = 0; i < 2; i++) {}'
    })), /cannot contain loops/);
    assert.throws(() => compileShaderAssetPlan(shaderAsset({
        compatibility: 'future-renderer'
    })), /Unsupported shader compatibility/);
});

test('normalizing an already-normalized shader asset changes nothing', async () => {
    // The component normalizes before registering and compileShaderAssetPlan
    // normalizes again, so a non-idempotent pass silently rewrote the asset.
    const authored = shaderAsset({
        uniforms: [
            { name: 'uFree', type: 'float' },
            { name: 'uBound', type: 'float', min: 0, max: 2 },
            { name: 'uTint', type: 'color', default: '#ff8800' }
        ]
    });
    const once = normalizeShaderAsset(authored);
    const twice = normalizeShaderAsset(once);
    assert.deepEqual(twice, once, 'normalization must be idempotent');

    const free = once.uniforms.find((uniform) => uniform.name === 'uFree');
    assert.equal(free.min, null, 'an undeclared bound stays undeclared');
    assert.equal(normalizeShaderAsset(once).uniforms[0].min, null,
        'Number(null) is a finite 0, which used to clamp an unranged uniform');
    const bound = once.uniforms.find((uniform) => uniform.name === 'uBound');
    assert.deepEqual([bound.min, bound.max], [0, 2], 'a declared bound survives');

    // A drifting hash would break every expectedHash pin on the second pass.
    assert.equal(await hashShaderAsset(authored), await hashShaderAsset(once));
});

test('shader-material runtime consumes a content-addressed plan and restores inherited hooks exactly', async () => {
    const manager = new ShaderAssetManager({
        compiler: async (asset) => compileShaderAssetPlan(asset)
    });
    const sceneModule = {
        api: {
            registerShaderAsset: (...args) => manager.register(...args),
            getShaderDiagnostics: () => manager.getDiagnostics()
        }
    };
    const inherited = () => {};
    const material = new THREE.MeshStandardMaterial();
    material.onBeforeCompile = inherited;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
    mesh.name = 'Mesh';
    const root = new THREE.Group();
    root.add(mesh);
    const component = {
        id: 'shader-component',
        properties: {
            enabled: true,
            expectedHash: '',
            materialSlots: [],
            uniforms: { uStrength: 0.75 },
            asset: shaderAsset()
        }
    };
    const statuses = [];
    const context = {
        component,
        object: { id: 'object-1', mesh: root },
        getComponent: () => component,
        grid: { modules: { get: (id) => moduleFor(id, sceneModule) } },
        setStatus: (...args) => statuses.push(args),
        releaseAsset() {}
    };
    const runtime = new ShaderAssetComponentRuntime(context);
    assert.equal(await runtime.start(), true);
    assert.notEqual(material.onBeforeCompile, inherited);
    assert.equal(runtime.getEditorState().materialSlots, 1);

    const shader = {
        vertexShader: 'void main() { vec3 transformed = vec3(0.0); vec2 uv = vec2(0.0); #include <project_vertex> }',
        fragmentShader: 'void main() { vec3 outgoingLight = vec3(1.0); vec4 diffuseColor = vec4(1.0); #include <opaque_fragment> }',
        uniforms: {}
    };
    material.onBeforeCompile(shader, null);
    assert.match(shader.vertexShader, /transformed\.y \+= uStrength/);
    assert.match(shader.fragmentShader, /outgoingLight \*= 1\.0 \+ uStrength/);
    assert.equal(shader.uniforms.uStrength.value, 0.75);
    runtime.updateFrame(0.125);
    assert.equal(shader.uniforms.gridShaderTime.value, 0.125);
    assert.equal(statuses.at(-1)[0], 'ready');

    await runtime.destroy();
    assert.equal(material.onBeforeCompile, inherited);
    assert.equal(manager.getDiagnostics().assets.length, 0);
    mesh.geometry.dispose();
    material.dispose();
    manager.destroy();
});

test('shader-material layers compose and survive out-of-order owner teardown', async () => {
    const manager = new ShaderAssetManager({
        compiler: async (asset) => compileShaderAssetPlan(asset)
    });
    const sceneModule = { api: {
        registerShaderAsset: (...args) => manager.register(...args),
        getShaderDiagnostics: () => manager.getDiagnostics()
    } };
    const inherited = () => {};
    const material = new THREE.MeshStandardMaterial();
    material.onBeforeCompile = inherited;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
    mesh.name = 'Mesh';
    const root = new THREE.Group();
    root.add(mesh);
    const makeRuntime = (id, axis, uniform, blend) => {
        const component = {
            id,
            properties: {
                enabled: true,
                expectedHash: '',
                materialSlots: [],
                uniforms: { [uniform]: 0.5 },
                asset: shaderAsset({
                    name: id,
                    blend,
                    vertexBody: `transformed.${axis} += ${uniform};`,
                    fragmentBody: 'outgoingLight *= 1.0;',
                    uniforms: [{ name: uniform, type: 'float', default: 0.25 }]
                })
            }
        };
        return new ShaderAssetComponentRuntime({
            component,
            object: { id: 'object-1', mesh: root },
            getComponent: () => component,
            grid: { modules: { get: (id) => moduleFor(id, sceneModule) } },
            setStatus() {},
            releaseAsset() {}
        });
    };
    const first = makeRuntime('shader-a', 'x', 'uA', 'additive');
    const second = makeRuntime('shader-b', 'z', 'uB', 'multiply');
    assert.equal(await first.start(), true);
    assert.equal(await second.start(), true);
    const composedHook = material.onBeforeCompile;
    assert.notEqual(composedHook, inherited);

    const shader = () => ({
        vertexShader: 'void main() { vec3 transformed = vec3(0.0); vec2 uv = vec2(0.0); #include <project_vertex> }',
        fragmentShader: 'void main() { vec3 outgoingLight = vec3(1.0); vec4 diffuseColor = vec4(1.0); #include <opaque_fragment> }',
        uniforms: {}
    });
    const both = shader();
    material.onBeforeCompile(both, null);
    assert.match(both.vertexShader, /transformed\.x \+= uA/);
    assert.match(both.vertexShader, /transformed\.z \+= uB/);

    await first.destroy();
    assert.equal(material.onBeforeCompile, composedHook,
        'removing the older layer keeps the shared compositor installed');
    const remaining = shader();
    assert.doesNotThrow(() => material.onBeforeCompile(remaining, null));
    assert.doesNotMatch(remaining.vertexShader, /transformed\.x \+= uA/);
    assert.match(remaining.vertexShader, /transformed\.z \+= uB/);
    assert.equal(material.blending, THREE.MultiplyBlending);

    await second.destroy();
    assert.equal(material.onBeforeCompile, inherited);
    assert.equal(material.transparent, false);
    assert.equal(manager.getDiagnostics().assets.length, 0);
    mesh.geometry.dispose();
    material.dispose();
    manager.destroy();
});

test('shader-material definition is authored state with explicitly local runtime', () => {
    const definition = createShaderAssetComponentDefinition();
    assert.equal(definition.type, 'shader-material');
    assert.equal(definition.replication.runtime, 'local-only');
    assert.deepEqual(definition.validate({ properties: { asset: shaderAsset() } }), []);
});

test('post-process assets are content addressed, reusable, and instance overrides stay transient', async () => {
    const raw = {
        name: 'Cinematic grade',
        passes: [
            { id: 'grade', effect: 'sepia', intensity: 0.8, fusionGroup: 'color' },
            { id: 'outline', effect: 'outline', inputs: ['depth', 'normal'], resolutionScale: 0.5 }
        ]
    };
    const normalized = normalizePostProcessAsset(raw);
    const hash = await hashPostProcessAsset(raw);
    const manager = new PostProcessAssetManager();
    const first = await manager.register(raw, { expectedHash: hash });
    const second = await manager.register(normalized);
    assert.equal(first.hash, second.hash);
    assert.equal(manager.getDiagnostics()[0].refs, 2);
    const instance = first.createInstance({ intensityScale: 0.5, disabledPasses: ['outline'] });
    assert.equal(instance[0].intensity, 0.4);
    assert.equal(instance[1].enabled, false);
    assert.equal(first.asset.passes[1].enabled, true);
    first.release();
    second.release();
    assert.deepEqual(manager.getDiagnostics(), []);
});

test('post-process component instantiates reusable assets through the shared renderer budget', async () => {
    const assets = new PostProcessAssetManager();
    const applied = [];
    let resets = 0;
    let registeredCost = null;
    const sceneModule = {
        renderer: { domElement: { width: 800, height: 450 } },
        api: {
            registerPostProcessAsset: (...args) => assets.register(...args),
            applyPostProcessStack(_owner, passes) {
                applied.push(structuredClone(passes));
                return { total: passes.length, active: passes.length, failures: [] };
            },
            resetPostProcessStack() { resets++; return true; },
            getPostProcessStackStatus() {
                return { passes: applied.at(-1) || [], requirements: [], renderer: {} };
            },
            getRenderFeatureManager() {
                return {
                    register(_owner, feature) {
                        registeredCost = feature.cost;
                        feature.apply();
                        return {
                            getStatus: () => ({ active: true, reason: 'active' }),
                            update(patch) { registeredCost = patch.cost; patch.apply(); return true; },
                            destroy() { feature.suspend(); return true; }
                        };
                    }
                };
            }
        }
    };
    const component = {
        id: 'post-stack-1',
        properties: {
            enabled: true,
            priority: 2,
            asset: {
                name: 'Reusable stack',
                passes: [
                    {
                        id: 'grade', effect: 'sepia', intensity: 0.8,
                        resolutionScale: 0.5
                    },
                    { id: 'outline', effect: 'outline', inputs: ['depth', 'normal'] }
                ]
            },
            expectedHash: '',
            intensityScale: 0.5,
            disabledPasses: ['outline'],
            passes: []
        }
    };
    const context = {
        component,
        getComponent: () => component,
        setStatus() {},
        grid: { modules: { get: (id) => id === 'core.scene' ? sceneModule : null } }
    };
    const runtime = new PostProcessStackComponentRuntime(context);
    assert.equal(await runtime.start(), true);
    assert.equal(applied.at(-1)[0].intensity, 0.4);
    assert.equal(applied.at(-1)[1].enabled, false);
    assert.equal(registeredCost.postPasses, 1);
    // Two full-size composer buffers plus the active half-resolution target.
    assert.equal(registeredCost.textureBytes, 800 * 450 * 8 * (2 + 0.25));
    assert.match(runtime.getEditorState().assetHash, /^[a-f0-9]{64}$/);
    runtime.destroy();
    assert.ok(resets >= 1);
    assert.deepEqual(assets.getDiagnostics(), []);
});

function consentHarness({ allowCustomShaders, asset = shaderAsset(), materialSlots = [] } = {}) {
    const manager = new ShaderAssetManager({
        compiler: async (value) => compileShaderAssetPlan(value)
    });
    const sceneModule = {
        api: {
            registerShaderAsset: (...args) => manager.register(...args),
            getShaderDiagnostics: () => manager.getDiagnostics()
        }
    };
    const inherited = () => {};
    const material = new THREE.MeshStandardMaterial();
    material.onBeforeCompile = inherited;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
    mesh.name = 'Mesh';
    const root = new THREE.Object3D();
    root.add(mesh);
    // A second, unrelated slot, so a test can tell whether a fallback stayed
    // inside the slots the shader actually targets.
    const otherMaterial = new THREE.MeshStandardMaterial();
    const otherMesh = new THREE.Mesh(new THREE.BoxGeometry(), otherMaterial);
    otherMesh.name = 'Other';
    root.add(otherMesh);
    const component = {
        id: 'shader-1',
        type: 'shader-material',
        properties: { asset, uniforms: {}, materialSlots }
    };
    const statuses = [];
    const runtime = new ShaderAssetComponentRuntime({
        component,
        object: { id: 'object-1', mesh: root },
        getComponent: () => component,
        grid: { modules: { get: (id) => moduleFor(id, sceneModule, { allowCustomShaders }) } },
        setStatus: (...args) => statuses.push(args),
        releaseAsset() {}
    });
    const cleanup = async () => {
        await runtime.destroy();
        mesh.geometry.dispose();
        material.dispose();
        otherMesh.geometry.dispose();
        otherMaterial.dispose();
        manager.destroy();
    };
    return { runtime, material, otherMaterial, inherited, statuses, component, cleanup };
}

test('authored shader source does not run without local Custom shaders consent', async () => {
    const blocked = consentHarness({ allowCustomShaders: false });
    await blocked.runtime.start();
    assert.equal(blocked.material.onBeforeCompile, blocked.inherited,
        'a viewer who has not opted in keeps their original material untouched');
    assert.equal(blocked.statuses.at(-1)[0], 'warning');
    assert.match(blocked.statuses.at(-1)[1], /Enable Custom shaders/);
    assert.equal(blocked.runtime.getEditorState().customBlocked, true);
    // The authored source is preserved, so consent needs no edit to the world.
    assert.match(blocked.component.properties.asset.fragmentBody, /outgoingLight/);
    await blocked.cleanup();

    const allowed = consentHarness({ allowCustomShaders: true });
    await allowed.runtime.start();
    assert.notEqual(allowed.material.onBeforeCompile, allowed.inherited,
        'the same asset compiles once the local setting is on');
    assert.equal(allowed.runtime.getEditorState().customBlocked, false);
    assert.equal(allowed.statuses.at(-1)[0], 'ready');
    await allowed.cleanup();
});

test('a blocked shader honours the asset’s declared fallback', async () => {
    const harness = consentHarness({
        allowCustomShaders: false,
        asset: shaderAsset({ fallback: 'hidden' })
    });
    await harness.runtime.start();
    assert.equal(harness.material.visible === false || harness.material.opacity === 0, true,
        'a hidden fallback still hides the surface when consent is missing');
    await harness.cleanup();
});

test('a hidden fallback stays inside the slots the shader targets', async () => {
    const hidden = (material) => material.visible === false || material.opacity === 0;

    // Targeted at one slot: a viewer without consent must lose that surface
    // only, not the whole object.
    const scoped = consentHarness({
        allowCustomShaders: false,
        asset: shaderAsset({ fallback: 'hidden' }),
        materialSlots: ['Mesh[0]#0']
    });
    await scoped.runtime.start();
    assert.equal(hidden(scoped.material), true, 'the targeted slot is hidden');
    assert.equal(hidden(scoped.otherMaterial), false,
        'an untargeted slot must not disappear for viewers without consent');
    await scoped.cleanup();

    // Declared on the asset rather than the instance, same expectation.
    const declared = consentHarness({
        allowCustomShaders: false,
        asset: shaderAsset({ fallback: 'hidden', materialSlots: ['Mesh[0]#0'] })
    });
    await declared.runtime.start();
    assert.equal(hidden(declared.material), true);
    assert.equal(hidden(declared.otherMaterial), false);
    await declared.cleanup();

    // No selectors anywhere still means every material.
    const everything = consentHarness({
        allowCustomShaders: false,
        asset: shaderAsset({ fallback: 'hidden' })
    });
    await everything.runtime.start();
    assert.equal(hidden(everything.material), true);
    assert.equal(hidden(everything.otherMaterial), true);
    await everything.cleanup();
});

test('consent is unreadable-safe and only gates assets that carry source', async () => {
    // A storage module that throws must fail closed rather than compile.
    const manager = new ShaderAssetManager({
        compiler: async (value) => compileShaderAssetPlan(value)
    });
    const sceneModule = {
        api: {
            registerShaderAsset: (...args) => manager.register(...args),
            getShaderDiagnostics: () => manager.getDiagnostics()
        }
    };
    const material = new THREE.MeshStandardMaterial();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
    mesh.name = 'Mesh';
    const root = new THREE.Object3D();
    root.add(mesh);
    const component = {
        id: 'shader-2', type: 'shader-material',
        properties: { asset: shaderAsset(), uniforms: {} }
    };
    const runtime = new ShaderAssetComponentRuntime({
        component,
        object: { id: 'object-1', mesh: root },
        getComponent: () => component,
        grid: {
            modules: {
                get: (id) => id === 'core.scene' ? sceneModule : (id === 'core.storage'
                    ? { api: { getUserSettings: async () => { throw new Error('nope'); } } }
                    : null)
            }
        },
        setStatus() {},
        releaseAsset() {}
    });
    await runtime.start();
    assert.equal(runtime.allowCustomShaders, false, 'unreadable consent is treated as refused');
    assert.equal(runtime.getEditorState().customBlocked, true);
    await runtime.destroy();

    // An asset with no authored GLSL has nothing to consent to.
    const empty = consentHarness({
        allowCustomShaders: false,
        asset: shaderAsset({ vertexBody: '', fragmentBody: '' })
    });
    await empty.runtime.start();
    assert.equal(empty.runtime.getEditorState().customBlocked, false,
        'a sourceless asset is not gated');
    await empty.cleanup();

    mesh.geometry.dispose();
    material.dispose();
    manager.destroy();
});

test('the shader asset and its uniforms are authored as forms, not JSON', () => {
    const { propertySchema } = createShaderAssetComponentDefinition();
    assert.equal(propertySchema.asset.type, 'struct');
    assert.equal(propertySchema.uniforms.editor, 'shader-uniforms');
    for (const [key, schema] of Object.entries(propertySchema)) {
        assert.notEqual(schema.type, 'any', `${key} still renders as a JSON textarea`);
        assert.ok(schema.label, `${key} has no label`);
    }

    const declarations = propertySchema.asset.fields.uniforms;
    assert.equal(declarations.type, 'list');
    assert.equal(declarations.maxItems, 32, 'matches SHADER_ASSET_LIMITS.maxUniforms');
    const fields = declarations.items.fields;
    assert.deepEqual(
        fields.type.options.map((option) => option.value),
        ['float', 'integer', 'boolean', 'vector2', 'vector3', 'vector4', 'color', 'texture']
    );
    // The default control follows the sibling type rather than being free JSON.
    assert.equal(fields.default.type, 'conditional');
    assert.deepEqual(fields.default.when, { property: 'type', equals: 'texture' });
    assert.equal(fields.default.then.type, 'asset');
    assert.equal(fields.min.visibleWhen.oneOf.includes('float'), true);
});
