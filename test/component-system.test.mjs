// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { HookRegistry } from '../src/core/HookRegistry.js';
import * as THREE from 'three';

import {
    ComponentRegistry,
    cloneComponentInstances
} from '../src/modules/core/components/ComponentRegistry.js';
import {
    clearComponentClipboard,
    createComponentClipboardPayload,
    parseComponentClipboardPayload,
    readComponentClipboard,
    storeComponentClipboard
} from '../src/modules/core/components/ComponentClipboard.js';
import {
    ComponentRuntimeManager,
    resolveObjectInteraction
} from '../src/modules/core/components/ComponentRuntimeManager.js';
import {
    evaluateCurve,
    evaluateGradient,
    isValidCurve,
    isValidGradient,
    normalizeVector2,
    normalizeVector3,
    sanitizeCurve,
    sanitizeGradient
} from '../src/modules/core/components/PropertyValues.js';
import { ComponentEditor } from '../src/modules/core/ui/ComponentEditor.js';
import CoreComponents from '../src/modules/core/components/index.js';
import { createStoredComponentApi } from '../src/modules/core/inventory/StoredItemProperties.js';
import { BehaviorRegistry } from '../src/modules/core/components/BehaviorRegistry.js';
import { createInteractionComponentDefinition } from '../src/modules/core/components/builtins/InteractionComponent.js';
import { createTriggerComponentDefinition } from '../src/modules/core/components/builtins/TriggerComponent.js';
import { createBehaviorComponentDefinition } from '../src/modules/core/components/builtins/BehaviorComponent.js';
import {
    AudioSourceComponentRuntime,
    createAudioSourceComponentDefinition
} from '../src/modules/core/components/builtins/AudioSourceComponent.js';
import {
    createModelComponentDefinition,
    ModelComponentRuntime
} from '../src/modules/core/components/builtins/ModelComponent.js';
import {
    createSpaceLightingComponentDefinition,
    DEFAULT_SPACE_SUN_DIRECTION,
    SPACE_LIGHTING_DEFAULTS,
    SpaceLightingComponentRuntime
} from '../src/modules/core/components/builtins/SpaceLightingComponent.js';
import {
    classifySpaceSkyboxAsset,
    createSpaceSkyboxComponentDefinition,
    SpaceSkyboxComponentRuntime
} from '../src/modules/core/components/builtins/SpaceSkyboxComponent.js';
import {
    createSharedPlaybackReplication,
    createSharedPlaybackState
} from '../src/modules/core/components/SharedPlaybackReplication.js';
import {
    classifySpaceGridAsset,
    createSpaceGridComponentDefinition,
    normalizeTextureRepeat,
    spaceGridShaderSourceKey,
    SpaceGridComponentRuntime
} from '../src/modules/core/components/builtins/SpaceGridComponent.js';
import {
    createLightComponentDefinition,
    LightComponentRuntime
} from '../src/modules/core/components/builtins/LightComponent.js';
import {
    BillboardComponentRuntime,
    createBillboardComponentDefinition
} from '../src/modules/core/components/builtins/BillboardComponent.js';
import {
    constrainPlanarResizeScale,
    createResizableComponentDefinition,
    resolveObjectResizePolicy
} from '../src/modules/core/components/builtins/ResizableComponent.js';
import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import { INLINE_MODEL_PREVIEW_MAX_VERTICES } from '../src/modules/core/assets/ModelAssetLoader.js';
import {
    createSceneGridFloorMaterials,
    DEFAULT_SCENE_BACKGROUND_COLOR,
    DEFAULT_SCENE_ENVIRONMENT,
    DEFAULT_SCENE_GRID,
    DEFAULT_SCENE_LIGHTING
} from '../src/modules/core/scene/index.js';
import {
    compileShaderAssetPlan,
    ShaderAssetManager
} from '../src/modules/core/scene/ShaderAssetManager.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import { canModifySpaceComponents } from '../src/modules/core/ui/SpaceMap.js';

function waitForAsyncWork(turns = 8) {
    let promise = Promise.resolve();
    for (let index = 0; index < turns; index++) {
        promise = promise.then(() => new Promise((resolve) => setImmediate(resolve)));
    }
    return promise;
}

function createRuntimeHarness(registry, {
    activeIds = null,
    behaviorRegistry = { get: () => null },
    currentUserId = null
} = {}) {
    const entities = new Map();
    const emitted = [];
    const mutations = [];
    let runtime;

    const grid = {
        modules: {
            get(id) {
                if (id === 'core.entities') {
                    return { api: { get: (objectId) => entities.get(objectId) || null } };
                }
                if (id === 'core.spaces' && activeIds instanceof Set) {
                    return { api: { getActiveEntityIds: () => activeIds } };
                }
                if (id === 'core.users' && currentUserId) {
                    return { api: { getCurrentUser: () => ({ publicKey: currentUserId }) } };
                }
                return null;
            },
            emit(event, payload) {
                emitted.push({ event, payload: structuredClone(payload) });
            }
        }
    };

    const module = {
        api: {
            setComponentEnabled(target, componentId, enabled) {
                const object = entities.get(target.id);
                const component = object?.data?.components?.find((item) => item.id === componentId);
                if (!component) return false;
                component.enabled = enabled;
                mutations.push({ operation: 'enabled', target: { ...target }, componentId, enabled });
                runtime.reconcileObject(object);
                return true;
            },
            setComponentProperty(target, componentId, property, value) {
                const object = entities.get(target.id);
                const component = object?.data?.components?.find((item) => item.id === componentId);
                if (!component) return false;
                component.properties[property] = structuredClone(value);
                mutations.push({ operation: 'property', target: { ...target }, componentId, property, value });
                runtime.reconcileObject(object);
                return true;
            }
        }
    };

    runtime = new ComponentRuntimeManager(grid, registry, behaviorRegistry, module);
    return { runtime, grid, module, entities, emitted, mutations };
}

test('component registry applies defaults and validates schema metadata', () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'test-meter',
        version: 1,
        displayName: 'Test Meter',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            label: 'Meter',
            level: 4,
            active: true,
            mode: 'quiet'
        },
        propertySchema: {
            label: { type: 'string', required: true },
            level: { type: 'number', min: 0, max: 10 },
            active: { type: 'boolean' },
            mode: { type: 'enum', options: ['quiet', 'loud'] }
        }
    }, { owner: 'test' });

    const component = registry.create('test-meter', { level: 7 }, {
        id: 'meter-1',
        targetKind: 'object'
    });
    assert.deepEqual(component, {
        id: 'meter-1',
        type: 'test-meter',
        version: 1,
        enabled: true,
        properties: {
            label: 'Meter',
            level: 7,
            active: true,
            mode: 'quiet'
        }
    });

    const invalid = registry.prepare({
        ...component,
        properties: { label: '', level: 11, active: 'yes', mode: 'other' }
    }, 'object');
    assert.deepEqual(invalid.errors.map((error) => error.path), [
        'properties.label',
        'properties.level',
        'properties.active',
        'properties.mode'
    ]);

    const wrongTarget = registry.prepare(component, 'space');
    assert.match(wrongTarget.errors[0].message, /cannot be attached to a space/);
});

test('detached component preparation validates stored Prefab and Inventory edits without a runtime target', async () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'stored-note',
        version: 1,
        displayName: 'Stored Note',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: { text: 'Hello' },
        propertySchema: { text: { type: 'string', required: true } }
    }, { owner: 'test' });
    const module = {
        registry,
        grid: { modules: { get: () => null } },
        _prepareTransactionOperations: CoreComponents._prepareTransactionOperations,
        _prepareSchemaAssets: CoreComponents._prepareSchemaAssets
    };

    const added = await CoreComponents.api.prepareDetachedComponents.call(
        module,
        [],
        [{ op: 'add', type: 'stored-note', id: 'note-1', properties: { text: 'Spawn me' } }],
        { targetKind: 'object' }
    );
    assert.deepEqual(added, [{
        id: 'note-1',
        type: 'stored-note',
        version: 1,
        enabled: true,
        properties: { text: 'Spawn me' }
    }]);
    await assert.rejects(
        CoreComponents.api.prepareDetachedComponents.call(
            module,
            added,
            [{ op: 'set-properties', componentId: 'note-1', updates: { text: '' } }]
        ),
        /required/i
    );
});

test('stored component adapters resolve the current Components API after a reload', async () => {
    const modules = new Map();
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    let stored = [];
    let staleCalls = 0;
    let currentCalls = 0;
    modules.set('core.components', { api: {
        prepareDetachedComponents: async () => {
            staleCalls++;
            return [];
        },
        listDefinitions: () => ['stale']
    } });
    const adapter = createStoredComponentApi(grid, {
        getComponents: () => stored,
        saveComponents: async (next) => { stored = next; }
    });

    modules.set('core.components', { api: {
        prepareDetachedComponents: async (_components, operations) => {
            currentCalls++;
            const operation = operations[0];
            return [{
                id: operation.id,
                type: operation.type,
                version: 1,
                enabled: true,
                properties: operation.properties
            }];
        },
        listDefinitions: () => ['current']
    } });

    await adapter.addComponent(null, 'stored-note', { text: 'Reload safe' }, { id: 'note-1' });
    assert.equal(staleCalls, 0);
    assert.equal(currentCalls, 1);
    assert.deepEqual(adapter.listDefinitions(), ['current']);
    assert.equal(stored[0].properties.text, 'Reload safe');
});

test('Resizable is an enabled, bounded planar resize capability', () => {
    const registry = new ComponentRegistry();
    const definition = createResizableComponentDefinition();
    registry.register(definition, { owner: 'core.components' });

    const component = registry.create('resizable', {}, {
        id: 'resize-capability',
        targetKind: 'object'
    });
    assert.deepEqual(component.properties, {
        resizeMode: 'proportional',
        minScale: 0.05,
        maxScale: 1000
    });
    assert.deepEqual(resolveObjectResizePolicy([component], registry), {
        componentId: 'resize-capability',
        resizeMode: 'proportional',
        minScale: 0.05,
        maxScale: 1000
    });
    assert.equal(resolveObjectResizePolicy([{ ...component, enabled: false }], registry), null);
    assert.equal(resolveObjectResizePolicy([{ ...component, version: 2 }], registry), null,
        'future records remain preserved but do not grant the capability');

    const invalid = registry.prepare({
        ...component,
        properties: { resizeMode: 'free', minScale: 4, maxScale: 2 }
    }, 'object');
    assert.match(invalid.errors.map((error) => error.message).join(' '), /Maximum scale/);
    assert.equal(resolveObjectResizePolicy([invalid.component], registry), null);

    assert.deepEqual(constrainPlanarResizeScale(
        { x: 3, y: 1, z: 9 },
        { x: 2, y: 1, z: 0.4 },
        { resizeMode: 'proportional', minScale: 0.05, maxScale: 10 },
        'X'
    ), { x: 3, y: 1.5, z: 0.4 });
    assert.deepEqual(constrainPlanarResizeScale(
        { x: 8, y: 0.01, z: 9 },
        { x: 2, y: 1, z: 0.4 },
        { resizeMode: 'free', minScale: 0.25, maxScale: 3 },
        'XY'
    ), { x: 3, y: 0.25, z: 0.4 });
});

test('component color fields accept serializable RGB and RGBA hex values', () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'color-probe',
        version: 1,
        displayName: 'Color Probe',
        targets: ['space'],
        defaultProperties: { tint: '#123abc' },
        propertySchema: { tint: { type: 'color', label: 'Tint' } }
    });

    assert.deepEqual(registry.create('color-probe', {}, {
        id: 'color-probe-1',
        targetKind: 'space'
    }).properties, { tint: '#123abc' });
    assert.deepEqual(registry.validateProperty('color-probe', 'tint', '#AABBCC'), []);
    assert.deepEqual(registry.validateProperty('color-probe', 'tint', '#AABBCC80'), []);
    assert.match(
        registry.validateProperty('color-probe', 'tint', 'blue')[0].message,
        /six- or eight-digit hex color/
    );
    assert.match(
        registry.validateProperty('color-probe', 'tint', 0x123456)[0].message,
        /six- or eight-digit hex color/
    );
});

test('structured vector, curve, gradient, and reference fields validate canonical shapes', () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'structured-probe',
        version: 1,
        displayName: 'Structured Probe',
        targets: ['object'],
        defaultProperties: {
            anchor: { x: 0, y: 0 },
            offset: { x: 0, y: 0, z: 0 },
            fade: [{ t: 0, v: 0 }, { t: 1, v: 1 }],
            tint: [{ t: 0, color: '#000000' }, { t: 1, color: '#ffffff' }],
            follow: null,
            source: null,
            behaviorType: ''
        },
        propertySchema: {
            anchor: { type: 'vector2', label: 'Anchor', min: -1, max: 1 },
            offset: { type: 'vector3', label: 'Offset' },
            fade: { type: 'curve', label: 'Fade', minValue: 0, maxValue: 1 },
            tint: { type: 'gradient', label: 'Tint' },
            follow: { type: 'objectRef', label: 'Follow' },
            source: { type: 'componentRef', label: 'Source' },
            behaviorType: { type: 'behavior', label: 'Behavior' }
        }
    }, { owner: 'test' });

    const created = registry.create('structured-probe', {}, {
        id: 'structured-1',
        targetKind: 'object'
    });
    assert.deepEqual(created.properties.offset, { x: 0, y: 0, z: 0 });

    assert.deepEqual(registry.validateProperty('structured-probe', 'anchor', { x: 0.5, y: -1 }), []);
    assert.equal(registry.validateProperty('structured-probe', 'anchor', { x: 0.5 }).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'anchor', { x: 0, y: Number.NaN }).length, 1);
    assert.match(
        registry.validateProperty('structured-probe', 'anchor', { x: 2, y: 0 })[0].message,
        /at most 1/
    );
    assert.match(
        registry.validateProperty('structured-probe', 'anchor', { x: 0, y: -2 })[0].message,
        /at least -1/
    );
    assert.deepEqual(registry.validateProperty('structured-probe', 'offset', { x: 1, y: 2, z: 3 }), []);
    assert.equal(registry.validateProperty('structured-probe', 'offset', { x: 1, y: 2 }).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'offset', [1, 2, 3]).length, 1);

    assert.deepEqual(registry.validateProperty('structured-probe', 'fade', []), []);
    assert.deepEqual(registry.validateProperty('structured-probe', 'fade', [
        { t: 0, v: 0, outTangent: 2 },
        { t: 1, v: 1, inTangent: 0 }
    ]), []);
    assert.equal(registry.validateProperty('structured-probe', 'fade', [
        { t: 1, v: 0 },
        { t: 0, v: 1 }
    ]).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'fade', [{ t: 2, v: 0 }]).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'fade', [{ t: 0, v: 4 }]).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'fade', [{ t: 0, v: '1' }]).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'fade', [
        { t: 0, v: 0, inTangent: 'steep' }
    ]).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'fade', 'linear').length, 1);

    assert.deepEqual(registry.validateProperty('structured-probe', 'tint', [
        { t: 0, color: '#ff8800' }
    ]), []);
    assert.deepEqual(registry.validateProperty('structured-probe', 'tint', [
        { t: 0, color: '#ff8800' },
        { t: 1, color: '#2244ff80' }
    ]), []);
    assert.equal(registry.validateProperty('structured-probe', 'tint', []).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'tint', [
        { t: 0, color: 'red' }
    ]).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'tint', [
        { t: 0.5, color: '#000000' },
        { t: 0.25, color: '#ffffff' }
    ]).length, 1);
    assert.equal(registry.validateProperty(
        'structured-probe',
        'tint',
        Array.from({ length: 33 }, (_, index) => ({ t: index / 32, color: '#123456' }))
    ).length, 1);

    assert.deepEqual(registry.validateProperty('structured-probe', 'follow', null), []);
    assert.deepEqual(registry.validateProperty('structured-probe', 'follow', 'entity-1'), []);
    assert.equal(registry.validateProperty('structured-probe', 'follow', '').length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'follow', 42).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'follow', 'x'.repeat(129)).length, 1);

    assert.deepEqual(registry.validateProperty('structured-probe', 'source', null), []);
    assert.deepEqual(registry.validateProperty('structured-probe', 'source', {
        componentId: 'component-1'
    }), []);
    assert.deepEqual(registry.validateProperty('structured-probe', 'source', {
        objectId: 'radio-1',
        componentId: 'component-1'
    }), []);
    assert.equal(registry.validateProperty('structured-probe', 'source', {
        componentId: ''
    }).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'source', {
        objectId: '',
        componentId: 'component-1'
    }).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'source', {
        objectId: 'radio-1'
    }).length, 1);
    assert.equal(registry.validateProperty('structured-probe', 'source', 'component-1').length, 1);

    assert.deepEqual(registry.validateProperty('structured-probe', 'behaviorType', ''), []);
    assert.deepEqual(registry.validateProperty('structured-probe', 'behaviorType', 'spin'), []);
    assert.equal(registry.validateProperty('structured-probe', 'behaviorType', 7).length, 1);
});

test('property value helpers normalize vectors and evaluate curves and gradients', () => {
    assert.deepEqual(normalizeVector2({ x: '3', y: null }, { x: 1, y: 2 }), { x: 3, y: 2 });
    assert.deepEqual(normalizeVector3(undefined, { x: 1, y: 2, z: 3 }), { x: 1, y: 2, z: 3 });
    assert.deepEqual(normalizeVector3({ x: Infinity }), { x: 0, y: 0, z: 0 });

    assert.deepEqual(
        sanitizeCurve([{ t: 1, v: 2 }, { t: 0, v: 0 }, { t: '0.5', v: 1 }, { t: 0.75 }]),
        [{ t: 0, v: 0 }, { t: 0.5, v: 1 }, { t: 1, v: 2 }]
    );
    assert.equal(isValidCurve([{ t: 0, v: 0 }, { t: 0.5, v: 1 }, { t: 1, v: 2 }]), true);
    assert.equal(isValidCurve([{ t: 0.5, v: 0 }, { t: 0.25, v: 1 }]), false);
    assert.equal(isValidCurve([{ t: 0, v: 3 }], { maxValue: 2 }), false);

    assert.equal(evaluateCurve([], 0.5), 0);
    assert.equal(evaluateCurve([{ t: 0.5, v: 4 }], 0.1), 4);
    assert.equal(evaluateCurve([{ t: 0, v: 0 }, { t: 1, v: 2 }], 0.25), 0.5);
    assert.equal(evaluateCurve([{ t: 0.2, v: 1 }, { t: 0.8, v: 3 }], 0), 1);
    assert.equal(evaluateCurve([{ t: 0.2, v: 1 }, { t: 0.8, v: 3 }], 1), 3);
    const eased = evaluateCurve([
        { t: 0, v: 0, outTangent: 0 },
        { t: 1, v: 1, inTangent: 0 }
    ], 0.25);
    assert.ok(Math.abs(eased - 0.15625) < 1e-9);

    assert.deepEqual(
        sanitizeGradient([{ t: 1, color: '#FFFFFF' }, { t: 0, color: '#000000' }, { t: 0.5 }]),
        [{ t: 0, color: '#000000' }, { t: 1, color: '#ffffff' }]
    );
    assert.equal(isValidGradient([]), false);
    assert.equal(isValidGradient([{ t: 0, color: '#123456' }]), true);
    assert.equal(evaluateGradient([], 0.5), '#000000');
    assert.equal(evaluateGradient([{ t: 0.25, color: '#102030' }], 2), '#102030');
    assert.equal(
        evaluateGradient([{ t: 0, color: '#000000' }, { t: 1, color: '#ffffff' }], 0.5),
        '#808080'
    );
    assert.equal(
        evaluateGradient([{ t: 0, color: '#00000000' }, { t: 1, color: '#000000' }], 0.5),
        '#00000080'
    );
    assert.equal(
        evaluateGradient([{ t: 0.25, color: '#102030' }, { t: 0.75, color: '#405060' }], 0),
        '#102030'
    );
});

test('skybox asset picker accepts HDR and EXR image assets', () => {
    const editor = new ComponentEditor({ modules: { get: () => null } }, {
        target: { kind: 'space', id: '0' },
        targetKind: 'space'
    });
    assert.equal(editor._assetMatchesKind(
        { name: 'sky.hdr', mimeType: 'application/octet-stream' }, 'skybox-media'), true);
    assert.equal(editor._assetMatchesKind({ name: 'sky.EXR', mimeType: '' }, 'skybox-media'), true);
    assert.equal(editor._assetMatchesKind({ name: 'sky.png', mimeType: 'image/png' }, 'skybox-media'), true);
    assert.equal(editor._assetMatchesKind(
        { name: 'mesh.glb', mimeType: 'model/gltf-binary' }, 'skybox-media'), false);
});

test('component registry migrates configuration one version at a time', () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'migrating-note',
        version: 3,
        displayName: 'Migrating Note',
        targets: ['object'],
        defaultProperties: { color: 'blue' },
        propertySchema: {
            text: { type: 'string', required: true },
            color: { type: 'string' },
            pinned: { type: 'boolean' }
        },
        migrations: {
            1(component) {
                const { caption, ...properties } = component.properties;
                return {
                    ...component,
                    version: 2,
                    properties: { ...properties, text: caption }
                };
            },
            2(component) {
                return {
                    ...component,
                    version: 3,
                    properties: { ...component.properties, pinned: false }
                };
            }
        }
    });

    const prepared = registry.prepare({
        id: 'note-1',
        type: 'migrating-note',
        version: 1,
        enabled: true,
        properties: { caption: 'Hello' }
    }, 'object');

    assert.equal(prepared.migrated, true);
    assert.equal(prepared.unsupportedVersion, false);
    assert.equal(prepared.component.version, 3);
    assert.deepEqual(prepared.component.properties, {
        color: 'blue',
        text: 'Hello',
        pinned: false
    });
    assert.deepEqual(prepared.errors, []);
});

test('a failed component migration preserves the original record and reports a local error', () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'fragile-note',
        version: 2,
        displayName: 'Fragile Note',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        migrations: {
            1() {
                throw new Error('plugin upgrade failed');
            }
        }
    });
    const original = {
        id: 'fragile-1',
        type: 'fragile-note',
        version: 1,
        enabled: true,
        properties: { opaque: { keep: true } }
    };

    const prepared = registry.prepare(original, 'object');
    assert.equal(prepared.migrated, false);
    assert.deepEqual(prepared.component, original);
    assert.notEqual(prepared.component, original);
    assert.match(prepared.errors[0].message, /plugin upgrade failed/);
});

test('malformed known records and partial migrations are preserved instead of normalized away', () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'strict-note',
        version: 2,
        displayName: 'Strict Note',
        targets: ['object'],
        defaultProperties: { fallback: true },
        propertySchema: {},
        migrations: {
            1() { return { version: 2 }; }
        }
    });

    const malformed = {
        id: 7,
        type: 'strict-note',
        version: '1',
        enabled: 'false',
        properties: []
    };
    const invalid = registry.prepare(malformed, 'object');
    assert.deepEqual(invalid.component, malformed);
    assert.deepEqual(invalid.errors.map((error) => error.path), [
        'id', 'version', 'enabled', 'properties'
    ]);

    const original = {
        id: 'stable-note',
        type: 'strict-note',
        version: 1,
        enabled: false,
        properties: { valuable: 42 }
    };
    const partial = registry.prepare(original, 'object');
    assert.equal(partial.migrated, false);
    assert.deepEqual(partial.component, original);
    assert.match(partial.errors[0].message, /stable component ID|incomplete component configuration/);
});

test('unknown component records are preserved byte-for-byte at the JSON level', () => {
    const registry = new ComponentRegistry();
    const unknown = {
        id: 'plugin-component-9',
        type: 'ext.example:future-capability',
        version: 12,
        enabled: false,
        properties: {
            opaque: { nested: [1, 2, { keep: true }] },
            customField: 'do not discard'
        },
        extensionMetadata: { owner: 'example-plugin' }
    };

    const prepared = registry.prepare(unknown, 'object');
    assert.equal(prepared.known, false);
    assert.deepEqual(prepared.errors, []);
    assert.deepEqual(prepared.component, unknown);
    assert.notEqual(prepared.component, unknown);
});

test('external registration disposers reconcile the live component module after reload', () => {
    const definitions = new ComponentRegistry();
    const behaviors = new BehaviorRegistry();
    let liveReconciles = 0;
    const refreshedBehaviors = [];
    const liveModule = {
        _reconcileAll: () => { liveReconciles++; },
        runtime: {
            refreshBehaviorTypes: (type) => refreshedBehaviors.push(type)
        }
    };
    const grid = { modules: { get: (id) => id === 'core.components' ? liveModule : null } };
    const oldModule = {
        grid,
        registry: definitions,
        behaviors,
        _reconcileAll() {}
    };
    const dispose = CoreComponents.api.registerDefinition.call(oldModule, {
        type: 'external:reload-probe',
        version: 1,
        displayName: 'Reload Probe',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {}
    }, { owner: 'ext.reload' });
    assert.ok(definitions.get('external:reload-probe'));
    assert.equal(dispose(), true);
    assert.equal(definitions.get('external:reload-probe'), null);
    assert.equal(liveReconciles, 1);
    assert.equal(dispose(), false);

    const disposeBehavior = CoreComponents.api.registerBehavior.call(oldModule, {
        type: 'external:reload-behavior'
    }, { owner: 'ext.reload' });
    assert.ok(behaviors.get('external:reload-behavior'));
    refreshedBehaviors.length = 0;
    assert.equal(disposeBehavior(), true);
    assert.equal(behaviors.get('external:reload-behavior'), null);
    assert.deepEqual(refreshedBehaviors, ['external:reload-behavior']);
});

async function loadCoreComponents() {
    const listeners = new Map();
    const grid = {
        moduleId: 'core.components',
        hooks: new HookRegistry(),
        modules: {
            get: () => null,
            emit() {},
            on(name, handler) {
                if (!listeners.has(name)) listeners.set(name, []);
                listeners.get(name).push(handler);
            }
        }
    };
    const module = Object.create(CoreComponents);
    module.api = { ...CoreComponents.api };
    await module.onLoad(grid, {});

    return { module, grid, listeners };
}

test('local model leases bypass file resolution and refresh only matching models', async t => {
    const { module, grid, listeners } = await loadCoreComponents();
    t.after(() => module.onUnload(grid, {}));
    const leases = [];
    const resolved = [];
    const fileModel = new THREE.Group();
    const assets = { api: { acquireModelAsset: async () => ({ model: fileModel, release() {} }) } };
    grid.modules.get = id => id === 'core.assets' ? assets : null;
    module.runtime.resolveAsset = async (record, asset) => {
        resolved.push(asset.name);
        return { blob: new Blob(['model']), referenceId: record.component.id };
    };
    grid.hooks.register('model:local', (object, component) => {
        if (!component.properties.asset.name.startsWith('wall-')) return undefined;
        const lease = { model: new THREE.Group(), releases: 0, release() { this.releases++; } };
        leases.push(lease);
        return lease;
    });
    function attach(id, hash) {
        const component = module.registry.create('model', {
            asset: { name: id + '.glb', hash, mimeType: 'model/gltf-binary', size: 5 }
        }, { id, targetKind: 'object' });
        const object = { id, mesh: new THREE.Group(), data: { components: [component] } };
        module.runtime.attachObject(object);
        return object;
    }
    const wall = attach('wall-one', 'a'.repeat(64));
    const chair = attach('chair', 'b'.repeat(64));
    await waitForAsyncWork();
    assert.equal(leases.length, 1);
    assert.equal(wall.mesh.getObjectById(leases[0].model.id), leases[0].model);
    assert.deepEqual(resolved, ['chair.glb']);
    assert.equal(chair.mesh.getObjectById(fileModel.id), fileModel);
    const chairRuntime = module.runtime.getRecord('chair').runtime;

    for (const handler of listeners.get('model:local-changed')) handler({ prefix: 'wall-' });
    await waitForAsyncWork();
    assert.equal(leases.length, 2);
    assert.equal(leases[0].releases, 1);
    assert.equal(wall.mesh.getObjectById(leases[1].model.id), leases[1].model);
    assert.equal(module.runtime.getRecord('chair').runtime, chairRuntime);
    assert.deepEqual(resolved, ['chair.glb']);
    module.runtime.detachObject(wall.id);
    assert.deepEqual(leases.map(lease => lease.releases), [1, 1]);
});

test('core components registers space environment types and rebuilds dependency-bound runtimes', async () => {
    const { module, grid, listeners } = await loadCoreComponents();
    assert.equal(module.registry.get('space-lighting')?.allowMultiple, false);
    assert.equal(module.registry.get('space-skybox')?.allowMultiple, false);
    assert.equal(module.registry.get('space-grid')?.allowMultiple, false);
    assert.equal(module.registry.get('space-spawn-point')?.allowMultiple, false);
    assert.equal(module.registry.get('space-users')?.allowMultiple, false);
    assert.equal(module.registry.get('space-camera-effects')?.allowMultiple, false);
    assert.equal(module.registry.get('light')?.allowMultiple, true);
    assert.equal(module.registry.get('billboard')?.allowMultiple, false);
    for (const type of [
        'trigger-volume', 'timer-sequence', 'state-machine', 'transform-animator',
        'collider-walkable', 'portal-spawn', 'parent-attachment',
        'model-animation', 'text-sign', 'material-surface',
        'particle-effects', 'media-screen', 'camera', 'timeline',
        'audio-mixer', 'audio-zone', 'mesh-renderer', 'lod-group',
        'decal', 'reflection-probe', 'render-visibility',
        'post-process-stack', 'vfx-graph', 'world-ui',
        'shader-material', 'render-light', 'resizable'
    ]) {
        assert.ok(module.registry.get(type), `${type} is registered as a core component`);
    }
    assert.deepEqual(module.api.listBehaviors('object').map((behavior) => behavior.type), [
        'follow-player', 'hover-bob', 'look-at', 'patrol', 'spin'
    ]);

    const lifecycle = [];
    const spaceEntries = [];
    module.runtime.suspendTypes = (types, message) => lifecycle.push(['suspend', types, message]);
    module.runtime.refreshTypes = (types) => lifecycle.push(['refresh', types]);
    module.runtime.dispatchSpaceEvent = (layerId, event, payload) => {
        spaceEntries.push({ layerId, event, payload });
        return true;
    };
    const overlaySync = [];
    module.runtime.syncActiveObjects = () => overlaySync.push('objects');
    module.runtime.syncActiveSpace = () => overlaySync.push('space');
    module.runtime.refreshReplicationRegistrations = () => overlaySync.push('replication');
    // Loading a space emits these per layer, so they only mark the sync dirty.
    for (const event of ['space:components-changed', 'world:replaced', 'layer:runtime-loaded']) {
        for (const handler of listeners.get(event) || []) handler({ layerId: 2 });
    }
    assert.deepEqual(overlaySync, [],
        'space load events coalesce instead of re-running the whole sync per event');

    // A visibility transition may not be deferred: SpaceManager reasserts
    // layer-owned mesh visibility as soon as it returns, and a renderer
    // teardown that lands after that reassert leaves a hidden layer visible.
    for (const handler of listeners.get('layer:overlay-changed') || []) {
        handler({ layerId: 2, overlay: true });
    }
    assert.deepEqual(overlaySync, ['objects', 'space', 'replication'],
        'showing an overlay reconciles presentation runtimes inside the emitting tick');
    assert.equal(module._flushTargetSync(), false,
        'a visibility transition also drains the coalesced sync');

    overlaySync.length = 0;
    for (const handler of listeners.get('space:components-changed') || []) {
        handler({ layerId: 2 });
    }
    assert.deepEqual(overlaySync, []);
    assert.equal(module._flushTargetSync(), true, 'the next frame drains a coalesced sync');
    assert.deepEqual(overlaySync, ['objects', 'space', 'replication']);
    assert.equal(module._flushTargetSync(), false, 'a drained sync does not run again');
    overlaySync.length = 0;

    grid.modules.get = (id) => id === 'core.spaces'
        ? { api: {
            getActiveLayer: () => 3,
            getActiveEntityIds: () => new Set(),
            getSpaceComponents: () => []
        } }
        : null;
    for (const handler of listeners.get('layer:changed') || []) {
        handler({ from: 2, to: 3, spaceId: 'gallery' });
    }
    assert.deepEqual(spaceEntries, [{
        layerId: 3,
        event: 'space-enter',
        payload: { from: 2, to: 3, spaceId: 'gallery', reason: 'layer-changed' }
    }]);

    for (const handler of listeners.get('module:before-unload') || []) {
        handler({ id: 'core.scene' });
        handler({ id: 'core.files' });
        handler({ id: 'core.assets' });
        handler({ id: 'core.ui' });
    }
    for (const handler of listeners.get('module:loaded') || []) {
        handler({ id: 'core.scene' });
        handler({ id: 'core.files' });
        handler({ id: 'core.assets' });
        handler({ id: 'core.ui' });
    }

    assert.deepEqual(lifecycle, [
        ['suspend', [
            'space-lighting', 'space-skybox', 'space-grid',
            'space-users', 'space-camera-effects', 'collider-walkable',
            'camera', 'timeline', 'mesh-renderer', 'lod-group', 'decal',
            'reflection-probe', 'render-visibility',
            'post-process-stack', 'vfx-graph', 'world-ui',
            'shader-material', 'render-light'
        ], 'Scene environment is reloading'],
        ['suspend', [
            'model', 'model-animation', 'audio-source',
            'media-screen', 'space-skybox', 'space-grid',
            'particle-effects', 'material-surface', 'world-ui',
            'shader-material'
        ], 'File storage is reloading'],
        ['suspend', ['model', 'model-animation'], 'Asset loader is reloading'],
        ['suspend', ['media-screen', 'world-ui'], 'UI surface manager is reloading'],
        ['refresh', [
            'space-lighting', 'space-skybox', 'space-grid',
            'space-users', 'space-camera-effects', 'collider-walkable',
            'camera', 'timeline', 'mesh-renderer', 'lod-group', 'decal',
            'reflection-probe', 'render-visibility',
            'post-process-stack', 'vfx-graph', 'world-ui',
            'shader-material', 'render-light'
        ]],
        ['refresh', [
            'model', 'model-animation', 'audio-source',
            'media-screen', 'space-skybox', 'space-grid',
            'particle-effects', 'material-surface', 'world-ui',
            'shader-material'
        ]],
        ['refresh', ['model', 'model-animation']],
        ['refresh', ['media-screen', 'world-ui']]
    ]);

    module.onUnload(grid, {});
});

test('duplicating component configuration regenerates IDs and remaps self targets', () => {
    let sequence = 0;
    const source = [
        {
            id: 'audio-original',
            type: 'audio-source',
            version: 1,
            enabled: true,
            properties: { volume: 0.5 }
        },
        {
            id: 'trigger-original',
            type: 'trigger',
            version: 1,
            enabled: true,
            properties: {
                event: 'interact',
                actions: [{
                    id: 'action-original',
                    type: 'toggle-audio',
                    target: {
                        kind: 'component',
                        objectId: 'self',
                        componentId: 'audio-original'
                    }
                }, {
                    id: 'external-action',
                    type: 'toggle-audio',
                    target: {
                        kind: 'component',
                        objectId: 'another-object',
                        componentId: 'audio-original'
                    }
                }]
            }
        }
    ];

    const clone = cloneComponentInstances(source, () => `copy-${++sequence}`);
    assert.equal(clone[0].id, 'copy-1');
    assert.equal(clone[1].id, 'copy-2');
    assert.equal(clone[1].properties.actions[0].id, 'copy-3');
    assert.equal(clone[1].properties.actions[0].target.componentId, 'copy-1');
    assert.equal(clone[1].properties.actions[1].target.componentId, 'audio-original');
    assert.deepEqual(source[1].properties.actions[0].target.componentId, 'audio-original');
});

test('typed component references preserve external targets while clone-local references remap', () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'clone-reference-probe',
        version: 1,
        displayName: 'Clone Reference Probe',
        targets: ['object'],
        defaultProperties: {
            selfReference: null,
            spaceReference: null,
            externalReference: null
        },
        propertySchema: {
            selfReference: { type: 'componentRef', required: false },
            spaceReference: { type: 'componentRef', required: false },
            externalReference: { type: 'componentRef', required: false }
        }
    }, { owner: 'test' });
    const source = [{
        id: 'source-original',
        type: 'clone-reference-probe',
        version: 1,
        enabled: true,
        properties: {}
    }, {
        id: 'links-original',
        type: 'clone-reference-probe',
        version: 1,
        enabled: true,
        properties: {
            selfReference: {
                scope: 'self',
                componentId: 'source-original',
                state: 'missing'
            },
            spaceReference: {
                scope: 'space',
                objectId: 'another-object',
                componentId: 'source-original',
                state: 'resolved'
            },
            externalReference: {
                scope: 'external',
                objectId: 'remote-object',
                componentId: 'source-original',
                state: 'external'
            },
            legacySelfLink: { componentId: 'source-original' }
        }
    }];
    let sequence = 0;

    const clone = cloneComponentInstances(
        source,
        () => `typed-copy-${++sequence}`,
        registry
    );

    assert.equal(clone[0].id, 'typed-copy-1');
    assert.equal(clone[1].id, 'typed-copy-2');
    assert.equal(clone[1].properties.selfReference.componentId, 'typed-copy-1');
    assert.equal(clone[1].properties.selfReference.state, 'resolved');
    assert.equal(clone[1].properties.spaceReference.componentId, 'source-original');
    assert.equal(clone[1].properties.externalReference.componentId, 'source-original');
    assert.equal(clone[1].properties.legacySelfLink.componentId, 'typed-copy-1');
    assert.equal(source[1].properties.selfReference.componentId, 'source-original');
    assert.equal(source[1].properties.externalReference.componentId, 'source-original');
});

test('duplicating state machines regenerates nested action IDs and remaps self component targets', () => {
    let sequence = 0;
    const clone = cloneComponentInstances([{
        id: 'machine-original',
        type: 'state-machine',
        version: 1,
        enabled: true,
        properties: {
            states: [{
                name: 'open',
                onEnter: [{
                    id: 'enter-original',
                    type: 'invoke-component-action',
                    actionName: 'reset',
                    target: { kind: 'component', objectId: 'self', componentId: 'machine-original' }
                }],
                onExit: []
            }],
            transitions: [{
                event: 'close', from: 'open', to: 'closed',
                actions: [{
                    id: 'transition-original',
                    type: 'disable-component',
                    target: { kind: 'component', objectId: 'self', componentId: 'machine-original' }
                }]
            }]
        }
    }], () => `nested-copy-${++sequence}`);

    assert.equal(clone[0].id, 'nested-copy-1');
    assert.equal(clone[0].properties.states[0].onEnter[0].id, 'nested-copy-2');
    assert.equal(clone[0].properties.transitions[0].actions[0].id, 'nested-copy-3');
    assert.equal(clone[0].properties.states[0].onEnter[0].target.componentId, 'nested-copy-1');
    assert.equal(clone[0].properties.transitions[0].actions[0].target.componentId, 'nested-copy-1');
});

test('component clipboard keeps an isolated in-app copy and uses a versioned JSON envelope', () => {
    clearComponentClipboard();
    const source = {
        id: 'source-component',
        type: 'clipboard-probe',
        version: 1,
        enabled: false,
        properties: { label: 'Original' }
    };
    const stored = storeComponentClipboard(source);
    source.properties.label = 'Changed after copy';

    assert.equal(stored.kind, 'grid/component');
    assert.equal(readComponentClipboard().component.properties.label, 'Original');
    assert.deepEqual(
        parseComponentClipboardPayload(JSON.stringify(stored)),
        createComponentClipboardPayload(stored.component)
    );
    assert.throws(
        () => parseComponentClipboardPayload(JSON.stringify({ component: source })),
        /supported Grid component/
    );
    clearComponentClipboard();
    assert.equal(readComponentClipboard(), null);
});

test('pasting a component prepares assets, regenerates identities, and commits once', async () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'clipboard-probe',
        version: 1,
        displayName: 'Clipboard Probe',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: { asset: null, actions: [] },
        propertySchema: {
            asset: { type: 'asset' },
            actions: { type: 'actions' }
        }
    });
    const source = registry.create('clipboard-probe', {
        asset: { hash: 'a'.repeat(64), name: 'source.bin' },
        actions: [{
            id: 'self-action',
            type: 'disable-component',
            target: {
                kind: 'component',
                objectId: 'self',
                componentId: 'source-component'
            }
        }, {
            id: 'external-action',
            type: 'disable-component',
            target: {
                kind: 'component',
                objectId: 'other-object',
                componentId: 'source-component'
            }
        }]
    }, {
        id: 'source-component',
        enabled: false,
        targetKind: 'object'
    });
    const object = { id: 'paste-target', data: { owner: 'local-user', components: [] } };
    let assetPreparations = 0;
    let reconciles = 0;
    let commits = 0;
    const spaces = {
        api: {
            getActiveLayer: () => 2,
            getContext: () => ({ type: 'personal' }),
            getActiveEntityIds: () => new Set([object.id])
        }
    };
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.entities') return { api: { get: () => object } };
                if (id === 'core.spaces') return spaces;
                if (id === 'core.permissions') return { api: { can: () => true } };
                if (id === 'core.files') {
                    return { api: { async prepareManifestForCurrentSpace(asset) {
                        assetPreparations++;
                        return { ...asset, preparedForSpace: true };
                    } } };
                }
                return null;
            },
            emit() {}
        }
    };
    const module = {
        grid,
        registry,
        runtime: { reconcileTarget() { reconciles++; } },
        _canModifyTarget: CoreComponents._canModifyTarget,
        _resolveMutableTarget: CoreComponents._resolveMutableTarget,
        _commitTarget() { commits++; }
    };

    const pasted = await CoreComponents.api.pasteComponent.call(
        module,
        { kind: 'object', id: object.id },
        createComponentClipboardPayload(source)
    );

    assert.equal(assetPreparations, 1);
    assert.equal(reconciles, 1);
    assert.equal(commits, 1);
    assert.equal(object.data.components.length, 1);
    assert.equal(pasted.enabled, false);
    assert.notEqual(pasted.id, source.id);
    assert.notEqual(pasted.properties.actions[0].id, source.properties.actions[0].id);
    assert.notEqual(pasted.properties.actions[1].id, source.properties.actions[1].id);
    assert.equal(pasted.properties.actions[0].target.componentId, pasted.id);
    assert.equal(pasted.properties.actions[1].target.componentId, source.id);
    assert.equal(pasted.properties.asset.preparedForSpace, true);
    assert.equal(source.properties.asset.preparedForSpace, undefined);
    pasted.properties.asset.name = 'mutated return value';
    assert.equal(object.data.components[0].properties.asset.name, 'source.bin');

    const tail = registry.create('clipboard-probe', {}, {
        id: 'existing-tail',
        targetKind: 'object'
    });
    object.data.components.push(tail);
    const inserted = await CoreComponents.api.pasteComponent.call(
        module,
        { kind: 'object', id: object.id },
        createComponentClipboardPayload(source),
        { index: 1 }
    );
    assert.deepEqual(object.data.components.map((component) => component.id), [
        pasted.id, inserted.id, 'existing-tail'
    ]);

    await assert.rejects(
        CoreComponents.api.pasteComponent.call({
            registry,
            _resolveMutableTarget: () => ({
                target: { kind: 'space', id: '2' },
                components: []
            })
        }, { kind: 'space', id: '2' }, createComponentClipboardPayload(source)),
        /cannot be attached to a space/
    );
});

test('component paste rechecks permission and allowMultiple after asset preparation', async () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'single-clipboard-probe',
        version: 1,
        displayName: 'Single Clipboard Probe',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: { asset: null },
        propertySchema: { asset: { type: 'asset' } }
    });
    const source = registry.create('single-clipboard-probe', {
        asset: { hash: 'b'.repeat(64), name: 'source.bin' }
    }, { id: 'source-single', targetKind: 'object' });
    const object = { id: 'single-target', data: { owner: 'local-user', components: [] } };
    let allowed = false;
    let preparationMode = 'revoke';
    let assetPreparations = 0;
    let reconciles = 0;
    let commits = 0;
    const spaces = {
        api: {
            getActiveLayer: () => 3,
            getContext: () => ({ type: 'personal' }),
            getActiveEntityIds: () => new Set([object.id])
        }
    };
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.entities') return { api: { get: () => object } };
                if (id === 'core.spaces') return spaces;
                if (id === 'core.permissions') return { api: { can: () => allowed } };
                if (id === 'core.files') {
                    return { api: { async prepareManifestForCurrentSpace(asset) {
                        assetPreparations++;
                        if (preparationMode === 'revoke') allowed = false;
                        if (preparationMode === 'concurrent') {
                            object.data.components.push(registry.create(
                                'single-clipboard-probe',
                                { asset },
                                { id: 'concurrent-single', targetKind: 'object' }
                            ));
                        }
                        return asset;
                    } } };
                }
                return null;
            },
            emit() {}
        }
    };
    const module = {
        grid,
        registry,
        runtime: { reconcileTarget() { reconciles++; } },
        _canModifyTarget: CoreComponents._canModifyTarget,
        _resolveMutableTarget: CoreComponents._resolveMutableTarget,
        _commitTarget() { commits++; }
    };
    const payload = createComponentClipboardPayload(source);

    assert.equal(await CoreComponents.api.pasteComponent.call(
        module,
        { kind: 'object', id: object.id },
        payload
    ), null, 'a denied target is not exposed or mutated');
    assert.equal(assetPreparations, 0);

    allowed = true;
    assert.equal(await CoreComponents.api.pasteComponent.call(
        module,
        { kind: 'object', id: object.id },
        payload
    ), null, 'permission is rechecked after asynchronous asset preparation');
    assert.deepEqual(object.data.components, []);
    assert.equal(assetPreparations, 1);

    allowed = true;
    preparationMode = 'concurrent';
    await assert.rejects(
        CoreComponents.api.pasteComponent.call(
            module,
            { kind: 'object', id: object.id },
            payload
        ),
        /can only be attached once/
    );
    assert.deepEqual(object.data.components.map((component) => component.id), ['concurrent-single']);
    assert.equal(assetPreparations, 2);
    assert.equal(reconciles, 0);
    assert.equal(commits, 0);
});

test('component asset reference IDs encode plugin property names unambiguously', () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'asset-id-probe',
        version: 1,
        displayName: 'Asset ID Probe',
        targets: ['object'],
        defaultProperties: { asset: null, 'asset:3:2': null },
        propertySchema: {
            asset: { type: 'asset' },
            'asset:3:2': { type: 'asset' }
        }
    });
    const harness = createRuntimeHarness(registry);
    const object = {
        id: 'asset-id-object',
        data: { components: [registry.create('asset-id-probe', {
            asset: { hash: 'a'.repeat(64), owner: 'owner' },
            'asset:3:2': { hash: 'b'.repeat(64), owner: 'owner' }
        }, { id: 'asset-id-component', targetKind: 'object' })] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    const ids = harness.runtime.collectAssetReferences().map((reference) => reference.id);
    assert.equal(new Set(ids).size, 2);
    assert.equal(ids.some((id) => id.endsWith(':asset')), true);
    assert.equal(ids.some((id) => id.endsWith(':asset%3A3%3A2')), true);
    harness.runtime.destroy();
});

test('runtime updates that retain an asset keep its registered reference until teardown', async () => {
    const registry = new ComponentRegistry();
    const entities = new Map();
    const registered = [];
    const unregistered = [];
    const activeReferences = new Set();
    const asset = {
        hash: 'c'.repeat(64),
        name: 'retained.bin',
        mimeType: 'application/octet-stream',
        size: 8
    };
    let retainedReferenceId = null;

    registry.register({
        type: 'retained-asset-probe',
        version: 1,
        displayName: 'Retained Asset Probe',
        targets: ['object'],
        defaultProperties: { asset: null, label: 'before' },
        propertySchema: {
            asset: { type: 'asset' },
            label: { type: 'string' }
        },
        createRuntime(context) {
            return {
                async start() {
                    const resolved = await context.resolveAsset(context.getComponent().properties.asset);
                    retainedReferenceId = resolved.referenceId;
                },
                update() {
                    // A label-only update deliberately keeps the resolved asset
                    // and its runtime-local lease/reference alive.
                }
            };
        }
    });

    const files = { api: {
        registerAssetReference(referenceId) {
            registered.push(referenceId);
            activeReferences.add(referenceId);
            return true;
        },
        unregisterAssetReference(referenceId) {
            unregistered.push(referenceId);
            return activeReferences.delete(referenceId);
        },
        ensureBlob: async () => new Blob(['retained'])
    } };
    const grid = { modules: {
        get(id) {
            if (id === 'core.entities') {
                return { api: { get: (objectId) => entities.get(objectId) || null } };
            }
            if (id === 'core.files') return files;
            return null;
        },
        emit() {}
    } };
    const runtime = new ComponentRuntimeManager(
        grid,
        registry,
        { get: () => null },
        { api: {} }
    );
    const object = {
        id: 'retained-asset-object',
        data: { components: [registry.create('retained-asset-probe', {
            asset
        }, { id: 'retained-asset-component', targetKind: 'object' })] }
    };
    entities.set(object.id, object);

    runtime.attachObject(object);
    await waitForAsyncWork();
    assert.equal(registered.length, 1);
    assert.equal(activeReferences.has(retainedReferenceId), true);

    object.data.components[0].properties.label = 'after';
    runtime.reconcileObject(object);
    await waitForAsyncWork();
    const updateUnregistered = [...unregistered];
    const referenceActiveAfterUpdate = activeReferences.has(retainedReferenceId);

    runtime.destroy();
    await waitForAsyncWork();

    assert.deepEqual(updateUnregistered, [],
        'a runtime update must not blanket-unregister an asset the runtime retained');
    assert.equal(referenceActiveAfterUpdate, true);
    assert.deepEqual(unregistered, [retainedReferenceId],
        'teardown unregisters the retained reference exactly once');
    assert.equal(activeReferences.size, 0);
});

test('failed asset resolution unregisters immediately and clears manager bookkeeping', async () => {
    const registry = new ComponentRegistry();
    const entities = new Map();
    const registered = [];
    const unregistered = [];
    const activeReferences = new Set();
    registry.register({
        type: 'failed-asset-probe',
        version: 1,
        displayName: 'Failed Asset Probe',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {}
    });

    const files = { api: {
        registerAssetReference(referenceId) {
            registered.push(referenceId);
            activeReferences.add(referenceId);
            return true;
        },
        unregisterAssetReference(referenceId) {
            unregistered.push(referenceId);
            return activeReferences.delete(referenceId);
        },
        ensureBlob: async () => null
    } };
    const grid = { modules: {
        get(id) {
            if (id === 'core.entities') {
                return { api: { get: (objectId) => entities.get(objectId) || null } };
            }
            if (id === 'core.files') return files;
            return null;
        },
        emit() {}
    } };
    const runtime = new ComponentRuntimeManager(
        grid,
        registry,
        { get: () => null },
        { api: {} }
    );
    const object = {
        id: 'failed-asset-object',
        data: { components: [registry.create('failed-asset-probe', {}, {
            id: 'failed-asset-component', targetKind: 'object'
        })] }
    };
    entities.set(object.id, object);
    runtime.attachObject(object);
    const record = runtime.getRecord('failed-asset-component');

    await assert.rejects(
        runtime.resolveAsset(record, {
            hash: 'd'.repeat(64),
            name: 'missing.bin',
            mimeType: 'application/octet-stream',
            size: 7
        }),
        /is not available locally/
    );
    const immediateUnregistered = [...unregistered];
    const trackedAfterFailure = record.assetReferenceIds?.size || 0;
    const activeAfterFailure = activeReferences.size;

    runtime.destroy();
    await waitForAsyncWork();

    assert.equal(registered.length, 1);
    assert.deepEqual(immediateUnregistered, [registered[0]],
        'failed resolution unregisters before returning the error');
    assert.equal(trackedAfterFailure, 0,
        'failed resolution removes its ID from manager bookkeeping');
    assert.equal(activeAfterFailure, 0);
    assert.deepEqual(unregistered, [registered[0]],
        'later teardown must not unregister the failed reference a second time');
});

test('simultaneous component reads share storage work until a transfer completes', async () => {
    const runtime = new ComponentRuntimeManager({ modules: { get: () => null } },
        new ComponentRegistry(), { get: () => null }, { api: {} });
    const asset = { hash: 'a'.repeat(64), mimeType: 'model/gltf-binary' };
    let reads = 0;
    const files = { api: { ensureBlob: async () => ++reads } };
    const first = runtime._readComponentAsset(files, asset);
    const duplicate = runtime._readComponentAsset(files, { ...asset });
    assert.equal(reads, 1);
    runtime.refreshAssets(asset.hash);
    const fresh = runtime._readComponentAsset(files, asset);
    assert.deepEqual(await Promise.all([first, duplicate, fresh]), [1, 1, 2]);
    assert.equal(runtime.pendingAssetReads.size, 0);
    runtime.destroy();
});

test('stale asset resolution cannot reuse a respawned component reference ID', async () => {
    const registry = new ComponentRegistry();
    const entities = new Map();
    const registered = [];
    const unregistered = [];
    const transfers = [];
    const activeReferences = new Map();
    const oldAsset = {
        hash: 'e'.repeat(64),
        name: 'old.bin',
        mimeType: 'application/octet-stream',
        size: 3,
        owner: 'old-owner'
    };
    const replacementAsset = {
        hash: 'f'.repeat(64),
        name: 'replacement.bin',
        mimeType: 'application/octet-stream',
        size: 4,
        owner: 'replacement-owner'
    };
    let releaseOldEnsure;
    let markOldEnsureStarted;
    const oldEnsureStarted = new Promise((resolve) => { markOldEnsureStarted = resolve; });
    const oldEnsureResult = new Promise((resolve) => { releaseOldEnsure = resolve; });
    let oldEnsureCalls = 0;

    registry.register({
        type: 'respawned-asset-probe',
        version: 1,
        displayName: 'Respawned Asset Probe',
        targets: ['object'],
        defaultProperties: { asset: null },
        propertySchema: { asset: { type: 'asset' } },
        createRuntime(context) {
            return {
                async start() {
                    await context.resolveAsset(context.getComponent().properties.asset);
                }
            };
        }
    });

    const files = { api: {
        registerAssetReference(referenceId, manifest) {
            registered.push({ referenceId, hash: manifest.hash });
            activeReferences.set(referenceId, manifest.hash);
            return true;
        },
        unregisterAssetReference(referenceId) {
            unregistered.push(referenceId);
            return activeReferences.delete(referenceId);
        },
        ensureBlob: async (_fileId, manifest) => {
            if (manifest.hash === replacementAsset.hash) return new Blob(['replacement']);
            oldEnsureCalls++;
            if (oldEnsureCalls === 1) {
                markOldEnsureStarted();
                return await oldEnsureResult;
            }
            return null;
        },
        async requestTransfer(referenceId, owner) {
            transfers.push({
                referenceId,
                owner,
                activeHash: activeReferences.get(referenceId) || null
            });
        }
    } };
    const grid = { modules: {
        get(id) {
            if (id === 'core.entities') {
                return { api: { get: (objectId) => entities.get(objectId) || null } };
            }
            if (id === 'core.files') return files;
            return null;
        },
        emit() {}
    } };
    const runtime = new ComponentRuntimeManager(
        grid,
        registry,
        { get: () => null },
        { api: {} }
    );
    const makeObject = (asset) => ({
        id: 'respawned-asset-object',
        data: { components: [registry.create('respawned-asset-probe', { asset }, {
            id: 'respawned-asset-component',
            targetKind: 'object'
        })] }
    });

    const original = makeObject(oldAsset);
    entities.set(original.id, original);
    runtime.attachObject(original);
    await oldEnsureStarted;

    runtime.detachObject(original.id);
    const replacement = makeObject(replacementAsset);
    entities.set(replacement.id, replacement);
    runtime.attachObject(replacement);
    await waitForAsyncWork();

    releaseOldEnsure(null);
    await waitForAsyncWork(12);

    const oldRegistration = registered.find((entry) => entry.hash === oldAsset.hash);
    const replacementRegistration = registered.find((entry) =>
        entry.hash === replacementAsset.hash);
    const staleTransfersUnderReplacementId = transfers.filter((entry) =>
        entry.referenceId === replacementRegistration?.referenceId);

    runtime.destroy();
    await waitForAsyncWork();

    assert.ok(oldRegistration);
    assert.ok(replacementRegistration);
    assert.notEqual(oldRegistration.referenceId, replacementRegistration.referenceId,
        'a recreated record must receive a globally distinct runtime reference ID');
    assert.deepEqual(staleTransfersUnderReplacementId, [],
        'stale resolution must never request its old asset through the replacement reference');
    assert.equal(transfers.every((entry) =>
        entry.owner !== oldAsset.owner || entry.activeHash !== replacementAsset.hash), true);
});

test('runtime reconciliation attaches, disables, re-enables, removes, and cleans up components', async () => {
    const registry = new ComponentRegistry();
    const lifecycle = { starts: 0, destroys: 0, frames: 0 };
    registry.register({
        type: 'lifecycle-probe',
        version: 1,
        displayName: 'Lifecycle Probe',
        targets: ['object'],
        defaultProperties: { configured: 'persisted' },
        propertySchema: { configured: { type: 'string' } },
        createRuntime() {
            return {
                needsUpdate: true,
                localState: { cachedValue: 99 },
                start() {
                    lifecycle.starts++;
                },
                updateFrame() {
                    lifecycle.frames++;
                },
                destroy() {
                    lifecycle.destroys++;
                }
            };
        }
    });

    const harness = createRuntimeHarness(registry);
    const object = { id: 'object-1', data: { name: 'Probe', components: [] } };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);

    object.data.components.push(registry.create('lifecycle-probe', {}, {
        id: 'probe-1',
        targetKind: 'object'
    }));
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    assert.equal(lifecycle.starts, 1);
    harness.runtime.update(1 / 60);
    assert.equal(lifecycle.frames, 1);

    const serialized = JSON.parse(JSON.stringify(object.data));
    assert.deepEqual(serialized.components[0].properties, { configured: 'persisted' });
    assert.equal(JSON.stringify(serialized).includes('cachedValue'), false);
    assert.equal(JSON.stringify(serialized).includes('localState'), false);

    object.data.components[0].enabled = false;
    harness.runtime.reconcileObject(object);
    assert.equal(lifecycle.destroys, 1);
    harness.runtime.update(1 / 60);
    assert.equal(lifecycle.frames, 1, 'disabled components do no frame work');

    object.data.components[0].enabled = true;
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    assert.equal(lifecycle.starts, 2);

    object.data.components.splice(0, 1);
    harness.runtime.reconcileObject(object);
    assert.equal(lifecycle.destroys, 2);
    assert.equal(harness.runtime.getRecord('probe-1'), null);

    harness.runtime.destroy();
    assert.equal(lifecycle.destroys, 2, 'removed runtimes are not destroyed twice');
});

test('disabling a replicated component forgets stale transport before re-enable', async () => {
    const registry = new ComponentRegistry();
    const restoredValues = [];
    let hasTransportState = false;
    let registrations = 0;
    let disposals = 0;
    let forgotten = 0;
    registry.register({
        type: 'replicated-enable-probe',
        version: 1,
        displayName: 'Replicated Enable Probe',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        replication: createSharedPlaybackReplication({
            commands: [],
            validateState: () => true
        }),
        createRuntime() {
            return {
                captureReplicatedState: () => ({ status: 'stopped' }),
                applyReplicatedState: () => true,
                onReplicationRegistered({ restored }) {
                    restoredValues.push(restored);
                }
            };
        }
    });
    const owner = 'local-owner';
    const entities = new Map();
    const replication = {
        registerRuntime() {
            registrations++;
            let active = true;
            return () => {
                if (!active) return false;
                active = false;
                disposals++;
                return true;
            };
        },
        restoreRegisteredRuntime: async () => hasTransportState,
        forgetIdentity() {
            forgotten++;
            hasTransportState = false;
            return true;
        }
    };
    const spaces = { api: {
        getActiveLayer: () => 7,
        getEntityLayerId: () => 7,
        getLoadedEntityIds: () => new Set(entities.keys()),
        getContext: () => ({ type: 'personal' }),
        getLayerContext: () => ({ type: 'personal' }),
        getLayerInfo: () => ({ owner })
    } };
    const grid = { modules: {
        get(id) {
            if (id === 'core.entities') {
                return { api: { get: (objectId) => entities.get(objectId) || null } };
            }
            if (id === 'core.spaces') return spaces;
            if (id === 'core.users') {
                return { api: { getCurrentUser: () => ({ publicKey: owner }) } };
            }
            return null;
        },
        emit() {}
    } };
    const runtime = new ComponentRuntimeManager(
        grid,
        registry,
        { get: () => null },
        { api: {} },
        { replication }
    );
    const object = {
        id: 'replicated-enable-object',
        data: {
            owner,
            components: [registry.create('replicated-enable-probe', {}, {
                id: 'replicated-enable-component', targetKind: 'object'
            })]
        }
    };
    entities.set(object.id, object);
    runtime.attachObject(object);
    await waitForAsyncWork();
    assert.deepEqual(restoredValues, [false]);

    hasTransportState = true;
    object.data.components[0].enabled = false;
    runtime.reconcileObject(object);
    assert.equal(disposals, 1);
    assert.equal(forgotten, 1);

    object.data.components[0].enabled = true;
    runtime.reconcileObject(object);
    await waitForAsyncWork();
    assert.equal(registrations, 2);
    assert.deepEqual(restoredValues, [false, false],
        're-enable starts from authored state instead of a disabled runtime checkpoint');
    runtime.destroy();
});

test('an object activates components after its active-space membership is established', async () => {
    const registry = new ComponentRegistry();
    let starts = 0;
    registry.register({
        type: 'membership-probe',
        version: 1,
        displayName: 'Membership Probe',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        createRuntime() {
            return { start() { starts++; } };
        }
    });
    const activeIds = new Set();
    const harness = createRuntimeHarness(registry, { activeIds });
    const object = {
        id: 'joining-object',
        data: {
            components: [registry.create('membership-probe', {}, {
                id: 'membership-1', targetKind: 'object'
            })]
        }
    };
    harness.entities.set(object.id, object);

    assert.equal(harness.runtime.attachObject(object), null);
    await waitForAsyncWork();
    assert.equal(starts, 0, 'hidden or unassigned objects do no runtime work');

    activeIds.add(object.id);
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    assert.equal(starts, 1);
    harness.runtime.destroy();
});

test('a deferred placeholder cannot start component records through direct reconciliation', async () => {
    const registry = new ComponentRegistry();
    let starts = 0;
    registry.register({
        type: 'deferred-probe',
        version: 1,
        displayName: 'Deferred Probe',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        createRuntime() {
            return { start() { starts++; } };
        }
    });
    const activeIds = new Set(['deferred-object']);
    const harness = createRuntimeHarness(registry, { activeIds });
    const object = {
        id: 'deferred-object',
        _deferComponentRuntime: true,
        data: {
            components: [registry.create('deferred-probe', {}, {
                id: 'deferred-1', targetKind: 'object'
            })]
        }
    };
    harness.entities.set(object.id, object);

    assert.equal(harness.runtime.attachObject(object), null);
    assert.equal(harness.runtime.reconcileObject(object), null);
    await waitForAsyncWork();
    assert.equal(starts, 0);

    object._deferComponentRuntime = false;
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    assert.equal(starts, 1);
    harness.runtime.destroy();
});

test('dependency refresh keeps lighting owned by the active layer through later reconciliation', async () => {
    const registry = new ComponentRegistry();
    registry.register(createSpaceLightingComponentDefinition());
    const components = new Map([1, 2].map((layer) => [layer, [registry.create(
        'space-lighting', { exposure: layer }, { id: `lighting-${layer}`, targetKind: 'space' }
    )]]));
    let owner = null;
    let exposure = null;
    const applications = [];
    const scene = { api: {
        applyLighting(nextOwner, lighting) {
            owner = nextOwner;
            exposure = lighting.exposure;
            applications.push(exposure);
            return true;
        },
        resetLighting(previousOwner) {
            if (owner !== previousOwner) return false;
            owner = null;
            exposure = null;
            return true;
        }
    } };
    const grid = { modules: {
        get(id) {
            if (id === 'core.scene') return scene;
            if (id === 'core.spaces') return { api: {
                getActiveLayer: () => 1,
                getLoadedLayerIds: () => [1, 2],
                getSpaceComponents: (layer) => components.get(Number(layer))
            } };
            return null;
        },
        emit() {}
    } };
    const runtime = new ComponentRuntimeManager(grid, registry, { get: () => null }, { api: {} });
    try {
        runtime.syncLoadedSpaces();
        await waitForAsyncWork();
        for (let reload = 0; reload < 2; reload++) {
            runtime.suspendTypes(['space-lighting']);
            runtime.refreshTypes(['space-lighting']);
            await waitForAsyncWork();
            assert.equal(exposure, 1, 'dependency reload must not apply lighting from a retained layer');
            assert.equal(runtime.getRecord('lighting-2').runtime, null);
            assert.equal(runtime.getRecord('lighting-2').status.state, 'paused');
            const restoredOwner = owner;
            // UI queries drain pending target reconciliation, including when a
            // context menu opens. This must not reset restored lighting.
            runtime.syncActiveSpace();
            await waitForAsyncWork();
            assert.equal(owner, restoredOwner);
            assert.equal(exposure, 1);
        }
        assert.deepEqual(applications, [1, 1, 1]);
    } finally {
        runtime.destroy();
    }
});

for (const refresh of ['types', 'assets', 'behaviors']) {
    for (const scope of ['active', 'visible', 'background']) {
        test(`${refresh} refresh respects ${scope} scope in active, overlaid and hidden layers`, async () => {
            const registry = new ComponentRegistry();
            const starts = [];
            const type = refresh === 'behaviors' ? 'behavior' : 'refresh-probe';
            registry.register({
                type, version: 1, displayName: 'Refresh probe', targets: ['space'],
                runtimeScope: scope,
                defaultProperties: { asset: null, behaviorType: 'refresh-probe' },
                propertySchema: { asset: { type: 'asset' }, behaviorType: { type: 'string' } },
                createRuntime(context) {
                    return { start() { starts.push(Number(context.target.id)); } };
                }
            });
            const components = new Map([1, 2, 3].map((layer) => [layer, [registry.create(type, {
                asset: { hash: 'a'.repeat(64), name: 'sky.png' }
            }, { id: `probe-${layer}`, targetKind: 'space' })]]));
            const grid = { modules: {
                get: (id) => id === 'core.spaces' ? { api: {
                    getActiveLayer: () => 1,
                    getVisibleLayerIds: () => [1, 2],
                    getLoadedLayerIds: () => [1, 2, 3],
                    getSpaceComponents: (layer) => components.get(Number(layer))
                } } : null,
                emit() {}
            } };
            const runtime = new ComponentRuntimeManager(grid, registry, { get: () => null }, { api: {} });
            try {
                runtime.syncLoadedSpaces();
                await waitForAsyncWork();
                starts.length = 0;
                if (refresh === 'types') runtime.refreshTypes([type]);
                if (refresh === 'assets') runtime.refreshAssets('a'.repeat(64));
                if (refresh === 'behaviors') runtime.refreshBehaviorTypes(['refresh-probe']);
                await waitForAsyncWork();
                const expected = scope === 'active' ? [1] : scope === 'visible' ? [1, 2] : [1, 2, 3];
                assert.deepEqual(starts, expected);
                for (const layer of [1, 2, 3]) {
                    const record = runtime.getRecord(`probe-${layer}`);
                    assert.equal(Boolean(record.runtime), expected.includes(layer));
                    assert.equal(record.status.state, expected.includes(layer) ? 'ready' : 'paused');
                }
            } finally {
                runtime.destroy();
            }
        });
    }
}

test('background-scoped runtimes continue in a loaded inactive layer and stop on release', async () => {
    const registry = new ComponentRegistry();
    const entities = new Map();
    const loadedEntityIds = new Set(['retained-object']);
    const loadedLayerIds = new Set([1, 2]);
    const entityLayers = new Map([['retained-object', 2]]);
    const spaceComponents = new Map();
    let activeLayer = 2;
    const lifecycle = {
        background: { starts: [], frames: [], destroys: [] },
        active: { starts: [], frames: [], destroys: [] }
    };

    const registerProbe = (scope) => registry.register({
        type: `${scope}-layer-probe`,
        version: 1,
        displayName: `${scope} layer probe`,
        targets: ['object', 'space'],
        runtimeScope: scope === 'background' ? 'background' : 'active',
        defaultProperties: { value: 0 },
        propertySchema: { value: { type: 'number' } },
        createRuntime(context) {
            const key = `${context.target.kind}:${context.target.id}`;
            return {
                needsUpdate: true,
                start() { lifecycle[scope].starts.push(key); },
                updateFrame() { lifecycle[scope].frames.push(key); },
                destroy() { lifecycle[scope].destroys.push(key); }
            };
        }
    });
    registerProbe('background');
    registerProbe('active');

    const createComponents = (targetKind, prefix) => [
        registry.create('background-layer-probe', {}, {
            id: `${prefix}-background`, targetKind
        }),
        registry.create('active-layer-probe', {}, {
            id: `${prefix}-active`, targetKind
        })
    ];
    const object = {
        id: 'retained-object',
        visible: true,
        data: { components: createComponents('object', 'object') }
    };
    entities.set(object.id, object);
    spaceComponents.set(1, []);
    spaceComponents.set(2, createComponents('space', 'space'));

    const grid = {
        modules: {
            get(id) {
                if (id === 'core.entities') {
                    return { api: { get: (objectId) => entities.get(objectId) || null } };
                }
                if (id === 'core.spaces') {
                    return { api: {
                        getActiveLayer: () => activeLayer,
                        getActiveEntityIds: () => activeLayer === 2
                            ? new Set(loadedEntityIds)
                            : new Set(),
                        getLoadedEntityIds: () => new Set(loadedEntityIds),
                        getLoadedLayerIds: () => [...loadedLayerIds],
                        getEntityLayerId: (objectId) => entityLayers.get(objectId) ?? null,
                        getSpaceComponents: (layerId) => spaceComponents.get(Number(layerId)) || []
                    } };
                }
                return null;
            },
            emit() {}
        }
    };
    const runtime = new ComponentRuntimeManager(
        grid,
        registry,
        { get: () => null },
        { api: {} }
    );

    runtime.syncLoadedSpaces();
    runtime.syncLoadedObjects();
    await waitForAsyncWork();
    runtime.runScheduledFrame(1 / 60);
    assert.deepEqual(new Set(lifecycle.background.starts),
        new Set(['object:retained-object', 'space:2']));
    assert.deepEqual(new Set(lifecycle.active.starts),
        new Set(['object:retained-object', 'space:2']));
    assert.equal(lifecycle.background.frames.length, 2);
    assert.equal(lifecycle.active.frames.length, 2);

    const objectBackgroundRuntime = runtime.getRecord('object-background').runtime;
    const spaceBackgroundRuntime = runtime.getRecord('space-background').runtime;
    activeLayer = 1;
    object.visible = false;
    runtime.syncLoadedSpaces();
    runtime.syncLoadedObjects();
    await waitForAsyncWork();

    assert.equal(runtime.getRecord('object-background').runtime, objectBackgroundRuntime,
        'an object background runtime remains live when its loaded layer becomes inactive');
    assert.equal(runtime.getRecord('space-background').runtime, spaceBackgroundRuntime,
        'a space background runtime remains live when its loaded layer becomes inactive');
    for (const id of ['object-active', 'space-active']) {
        const record = runtime.getRecord(id);
        assert.equal(record.runtime, null);
        assert.equal(record.status.state, 'paused');
        assert.match(record.status.message, /only while this layer is active/);
    }
    assert.deepEqual(new Set(lifecycle.active.destroys),
        new Set(['object:retained-object', 'space:2']));

    const editedWhileHidden = structuredClone(object.data.components);
    editedWhileHidden.find((component) => component.id === 'object-active')
        .properties.value = 1;
    const activeStartsBeforeStaging = lifecycle.active.starts.length;
    const hiddenLease = await runtime.stageCandidate(
        { kind: 'object', id: object.id },
        editedWhileHidden,
        { beforeComponents: object.data.components }
    );
    assert.equal(lifecycle.active.starts.length, activeStartsBeforeStaging,
        'editing hidden configuration never starts an active-only candidate runtime');
    await hiddenLease.dispose();

    runtime.runScheduledFrame(1 / 60);
    assert.equal(lifecycle.background.frames.length, 4,
        'background work remains scheduled even though retained world objects are hidden');
    assert.equal(lifecycle.active.frames.length, 2,
        'active-only work stays paused in an inactive layer');

    loadedEntityIds.delete(object.id);
    loadedLayerIds.delete(2);
    runtime.syncLoadedSpaces();
    runtime.syncLoadedObjects();
    await waitForAsyncWork();

    for (const id of ['object-background', 'object-active', 'space-background', 'space-active']) {
        assert.equal(runtime.getRecord(id), null, `released runtime ${id} is removed`);
        assert.equal(runtime.getProfile(id), null, `released scheduler profile ${id} is removed`);
    }
    assert.deepEqual(new Set(lifecycle.background.destroys),
        new Set(['object:retained-object', 'space:2']));
    runtime.runScheduledFrame(1 / 60);
    assert.equal(lifecycle.background.frames.length, 4,
        'released background runtimes cannot schedule more work');

    runtime.destroy();
});

test('visible-scoped runtimes follow active and overlaid layers without widening background work', async () => {
    const registry = new ComponentRegistry();
    const entities = new Map();
    const loadedEntityIds = new Set(['presented-object']);
    const loadedLayerIds = new Set([1, 2]);
    const visibleLayerIds = new Set([2]);
    const lifecycle = {
        active: { starts: 0, frames: 0, destroys: 0 },
        visible: { starts: 0, frames: 0, destroys: 0 },
        background: { starts: 0, frames: 0, destroys: 0 }
    };
    const visibleHostActivity = [];
    let activeLayer = 2;

    const registerProbe = (scope, runtimeScope = undefined) => registry.register({
        type: `${scope}-visibility-probe`,
        version: 1,
        displayName: `${scope} visibility probe`,
        targets: ['object'],
        ...(runtimeScope ? { runtimeScope } : {}),
        defaultProperties: { value: 0 },
        propertySchema: { value: { type: 'number' } },
        createRuntime() {
            return {
                needsUpdate: true,
                start() { lifecycle[scope].starts++; },
                updateFrame() { lifecycle[scope].frames++; },
                ...(scope === 'visible' ? {
                    setHostActive(active) { visibleHostActivity.push(active); }
                } : {}),
                destroy() { lifecycle[scope].destroys++; }
            };
        }
    });
    registerProbe('active');
    registerProbe('visible', 'visible');
    registerProbe('background', 'background');
    assert.equal(registry.get('active-visibility-probe').runtimeScope, 'active');
    assert.equal(registry.get('visible-visibility-probe').runtimeScope, 'visible');
    assert.equal(registry.get('background-visibility-probe').runtimeScope, 'background');

    const object = {
        id: 'presented-object',
        visible: true,
        mesh: { visible: true },
        data: {
            components: ['active', 'visible', 'background'].map((scope) =>
                registry.create(`${scope}-visibility-probe`, {}, {
                    id: `${scope}-visibility-instance`,
                    targetKind: 'object'
                }))
        }
    };
    entities.set(object.id, object);

    const grid = {
        modules: {
            get(id) {
                if (id === 'core.entities') {
                    return { api: { get: (objectId) => entities.get(objectId) || null } };
                }
                if (id === 'core.spaces') {
                    return { api: {
                        getActiveLayer: () => activeLayer,
                        getActiveEntityIds: () => activeLayer === 2
                            ? new Set(loadedEntityIds)
                            : new Set(),
                        getVisibleLayerIds: () => [...visibleLayerIds],
                        getLoadedEntityIds: () => new Set(loadedEntityIds),
                        getLoadedLayerIds: () => [...loadedLayerIds],
                        getEntityLayerId: (objectId) => objectId === object.id ? 2 : null
                    } };
                }
                return null;
            },
            emit() {}
        }
    };
    const runtime = new ComponentRuntimeManager(
        grid,
        registry,
        { get: () => null },
        { api: {} }
    );

    runtime.syncLoadedObjects();
    await waitForAsyncWork();
    runtime.runScheduledFrame(1 / 60);
    assert.deepEqual(lifecycle, {
        active: { starts: 1, frames: 1, destroys: 0 },
        visible: { starts: 1, frames: 1, destroys: 0 },
        background: { starts: 1, frames: 1, destroys: 0 }
    });
    const visibleRuntime = runtime.getRecord('visible-visibility-instance').runtime;
    const backgroundRuntime = runtime.getRecord('background-visibility-instance').runtime;

    activeLayer = 1;
    runtime.syncLoadedObjects();
    await waitForAsyncWork();
    assert.equal(runtime.getRecord('active-visibility-instance').runtime, null);
    assert.equal(runtime.getRecord('visible-visibility-instance').runtime, visibleRuntime,
        'an overlaid visible runtime survives when another layer becomes active');
    assert.equal(runtime.getRecord('background-visibility-instance').runtime, backgroundRuntime);
    assert.deepEqual(visibleHostActivity, [false],
        'retained visible runtimes are notified when their host becomes an overlay');

    visibleLayerIds.clear();
    object.mesh.visible = false;
    runtime.syncLoadedObjects();
    await waitForAsyncWork();
    const hiddenVisibleRecord = runtime.getRecord('visible-visibility-instance');
    assert.equal(hiddenVisibleRecord.runtime, null);
    assert.equal(hiddenVisibleRecord.status.state, 'paused');
    assert.match(hiddenVisibleRecord.status.message, /visible as an overlay/);
    assert.equal(runtime.getRecord('background-visibility-instance').runtime, backgroundRuntime,
        'hidden retained layers continue only explicitly background-scoped work');

    const editedWhileHidden = structuredClone(object.data.components);
    editedWhileHidden.find((component) =>
        component.id === 'visible-visibility-instance').properties.value = 1;
    const visibleStartsBeforeStaging = lifecycle.visible.starts;
    const hiddenLease = await runtime.stageCandidate(
        { kind: 'object', id: object.id },
        editedWhileHidden,
        { beforeComponents: object.data.components }
    );
    assert.equal(lifecycle.visible.starts, visibleStartsBeforeStaging,
        'candidate staging respects hidden visible-scope layers');
    await hiddenLease.dispose();

    visibleLayerIds.add(2);
    object.mesh.visible = true;
    runtime.syncLoadedObjects();
    await waitForAsyncWork();
    assert.equal(lifecycle.visible.starts, 2);
    const restartedVisibleRuntime = runtime.getRecord('visible-visibility-instance').runtime;
    assert.notEqual(restartedVisibleRuntime, visibleRuntime);

    activeLayer = 2;
    visibleLayerIds.clear();
    runtime.syncLoadedObjects();
    await waitForAsyncWork();
    assert.equal(runtime.getRecord('visible-visibility-instance').runtime, restartedVisibleRuntime,
        'visible scope also remains live while its layer is active');
    assert.deepEqual(visibleHostActivity, [false, true],
        'overlay runtimes are notified when their host becomes active again');

    loadedEntityIds.clear();
    loadedLayerIds.delete(2);
    runtime.syncLoadedObjects();
    await waitForAsyncWork();
    for (const scope of ['active', 'visible', 'background']) {
        assert.equal(runtime.getRecord(`${scope}-visibility-instance`), null);
    }
    runtime.destroy();
});

test('cross-object component ID repair preserves a self-targeting trigger', async () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'target-probe',
        version: 1,
        displayName: 'Target Probe',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        createRuntime() { return {}; }
    });
    registry.register(createTriggerComponentDefinition());
    const harness = createRuntimeHarness(registry);
    const first = {
        id: 'collision-a',
        data: { components: [registry.create('target-probe', {}, {
            id: 'shared-component-id', targetKind: 'object'
        })] }
    };
    const second = {
        id: 'collision-b',
        data: { components: [
            registry.create('target-probe', {}, {
                id: 'shared-component-id', targetKind: 'object'
            }),
            registry.create('trigger', {
                event: 'interact',
                actions: [{
                    id: 'collision-action',
                    type: 'enable-component',
                    target: {
                        kind: 'component',
                        objectId: 'self',
                        componentId: 'shared-component-id'
                    }
                }]
            }, { id: 'collision-trigger', targetKind: 'object' })
        ] }
    };
    harness.entities.set(first.id, first);
    harness.entities.set(second.id, second);
    harness.runtime.attachObject(first);
    harness.runtime.attachObject(second);
    const repairedId = second.data.components[0].id;
    assert.notEqual(repairedId, 'shared-component-id');
    assert.equal(second.data.components[1].properties.actions[0].target.componentId, repairedId);
    harness.runtime.destroy();
});

test('a failed component start never receives frame updates', async () => {
    const registry = new ComponentRegistry();
    let frames = 0;
    let destroys = 0;
    registry.register({
        type: 'failing-start',
        version: 1,
        displayName: 'Failing Start',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        createRuntime() {
            return {
                needsUpdate: true,
                async start() { throw new Error('startup failed'); },
                updateFrame() { frames++; },
                destroy() { destroys++; }
            };
        }
    });
    const harness = createRuntimeHarness(registry);
    const object = {
        id: 'failed-start-object',
        data: { components: [registry.create('failing-start', {}, {
            id: 'failed-start-component', targetKind: 'object'
        })] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();
    harness.runtime.update(1 / 60);
    assert.equal(frames, 0);
    assert.equal(harness.runtime.getStatus(
        { kind: 'object', id: object.id }, 'failed-start-component').state, 'error');
    assert.equal(destroys, 1);
    harness.runtime.destroy();
});

test('late event failures and stale contexts cannot poison a replacement runtime', async () => {
    const registry = new ComponentRegistry();
    let rejectOldEvent;
    let firstContext = null;
    let starts = 0;
    registry.register({
        type: 'generation-probe',
        version: 1,
        displayName: 'Generation Probe',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        createRuntime(context) {
            starts++;
            if (!firstContext) firstContext = context;
            return {
                handleEvent() {
                    return new Promise((_resolve, reject) => { rejectOldEvent = reject; });
                }
            };
        }
    });
    const harness = createRuntimeHarness(registry);
    const object = {
        id: 'generation-object',
        data: { components: [registry.create('generation-probe', {}, {
            id: 'generation-component', targetKind: 'object'
        })] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();
    harness.runtime.dispatchObjectEvent(object.id, 'message', { name: 'deferred' });

    object.data.components[0].enabled = false;
    harness.runtime.reconcileObject(object);
    object.data.components[0].enabled = true;
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    assert.equal(starts, 2);
    assert.equal(harness.runtime.getStatus(
        { kind: 'object', id: object.id }, 'generation-component').state, 'ready');

    firstContext.setStatus('error', 'stale context');
    rejectOldEvent(new Error('late event failure'));
    await waitForAsyncWork();
    assert.equal(harness.runtime.getStatus(
        { kind: 'object', id: object.id }, 'generation-component').state, 'ready');
    harness.runtime.destroy();
});

test('runtime updates reconcile opt-in frame work in both directions', async () => {
    const registry = new ComponentRegistry();
    let frames = 0;
    registry.register({
        type: 'update-toggle',
        version: 1,
        displayName: 'Update Toggle',
        targets: ['object'],
        defaultProperties: { active: false },
        propertySchema: { active: { type: 'boolean' } },
        createRuntime(context) {
            return {
                needsUpdate: false,
                update(component) { this.needsUpdate = component.properties.active === true; },
                updateFrame() { frames++; }
            };
        }
    });
    const harness = createRuntimeHarness(registry);
    const object = {
        id: 'update-toggle-object',
        data: { components: [registry.create('update-toggle', {}, {
            id: 'update-toggle-component', targetKind: 'object'
        })] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();
    harness.runtime.update(1 / 60);
    assert.equal(frames, 0);

    object.data.components[0].properties.active = true;
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    harness.runtime.update(1 / 60);
    assert.equal(frames, 1);

    object.data.components[0].properties.active = false;
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    harness.runtime.update(1 / 60);
    assert.equal(frames, 1);
    harness.runtime.destroy();
});

test('component runtimes expose cloned editor-only state through the public API', async () => {
    const registry = new ComponentRegistry();
    const playback = { currentTime: 4.5, duration: 20 };
    registry.register({
        type: 'runtime-state-probe',
        version: 1,
        displayName: 'Runtime State Probe',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        createRuntime() {
            return { getEditorState: () => ({ playback }) };
        }
    });
    const harness = createRuntimeHarness(registry);
    const object = {
        id: 'runtime-state-object',
        data: { components: [registry.create('runtime-state-probe', {}, {
            id: 'runtime-state-component', targetKind: 'object'
        })] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    const target = { kind: 'object', id: object.id };
    const state = harness.runtime.getEditorState(target, 'runtime-state-component');
    assert.deepEqual(state, { playback: { currentTime: 4.5, duration: 20 } });
    state.playback.currentTime = 99;
    assert.equal(playback.currentTime, 4.5, 'the editor cannot mutate runtime-owned state');
    assert.deepEqual(CoreComponents.api.getComponentRuntimeState.call({
        grid: harness.grid,
        runtime: harness.runtime
    }, target, 'runtime-state-component'), {
        playback: { currentTime: 4.5, duration: 20 }
    });

    object.data.components[0].enabled = false;
    harness.runtime.reconcileObject(object);
    assert.equal(harness.runtime.getEditorState(target, 'runtime-state-component'), null);
    harness.runtime.destroy();
});

test('replacing a component definition rebuilds existing runtimes', async () => {
    const registry = new ComponentRegistry();
    const lifecycle = [];
    const definition = (label) => ({
        type: 'replaceable-probe',
        version: 1,
        displayName: 'Replaceable Probe',
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        createRuntime() {
            return {
                start() { lifecycle.push(`${label}:start`); },
                destroy() { lifecycle.push(`${label}:destroy`); }
            };
        }
    });
    registry.register(definition('old'), { owner: 'plugin' });
    const harness = createRuntimeHarness(registry);
    const object = {
        id: 'replaceable-object',
        data: { components: [registry.create('replaceable-probe', {}, {
            id: 'replaceable-component', targetKind: 'object'
        })] }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();
    registry.register(definition('new'), { owner: 'plugin', replace: true });
    harness.runtime.reconcileObject(object);
    await waitForAsyncWork();
    assert.deepEqual(lifecycle, ['old:start', 'old:destroy', 'new:start']);
    harness.runtime.destroy();
});

test('interact triggers target stable audio IDs in authored order and emit messages', async () => {
    const registry = new ComponentRegistry();
    const operations = [];
    const audioState = new Map();

    registry.register(createInteractionComponentDefinition());
    registry.register({
        type: 'audio-source',
        version: 1,
        displayName: 'Audio Source',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: { volume: 1 },
        propertySchema: { volume: { type: 'number', min: 0, max: 1 } },
        actions: {
            async toggle(runtime) {
                operations.push(`${runtime.id}:begin`);
                await new Promise((resolve) => setImmediate(resolve));
                runtime.playing = !runtime.playing;
                audioState.set(runtime.id, runtime.playing);
                operations.push(`${runtime.id}:end`);
            }
        },
        createRuntime(context) {
            return {
                id: context.getComponent().id,
                playing: false
            };
        }
    });
    registry.register(createTriggerComponentDefinition());

    const harness = createRuntimeHarness(registry);
    const object = {
        id: 'radio-object',
        data: {
            components: [
                registry.create('audio-source', { volume: 0.6 }, {
                    id: 'radio-audio', targetKind: 'object'
                }),
                registry.create('audio-source', { volume: 0.2 }, {
                    id: 'unrelated-audio', targetKind: 'object'
                }),
                registry.create('trigger', {
                    event: 'interact',
                    prompt: 'Turn radio on/off',
                    actions: [
                        {
                            id: 'action-1',
                            type: 'toggle-audio',
                            target: {
                                kind: 'component',
                                objectId: 'self',
                                componentId: 'radio-audio'
                            }
                        },
                        {
                            id: 'action-2',
                            type: 'toggle-audio',
                            target: {
                                kind: 'component',
                                objectId: 'self',
                                componentId: 'unrelated-audio'
                            }
                        },
                        {
                            id: 'action-3',
                            type: 'emit-message',
                            target: { kind: 'object', objectId: 'self' },
                            message: 'radio-toggled',
                            value: { source: 'test' }
                        }
                    ]
                }, { id: 'trigger-1', targetKind: 'object' })
            ]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    assert.deepEqual(resolveObjectInteraction(object.data.components, registry), {
        componentId: 'trigger-1',
        activation: 'double-click',
        label: 'Turn radio on/off',
        prompt: 'Turn radio on/off'
    });

    assert.equal(harness.runtime.dispatchObjectEvent(object.id, 'interact'), true);
    await waitForAsyncWork(12);

    assert.deepEqual(operations, [
        'radio-audio:begin',
        'radio-audio:end',
        'unrelated-audio:begin',
        'unrelated-audio:end'
    ]);
    assert.equal(audioState.get('radio-audio'), true);
    assert.equal(audioState.get('unrelated-audio'), true);

    const message = harness.emitted.find((entry) => entry.event === 'component:message');
    assert.deepEqual(message?.payload, {
        objectId: object.id,
        name: 'radio-toggled',
        payload: { source: 'test' },
        source: { objectId: object.id, componentId: 'trigger-1' },
        delivered: true
    });

    harness.runtime.destroy();
});

test('a valid interact trigger remains self-sufficient beside an unsupported Interaction component', async () => {
    const registry = new ComponentRegistry();
    registry.register(createInteractionComponentDefinition());
    registry.register(createTriggerComponentDefinition());
    const harness = createRuntimeHarness(registry);
    const object = {
        id: 'future-interaction-object',
        data: {
            components: [{
                id: 'future-interaction',
                type: 'interaction',
                version: 2,
                enabled: true,
                properties: { prompt: 'Do not run' }
            }, registry.create('trigger', {
                event: 'interact',
                actions: [{
                    id: 'future-action',
                    type: 'emit-message',
                    target: { kind: 'object', objectId: 'self' },
                    message: 'should-not-fire'
                }]
            }, { id: 'future-trigger', targetKind: 'object' })]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    assert.equal(harness.runtime.getStatus(
        { kind: 'object', id: object.id }, 'future-interaction').state, 'unsupported');
    assert.equal(harness.runtime.dispatchObjectEvent(object.id, 'interact'), true);
    await waitForAsyncWork();
    assert.equal(harness.emitted.some((entry) =>
        entry.event === 'component:message' && entry.payload.name === 'should-not-fire'), true);
    harness.runtime.destroy();
});

test('interaction eligibility ignores disabled, invalid, and non-interact triggers', () => {
    const registry = new ComponentRegistry();
    const interactionDefinition = createInteractionComponentDefinition();
    const triggerDefinition = createTriggerComponentDefinition();
    registry.register(interactionDefinition);
    registry.register(triggerDefinition);
    assert.equal(interactionDefinition.propertySchema.prompt.label, 'Interaction label');
    assert.equal(triggerDefinition.propertySchema.prompt.label, 'Interaction label');
    const components = [
        registry.create('trigger', { event: 'interact', actions: [] }, {
            id: 'disabled-trigger', enabled: false, targetKind: 'object'
        }),
        registry.create('trigger', { event: 'message', actions: [] }, {
            id: 'message-trigger', targetKind: 'object'
        }),
        {
            id: 'future-trigger', type: 'trigger', version: 99, enabled: true,
            properties: { event: 'interact', prompt: 'Future' }
        }
    ];
    assert.equal(resolveObjectInteraction(components, registry), null);

    components.push(registry.create('interaction', { prompt: 'Legacy label' }, {
        id: 'legacy-interaction', targetKind: 'object'
    }));
    assert.equal(resolveObjectInteraction(components, registry)?.label, 'Legacy label');

    components.push(registry.create('trigger', {
        event: 'interact', prompt: 'Trigger label', actions: []
    }, { id: 'labelled-trigger', targetKind: 'object' }));
    assert.equal(resolveObjectInteraction(components, registry)?.label, 'Trigger label');

    const defaultTrigger = registry.create('trigger', {}, {
        id: 'default-trigger', targetKind: 'object'
    });
    assert.equal(Object.prototype.hasOwnProperty.call(defaultTrigger.properties, 'prompt'), false,
        'legacy-compatible Trigger v1 does not serialize a label until one is authored');
});

test('interaction activation defaults to double-click and Interaction Settings overrides the Trigger gesture', () => {
    const registry = new ComponentRegistry();
    registry.register(createInteractionComponentDefinition()); registry.register(createTriggerComponentDefinition());
    const trigger = registry.create('trigger', { activation: 'single-click', prompt: 'Press', actions: [] },
        { id: 'click-trigger', targetKind: 'object' });
    assert.equal(resolveObjectInteraction([trigger], registry).activation, 'single-click');
    const settings = registry.create('interaction', {}, { id: 'settings', targetKind: 'object' });
    assert.equal(resolveObjectInteraction([trigger, settings], registry).activation, 'double-click');
    settings.properties.activation = 'single-click';
    trigger.properties.activation = 'double-click';
    assert.equal(resolveObjectInteraction([trigger, settings], registry).activation, 'single-click');
    settings.enabled = false;
    assert.equal(resolveObjectInteraction([trigger, settings], registry).activation, 'double-click');
    assert.equal(createTriggerComponentDefinition().version, 1);
    assert.equal(createInteractionComponentDefinition().version, 1);
});

test('owner-audience triggers resolve only for the object owner', () => {
    const registry = new ComponentRegistry();
    const definition = createTriggerComponentDefinition();
    registry.register(definition);
    assert.deepEqual(definition.propertySchema.audience.options, [
        { value: 'everyone', label: 'Everyone' },
        { value: 'owner', label: 'Object owner only' }
    ]);
    const components = [registry.create('trigger', {
        event: 'interact',
        prompt: 'Owner controls',
        audience: 'owner',
        actions: []
    }, { id: 'owner-trigger', targetKind: 'object' })];

    assert.equal(resolveObjectInteraction(components, registry), null,
        'owner-only interactions fail closed without identity context');
    assert.equal(resolveObjectInteraction(components, registry, {
        ownerId: 'owner-key', currentUserId: 'peer-key'
    }), null);
    assert.equal(resolveObjectInteraction(components, registry, {
        ownerId: 'owner-key', currentUserId: 'owner-key'
    })?.label, 'Owner controls');

    const object = { data: { owner: 'owner-key', components } };
    const module = {
        registry,
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.entities') return { api: { get: () => object } };
                    if (id === 'core.users') {
                        return { api: { getCurrentUser: () => ({ publicKey: 'peer-key' }) } };
                    }
                    return null;
                }
            }
        }
    };
    assert.equal(CoreComponents.api.getInteraction.call(module, 'owner-object'), null,
        'the public component API applies the local identity filter');
});

test('a public interaction cannot dispatch an owner-only sibling trigger for a peer', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTriggerComponentDefinition());
    registry.register({
        type: 'audience-collision-probe',
        version: 1,
        displayName: 'Audience Collision Probe',
        targets: ['object'],
        defaultProperties: { audience: 'owner' },
        propertySchema: {
            audience: { type: 'enum', options: ['owner', 'everyone'] }
        },
        createRuntime(context) {
            return {
                handleEvent(eventName) {
                    if (eventName !== 'interact') return false;
                    context.grid.modules.emit('audience-collision:interacted', {
                        objectId: context.target.id
                    });
                    return true;
                }
            };
        }
    });
    const harness = createRuntimeHarness(registry, { currentUserId: 'peer-key' });
    const action = (id, message, audience) => registry.create('trigger', {
        event: 'interact',
        prompt: message,
        audience,
        actions: [{
            id: `${id}-action`,
            type: 'emit-message',
            target: { kind: 'object', objectId: 'self' },
            message
        }]
    }, { id, targetKind: 'object' });
    const object = {
        id: 'mixed-audience-object',
        data: {
            owner: 'owner-key',
            components: [
                action('public-trigger', 'public-action', 'everyone'),
                action('owner-trigger', 'owner-action', 'owner'),
                registry.create('audience-collision-probe', {}, {
                    id: 'collision-probe', targetKind: 'object'
                })
            ]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    assert.equal(harness.runtime.dispatchObjectEvent(object.id, 'interact'), true);
    await waitForAsyncWork();
    assert.deepEqual(harness.emitted
        .filter((entry) => entry.event === 'component:message')
        .map((entry) => entry.payload.name), ['public-action']);
    assert.deepEqual(harness.emitted.find((entry) =>
        entry.event === 'audience-collision:interacted')?.payload, {
        objectId: object.id
    }, 'non-Trigger components retain their own audience property semantics');
    harness.runtime.destroy();
});

test('reordering components changes subsequent event invocation order by stable ID', async () => {
    const registry = new ComponentRegistry();
    const invocations = [];
    registry.register(createInteractionComponentDefinition());
    registry.register({
        type: 'event-probe',
        version: 1,
        displayName: 'Event Probe',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: {},
        propertySchema: {},
        createRuntime(context) {
            return {
                handleEvent(name) {
                    if (name === 'interact') invocations.push(context.getComponent().id);
                }
            };
        }
    });
    const harness = createRuntimeHarness(registry);
    const object = {
        id: 'ordered-events',
        data: {
            components: [
                registry.create('interaction', { prompt: 'Legacy interaction label' }, {
                    id: 'interaction', targetKind: 'object'
                }),
                registry.create('event-probe', {}, { id: 'probe-a', targetKind: 'object' }),
                registry.create('event-probe', {}, { id: 'probe-b', targetKind: 'object' })
            ]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    assert.equal(resolveObjectInteraction(object.data.components, registry)?.label,
        'Legacy interaction label');
    assert.equal(harness.runtime.dispatchObjectEvent(object.id, 'interact'), true,
        'an Interaction-only legacy object remains eligible');
    await waitForAsyncWork();
    assert.deepEqual(invocations, ['probe-a', 'probe-b']);

    invocations.length = 0;
    const reorderModule = {
        runtime: harness.runtime,
        _resolveMutableTarget: () => ({
            target: { kind: 'object', id: object.id },
            components: object.data.components
        }),
        _commitTarget() {}
    };
    assert.equal(CoreComponents.api.moveComponent.call(
        reorderModule,
        { kind: 'object', id: object.id },
        'probe-b',
        { beforeId: 'probe-a' }
    ), true);
    assert.equal(harness.runtime.dispatchObjectEvent(object.id, 'interact'), true);
    await waitForAsyncWork();
    assert.deepEqual(invocations, ['probe-b', 'probe-a']);
    harness.runtime.destroy();
});

test('message cycles are bounded for triggers and asynchronous built-in behaviors', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTriggerComponentDefinition());
    registry.register(createBehaviorComponentDefinition());
    const behaviorDefinition = {
        type: 'echo-message',
        async onMessage(api, event) {
            await Promise.resolve();
            api.emit(event.name, event.payload);
        }
    };
    const behaviorRegistry = {
        get: (type) => type === behaviorDefinition.type ? behaviorDefinition : null
    };
    const harness = createRuntimeHarness(registry, { behaviorRegistry });
    const object = {
        id: 'message-loop-object',
        data: {
            components: [
                registry.create('trigger', {
                    event: 'message',
                    actions: [{
                        id: 'loop-action',
                        type: 'emit-message',
                        target: { kind: 'object', objectId: 'self' },
                        message: 'loop'
                    }]
                }, { id: 'loop-trigger', targetKind: 'object' }),
                registry.create('behavior', {
                    behaviorType: 'echo-message'
                }, { id: 'loop-behavior', targetKind: 'object' })
            ]
        }
    };
    harness.entities.set(object.id, object);
    harness.runtime.attachObject(object);
    await waitForAsyncWork();

    assert.equal(harness.runtime.emitMessage(object.id, 'loop', { value: 1 }), true);
    await waitForAsyncWork(12);
    const messages = harness.emitted.filter((entry) =>
        entry.event === 'component:message' && entry.payload.name === 'loop');
    assert.ok(messages.length >= 2);
    assert.ok(messages.length <= 4, 'a cycle is stopped without unbounded recursive delivery');
    assert.equal(messages.some((entry) => entry.payload.blocked === 'cycle'), true);
    assert.equal(harness.runtime.activeMessages.size, 0);
    harness.runtime.destroy();
});

test('space behaviors can emit and receive named messages on their space host', async () => {
    const registry = new ComponentRegistry();
    registry.register(createBehaviorComponentDefinition());
    const received = [];
    const behaviorRegistry = {
        get(type) {
            return type === 'space-listener' ? {
                type,
                onMessage(_api, event) { received.push(event); }
            } : null;
        }
    };
    const harness = createRuntimeHarness(registry, { behaviorRegistry });
    const component = registry.create('behavior', {
        behaviorType: 'space-listener'
    }, { id: 'space-behavior', targetKind: 'space' });
    harness.runtime._reconcileHost({
        key: 'space:4',
        target: { kind: 'space', id: '4' },
        object: null,
        layerId: 4,
        components: [component]
    });
    await waitForAsyncWork();
    assert.equal(harness.runtime.emitMessage(
        { kind: 'space', id: '4' }, 'ambient-changed', { active: true }), true);
    await waitForAsyncWork();
    assert.equal(received.length, 1);
    assert.equal(received[0].targetKind, 'space');
    assert.equal(received[0].targetId, '4');
    assert.deepEqual(received[0].payload, { active: true });
    harness.runtime.destroy();
});

test('component actions cannot use a stable component ID through the wrong object target', async () => {
    const registry = new ComponentRegistry();
    const toggles = [];
    registry.register({
        type: 'audio-source',
        version: 1,
        displayName: 'Audio Source',
        targets: ['object'],
        defaultProperties: { volume: 1 },
        propertySchema: { volume: { type: 'number' } },
        actions: {
            toggle(runtime) {
                toggles.push(runtime.objectId);
            }
        },
        createRuntime(context) {
            return { objectId: context.target.id };
        }
    });

    const harness = createRuntimeHarness(registry);
    const first = {
        id: 'object-a',
        data: { components: [registry.create('audio-source', {}, {
            id: 'audio-a', targetKind: 'object'
        })] }
    };
    const second = {
        id: 'object-b',
        data: { components: [registry.create('audio-source', {}, {
            id: 'audio-b', targetKind: 'object'
        })] }
    };
    harness.entities.set(first.id, first);
    harness.entities.set(second.id, second);
    const firstHost = harness.runtime.attachObject(first);
    harness.runtime.attachObject(second);
    await waitForAsyncWork();

    const mismatched = harness.runtime.executeTriggerAction(firstHost, {
        type: 'toggle-audio',
        target: { kind: 'component', objectId: second.id, componentId: 'audio-a' }
    });
    assert.equal(mismatched, false);
    assert.deepEqual(toggles, []);

    const wrongProperty = harness.runtime.executeTriggerAction(firstHost, {
        type: 'set-property',
        target: { kind: 'component', objectId: 'self', componentId: 'audio-a' },
        property: 'notInSchema',
        value: 4
    });
    assert.equal(wrongProperty, false);
    assert.deepEqual(harness.mutations, []);

    const firstRecord = harness.runtime.getRecord('audio-a');
    const behaviorApi = harness.runtime.createBehaviorAPI(firstRecord);
    assert.equal(behaviorApi.invoke('audio-b', 'toggle'), false);
    assert.deepEqual(toggles, []);

    const allowed = harness.runtime.executeTriggerAction(firstHost, {
        type: 'set-property',
        target: { kind: 'component', objectId: 'self', componentId: 'audio-a' },
        property: 'volume',
        value: 0.25
    });
    assert.equal(allowed, true);
    assert.equal(first.data.components[0].properties.volume, 0.25);
    assert.deepEqual(harness.mutations[0], {
        operation: 'property',
        target: { kind: 'object', id: first.id },
        componentId: 'audio-a',
        property: 'volume',
        value: 0.25
    });

    harness.runtime.destroy();
});

test('object component configuration round-trips through the multiplayer property patch seam', () => {
    const liveObjects = new Map();
    const reconciled = [];
    const modules = new Map([
        ['core.entities', { api: { get: (id) => liveObjects.get(id) || null } }],
        ['core.components', { api: { reconcileObject: (id) => reconciled.push(id) } }]
    ]);
    const manager = new SpaceManager({
        modules: {
            get: (id) => modules.get(id) || null,
            emit() {}
        }
    });
    const configured = [{
        id: 'unknown-1',
        type: 'ext.example:unavailable',
        version: 4,
        enabled: true,
        properties: { nested: { preserved: true } }
    }];
    const source = {
        id: 'source-object',
        type: 'core:cube',
        data: { components: configured }
    };

    const patch = manager._entityPropertyPatch(source);
    assert.deepEqual(patch, { components: configured });
    assert.notEqual(patch.components, configured);

    const receiver = { id: 'receiver-object', type: 'core:cube', data: {} };
    liveObjects.set(receiver.id, receiver);
    assert.equal(manager._applyEntityPropertyPatch(receiver, patch), true);
    assert.deepEqual(receiver.data.components, configured);
    assert.notEqual(receiver.data.components, patch.components);
    assert.deepEqual(reconciled, [receiver.id]);
});

test('space component snapshots round-trip and legacy snapshots default to no components', () => {
    const modules = new Map([
        ['core.entities', {
            api: {
                get: () => null,
                getTypes: () => ['core:cube']
            }
        }]
    ]);
    const grid = {
        modules: {
            get: (id) => modules.get(id) || null,
            emit() {}
        }
    };
    const manager = new SpaceManager(grid);
    manager.activeLayer = 4;
    manager.layers.set(4, 'gallery');
    manager.layerEntities.set(4, new Set());
    const unknown = [{
        id: 'space-plugin-1',
        type: 'ext.example:ambient-policy',
        version: 7,
        enabled: true,
        properties: { keep: ['all', 'opaque', 'fields'] }
    }];
    manager.layerComponents.set(4, structuredClone(unknown));

    const snapshot = manager._snapshotLayer(4);
    assert.deepEqual(snapshot.components, unknown);
    assert.notEqual(snapshot.components, manager.layerComponents.get(4));

    const normalized = manager._normalizeWorldSnapshot({
        version: 1,
        components: snapshot.components,
        entities: []
    }, 4);
    assert.deepEqual(normalized, { version: 1, components: unknown, entities: [] });

    const legacy = manager._normalizeWorldSnapshot({ version: 1, entities: [] }, 4);
    assert.deepEqual(legacy, { version: 1, components: [], entities: [] });

    manager.persistedState = { layers: { 8: { spaceId: null, entities: [] } } };
    assert.deepEqual(manager.getSpaceComponents(8), []);
});

test('Plaza component mutations and unsigned replicated state are rejected', async () => {
    const emitted = [];
    const manager = new SpaceManager({
        modules: {
            get: () => null,
            emit(event, payload) { emitted.push({ event, payload }); }
        }
    });
    const trusted = [{
        id: 'trusted-plaza-component',
        type: 'audio-source',
        version: 1,
        enabled: true,
        properties: { volume: 0.2 }
    }];
    manager.activeLayer = -1;
    manager.context = { type: 'plaza', owner: null, targetLayer: -1 };
    manager.layerComponents.set(-1, structuredClone(trusted));
    manager.plazaState = {
        components: null,
        componentsUpdatedAt: 0,
        entities: [],
        removed: {},
        overrides: {}
    };

    assert.equal(manager.commitSpaceComponents(-1), false);
    assert.deepEqual(emitted, []);
    assert.equal(await manager._applyRemoteEntityDelta({
        context: 'plaza',
        action: 'space-components',
        components: [{ id: 'untrusted' }],
        updatedAt: Number.MAX_SAFE_INTEGER
    }), false);
    manager._mergePlazaState({
        components: [{ id: 'untrusted' }],
        componentsUpdatedAt: Number.MAX_SAFE_INTEGER
    });
    assert.deepEqual(manager.getSpaceComponents(-1), trusted);

    const previousGrid = CoreComponents.grid;
    CoreComponents.grid = {
        modules: {
            get(id) {
                if (id === 'core.spaces') {
                    return {
                        manager,
                        api: {
                            getActiveLayer: () => -1,
                            getSpaceComponents: (...args) => manager.getSpaceComponents(...args)
                        }
                    };
                }
                return null;
            }
        }
    };
    try {
        assert.equal(CoreComponents._resolveMutableTarget({ kind: 'space', id: '-1' }), null,
            'the public mutation path cannot obtain the live Plaza collection');
    } finally {
        CoreComponents.grid = previousGrid;
    }
});

test('component order moves by stable IDs and commits through object and space authority', () => {
    const object = {
        id: 'ordered-object',
        data: {
            owner: 'local-user',
            components: [
                { id: 'known-a', type: 'note', version: 1, enabled: true, properties: {} },
                { id: 'unknown-b', type: 'ext.future', version: 7, enabled: true, properties: { keep: true } },
                { id: 'known-c', type: 'note', version: 1, enabled: true, properties: {} }
            ]
        }
    };
    const spaceComponents = [
        { id: 'space-a', type: 'ambient', version: 1, enabled: true, properties: {} },
        { id: 'space-b', type: 'ambient', version: 1, enabled: true, properties: {} }
    ];
    const reconciled = [];
    const committed = [];
    const spaces = {
        manager: {},
        api: {
            getActiveLayer: () => 4,
            getContext: () => ({ type: 'personal' }),
            getActiveEntityIds: () => new Set([object.id]),
            getSpaceComponents: () => spaceComponents
        }
    };
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.entities') return { api: { get: () => object } };
                if (id === 'core.spaces') return spaces;
                if (id === 'core.permissions') return { api: { can: () => true } };
                return null;
            }
        }
    };
    const module = {
        grid,
        runtime: { reconcileTarget: (target) => reconciled.push({ ...target }) },
        _canModifyTarget: CoreComponents._canModifyTarget,
        _resolveMutableTarget: CoreComponents._resolveMutableTarget,
        _commitTarget: (target) => committed.push({ ...target })
    };

    assert.equal(CoreComponents.api.moveComponent.call(
        module, { kind: 'object', id: object.id }, 'known-c', { beforeId: 'known-a' }
    ), true);
    assert.deepEqual(object.data.components.map((component) => component.id), [
        'known-c', 'known-a', 'unknown-b'
    ]);
    assert.deepEqual(object.data.components[2].properties, { keep: true }, 'unknown data is untouched');

    assert.equal(CoreComponents.api.moveComponent.call(
        module, { kind: 'space', id: '4' }, 'space-a', { afterId: 'space-b' }
    ), true);
    assert.deepEqual(spaceComponents.map((component) => component.id), ['space-b', 'space-a']);
    assert.equal(CoreComponents.api.moveComponent.call(
        module, { kind: 'object', id: object.id }, 'known-a', { beforeId: 'missing' }
    ), false);
    assert.deepEqual(reconciled, [
        { kind: 'object', id: object.id },
        { kind: 'space', id: '4' }
    ]);
    assert.deepEqual(committed, reconciled);
});

test('file policy changes refresh Model runtimes only when the preview limit changes', () => {
    let previewLimit = 1024;
    const listeners = new Map();
    let refreshes = 0;
    const files = { api: {
        on: (name, handler) => listeners.set(name, handler),
        off: (name, handler) => {
            if (listeners.get(name) === handler) listeners.delete(name);
        },
        getModelPreviewLimitBytes: () => previewLimit
    } };
    const module = {
        grid: { modules: { get: (id) => id === 'core.files' ? files : null } },
        runtime: {
            refreshAssets() {},
            refreshTypes(type) {
                assert.equal(type, 'model');
                refreshes++;
            }
        }
    };

    CoreComponents._bindFileEvents.call(module);
    listeners.get('policy-changed')({ remoteCacheCapBytes: 1 });
    assert.equal(refreshes, 0);
    previewLimit = 2048;
    listeners.get('policy-changed')({ modelPreviewMaxBytes: previewLimit });
    assert.equal(refreshes, 1);
    CoreComponents._unbindFileEvents.call(module);
    assert.equal(listeners.size, 0);
});

test('component mutation APIs enforce permissions before touching live records', async () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'asset-probe',
        version: 1,
        displayName: 'Asset Probe',
        targets: ['object'],
        defaultProperties: { asset: null, label: 'ready' },
        propertySchema: {
            asset: { type: 'asset' },
            label: { type: 'string' }
        }
    });

    const object = {
        id: 'permission-object',
        data: { owner: 'local-user', components: [] }
    };
    let allowObject = false;
    let allowSpace = false;
    let mutableSpaceReads = 0;
    let reconciles = 0;
    let commits = 0;
    const spaces = {
        manager: {},
        api: {
            getActiveLayer: () => 4,
            getContext: () => ({ type: 'personal' }),
            getActiveEntityIds: () => new Set([object.id]),
            getSpaceComponents(layerId, { mutable } = {}) {
                assert.equal(layerId, 4);
                if (mutable) mutableSpaceReads++;
                return [];
            }
        }
    };
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.entities') return { api: { get: () => object } };
                if (id === 'core.spaces') return spaces;
                if (id === 'core.permissions') {
                    return {
                        api: {
                            can(action) {
                                if (action === 'entity:modify') return allowObject;
                                if (action === 'space:modify') return allowSpace;
                                return false;
                            }
                        }
                    };
                }
                if (id === 'core.files') {
                    return {
                        api: {
                            async prepareManifestForCurrentSpace(manifest) {
                                await new Promise((resolve) => setImmediate(resolve));
                                allowObject = false;
                                return manifest;
                            }
                        }
                    };
                }
                return null;
            },
            emit() {}
        }
    };
    const module = {
        grid,
        registry,
        runtime: { reconcileTarget() { reconciles++; } },
        _canModifyTarget: CoreComponents._canModifyTarget,
        _resolveMutableTarget: CoreComponents._resolveMutableTarget,
        _commitTarget() { commits++; }
    };

    assert.equal(CoreComponents.api.setComponentEnabled.call(
        module, { kind: 'object', id: object.id }, 'missing', true
    ), false);
    assert.deepEqual(object.data.components, []);

    assert.equal(module._resolveMutableTarget.call(module, { kind: 'space', id: '4' }), null);
    assert.equal(mutableSpaceReads, 0, 'denied space edits never expose the mutable collection');
    allowSpace = true;
    assert.ok(module._resolveMutableTarget.call(module, { kind: 'space', id: '4' }));
    assert.equal(mutableSpaceReads, 1);

    allowObject = true;
    const added = await CoreComponents.api.addComponent.call(
        module,
        { kind: 'object', id: object.id },
        'asset-probe',
        { asset: { hash: 'a'.repeat(64), name: 'probe.bin' } }
    );
    assert.equal(added, null, 'permission is rechecked after asynchronous asset preparation');
    assert.deepEqual(object.data.components, []);
    assert.equal(reconciles, 0);
    assert.equal(commits, 0);
});

test('component property edits validate the complete candidate atomically', async () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'validated-shader-probe',
        version: 1,
        displayName: 'Validated Shader Probe',
        targets: ['object'],
        defaultProperties: { preset: 'built-in', body: '' },
        propertySchema: {
            preset: { type: 'enum', options: ['built-in', 'custom'] },
            body: { type: 'string' }
        },
        validate(component) {
            const properties = component?.properties || {};
            if (properties.preset === 'custom' && /\breturn\b/.test(properties.body || '')) {
                return [{
                    path: 'properties.body',
                    message: 'Custom shader body cannot return'
                }];
            }
            return [];
        }
    });

    const component = {
        id: 'validated-shader-1',
        type: 'validated-shader-probe',
        version: 1,
        enabled: true,
        // Inert source is intentionally retained until Custom is selected.
        properties: { preset: 'built-in', body: 'return;' }
    };
    const object = {
        id: 'validated-shader-object',
        data: { owner: 'local-user', components: [component] }
    };
    let reconciles = 0;
    let commits = 0;
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.entities') return { api: { get: () => object } };
                if (id === 'core.spaces') {
                    return { api: {
                        getActiveLayer: () => 0,
                        getContext: () => ({ type: 'personal' }),
                        getActiveEntityIds: () => new Set([object.id])
                    } };
                }
                if (id === 'core.permissions') return { api: { can: () => true } };
                return null;
            },
            emit() {}
        }
    };
    const module = {
        grid,
        registry,
        runtime: { reconcileTarget() { reconciles++; } },
        _canModifyTarget: CoreComponents._canModifyTarget,
        _resolveMutableTarget: CoreComponents._resolveMutableTarget,
        _commitTarget() { commits++; }
    };
    const setProperties = (updates) => CoreComponents.api.setComponentProperties.call(
        module,
        { kind: 'object', id: object.id },
        component.id,
        updates
    );

    await assert.rejects(
        setProperties({ preset: 'custom' }),
        /Custom shader body cannot return/
    );
    assert.deepEqual(component.properties, { preset: 'built-in', body: 'return;' });
    assert.equal(reconciles, 0);
    assert.equal(commits, 0);

    assert.equal(await setProperties({
        preset: 'custom',
        body: 'color.rgb *= 0.5;'
    }), true);
    assert.deepEqual(component.properties, {
        preset: 'custom',
        body: 'color.rgb *= 0.5;'
    });
    assert.equal(reconciles, 1);
    assert.equal(commits, 1);

    await assert.rejects(
        setProperties({ body: 'return;' }),
        /Custom shader body cannot return/
    );
    assert.deepEqual(component.properties, {
        preset: 'custom',
        body: 'color.rgb *= 0.5;'
    });
    assert.equal(reconciles, 1);
    assert.equal(commits, 1);
});

test('space component editing uses remote Admin grants and keeps Plaza read-only', () => {
    let level = 2;
    const context = { type: 'visiting', owner: 'remote-owner', targetLayer: 7 };
    let activeLayer = -2;
    const spaces = {
        api: {
            getActiveLayer: () => activeLayer,
            getContext: () => context
        }
    };
    const modules = new Map([
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'visitor' }) } }],
        ['core.permissions', {
            PermissionLevel: { ADMIN: 3 },
            api: {
                getLevel(publicKey, layerId, options) {
                    assert.equal(publicKey, 'visitor');
                    assert.equal(layerId, 7);
                    assert.deepEqual(options, { ownerPublicKey: 'remote-owner' });
                    return level;
                },
                can: () => true
            }
        }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };

    assert.equal(canModifySpaceComponents(grid, spaces), false);
    level = 3;
    assert.equal(canModifySpaceComponents(grid, spaces), true);
    activeLayer = -1;
    context.type = 'plaza';
    assert.equal(canModifySpaceComponents(grid, spaces), false);
});

test('Space Lighting exposes a world sun, migrates legacy positions, and guards replacement cleanup', () => {
    const definition = createSpaceLightingComponentDefinition();
    assert.equal(definition.type, 'space-lighting');
    assert.equal(definition.version, 2);
    assert.deepEqual(definition.targets, ['space']);
    assert.equal(definition.allowMultiple, false);
    assert.deepEqual(SPACE_LIGHTING_DEFAULTS, {
        skyColor: DEFAULT_SCENE_LIGHTING.hemisphereSkyColor,
        groundColor: DEFAULT_SCENE_LIGHTING.hemisphereGroundColor,
        fillIntensity: DEFAULT_SCENE_LIGHTING.hemisphereIntensity,
        sunEnabled: true,
        keyColor: DEFAULT_SCENE_LIGHTING.directionalColor,
        keyIntensity: DEFAULT_SCENE_LIGHTING.directionalIntensity,
        keyX: DEFAULT_SPACE_SUN_DIRECTION.x,
        keyY: DEFAULT_SPACE_SUN_DIRECTION.y,
        keyZ: DEFAULT_SPACE_SUN_DIRECTION.z,
        toneMapping: DEFAULT_SCENE_ENVIRONMENT.toneMapping,
        exposure: DEFAULT_SCENE_ENVIRONMENT.exposure,
        keyCastShadow: DEFAULT_SCENE_ENVIRONMENT.keyCastShadow,
        shadowCatcher: DEFAULT_SCENE_ENVIRONMENT.shadowCatcher,
        fogEnabled: DEFAULT_SCENE_ENVIRONMENT.fog.enabled,
        fogColor: DEFAULT_SCENE_ENVIRONMENT.fog.color,
        fogNear: DEFAULT_SCENE_ENVIRONMENT.fog.near,
        fogFar: DEFAULT_SCENE_ENVIRONMENT.fog.far
    });
    assert.equal(definition.propertySchema.fillIntensity.editor, 'range-number');
    assert.equal(definition.propertySchema.skyColor.alpha, false);
    assert.equal(definition.propertySchema.keyColor.alpha, false);
    assert.equal(definition.propertySchema.fogColor.alpha, false);
    assert.equal(definition.propertySchema.fillIntensity.max, 100,
        'the v2 schema preserves every intensity accepted by v1');
    assert.equal(definition.propertySchema.fillIntensity.sliderMax, 10);
    assert.equal(definition.propertySchema.keyIntensity.editor, 'range-number');
    assert.equal(definition.propertySchema.keyIntensity.sliderMax, 20);
    assert.equal(definition.propertySchema.keyX.editor, 'direction3d');
    assert.deepEqual(definition.propertySchema.keyX.keys, ['keyX', 'keyY', 'keyZ']);
    assert.equal(definition.propertySchema.keyY.editor, 'hidden');
    assert.equal(definition.propertySchema.exposure.editor, 'range-number');

    const migrated = definition.migrations[1]({
        id: 'legacy-space-lighting',
        type: 'space-lighting',
        version: 1,
        enabled: true,
        properties: {
            ...SPACE_LIGHTING_DEFAULTS,
            keyX: 0,
            keyY: 10,
            keyZ: 0
        }
    });
    assert.equal(migrated.version, 2);
    assert.equal(migrated.properties.sunEnabled, true);
    assert.deepEqual([
        migrated.properties.keyX,
        migrated.properties.keyY,
        migrated.properties.keyZ
    ], [0, -1, 0], 'an overhead legacy light becomes downward-travelling sun rays');

    const component = {
        id: 'space-lighting-1',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { ...definition.defaultProperties }
    };
    let activeOwner = null;
    const applications = [];
    const resets = [];
    const scene = { api: {
        applyLighting(owner, value) {
            activeOwner = owner;
            applications.push({ owner, value: structuredClone(value) });
            return true;
        },
        resetLighting(owner) {
            resets.push(owner);
            if (owner !== activeOwner) return false;
            activeOwner = null;
            return true;
        }
    } };
    const context = {
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } },
        getComponent: () => component
    };

    const original = new SpaceLightingComponentRuntime(context);
    original.start();
    assert.deepEqual(applications[0].value, {
        hemisphereSkyColor: DEFAULT_SCENE_LIGHTING.hemisphereSkyColor,
        hemisphereGroundColor: DEFAULT_SCENE_LIGHTING.hemisphereGroundColor,
        hemisphereIntensity: DEFAULT_SCENE_LIGHTING.hemisphereIntensity,
        directionalColor: DEFAULT_SCENE_LIGHTING.directionalColor,
        directionalIntensity: DEFAULT_SCENE_LIGHTING.directionalIntensity,
        directionalDirection: { ...DEFAULT_SPACE_SUN_DIRECTION },
        toneMapping: DEFAULT_SCENE_ENVIRONMENT.toneMapping,
        exposure: DEFAULT_SCENE_ENVIRONMENT.exposure,
        keyCastShadow: DEFAULT_SCENE_ENVIRONMENT.keyCastShadow,
        shadowCatcher: DEFAULT_SCENE_ENVIRONMENT.shadowCatcher,
        fog: { ...DEFAULT_SCENE_ENVIRONMENT.fog }
    });
    component.properties.skyColor = '#102030';
    component.properties.keyX = 1;
    component.properties.keyY = 0;
    component.properties.keyZ = 0;
    component.properties.fogEnabled = true;
    component.properties.fogNear = 50;
    component.properties.fogFar = 20;
    original.update();
    assert.equal(applications[1].owner, applications[0].owner);
    assert.equal(applications[1].value.hemisphereSkyColor, '#102030');
    assert.deepEqual(applications[1].value.directionalDirection, { x: 1, y: 0, z: 0 });
    assert.equal(applications[1].value.fog.enabled, true);
    assert.ok(applications[1].value.fog.far > applications[1].value.fog.near,
        'an inverted fog range is clamped so far stays beyond near');
    component.properties.sunEnabled = false;
    original.update();
    assert.equal(applications.at(-1).value.directionalIntensity, 0,
        'the sun can be disabled without losing its authored intensity');
    assert.equal(applications.at(-1).value.keyCastShadow, false,
        'disabling the sun also disables its shadow pass');

    const replacement = new SpaceLightingComponentRuntime(context);
    replacement.start();
    const replacementOwner = activeOwner;
    assert.notEqual(replacementOwner, applications[0].owner);
    original.destroy();
    assert.equal(activeOwner, replacementOwner, 'old token cannot reset the replacement');
    replacement.destroy();
    assert.equal(activeOwner, null);
    assert.deepEqual(resets, [applications[0].owner, replacementOwner]);
});

test('Space Skybox keeps a fallback, owns its equirectangular texture, and cleans up', async () => {
    const definition = createSpaceSkyboxComponentDefinition();
    assert.equal(definition.type, 'space-skybox');
    assert.deepEqual(definition.targets, ['space']);
    assert.equal(definition.allowMultiple, false);
    assert.equal(definition.defaultProperties.fallbackColor, DEFAULT_SCENE_BACKGROUND_COLOR);
    assert.equal(definition.defaultProperties.syncPlayback, true);
    assert.equal(definition.defaultProperties.syncVisualTime, true);
    assert.equal(definition.replication.runtime.authority, 'layer-owner');
    assert.deepEqual(Object.keys(definition.replication.commands), [
        'play', 'pause', 'stop', 'toggle', 'seek', 'replay', 'set-rate', 'set-loop'
    ]);
    assert.equal(definition.propertySchema.asset.assetKind, 'skybox-media');
    assert.equal(classifySpaceSkyboxAsset({ name: 'still.jpg' }), 'image');
    assert.equal(classifySpaceSkyboxAsset({ name: 'animated.GIF' }), 'animated-image');
    assert.equal(classifySpaceSkyboxAsset({ mimeType: 'video/webm' }), 'video');
    assert.equal(classifySpaceSkyboxAsset({ name: 'document.pdf' }), null);
    assert.equal(classifySpaceSkyboxAsset(null), null);

    const asset = {
        hash: 'a'.repeat(64),
        name: 'panorama.jpg',
        mimeType: 'image/jpeg',
        size: 128
    };
    const component = {
        id: 'space-skybox-1',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { asset, fallbackColor: '#102030' }
    };
    const applications = [];
    const releases = [];
    const statuses = [];
    const revoked = [];
    let activeOwner = null;
    let textureDisposals = 0;
    const texture = new THREE.Texture();
    texture.dispose = () => { textureDisposals++; };
    const scene = { api: {
        applyBackground(owner, value) {
            activeOwner = owner;
            applications.push({ owner, value });
            return true;
        },
        resetBackground(owner) {
            if (owner !== activeOwner) return false;
            activeOwner = null;
            return true;
        }
    } };
    const context = {
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } },
        getComponent: () => component,
        resolveAsset: async () => ({ blob: new Blob(['image']), referenceId: 'skybox-ref' }),
        releaseAsset: (referenceId) => releases.push(referenceId),
        setStatus: (state, message) => statuses.push({ state, message })
    };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:space-skybox';
    URL.revokeObjectURL = (url) => revoked.push(url);
    try {
        const runtime = new SpaceSkyboxComponentRuntime(context);
        runtime._loadTexture = async () => texture;
        assert.equal(await runtime.start(), true);
        assert.deepEqual(applications[0].value, { color: '#102030' });
        assert.equal(applications[1].value.texture, texture);
        assert.equal(applications[1].value.color, '#102030');
        assert.equal(applications[1].value.live, false,
            'still images retain Three\'s ordinary static background path');
        assert.equal(texture.mapping, THREE.EquirectangularReflectionMapping);
        assert.equal(texture.colorSpace, THREE.SRGBColorSpace);
        assert.deepEqual(releases, [], 'the live texture retains its asset reference');
        assert.deepEqual(revoked, ['blob:space-skybox']);
        assert.deepEqual(statuses.at(-1), { state: 'ready', message: '' });

        runtime.destroy();
        assert.equal(activeOwner, null);
        assert.equal(textureDisposals, 1);
        assert.deepEqual(releases, ['skybox-ref']);
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
    }
});

test('Space Skybox animated images bridge authority phase across clock domains', () => {
    const definition = createSpaceSkyboxComponentDefinition();
    const component = {
        id: 'shared-animated-skybox',
        properties: {
            ...definition.defaultProperties,
            asset: {
                hash: 'shared-skybox-gif',
                name: 'shared-skybox.gif',
                mimeType: 'image/gif'
            }
        }
    };
    const createRuntime = ({ authority, clockId, networkTime }) => {
        const modules = new Map([
            ['core.spaces', { api: { getContext: () => ({ type: 'personal' }) } }],
            ['core.network', { api: {
                getNetworkTime: () => networkTime,
                getClockDiagnostics: () => ({ synchronized: true, clockId })
            } }]
        ]);
        const decoded = [];
        const runtime = new SpaceSkyboxComponentRuntime({
            getComponent: () => component,
            grid: { modules: { get: (id) => modules.get(id) } },
            replication: {
                isEnabled: () => true,
                isShared: () => true,
                isAuthority: () => authority
            },
            releaseAsset() {},
            setStatus() {}
        });
        runtime.animatedImage = true;
        runtime.texture = {};
        runtime.animatedImageDecoder = {};
        runtime.animatedImageFrameCount = 8;
        runtime.animatedImageFrameIndex = 0;
        runtime.animatedImageFrameDuration = 0.1;
        runtime.animatedImageUniformFrameDuration = 0.1;
        runtime.animatedImageRepetitionCount = Infinity;
        runtime._decodeAnimatedImageFrame = (frameIndex) => {
            decoded.push(frameIndex);
            runtime.animatedImageFrameIndex = frameIndex;
        };
        return { runtime, decoded };
    };

    const authority = createRuntime({
        authority: true,
        clockId: 'skybox-clock-a',
        networkTime: 20_000
    });
    authority.runtime.updateFrame(0.45);
    const state = authority.runtime.captureReplicatedState();
    assert.deepEqual(authority.decoded, [4]);

    const follower = createRuntime({
        authority: false,
        clockId: 'skybox-clock-b',
        networkTime: 8_000_000
    });
    assert.equal(follower.runtime.applyReplicatedState(state), true);
    follower.runtime.updateFrame(0.001);
    assert.deepEqual(follower.decoded, [4]);
    assert.ok(follower.runtime.animatedImageSharedElapsed < 1,
        'a foreign LAN server offset is not interpreted as animation age');

    authority.runtime.destroy();
    follower.runtime.destroy();
});

test('Space Skybox keeps replicated video transport pending until bytes arrive', async () => {
    const definition = createSpaceSkyboxComponentDefinition();
    const component = {
        id: 'late-video-skybox',
        properties: {
            ...definition.defaultProperties,
            asset: {
                hash: 'late-skybox-video',
                name: 'late-skybox.mp4',
                mimeType: 'video/mp4'
            }
        }
    };
    const modules = new Map([
        ['core.spaces', { api: { getContext: () => ({ type: 'personal' }) } }],
        ['core.network', { api: {
            getNetworkTime: () => 5_000,
            getClockDiagnostics: () => ({
                synchronized: true,
                clockId: 'late-skybox-clock'
            })
        } }]
    ]);
    const runtime = new SpaceSkyboxComponentRuntime({
        getComponent: () => component,
        grid: { modules: { get: (id) => modules.get(id) } },
        replication: {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => false
        },
        releaseAsset() {},
        setStatus() {}
    });
    assert.equal(runtime.registerReplicationBeforeStart, true);
    const state = createSharedPlaybackState({
        time: 10,
        playing: true,
        rate: 1,
        sampledAt: 1_000,
        clockSynchronized: true,
        clockId: 'late-skybox-clock',
        transportRevision: 3,
        status: 'playing',
        loop: true,
        assetId: 'late-skybox-video'
    });
    assert.equal(runtime.applyReplicatedState(state), true);
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(runtime.playback.pendingReplicatedState);

    const listeners = new Map();
    const video = {
        readyState: 1,
        duration: 60,
        currentTime: 0,
        paused: true,
        ended: false,
        addEventListener(type, listener) {
            const values = listeners.get(type) || new Set();
            values.add(listener);
            listeners.set(type, values);
        },
        removeEventListener(type, listener) {
            listeners.get(type)?.delete(listener);
        },
        async play() { this.paused = false; },
        pause() { this.paused = true; },
        removeAttribute() {},
        load() {}
    };
    runtime.video = video;
    runtime.playback.bindElement(video);
    assert.equal(runtime.playback.retryPending(), true);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(video.currentTime, 14);
    assert.equal(video.paused, false);
    runtime.destroy();
});

test('Space Skybox starts with its fallback when no asset is configured', async () => {
    const definition = createSpaceSkyboxComponentDefinition();
    const component = {
        id: 'space-skybox-fallback',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { ...definition.defaultProperties }
    };
    const applications = [];
    const statuses = [];
    const context = {
        grid: { modules: { get: () => ({ api: {
            applyBackground(owner, value) {
                applications.push(value);
                return true;
            },
            resetBackground: () => true
        } }) } },
        getComponent: () => component,
        resolveAsset: async () => { throw new Error('No asset should be resolved'); },
        releaseAsset() {},
        setStatus: (state, message) => statuses.push({ state, message })
    };

    const runtime = new SpaceSkyboxComponentRuntime(context);
    assert.equal(await runtime.start(), true);
    assert.deepEqual(applications, [{ color: DEFAULT_SCENE_BACKGROUND_COLOR }]);
    assert.deepEqual(statuses.at(-1), {
        state: 'ready',
        message: 'Using the fallback background color'
    });
    runtime.destroy();
});

test('Space Skybox refreshes animated image frames and stops frame work on teardown', async () => {
    const definition = createSpaceSkyboxComponentDefinition();
    const component = {
        id: 'space-skybox-gif',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            asset: {
                hash: 'e'.repeat(64),
                name: 'animated-panorama.gif',
                mimeType: 'image/gif'
            }
        }
    };
    const releases = [];
    const texture = new THREE.Texture();
    const mounted = [];
    const image = {
        isConnected: false,
        style: {},
        setAttribute() {},
        remove() {
            this.isConnected = false;
            mounted.splice(mounted.indexOf(this), 1);
        }
    };
    texture.image = image;
    const applications = [];
    const context = {
        grid: { modules: { get: () => ({ api: {
            applyBackground(owner, value) {
                applications.push(value);
                return true;
            },
            resetBackground: () => true
        } }) } },
        getComponent: () => component,
        resolveAsset: async () => ({ blob: new Blob(['gif']), referenceId: 'gif-ref' }),
        releaseAsset: (referenceId) => releases.push(referenceId),
        setStatus() {}
    };
    const previousDocument = globalThis.document;
    globalThis.document = { body: { appendChild(element) {
        element.isConnected = true;
        mounted.push(element);
    } } };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:animated-skybox';
    URL.revokeObjectURL = () => {};
    try {
        const runtime = new SpaceSkyboxComponentRuntime(context);
        runtime._loadTexture = async () => texture;
        assert.equal(await runtime.start(), true);
        assert.equal(runtime.needsUpdate, true);
        assert.equal(applications.at(-1).live, true,
            'animated image frames are sampled by the live equirectangular surface');
        assert.deepEqual(mounted, [image]);
        const version = texture.version;
        runtime.updateFrame();
        assert.equal(texture.version, version + 1);

        runtime.destroy();
        assert.equal(runtime.needsUpdate, false);
        assert.deepEqual(mounted, []);
        assert.deepEqual(releases, ['gif-ref']);
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('Space Skybox uses a VideoTexture and releases its live media URL on teardown', async () => {
    const definition = createSpaceSkyboxComponentDefinition();
    const component = {
        id: 'space-skybox-video',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            asset: {
                hash: 'f'.repeat(64),
                name: 'animated-panorama.webm',
                mimeType: 'video/webm'
            },
            playbackRate: 1.5,
            volume: 0.4
        }
    };
    const calls = [];
    const video = {
        readyState: 1,
        pause: () => calls.push('pause'),
        play: () => { calls.push('play'); return Promise.resolve(); },
        load: () => calls.push('load'),
        removeAttribute: (name) => calls.push(`remove:${name}`)
    };
    const previousDocument = globalThis.document;
    globalThis.document = { createElement: (tagName) => {
        assert.equal(tagName, 'video');
        return video;
    } };
    const released = [];
    const revoked = [];
    const applications = [];
    const context = {
        grid: { modules: { get: () => ({ api: {
            applyBackground(owner, value) {
                applications.push(value);
                return true;
            },
            resetBackground: () => true
        } }) } },
        getComponent: () => component,
        resolveAsset: async () => ({ blob: new Blob(['video']), referenceId: 'video-ref' }),
        releaseAsset: (referenceId) => released.push(referenceId),
        setStatus() {}
    };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:video-skybox';
    URL.revokeObjectURL = (url) => revoked.push(url);
    try {
        const runtime = new SpaceSkyboxComponentRuntime(context);
        assert.equal(await runtime.start(), true);
        assert.equal(runtime.texture.isVideoTexture, true);
        assert.equal(runtime.texture.mapping, THREE.EquirectangularReflectionMapping);
        assert.equal(applications.at(-1).live, true,
            'video frames are sampled by the live equirectangular surface');
        assert.equal(runtime.video, video);
        assert.equal(video.loop, true);
        assert.equal(video.muted, true);
        assert.equal(video.volume, 0.4);
        assert.equal(video.playbackRate, 1.5);
        assert.equal(calls.includes('play'), true);
        assert.deepEqual(revoked, [], 'the live video retains its object URL');

        runtime.destroy();
        assert.deepEqual(revoked, ['blob:video-skybox']);
        assert.deepEqual(released, ['video-ref']);
        assert.equal(calls.includes('pause'), true);
        assert.equal(calls.includes('remove:src'), true);
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('Space Skybox preserves live video for settings edits and rebuilds only for a new source', async () => {
    const definition = createSpaceSkyboxComponentDefinition();
    const firstAsset = {
        hash: '6'.repeat(64),
        name: 'first-panorama.webm',
        mimeType: 'video/webm'
    };
    const secondAsset = {
        hash: '7'.repeat(64),
        name: 'second-panorama.webm',
        mimeType: 'video/webm'
    };
    const component = {
        id: 'space-skybox-video-settings',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            asset: firstAsset,
            autoplay: false,
            fallbackColor: '#101820'
        }
    };
    const makeVideo = () => ({
        readyState: 1,
        currentTime: 0,
        paused: true,
        ended: false,
        pause() { this.paused = true; },
        play() { this.paused = false; return Promise.resolve(); },
        load() {},
        removeAttribute(name) { if (name === 'src') this.src = ''; }
    });
    const videos = [makeVideo(), makeVideo()];
    const previousDocument = globalThis.document;
    globalThis.document = { createElement: () => videos.shift() };
    const applications = [];
    const resolved = [];
    const released = [];
    const revoked = [];
    const context = {
        grid: { modules: { get: () => ({ api: {
            applyBackground(owner, value) {
                applications.push({ owner, value });
                return true;
            },
            resetBackground: () => true
        } }) } },
        getComponent: () => component,
        resolveAsset: async (asset) => {
            resolved.push(asset.hash);
            return {
                blob: new Blob([asset.hash[0]]),
                referenceId: `video-ref-${asset.hash[0]}`
            };
        },
        releaseAsset: (referenceId) => released.push(referenceId),
        setStatus() {}
    };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let objectUrlSequence = 0;
    URL.createObjectURL = () => `blob:video-settings-${++objectUrlSequence}`;
    URL.revokeObjectURL = (url) => revoked.push(url);
    let runtime = null;
    try {
        runtime = new SpaceSkyboxComponentRuntime(context);
        assert.equal(await runtime.start(), true);
        const firstVideo = runtime.video;
        const firstTexture = runtime.texture;
        firstVideo.currentTime = 18.25;
        const previous = JSON.stringify(component);
        Object.assign(component.properties, {
            fallbackColor: '#283848',
            loop: false,
            muted: false,
            volume: 0.35,
            playbackRate: 1.75
        });

        assert.equal(await runtime.update(component, previous), true);
        assert.equal(runtime.video, firstVideo);
        assert.equal(runtime.texture, firstTexture);
        assert.equal(firstVideo.currentTime, 18.25);
        assert.equal(firstVideo.loop, false);
        assert.equal(firstVideo.muted, false);
        assert.equal(firstVideo.volume, 0.35);
        assert.equal(firstVideo.playbackRate, 1.75);
        assert.deepEqual(resolved, [firstAsset.hash]);
        assert.deepEqual(released, []);
        assert.deepEqual(revoked, []);
        assert.equal(applications.at(-1).value.texture, firstTexture);
        assert.equal(applications.at(-1).value.color, '#283848');
        assert.equal(applications.at(-1).value.live, true);

        const settingsSnapshot = JSON.stringify(component);
        component.properties.asset = secondAsset;
        assert.equal(await runtime.update(component, settingsSnapshot), true);
        assert.notEqual(runtime.video, firstVideo);
        assert.notEqual(runtime.texture, firstTexture);
        assert.deepEqual(resolved, [firstAsset.hash, secondAsset.hash]);
        assert.deepEqual(released, ['video-ref-6']);
        assert.deepEqual(revoked, ['blob:video-settings-1']);

        runtime.destroy();
        assert.deepEqual(released, ['video-ref-6', 'video-ref-7']);
        assert.deepEqual(revoked, ['blob:video-settings-1', 'blob:video-settings-2']);
    } finally {
        runtime?.destroy();
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('Space Skybox authority publishes rate and loop changes without local bytes', async () => {
    const definition = createSpaceSkyboxComponentDefinition();
    const before = {
        id: 'missing-authority-skybox-video',
        properties: {
            ...definition.defaultProperties,
            asset: {
                hash: 'missing-authority-skybox',
                name: 'missing-skybox.mp4',
                mimeType: 'video/mp4'
            },
            playbackRate: 1,
            loop: true,
            autoplay: false
        }
    };
    const next = {
        ...before,
        properties: {
            ...before.properties,
            playbackRate: 1.5,
            loop: false
        }
    };
    const modules = new Map([
        ['core.spaces', { api: { getContext: () => ({ type: 'personal' }) } }],
        ['core.network', { api: {
            getNetworkTime: () => 9_000,
            getClockDiagnostics: () => ({
                synchronized: true,
                clockId: 'missing-skybox-clock'
            })
        } }]
    ]);
    const published = [];
    let authorityComponent = before;
    const authority = new SpaceSkyboxComponentRuntime({
        getComponent: () => authorityComponent,
        grid: { modules: { get: (id) => modules.get(id) } },
        replication: {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => true,
            async publishBaseline(state) {
                published.push(state);
                return true;
            }
        },
        releaseAsset() {},
        setStatus() {}
    });
    authorityComponent = next;
    authority._applyVideoSettings(null, { publish: true });
    assert.equal(authority.video, null);
    assert.equal(published.length, 1);
    assert.equal(published[0].rate, 1.5);
    assert.equal(published[0].loop, false);

    const follower = new SpaceSkyboxComponentRuntime({
        getComponent: () => next,
        grid: { modules: { get: (id) => modules.get(id) } },
        replication: {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => false
        },
        releaseAsset() {},
        setStatus() {}
    });
    const video = {
        readyState: 1,
        duration: 60,
        currentTime: 0,
        paused: true,
        ended: false,
        loop: true,
        playbackRate: 1,
        defaultPlaybackRate: 1,
        addEventListener() {},
        removeEventListener() {},
        pause() {},
        removeAttribute() {},
        load() {}
    };
    follower.video = video;
    follower.playback.bindElement(video);
    assert.equal(follower.applyReplicatedState(published[0]), true);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(video.playbackRate, 1.5);
    assert.equal(video.defaultPlaybackRate, 1.5);
    assert.equal(video.loop, false);

    authority.destroy();
    follower.destroy();
});

test('Space Skybox cancels a pending video decode during hot-reload teardown', async () => {
    const definition = createSpaceSkyboxComponentDefinition();
    const component = {
        id: 'space-skybox-pending-video',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            asset: {
                hash: '9'.repeat(64),
                name: 'pending.webm',
                mimeType: 'video/webm'
            }
        }
    };
    const listeners = new Map();
    const calls = [];
    const video = {
        readyState: 0,
        addEventListener: (name, handler) => listeners.set(name, handler),
        removeEventListener: (name, handler) => {
            if (listeners.get(name) === handler) listeners.delete(name);
        },
        pause: () => calls.push('pause'),
        load: () => calls.push('load'),
        removeAttribute: (name) => calls.push(`remove:${name}`)
    };
    const previousDocument = globalThis.document;
    globalThis.document = { createElement: () => video };
    const released = [];
    const revoked = [];
    const context = {
        grid: { modules: { get: () => ({ api: {
            applyBackground: () => true,
            resetBackground: () => true
        } }) } },
        getComponent: () => component,
        resolveAsset: async () => ({ blob: new Blob(['video']), referenceId: 'pending-video-ref' }),
        releaseAsset: (referenceId) => released.push(referenceId),
        setStatus() {}
    };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:pending-video-skybox';
    URL.revokeObjectURL = (url) => revoked.push(url);
    try {
        const runtime = new SpaceSkyboxComponentRuntime(context);
        const pending = runtime.start();
        await waitForAsyncWork(2);
        assert.equal(listeners.has('loadedmetadata'), true);

        runtime.destroy();
        assert.equal(await pending, false);
        assert.deepEqual([...listeners.keys()], []);
        assert.deepEqual(released, ['pending-video-ref']);
        assert.deepEqual(revoked, ['blob:pending-video-skybox']);
        assert.equal(calls.includes('pause'), true);
        assert.equal(calls.includes('remove:src'), true);
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('Space Skybox retains its fallback and reports an asset-loading error', async () => {
    const definition = createSpaceSkyboxComponentDefinition();
    const component = {
        id: 'space-skybox-failure',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            asset: { hash: 'b'.repeat(64), name: 'broken.jpg', mimeType: 'image/jpeg' },
            fallbackColor: '#334455'
        }
    };
    const applications = [];
    const releases = [];
    const statuses = [];
    const scene = { api: {
        applyBackground(owner, value) {
            applications.push({ owner, value });
            return true;
        },
        resetBackground: () => true
    } };
    const context = {
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } },
        getComponent: () => component,
        resolveAsset: async () => ({ blob: new Blob(['bad']), referenceId: 'broken-ref' }),
        releaseAsset: (referenceId) => releases.push(referenceId),
        setStatus: (state, message) => statuses.push({ state, message })
    };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:broken-skybox';
    URL.revokeObjectURL = () => {};
    try {
        const runtime = new SpaceSkyboxComponentRuntime(context);
        runtime._loadTexture = async () => { throw new Error('decode failed'); };
        assert.equal(await runtime.start(), false);
        assert.deepEqual(applications.map(({ value }) => value), [{ color: '#334455' }]);
        assert.deepEqual(releases, ['broken-ref']);
        assert.equal(statuses.at(-1).state, 'error');
        assert.match(statuses.at(-1).message, /fallback color remains active.*decode failed/i);
        runtime.destroy();
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
    }
});

test('Space Skybox keeps an in-flight source when only its fallback changes', async () => {
    const definition = createSpaceSkyboxComponentDefinition();
    const component = {
        id: 'space-skybox-pending-fallback',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            asset: { hash: '8'.repeat(64), name: 'pending.jpg', mimeType: 'image/jpeg' },
            fallbackColor: '#111111'
        }
    };
    const applications = [];
    const releases = [];
    let resolveCount = 0;
    const context = {
        grid: { modules: { get: () => ({ api: {
            applyBackground(owner, value) {
                applications.push({ owner, value });
                return true;
            },
            resetBackground: () => true
        } }) } },
        getComponent: () => component,
        resolveAsset: async () => {
            resolveCount++;
            return { blob: new Blob(['image']), referenceId: 'pending-fallback-ref' };
        },
        releaseAsset: (referenceId) => releases.push(referenceId),
        setStatus() {}
    };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:pending-fallback';
    URL.revokeObjectURL = () => {};
    let runtime = null;
    try {
        runtime = new SpaceSkyboxComponentRuntime(context);
        let finishTextureLoad;
        runtime._loadTexture = () => new Promise((resolve) => { finishTextureLoad = resolve; });
        const previous = JSON.stringify(component);
        const pending = runtime.start();
        await waitForAsyncWork(2);
        component.properties.fallbackColor = '#223344';
        const texture = new THREE.Texture();
        finishTextureLoad(texture);

        assert.equal(await pending, true);
        assert.equal(runtime.texture, texture);
        assert.equal(await runtime.update(component, previous), true);
        assert.equal(runtime.texture, texture);
        assert.equal(resolveCount, 1);
        assert.deepEqual(releases, []);
        assert.equal(applications.at(-1).value.texture, texture);
        assert.equal(applications.at(-1).value.color, '#223344');

        runtime.destroy();
        assert.deepEqual(releases, ['pending-fallback-ref']);
    } finally {
        runtime?.destroy();
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
    }
});

test('Space Skybox rejects stale async texture loads and preserves the newest generation', async () => {
    const definition = createSpaceSkyboxComponentDefinition();
    const firstAsset = { hash: 'c'.repeat(64), name: 'first.jpg', mimeType: 'image/jpeg' };
    const secondAsset = { hash: 'd'.repeat(64), name: 'second.jpg', mimeType: 'image/jpeg' };
    const component = {
        id: 'space-skybox-stale',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { asset: firstAsset, fallbackColor: '#111111' }
    };
    const applications = [];
    const releases = [];
    const revoked = [];
    let activeOwner = null;
    const scene = { api: {
        applyBackground(owner, value) {
            activeOwner = owner;
            applications.push(value);
            return true;
        },
        resetBackground(owner) {
            if (owner !== activeOwner) return false;
            activeOwner = null;
            return true;
        }
    } };
    const context = {
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } },
        getComponent: () => component,
        resolveAsset: async (asset) => ({
            blob: new Blob([asset.hash[0]]),
            referenceId: `ref-${asset.hash[0]}`
        }),
        releaseAsset: (referenceId) => releases.push(referenceId),
        setStatus() {}
    };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let objectUrlSequence = 0;
    URL.createObjectURL = () => `blob:skybox-${++objectUrlSequence}`;
    URL.revokeObjectURL = (url) => revoked.push(url);
    try {
        const pendingLoads = [];
        const runtime = new SpaceSkyboxComponentRuntime(context);
        runtime._loadTexture = (url) => new Promise((resolve) => pendingLoads.push({ url, resolve }));
        const first = runtime.start();
        await waitForAsyncWork(2);
        component.properties = { asset: secondAsset, fallbackColor: '#222222' };
        const second = runtime.update();
        await waitForAsyncWork(2);
        assert.equal(pendingLoads.length, 2);

        let staleDisposals = 0;
        const staleTexture = new THREE.Texture();
        staleTexture.dispose = () => { staleDisposals++; };
        pendingLoads[0].resolve(staleTexture);
        assert.equal(await first, false);
        assert.equal(staleDisposals, 1);
        assert.deepEqual(releases, ['ref-c']);

        let currentDisposals = 0;
        const currentTexture = new THREE.Texture();
        currentTexture.dispose = () => { currentDisposals++; };
        pendingLoads[1].resolve(currentTexture);
        assert.equal(await second, true);
        assert.equal(applications.filter((value) => value.texture).length, 1);
        assert.equal(applications.find((value) => value.texture)?.texture, currentTexture);
        assert.deepEqual(revoked, ['blob:skybox-1', 'blob:skybox-2']);

        runtime.destroy();
        assert.equal(currentDisposals, 1);
        assert.deepEqual(releases, ['ref-c', 'ref-d']);
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
    }
});

test('Space Grid preserves legacy defaults, owns its floor texture, and updates presentation in place', async () => {
    const definition = createSpaceGridComponentDefinition();
    assert.equal(definition.type, 'space-grid');
    assert.equal(definition.defaultProperties.floorEnabled, true);
    assert.equal(definition.defaultProperties.infinite, false);
    assert.equal(definition.propertySchema.infinite.type, 'boolean');
    assert.equal(definition.propertySchema.floorEnabled.type, 'boolean');
    assert.deepEqual(definition.targets, ['space']);
    assert.equal(definition.allowMultiple, false);
    assert.deepEqual(definition.defaultProperties, {
        ...DEFAULT_SCENE_GRID,
        textureRepeat: 1,
        texture: null,
        autoplay: true,
        syncPlayback: true,
        syncVisualTime: true,
        loop: true,
        muted: true,
        volume: 1,
        playbackRate: 1,
        shaderEnabled: true,
        syncShaderTime: true,
        shaderExpectedHash: '',
        shaderUniforms: {},
        shader: {
            version: 1,
            name: 'Floor shader',
            stage: 'surface',
            vertexBody: '',
            fragmentBody: '',
            uniforms: [],
            blend: 'opaque',
            depth: true,
            compatibility: 'three-0.160',
            fallback: 'original'
        }
    });
    assert.equal(definition.propertySchema.texture.type, 'asset');
    assert.equal(definition.propertySchema.texture.assetKind, 'floor-media');
    assert.equal(definition.propertySchema.textureRepeat.type, 'integer');
    assert.equal(definition.propertySchema.textureRepeat.min, 1);
    assert.equal(definition.propertySchema.textureRepeat.max, 100);
    assert.equal(definition.propertySchema.size.editor, 'range-number');
    assert.equal(definition.propertySchema.tileCount.editor, 'range-number');
    assert.equal(definition.propertySchema.circular.type, 'boolean');
    assert.equal(definition.defaultProperties.size, 100);
    assert.equal(definition.defaultProperties.tileCount, 100);
    assert.equal(definition.defaultProperties.circular, false);
    assert.equal(normalizeTextureRepeat(undefined), 1);
    assert.equal(normalizeTextureRepeat(4.6), 5);
    assert.equal(normalizeTextureRepeat(-20), 1);
    assert.equal(normalizeTextureRepeat(1000), 100);
    const registry = new ComponentRegistry();
    registry.register(definition);
    assert.deepEqual(registry.validateProperty('space-grid', 'textureRepeat', 5), []);
    assert.match(
        registry.validateProperty('space-grid', 'textureRepeat', 4.5)[0].message,
        /must be an integer/
    );

    const asset = {
        hash: 'e'.repeat(64),
        name: 'floor.png',
        mimeType: 'image/png',
        size: 64
    };
    const component = {
        id: 'space-grid-1',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            gridLineColor: '#abcdef',
            centerLineColor: '#fedcba',
            showBackground: true,
            backgroundColor: '#123456',
            textureRepeat: 4,
            texture: asset
        }
    };
    const applications = [];
    const releases = [];
    const statuses = [];
    const revoked = [];
    let activeOwner = null;
    let resolveCalls = 0;
    let textureDisposals = 0;
    const floorMaterial = new THREE.MeshBasicMaterial({
        transparent: true,
        alphaTest: 0.001
    });
    const texture = new THREE.Texture();
    texture.dispose = () => { textureDisposals++; };
    const scene = { api: {
        applyGridAppearance(owner, value) {
            activeOwner = owner;
            applications.push({ owner, value: { ...value } });
            return true;
        },
        resetGridAppearance(owner) {
            if (owner !== activeOwner) return false;
            activeOwner = null;
            return true;
        },
        getGridFloorMaterial(owner) {
            return owner === activeOwner ? floorMaterial : null;
        }
    } };
    const context = {
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } },
        getComponent: () => component,
        resolveAsset: async () => {
            resolveCalls++;
            return { blob: new Blob(['floor']), referenceId: 'floor-ref' };
        },
        releaseAsset: (referenceId) => releases.push(referenceId),
        setStatus: (state, message) => statuses.push({ state, message })
    };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:space-grid';
    URL.revokeObjectURL = (url) => revoked.push(url);
    try {
        const runtime = new SpaceGridComponentRuntime(context);
        runtime._loadTexture = async () => texture;
        assert.equal(await runtime.start(), true);
        assert.equal(applications.length, 3,
            'the decoded texture is reapplied after its opaque presentation layer installs');
        assert.equal(applications[0].value.texture, null,
            'lines and underlay apply while the texture resolves');
        assert.equal(applications[0].value.showBackground, true);
        assert.equal(applications[1].value.texture, texture);
        assert.equal(applications[2].value.texture, texture);
        assert.equal(floorMaterial.transparent, false);
        assert.equal(floorMaterial.alphaTest, 0);
        assert.equal(texture.colorSpace, THREE.SRGBColorSpace);
        assert.equal(texture.wrapS, THREE.RepeatWrapping);
        assert.equal(texture.wrapT, THREE.RepeatWrapping);
        assert.deepEqual(texture.repeat.toArray(), [4, 4]);
        const configuredTextureVersion = texture.version;
        assert.equal(configuredTextureVersion, 1,
            'decoded texture color and sampler setup triggers one upload');
        assert.equal(resolveCalls, 1);
        assert.deepEqual(releases, [], 'the live texture retains its asset reference');
        assert.deepEqual(revoked, ['blob:space-grid']);

        let previous = JSON.stringify(component);
        component.properties.showGrid = false;
        component.properties.backgroundColor = '#654321';
        assert.equal(await runtime.update(component, previous), true);
        assert.equal(applications.length, 4);
        assert.equal(applications[3].value.texture, texture);
        assert.equal(applications[3].value.showGrid, false);
        assert.equal(applications[3].value.backgroundColor, '#654321');
        assert.deepEqual(texture.repeat.toArray(), [4, 4]);
        assert.equal(texture.version, configuredTextureVersion,
            'ordinary retained-texture edits do not trigger an image upload');

        previous = JSON.stringify(component);
        component.properties.textureRepeat = 7;
        assert.equal(await runtime.update(component, previous), true);
        assert.equal(applications.length, 5);
        assert.equal(applications[4].value.texture, texture);
        assert.deepEqual(texture.repeat.toArray(), [7, 7]);
        assert.equal(texture.version, configuredTextureVersion,
            'repeat is a texture-transform edit and does not trigger an image upload');
        assert.equal(resolveCalls, 1, 'non-asset edits do not reload the image');
        assert.deepEqual(statuses.at(-1), { state: 'ready', message: '' });

        runtime.destroy();
        runtime.destroy();
        assert.equal(activeOwner, null);
        assert.equal(textureDisposals, 1);
        assert.deepEqual(releases, ['floor-ref']);
    } finally {
        floorMaterial.dispose();
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
    }
});

test('Space Grid keeps line and underlay settings active when its floor texture fails', async () => {
    const definition = createSpaceGridComponentDefinition();
    const component = {
        id: 'space-grid-failure',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            showGrid: true,
            showBackground: true,
            backgroundColor: '#334455',
            texture: { hash: 'f'.repeat(64), name: 'broken.png', mimeType: 'image/png' }
        }
    };
    const applications = [];
    const releases = [];
    const statuses = [];
    let activeOwner = null;
    const scene = { api: {
        applyGridAppearance(owner, value) {
            activeOwner = owner;
            applications.push({ ...value });
            return true;
        },
        resetGridAppearance(owner) {
            if (owner !== activeOwner) return false;
            activeOwner = null;
            return true;
        }
    } };
    const context = {
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } },
        getComponent: () => component,
        resolveAsset: async () => ({ blob: new Blob(['bad']), referenceId: 'broken-floor-ref' }),
        releaseAsset: (referenceId) => releases.push(referenceId),
        setStatus: (state, message) => statuses.push({ state, message })
    };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:broken-grid';
    URL.revokeObjectURL = () => {};
    try {
        const runtime = new SpaceGridComponentRuntime(context);
        runtime._loadTexture = async () => { throw new Error('decode failed'); };
        assert.equal(await runtime.start(), false);
        assert.equal(applications.length, 1);
        assert.equal(applications[0].texture, null);
        assert.equal(applications[0].showGrid, true);
        assert.equal(applications[0].showBackground, true);
        assert.equal(applications[0].backgroundColor, '#334455');
        assert.deepEqual(releases, ['broken-floor-ref']);
        assert.equal(statuses.at(-1).state, 'error');
        assert.match(statuses.at(-1).message, /settings remain active.*decode failed/i);
        runtime.destroy();
        assert.equal(activeOwner, null);
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
    }
});

test('Space Grid rejects stale async floor loads and preserves the newest generation', async () => {
    const definition = createSpaceGridComponentDefinition();
    const firstAsset = { hash: '1'.repeat(64), name: 'first.png', mimeType: 'image/png' };
    const secondAsset = { hash: '2'.repeat(64), name: 'second.png', mimeType: 'image/png' };
    const component = {
        id: 'space-grid-stale',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { ...definition.defaultProperties, texture: firstAsset }
    };
    const applications = [];
    const releases = [];
    const revoked = [];
    let activeOwner = null;
    const scene = { api: {
        applyGridAppearance(owner, value) {
            activeOwner = owner;
            applications.push({ ...value });
            return true;
        },
        resetGridAppearance(owner) {
            if (owner !== activeOwner) return false;
            activeOwner = null;
            return true;
        }
    } };
    const context = {
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } },
        getComponent: () => component,
        resolveAsset: async (asset) => ({
            blob: new Blob([asset.hash[0]]),
            referenceId: `floor-ref-${asset.hash[0]}`
        }),
        releaseAsset: (referenceId) => releases.push(referenceId),
        setStatus() {}
    };
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let objectUrlSequence = 0;
    URL.createObjectURL = () => `blob:space-grid-${++objectUrlSequence}`;
    URL.revokeObjectURL = (url) => revoked.push(url);
    try {
        const pendingLoads = [];
        const runtime = new SpaceGridComponentRuntime(context);
        runtime._loadTexture = (url) => new Promise((resolve) => pendingLoads.push({ url, resolve }));
        const first = runtime.start();
        await waitForAsyncWork(2);
        const previous = JSON.stringify(component);
        component.properties = {
            ...component.properties,
            showGrid: false,
            textureRepeat: 3,
            texture: secondAsset
        };
        const second = runtime.update(component, previous);
        await waitForAsyncWork(2);
        assert.equal(pendingLoads.length, 2);

        let staleDisposals = 0;
        const staleTexture = new THREE.Texture();
        staleTexture.dispose = () => { staleDisposals++; };
        pendingLoads[0].resolve(staleTexture);
        assert.equal(await first, false);
        assert.equal(staleDisposals, 1);
        assert.deepEqual(releases, ['floor-ref-1']);

        let currentDisposals = 0;
        const currentTexture = new THREE.Texture();
        currentTexture.dispose = () => { currentDisposals++; };
        pendingLoads[1].resolve(currentTexture);
        assert.equal(await second, true);
        assert.equal(applications.filter((value) => value.texture).length, 1);
        assert.equal(applications.find((value) => value.texture)?.texture, currentTexture);
        assert.equal(applications.find((value) => value.texture)?.showGrid, false);
        assert.deepEqual(currentTexture.repeat.toArray(), [3, 3]);
        assert.deepEqual(revoked, ['blob:space-grid-1', 'blob:space-grid-2']);

        runtime.destroy();
        assert.equal(activeOwner, null);
        assert.equal(currentDisposals, 1);
        assert.deepEqual(releases, ['floor-ref-1', 'floor-ref-2']);
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
    }
});

/**
 * Mirrors the scene's token-guarded grid contract closely enough to prove the
 * borrowed-material lifecycle: only the current owner may take the floor
 * surface material, and surface visibility follows the texture-or-shader rule.
 */
function createGridFloorSceneHarness({ shaderManager = null } = {}) {
    const materials = createSceneGridFloorMaterials();
    const state = {
        owner: null,
        applications: [],
        surfaceVisible: false,
        material: materials.texture
    };
    const api = {
        applyGridAppearance(owner, value) {
            state.owner = owner;
            state.applications.push({ ...value });
            const texture = value?.texture || null;
            if (materials.texture.map !== texture) {
                materials.texture.map = texture;
                materials.texture.needsUpdate = true;
            }
            state.surfaceVisible = !!texture || value?.surface === true;
            return true;
        },
        resetGridAppearance(owner) {
            if (owner !== state.owner) return false;
            state.owner = null;
            state.surfaceVisible = false;
            materials.texture.map = null;
            return true;
        },
        getGridFloorMaterial(owner) {
            return owner === state.owner ? materials.texture : null;
        }
    };
    if (shaderManager) {
        api.registerShaderAsset = (...args) => shaderManager.register(...args);
        api.getShaderDiagnostics = () => shaderManager.getDiagnostics();
    }
    return {
        state,
        materials,
        module: { api },
        dispose() {
            materials.texture.dispose();
            materials.background.dispose();
        }
    };
}

function gridFloorContext(component, harness, {
    allowCustomShaders = true,
    statuses = [],
    releases = []
} = {}) {
    return {
        component,
        getComponent: () => component,
        grid: { modules: { get: (id) => {
            if (id === 'core.scene') return harness.module;
            if (id === 'core.storage') {
                return { api: { getUserSettings: async () => ({ allowCustomShaders }) } };
            }
            return null;
        } } },
        resolveAsset: async (asset) => ({
            blob: new Blob([String(asset?.hash || 'floor')]),
            referenceId: `ref-${asset?.hash?.[0] || 'x'}`
        }),
        releaseAsset: (referenceId) => releases.push(referenceId),
        setStatus: (state, message) => statuses.push({ state, message })
    };
}

function floorShaderAsset(overrides = {}) {
    return {
        version: 1,
        name: 'Floor pulse',
        stage: 'surface',
        vertexBody: '',
        fragmentBody: 'outgoingLight *= 1.0 + uGlow;',
        uniforms: [{ name: 'uGlow', type: 'float', default: 0.25, min: 0, max: 2 }],
        blend: 'opaque',
        depth: true,
        compatibility: 'three-0.160',
        fallback: 'original',
        ...overrides
    };
}

function floorSurfaceShader() {
    return {
        vertexShader: 'void main() { vec3 transformed = vec3(0.0); vec2 uv = vec2(0.0); #include <project_vertex> }',
        fragmentShader: 'void main() { vec3 outgoingLight = vec3(1.0); vec4 diffuseColor = vec4(1.0); #include <opaque_fragment> }',
        uniforms: {}
    };
}

test('Space Grid classifies floor media and rebuilds a shader only for source changes', () => {
    assert.equal(classifySpaceGridAsset({ name: 'floor.png', mimeType: 'image/png' }), 'image');
    assert.equal(classifySpaceGridAsset({ name: 'floor.gif', mimeType: 'image/gif' }), 'animated-image');
    assert.equal(classifySpaceGridAsset({ name: 'loop.mp4', mimeType: 'video/mp4' }), 'video');
    assert.equal(classifySpaceGridAsset({ name: 'loop.webm', mimeType: '' }), 'video',
        'a degraded mime falls back to the extension');
    assert.equal(classifySpaceGridAsset({ name: 'sky.hdr', mimeType: 'image/vnd.radiance' }), null,
        'HDR panoramas belong to the skybox, not the floor');
    assert.equal(classifySpaceGridAsset({ name: 'deck.pdf', mimeType: 'application/pdf' }), null);
    assert.equal(classifySpaceGridAsset(null), null);

    const textureUniform = { hash: 'a'.repeat(64), name: 'noise.png', mimeType: 'image/png' };
    const base = {
        shaderEnabled: true,
        shaderExpectedHash: '',
        shader: floorShaderAsset({
            uniforms: [
                { name: 'uGlow', type: 'float', default: 0.25 },
                { name: 'uNoise', type: 'texture', default: textureUniform }
            ]
        }),
        shaderUniforms: { uGlow: 0.5 }
    };
    assert.equal(
        spaceGridShaderSourceKey({ ...base, shaderUniforms: { uGlow: 0.9 } }),
        spaceGridShaderSourceKey(base),
        'dragging a numeric uniform must not recompile the program'
    );
    assert.notEqual(
        spaceGridShaderSourceKey({
            ...base,
            shaderUniforms: { ...base.shaderUniforms, uNoise: { hash: 'b'.repeat(64) } }
        }),
        spaceGridShaderSourceKey(base),
        'a different texture uniform needs new bytes'
    );
    assert.notEqual(
        spaceGridShaderSourceKey({ ...base, shaderEnabled: false }),
        spaceGridShaderSourceKey(base)
    );
});

test('Space Grid runs an authored floor shader on the borrowed surface and restores it exactly', async () => {
    const manager = new ShaderAssetManager({
        compiler: async (asset) => compileShaderAssetPlan(asset)
    });
    const harness = createGridFloorSceneHarness({ shaderManager: manager });
    const definition = createSpaceGridComponentDefinition();
    const component = {
        id: 'space-grid-shader',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            shaderUniforms: { uGlow: 0.75 },
            shader: floorShaderAsset()
        }
    };
    const statuses = [];
    const material = harness.materials.texture;
    const originalTransparent = material.transparent;
    const originalAlphaTest = material.alphaTest;
    assert.equal(typeof material.onBeforeCompile, 'function',
        'Three.js materials ship a no-op hook, so restoration must be measured against it');
    const inherited = material.onBeforeCompile;
    const runtime = new SpaceGridComponentRuntime(
        gridFloorContext(component, harness, { statuses })
    );
    try {
        assert.equal(await runtime.start(), true);
        assert.equal(harness.state.surfaceVisible, true,
            'an image-less shader still needs the floor surface rendered');
        assert.notEqual(material.onBeforeCompile, inherited);

        const shader = floorSurfaceShader();
        material.onBeforeCompile(shader, null);
        assert.match(shader.fragmentShader, /outgoingLight \*= 1\.0 \+ uGlow/);
        assert.equal(shader.uniforms.uGlow.value, 0.75, 'the space override wins over the default');
        runtime.updateFrame(0.25);
        assert.equal(shader.uniforms.gridShaderTime.value, 0.25);
        assert.deepEqual(statuses.at(-1), { state: 'ready', message: '' });

        // An opaque plan takes the floor material off its transparent default.
        assert.equal(material.transparent, false);

        runtime.destroy();
        assert.equal(material.onBeforeCompile, inherited);
        assert.equal(material.transparent, originalTransparent);
        assert.equal(material.alphaTest, originalAlphaTest);
        assert.equal(harness.state.owner, null);
        assert.equal(manager.getDiagnostics().assets.length, 0,
            'the runtime releases its content-addressed shader registration');
    } finally {
        manager.destroy();
        harness.dispose();
    }
});

test('Space Grid applies blend and depth without requiring authored GLSL or shader consent', async () => {
    const manager = new ShaderAssetManager({
        compiler: async (asset) => compileShaderAssetPlan(asset)
    });
    const harness = createGridFloorSceneHarness({ shaderManager: manager });
    const definition = createSpaceGridComponentDefinition();
    const component = {
        id: 'space-grid-presentation-only',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            shader: floorShaderAsset({
                vertexBody: '',
                fragmentBody: '',
                uniforms: [{
                    name: 'uUnused',
                    type: 'texture',
                    default: {
                        hash: 'e'.repeat(64), name: 'unused.png', mimeType: 'image/png'
                    }
                }],
                blend: 'additive',
                depth: false
            })
        }
    };
    const material = harness.materials.texture;
    const inherited = material.onBeforeCompile;
    const context = gridFloorContext(component, harness, { allowCustomShaders: false });
    let unusedTextureResolutions = 0;
    context.resolveAsset = async () => {
        unusedTextureResolutions++;
        throw new Error('unused texture uniform should not resolve');
    };
    const runtime = new SpaceGridComponentRuntime(context);
    try {
        assert.equal(await runtime.start(), true);
        assert.equal(runtime.shaderBlocked, false,
            'safe material presentation does not require custom GLSL consent');
        assert.notEqual(material.onBeforeCompile, inherited);
        assert.equal(material.transparent, true);
        assert.equal(material.blending, THREE.AdditiveBlending);
        assert.equal(material.depthTest, false);
        assert.equal(material.depthWrite, false);
        assert.equal(harness.state.surfaceVisible, true);
        assert.equal(unusedTextureResolutions, 0);
        assert.equal(manager.getDiagnostics().assets.length, 0,
            'presentation-only settings bypass the shader-asset compiler');

        const shader = floorSurfaceShader();
        material.onBeforeCompile(shader, null);
        assert.doesNotMatch(shader.fragmentShader, /outgoingLight \*=/);
    } finally {
        runtime.destroy();
        manager.destroy();
        harness.dispose();
    }
});

test('Space Grid applies opaque presentation to a textured empty-body asset', async () => {
    const manager = new ShaderAssetManager({
        compiler: async (asset) => compileShaderAssetPlan(asset)
    });
    const harness = createGridFloorSceneHarness({ shaderManager: manager });
    const definition = createSpaceGridComponentDefinition();
    const component = {
        id: 'space-grid-opaque-texture',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            texture: { hash: 'd'.repeat(64), name: 'floor.png', mimeType: 'image/png' },
            shader: floorShaderAsset({ vertexBody: '', fragmentBody: '' })
        }
    };
    const material = harness.materials.texture;
    const runtime = new SpaceGridComponentRuntime(
        gridFloorContext(component, harness, { allowCustomShaders: false })
    );
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:opaque-floor';
    URL.revokeObjectURL = () => {};
    try {
        runtime._loadTexture = async () => new THREE.Texture();
        assert.equal(await runtime.start(), true);
        assert.equal(material.transparent, false);
        assert.equal(material.alphaTest, 0);
        assert.equal(material.blending, THREE.NormalBlending);
        assert.equal(harness.state.surfaceVisible, true);
        assert.equal(manager.getDiagnostics().assets.length, 0,
            'opaque texture presentation does not register an empty shader asset');
    } finally {
        runtime.destroy();
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
        manager.destroy();
        harness.dispose();
    }
});

test('Space Grid leaves a blocked floor shader uncompiled and honors its hidden fallback', async () => {
    const manager = new ShaderAssetManager({
        compiler: async (asset) => compileShaderAssetPlan(asset)
    });
    const harness = createGridFloorSceneHarness({ shaderManager: manager });
    const definition = createSpaceGridComponentDefinition();
    const asset = { hash: 'c'.repeat(64), name: 'floor.png', mimeType: 'image/png' };
    const component = {
        id: 'space-grid-blocked',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            texture: asset,
            shader: floorShaderAsset({ fallback: 'hidden' })
        }
    };
    const statuses = [];
    const material = harness.materials.texture;
    const inherited = material.onBeforeCompile;
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:blocked-floor';
    URL.revokeObjectURL = () => {};
    try {
        const runtime = new SpaceGridComponentRuntime(
            gridFloorContext(component, harness, { allowCustomShaders: false, statuses })
        );
        runtime._loadTexture = async () => new THREE.Texture();
        assert.equal(await runtime.start(), true);
        assert.equal(material.onBeforeCompile, inherited,
            'authored GLSL never reaches the GPU without local consent');
        assert.equal(statuses.at(-1).state, 'warning');
        assert.match(statuses.at(-1).message, /Enable Custom shaders/);
        assert.equal(harness.state.surfaceVisible, false);
        assert.equal(harness.state.applications.at(-1).texture, null,
            'a hidden fallback covers the whole floor image layer, image included');
        assert.equal(manager.getDiagnostics().assets.length, 0,
            'a blocked shader is never registered');
        runtime.destroy();
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
        manager.destroy();
        harness.dispose();
    }
});

test('Space Grid retries floor media whose descriptor was repaired in place', async () => {
    const harness = createGridFloorSceneHarness();
    const definition = createSpaceGridComponentDefinition();
    // Same hash, name and mime: only the access descriptor is repaired, which
    // is exactly what the reduced source key cannot see.
    const unreachable = {
        hash: 'f'.repeat(64), name: 'floor.png', mimeType: 'image/png', fileId: ''
    };
    const repaired = { ...unreachable, fileId: 'file-1', shareCapability: 'token' };
    const component = {
        id: 'space-grid-retry',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { ...definition.defaultProperties, texture: unreachable }
    };
    const statuses = [];
    const resolvedFor = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:retry-floor';
    URL.revokeObjectURL = () => {};
    try {
        const context = gridFloorContext(component, harness, { statuses });
        context.resolveAsset = async (asset) => {
            resolvedFor.push(asset.fileId);
            if (!asset.fileId) throw new Error('The file is not available on this device');
            return { blob: new Blob(['floor']), referenceId: 'ref-repaired' };
        };
        const runtime = new SpaceGridComponentRuntime(context);
        runtime._loadTexture = async () => new THREE.Texture();
        assert.equal(await runtime.start(), false);
        assert.equal(statuses.at(-1).state, 'error');
        assert.equal(runtime.texture, null);

        const previous = JSON.stringify(component);
        component.properties = { ...component.properties, texture: repaired };
        assert.equal(await runtime.update(component, previous), true);
        assert.deepEqual(resolvedFor, ['', 'file-1'],
            'a configured asset with no live texture is always resolved again');
        assert.notEqual(runtime.texture, null);
        assert.deepEqual(statuses.at(-1), { state: 'ready', message: '' });
        runtime.destroy();
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
        harness.dispose();
    }
});

test('Space Grid releases a shader texture lease when its bytes fail to decode', async () => {
    const manager = new ShaderAssetManager({
        compiler: async (asset) => compileShaderAssetPlan(asset)
    });
    const harness = createGridFloorSceneHarness({ shaderManager: manager });
    const definition = createSpaceGridComponentDefinition();
    const component = {
        id: 'space-grid-shader-texture',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            shader: floorShaderAsset({
                fragmentBody: 'outgoingLight *= texture2D(uNoise, gridUv).rgb;',
                uniforms: [{
                    name: 'uNoise',
                    type: 'texture',
                    default: { hash: '9'.repeat(64), name: 'noise.png', mimeType: 'image/png' }
                }]
            })
        }
    };
    const statuses = [];
    const releases = [];
    const inherited = harness.materials.texture.onBeforeCompile;
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:shader-texture';
    URL.revokeObjectURL = () => {};
    try {
        const runtime = new SpaceGridComponentRuntime(
            gridFloorContext(component, harness, { statuses, releases })
        );
        runtime._loadTexture = async () => { throw new Error('decode failed'); };
        assert.equal(await runtime.start(), false);
        assert.equal(statuses.at(-1).state, 'error');
        assert.deepEqual(releases, ['ref-9'],
            'a lease taken for bytes that never decoded is released immediately');
        assert.equal(harness.materials.texture.onBeforeCompile, inherited,
            'a shader whose uniform bytes failed never installs its hook');
        runtime.destroy();
        assert.deepEqual(releases, ['ref-9'], 'teardown does not double-release it');
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
        manager.destroy();
        harness.dispose();
    }
});

test('Space Grid plays a video floor through the shared transport and tiles it', async () => {
    const harness = createGridFloorSceneHarness();
    const definition = createSpaceGridComponentDefinition();
    const asset = { hash: 'd'.repeat(64), name: 'loop.mp4', mimeType: 'video/mp4' };
    const component = {
        id: 'space-grid-video',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            textureRepeat: 3,
            playbackRate: 2,
            texture: asset
        }
    };
    const statuses = [];
    const releases = [];
    const video = {
        paused: true,
        muted: false,
        defaultMuted: false,
        volume: 1,
        currentTime: 0,
        duration: 12,
        readyState: 4,
        loop: false,
        playbackRate: 1,
        defaultPlaybackRate: 1,
        addEventListener() {},
        removeEventListener() {},
        removeAttribute() {},
        load() {},
        pause() { this.paused = true; },
        play() { this.paused = false; return Promise.resolve(); }
    };
    const texture = new THREE.Texture();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:floor-video';
    URL.revokeObjectURL = () => {};
    try {
        const runtime = new SpaceGridComponentRuntime(
            gridFloorContext(component, harness, { statuses, releases })
        );
        runtime._loadVideoTexture = async () => ({ texture, video });
        assert.equal(await runtime.start(), true);
        assert.equal(runtime.video, video);
        assert.equal(harness.state.applications.at(-1).texture, texture);
        assert.equal(harness.state.surfaceVisible, true);
        assert.deepEqual(texture.repeat.toArray(), [3, 3],
            'video floors tile with the same repeat control as still images');
        assert.equal(texture.wrapS, THREE.RepeatWrapping);
        assert.equal(video.playbackRate, 2, 'the authored speed reaches the element');
        assert.equal(video.muted, true);
        assert.equal(video.paused, false, 'autoplay defaults on for floors');
        assert.deepEqual(statuses.at(-1), { state: 'ready', message: '' });
        assert.equal(
            definition.runtimeControls[0].visibleWhen(component.properties),
            true,
            'a video floor exposes the scrub control'
        );

        runtime.destroy();
        assert.equal(video.paused, true);
        assert.equal(harness.state.owner, null);
        assert.deepEqual(releases, ['ref-d']);
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
        harness.dispose();
    }
});

test('Space Grid decodes an animated floor image and advances its frames', async () => {
    const harness = createGridFloorSceneHarness();
    const definition = createSpaceGridComponentDefinition();
    const asset = { hash: 'e'.repeat(64), name: 'floor.gif', mimeType: 'image/gif' };
    const component = {
        id: 'space-grid-gif',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { ...definition.defaultProperties, texture: asset }
    };
    const statuses = [];
    const texture = new THREE.Texture();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const revoked = [];
    URL.createObjectURL = () => 'blob:floor-gif';
    URL.revokeObjectURL = (url) => revoked.push(url);
    try {
        const runtime = new SpaceGridComponentRuntime(
            gridFloorContext(component, harness, { statuses })
        );
        runtime._loadTexture = async () => texture;
        assert.equal(await runtime.start(), true);
        assert.equal(runtime.animatedImage, true,
            'a GIF keeps its source URL alive so the decoder can advance it');
        assert.equal(runtime.sourceUrl, 'blob:floor-gif');
        assert.deepEqual(revoked, [], 'an animated source is only revoked at teardown');
        assert.equal(texture.generateMipmaps, false);
        assert.equal(harness.state.applications.at(-1).texture, texture);

        // Without ImageDecoder the runtime keeps the browser-owned cadence and
        // only marks the texture dirty at its bounded rate.
        const version = texture.version;
        runtime.updateFrame(0.5);
        assert.ok(texture.version > version, 'an animated floor uploads new frames');

        runtime.destroy();
        assert.deepEqual(revoked, ['blob:floor-gif']);
    } finally {
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
        harness.dispose();
    }
});

test('Audio Source teardown stops media and releases every browser/audio resource', async () => {
    const calls = [];
    const originalRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url) => calls.push(['revoke', url]);
    try {
        const runtime = new AudioSourceComponentRuntime({
            releaseAsset: (ref) => calls.push(['unregister', ref]),
            grid: {
                modules: {
                    get(id) {
                        if (id === 'core.files') {
                            return { api: { unregisterAssetReference: (ref) => calls.push(['unregister', ref]) } };
                        }
                        return null;
                    }
                }
            }
        });
        runtime.media = {
            element: {
                pause: () => calls.push(['pause']),
                removeAttribute: (name) => calls.push(['removeAttribute', name]),
                load: () => calls.push(['load'])
            },
            node: {
                disconnect: () => calls.push(['disconnect']),
                gain: { disconnect: () => calls.push(['gain-disconnect']) },
                removeFromParent: () => calls.push(['detach'])
            },
            url: 'blob:test-audio',
            revokeUrl: true,
            referenceId: 'component:audio:test'
        };
        await runtime.destroy();
        assert.deepEqual(calls, [
            ['pause'],
            ['removeAttribute', 'src'],
            ['load'],
            ['disconnect'],
            ['gain-disconnect'],
            ['detach'],
            ['revoke', 'blob:test-audio'],
            ['unregister', 'component:audio:test']
        ]);
        assert.equal(runtime.media, null);
    } finally {
        URL.revokeObjectURL = originalRevoke;
    }
});

test('Audio Source exposes time-based playback state and clamps seek actions', () => {
    const definition = createAudioSourceComponentDefinition();
    assert.ok(definition.actions.seek);
    assert.deepEqual(definition.runtimeControls, [
        { type: 'button', action: 'play', label: 'Play' },
        { type: 'button', action: 'pause', label: 'Pause' },
        { type: 'button', action: 'stop', label: 'Stop' },
        {
            type: 'time-progress',
            stateKey: 'playback',
            action: 'seek',
            label: 'Playback'
        }
    ]);
    const runtime = new AudioSourceComponentRuntime({});
    runtime.media = { element: {
        currentTime: 9.75,
        duration: 60,
        paused: true,
        ended: false
    } };

    assert.deepEqual(runtime.getEditorState(), { playback: {
        available: true,
        currentTime: 9.75,
        duration: 60,
        paused: true,
        ended: false
    } });
    assert.equal(runtime.seek({ currentTime: 90 }), true);
    assert.equal(runtime.media.element.currentTime, 60);
    assert.equal(runtime.seek({ time: 12.5 }), true);
    assert.equal(runtime.media.element.currentTime, 12.5);
});

test('Audio Source can show and clean up spatial distance volume helpers', async () => {
    const definition = createAudioSourceComponentDefinition();
    assert.equal(definition.propertySchema.showVolume.type, 'boolean');
    const root = new THREE.Group();
    root.position.set(4, -2, 7);
    root.rotation.set(0.2, -0.4, 0.1);
    root.scale.set(2, 3, 4);
    root.updateMatrixWorld(true);
    const component = {
        id: 'audio-volume',
        properties: {
            ...definition.defaultProperties,
            spatial: true,
            showVolume: true,
            referenceDistance: 2,
            maxDistance: 10
        }
    };
    const context = {
        target: { kind: 'object', id: 'audio-host' },
        object: { id: 'audio-host', mesh: root },
        getComponent: () => component,
        setStatus() {}
    };
    const runtime = new AudioSourceComponentRuntime(context);
    await runtime.start();
    const gizmo = runtime.volumeGizmo;
    assert.equal(gizmo.parent, root);
    assert.equal(gizmo.children.length, 2, 'full-volume and maximum-distance shells are both shown');
    assert.equal(gizmo.children.every((child) => child.userData.componentGizmo === true), true);
    assert.ok(gizmo.getWorldScale(new THREE.Vector3()).distanceTo(new THREE.Vector3(1, 1, 1)) < 1e-9,
        'authored audio distances remain world-space units under non-uniform host scale');
    assert.ok(gizmo.getWorldPosition(new THREE.Vector3())
        .distanceTo(root.getWorldPosition(new THREE.Vector3())) < 1e-9);

    root.scale.set(0.5, 4, 1.25);
    runtime.updateFrame();
    assert.ok(gizmo.getWorldScale(new THREE.Vector3()).distanceTo(new THREE.Vector3(1, 1, 1)) < 1e-9,
        'the world-space volume follows later scale changes');

    const previous = JSON.stringify(component);
    component.properties.showVolume = false;
    await runtime.update(component, previous);
    assert.equal(runtime.volumeGizmo, null);
    assert.equal(gizmo.parent, null);
    await runtime.destroy();
    assert.equal(root.children.length, 0);
});

test('Audio Source consumes the final object transform while a spatial source moves', () => {
    const root = new THREE.Group();
    const audioNode = new THREE.Object3D();
    root.add(audioNode);
    root.updateMatrixWorld(true);
    const runtime = new AudioSourceComponentRuntime({
        target: { kind: 'object', id: 'moving-audio-host' },
        object: { id: 'moving-audio-host', mesh: root }
    });
    runtime.media = { spatial: true, node: audioNode };

    assert.equal(runtime.needsUpdate, true);
    root.position.set(8, -3, 5);
    runtime.updateFrame();

    assert.ok(audioNode.getWorldPosition(new THREE.Vector3())
        .distanceTo(new THREE.Vector3(8, -3, 5)) < 1e-9,
    'the audio node follows the host transform in the same component frame');
});

test('Audio Source setup failure unregisters a resolved asset reference', async () => {
    const calls = [];
    const originalCreate = URL.createObjectURL;
    const originalDocument = globalThis.document;
    URL.createObjectURL = () => { throw new Error('object URL failed'); };
    globalThis.document = {};
    try {
        const runtime = new AudioSourceComponentRuntime({
            getComponent: () => ({ properties: {
                asset: { hash: 'a'.repeat(64), name: 'broken.mp3' },
                spatial: false
            } }),
            target: { kind: 'object', id: 'audio-object' },
            object: null,
            resolveAsset: async () => ({
                blob: new Blob(['audio']),
                referenceId: 'component:audio:failed'
            }),
            releaseAsset: (ref) => calls.push(ref),
            grid: {
                modules: {
                    get(id) {
                        if (id === 'core.files') {
                            return { api: {
                                getBlobUrl: () => null,
                                unregisterAssetReference: (ref) => calls.push(ref)
                            } };
                        }
                        return null;
                    }
                }
            }
        });
        await assert.rejects(runtime._createMedia(0), /object URL failed/);
        assert.deepEqual(calls, ['component:audio:failed']);
    } finally {
        URL.createObjectURL = originalCreate;
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
    }
});

test('Object Light supports point, spot, and directional modes with deterministic cleanup', () => {
    const definition = createLightComponentDefinition();
    assert.equal(definition.type, 'light');
    assert.deepEqual(definition.targets, ['object']);
    assert.equal(definition.allowMultiple, true);
    assert.equal(definition.propertySchema.directionX.editor, 'direction3d');
    assert.equal(definition.propertySchema.showGizmo.type, 'boolean');

    const component = {
        id: 'object-light-1',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { ...definition.defaultProperties, showGizmo: true }
    };
    const root = new THREE.Group();
    root.position.set(-3, 4, 2);
    root.rotation.set(0.3, -0.25, 0.15);
    root.scale.set(2, 3, 4);
    root.updateMatrixWorld(true);
    const statuses = [];
    const context = {
        object: { id: 'lit-object', mesh: root },
        getComponent: () => component,
        setStatus: (state, message) => statuses.push({ state, message })
    };
    const runtime = new LightComponentRuntime(context);
    runtime.start();
    const point = runtime.light;
    assert.equal(point.isPointLight, true);
    assert.equal(point.parent, root);
    assert.equal(runtime.target, null);
    assert.equal(point.intensity, 5);
    assert.equal(point.distance, 12);
    assert.ok(runtime.gizmo);
    assert.equal(runtime.gizmo.userData.componentGizmo, true);
    assert.equal(runtime.gizmo.parent, root);
    assert.ok(runtime.gizmo.getWorldScale(new THREE.Vector3())
        .distanceTo(new THREE.Vector3(1, 1, 1)) < 1e-9,
        'point-light range is measured in world units under non-uniform host scale');
    assert.ok(runtime.gizmo.getWorldPosition(new THREE.Vector3())
        .distanceTo(point.getWorldPosition(new THREE.Vector3())) < 1e-9);
    runtime.gizmo.traverse((node) => {
        if (node.geometry) assert.equal(node.geometry.boundingBox?.isEmpty(), true);
    });

    let previous = JSON.stringify(component);
    component.properties.intensity = 7.5;
    component.properties.offsetY = 2;
    runtime.update(component, previous);
    assert.equal(runtime.light, point, 'same light type updates in place');
    assert.equal(point.intensity, 7.5);
    assert.equal(point.position.y, 2);

    previous = JSON.stringify(component);
    component.properties.distance = 0;
    runtime.update(component, previous);
    assert.equal(runtime.gizmo, null,
        'an unlimited point light does not claim to have a finite range shell');

    previous = JSON.stringify(component);
    component.properties.lightType = 'spot';
    component.properties.distance = 12;
    component.properties.angle = 30;
    component.properties.penumbra = 0.6;
    component.properties.directionX = 1;
    component.properties.directionY = -2;
    component.properties.directionZ = 3;
    runtime.update(component, previous);
    const spot = runtime.light;
    const spotTarget = runtime.target;
    const spotGizmo = runtime.gizmo;
    assert.equal(point.parent, null);
    assert.equal(spot.isSpotLight, true);
    assert.equal(spot.parent, root);
    assert.equal(spotTarget.parent, root);
    assert.ok(Math.abs(spot.angle - THREE.MathUtils.degToRad(30)) < 1e-9);
    assert.equal(spot.penumbra, 0.6);
    assert.deepEqual(spotTarget.position.toArray(), [1, 0, 3]);
    assert.ok(spotGizmo.children.length >= 2, 'spot helper includes direction and cone bounds');
    assert.ok(spotGizmo.getWorldScale(new THREE.Vector3())
        .distanceTo(new THREE.Vector3(1, 1, 1)) < 1e-9,
        'spot-light cutoff remains spherical world distance under non-uniform host scale');
    const helperDirection = new THREE.Vector3(0, 1, 0)
        .applyQuaternion(spotGizmo.getWorldQuaternion(new THREE.Quaternion()));
    const actualDirection = spotTarget.getWorldPosition(new THREE.Vector3())
        .sub(spot.getWorldPosition(new THREE.Vector3()))
        .normalize();
    assert.ok(helperDirection.distanceTo(actualDirection) < 1e-9,
        'the helper follows the scaled light-to-target direction');

    previous = JSON.stringify(component);
    component.properties.distance = 0;
    runtime.update(component, previous);
    const unlimitedSpotGizmo = runtime.gizmo;
    assert.equal(unlimitedSpotGizmo.userData.componentGizmoUnbounded, true);
    assert.equal(unlimitedSpotGizmo.userData.componentGizmoShape, 'open-angle');
    assert.equal(unlimitedSpotGizmo.getObjectByName('grid-component-angular-extent')
        ?.userData?.componentGizmoShape, 'open-angle');

    previous = JSON.stringify(component);
    component.properties.lightType = 'directional';
    runtime.update(component, previous);
    const directional = runtime.light;
    const directionalTarget = runtime.target;
    assert.equal(spot.parent, null);
    assert.equal(spotTarget.parent, null);
    assert.equal(directional.isDirectionalLight, true);
    assert.equal(directional.parent, root);
    assert.equal(directionalTarget.parent, root);
    assert.deepEqual(statuses.at(-1), { state: 'ready', message: '' });

    runtime.destroy();
    runtime.destroy();
    assert.equal(directional.parent, null);
    assert.equal(directionalTarget.parent, null);
    assert.equal(runtime.light, null);
    assert.equal(runtime.target, null);
    assert.equal(runtime.gizmo, null);
    assert.equal(spotGizmo.parent, null);
    assert.equal(unlimitedSpotGizmo.parent, null);
});

test('Billboard keeps flat image objects upright and camera-facing without mutating their transform', () => {
    const definition = createBillboardComponentDefinition();
    assert.equal(definition.type, 'billboard');
    assert.deepEqual(definition.targets, ['object']);
    assert.equal(definition.allowMultiple, false);

    const camera = new THREE.PerspectiveCamera();
    camera.position.set(5, 8, 4);
    camera.updateMatrixWorld(true);
    const authoredRotation = new THREE.Euler(0.2, 0.3, 0.4);
    const mesh = new THREE.Group();
    mesh.position.set(1, 2, -1);
    mesh.rotation.copy(authoredRotation);
    mesh.updateMatrixWorld(true);
    let nameTagUpdates = 0;
    const object = {
        id: 'image-object',
        type: 'core:file',
        data: { mimeType: 'image/png' },
        mesh,
        rotation: authoredRotation.clone(),
        nameTag: { update: () => { nameTagUpdates++; } }
    };
    const component = {
        id: 'billboard-1',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { ...definition.defaultProperties }
    };
    const runtime = new BillboardComponentRuntime({
        object,
        getComponent: () => component,
        setStatus() {},
        grid: { modules: { get: (id) => id === 'core.scene' ? { camera } : null } }
    });
    runtime.start();

    const expected = new THREE.Vector3(
        camera.position.x - mesh.position.x,
        0,
        camera.position.z - mesh.position.z
    ).normalize();
    const flatImageNormal = new THREE.Vector3(0, 1, 0)
        .applyQuaternion(mesh.quaternion)
        .normalize();
    assert.ok(flatImageNormal.dot(expected) > 0.999999);
    assert.ok(Math.abs(flatImageNormal.y) < 1e-9);
    assert.ok(object.rotation.equals(authoredRotation));
    assert.equal(nameTagUpdates, 1);

    component.properties.sourceOrientation = 'upright';
    runtime.update();
    const uprightForward = new THREE.Vector3(0, 0, 1)
        .applyQuaternion(mesh.quaternion)
        .normalize();
    assert.ok(uprightForward.dot(expected) > 0.999999);

    runtime.destroy();
    assert.ok(mesh.rotation.equals(object.rotation));
    assert.equal(runtime.needsUpdate, false);
    assert.equal(nameTagUpdates, 3);
});

test('Model component v1 migration preserves orientation while new models use Auto', () => {
    const registry = new ComponentRegistry();
    registry.register(createModelComponentDefinition());
    const prepared = registry.prepare({
        id: 'legacy-model-component',
        type: 'model',
        version: 1,
        enabled: true,
        properties: {
            asset: { hash: 'a'.repeat(64), name: 'legacy.obj', mimeType: 'model/obj', size: 24 },
            fitSize: 2,
            center: true,
            replaceBaseVisual: true,
            // v1 ignored these future fields. Migration must not let a
            // hand-edited record change its established appearance.
            showModel: false,
            modelUpAxis: 'z-up'
        }
    }, 'object');
    assert.equal(prepared.migrated, true);
    assert.equal(prepared.component.version, 3);
    assert.equal(prepared.component.properties.showModel, true);
    assert.equal(prepared.component.properties.modelUpAxis, 'legacy');
    assert.equal(prepared.component.properties.opacity, 1);
    assert.equal(prepared.component.properties.doubleSided, false);

    const created = registry.create('model', {}, { targetKind: 'object' });
    assert.equal(created.properties.showModel, true);
    assert.equal(created.properties.modelUpAxis, 'auto');
    assert.equal(created.properties.offsetY, 0);
    assert.equal(created.properties.wireframe, false);
});

test('Model component applies local axis and visibility controls and releases its lease', async () => {
    const baseGeometry = new THREE.BoxGeometry(1, 1, 1);
    const baseMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const object = {
        id: 'model-host',
        mesh: new THREE.Mesh(baseGeometry, baseMaterial),
        rotation: new THREE.Euler(0.25, 0.5, 0.75)
    };
    const originalRotation = object.rotation.clone();
    const asset = {
        hash: 'b'.repeat(64), name: 'radio.obj', mimeType: 'model/obj', size: 128
    };
    const component = {
        id: 'model-component',
        properties: {
            asset,
            showModel: true,
            modelUpAxis: 'z-up',
            fitSize: 1,
            center: true,
            replaceBaseVisual: true,
            offsetX: 1,
            offsetY: 2,
            offsetZ: 3,
            rotationX: 10,
            rotationY: 20,
            rotationZ: 30,
            opacity: 0.4,
            wireframe: true,
            doubleSided: true
        }
    };
    let releases = 0;
    let unregisters = 0;
    const modelMaterial = new THREE.MeshStandardMaterial({ color: 0x888888 });
    const model = new THREE.Mesh(
        new THREE.BoxGeometry(2, 1, 1),
        modelMaterial
    );
    const modules = new Map([
        ['core.files', { api: {
            getModelPreviewLimitBytes: () => 1024,
            getAuthoritativeFileSize: async () => asset.size,
            unregisterAssetReference: () => { unregisters++; }
        } }],
        ['core.assets', { api: {
            acquireModelAsset: async () => ({ model, release: () => { releases++; } })
        } }]
    ]);
    const context = {
        object,
        getComponent: () => component,
        setStatus() {},
        resolveAsset: async () => ({ blob: new Blob(['model']), referenceId: 'model-reference' }),
        releaseAsset: () => { unregisters++; },
        grid: { modules: { get: (id) => modules.get(id) || null } }
    };
    const runtime = new ModelComponentRuntime(context);
    await runtime.start();

    assert.ok(Math.abs(runtime.modelGroup.rotation.x + Math.PI / 2) < 1e-9);
    assert.ok(object.rotation.equals(originalRotation), 'source correction never changes object rotation');
    assert.equal(baseMaterial.visible, false);
    assert.equal(object.mesh.children.includes(runtime.root), true);
    assert.deepEqual(runtime.root.position.toArray(), [1, 2, 3]);
    assert.ok(Math.abs(runtime.root.rotation.x - THREE.MathUtils.degToRad(10)) < 1e-9);
    assert.ok(Math.abs(runtime.root.rotation.y - THREE.MathUtils.degToRad(20)) < 1e-9);
    assert.ok(Math.abs(runtime.root.rotation.z - THREE.MathUtils.degToRad(30)) < 1e-9);
    assert.equal(modelMaterial.opacity, 0.4);
    assert.equal(modelMaterial.transparent, true);
    assert.equal(modelMaterial.depthWrite, false);
    assert.equal(modelMaterial.wireframe, true);
    assert.equal(modelMaterial.side, THREE.DoubleSide);

    const presentationSnapshot = JSON.stringify({ properties: { ...component.properties } });
    component.properties.offsetX = -2;
    component.properties.rotationY = -45;
    component.properties.opacity = 1;
    component.properties.wireframe = false;
    component.properties.doubleSided = false;
    await runtime.update(component, presentationSnapshot);
    assert.equal(runtime.root.position.x, -2);
    assert.ok(Math.abs(runtime.root.rotation.y - THREE.MathUtils.degToRad(-45)) < 1e-9);
    assert.equal(modelMaterial.opacity, 1);
    assert.equal(modelMaterial.transparent, false);
    assert.equal(modelMaterial.depthWrite, true);
    assert.equal(modelMaterial.wireframe, false);
    assert.equal(modelMaterial.side, THREE.FrontSide);
    assert.equal(releases, 0, 'presentation changes retain the parsed model lease');

    const visibleSnapshot = JSON.stringify({ properties: { ...component.properties } });
    component.properties.showModel = false;
    await runtime.update(component, visibleSnapshot);
    assert.equal(runtime.root.visible, false);
    assert.equal(baseMaterial.visible, true);
    assert.equal(releases, 0, 'visibility changes retain the parsed model lease');

    const hiddenSnapshot = JSON.stringify({ properties: { ...component.properties } });
    component.properties.showModel = true;
    component.properties.replaceBaseVisual = false;
    await runtime.update(component, hiddenSnapshot);
    assert.equal(runtime.root.visible, true);
    assert.equal(baseMaterial.visible, true);
    assert.equal(releases, 0);

    await runtime.destroy();
    assert.equal(baseMaterial.visible, true);
    assert.equal(releases, 1);
    assert.equal(unregisters, 1);
    assert.equal(runtime.root, null);
    assert.equal(modelMaterial.opacity, 1);
    assert.equal(modelMaterial.transparent, false);
    assert.equal(modelMaterial.depthWrite, true);
    assert.equal(modelMaterial.wireframe, false);
    assert.equal(modelMaterial.side, THREE.FrontSide);
    baseGeometry.dispose();
    baseMaterial.dispose();
    model.geometry.dispose();
    modelMaterial.dispose();
});

test('a failed Model replacement releases both the old and partially acquired leases', async () => {
    const baseGeometry = new THREE.BoxGeometry(1, 1, 1);
    const baseMaterial = new THREE.MeshBasicMaterial();
    const goodModel = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial()
    );
    const oversizedGeometry = new THREE.BufferGeometry();
    const oversizedPosition = new THREE.BufferAttribute(new Float32Array(3), 3);
    oversizedPosition.count = INLINE_MODEL_PREVIEW_MAX_VERTICES + 1;
    oversizedGeometry.setAttribute('position', oversizedPosition);
    const oversizedModel = new THREE.Mesh(oversizedGeometry, new THREE.MeshBasicMaterial());
    const asset = {
        hash: 'd'.repeat(64), name: 'replacement.glb', mimeType: 'model/gltf-binary', size: 128
    };
    const component = { id: 'replacement-model', properties: {
        asset, showModel: true, modelUpAxis: 'auto', fitSize: 1,
        center: true, replaceBaseVisual: true
    } };
    let acquisitions = 0;
    let releases = 0;
    let unregisters = 0;
    let references = 0;
    const modules = new Map([
        ['core.files', { api: {
            getModelPreviewLimitBytes: () => 1024,
            getAuthoritativeFileSize: async () => asset.size,
            unregisterAssetReference: () => { unregisters++; }
        } }],
        ['core.assets', { api: {
            acquireModelAsset: async () => ({
                model: acquisitions++ === 0 ? goodModel : oversizedModel,
                release: () => { releases++; }
            })
        } }]
    ]);
    const runtime = new ModelComponentRuntime({
        object: {
            id: 'replacement-host',
            mesh: new THREE.Mesh(baseGeometry, baseMaterial)
        },
        getComponent: () => component,
        setStatus() {},
        resolveAsset: async () => ({
            blob: new Blob(['model']),
            referenceId: `replacement-reference-${++references}`
        }),
        releaseAsset: () => { unregisters++; },
        grid: { modules: { get: (id) => modules.get(id) || null } }
    });
    await runtime.start();
    const previous = JSON.stringify({ properties: { ...component.properties } });
    component.properties.fitSize = 2;
    await assert.rejects(runtime.update(component, previous), /in-space limit/);
    assert.equal(acquisitions, 2);
    assert.equal(releases, 2);
    assert.equal(unregisters, 2);
    assert.equal(runtime.lease, null);
    assert.equal(runtime.referenceId, null);
    assert.equal(runtime.root, null);
    assert.equal(baseMaterial.visible, true);

    baseGeometry.dispose();
    baseMaterial.dispose();
    goodModel.geometry.dispose();
    goodModel.material.dispose();
    oversizedGeometry.dispose();
    oversizedModel.material.dispose();
});

test('hidden or oversized Model components avoid model parsing work', async () => {
    const asset = {
        hash: 'c'.repeat(64), name: 'large.glb', mimeType: 'model/gltf-binary', size: 2048
    };
    const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial()
    );
    let resolves = 0;
    const component = { id: 'guarded-model', properties: {
        asset, showModel: false, modelUpAxis: 'auto', fitSize: 1,
        center: true, replaceBaseVisual: true
    } };
    const context = {
        object: { id: 'guarded-host', mesh },
        getComponent: () => component,
        setStatus() {},
        resolveAsset: async () => {
            resolves++;
            return { blob: new Blob(['model']), referenceId: 'guarded-reference' };
        },
        grid: { modules: { get(id) {
            if (id === 'core.files') return { api: {
                getModelPreviewLimitBytes: () => 1024,
                getAuthoritativeFileSize: async () => asset.size
            } };
            return null;
        } } }
    };
    const hidden = new ModelComponentRuntime(context);
    await hidden.start();
    assert.equal(resolves, 0);

    component.properties.showModel = true;
    const oversized = new ModelComponentRuntime(context);
    await assert.rejects(oversized.start(), /model preview limit/);
    assert.equal(resolves, 0);
    mesh.geometry.dispose();
    mesh.material.dispose();
});

test('model asset leases isolate materials and retain shared geometry until final release', async () => {
    const manager = new AssetManager({ modules: { get: () => null } });
    const stl = new Blob([
        'solid grid\nfacet normal 0 0 1\nouter loop\n' +
        'vertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\n' +
        'endloop\nendfacet\nendsolid grid\n'
    ], { type: 'model/stl' });
    const first = await manager.acquireModelAsset('shared-model', stl, { name: 'shape.stl' });
    const second = await manager.acquireModelAsset('shared-model', stl, { name: 'shape.stl' });
    const firstMesh = first.model.getObjectByProperty('isMesh', true) || first.model;
    const secondMesh = second.model.getObjectByProperty('isMesh', true) || second.model;
    assert.equal(firstMesh.geometry, secondMesh.geometry);
    assert.notEqual(firstMesh.material, secondMesh.material);

    const entry = manager.modelAssets.get('shared-model');
    let sharedDisposals = 0;
    entry.source.geometry.addEventListener('dispose', () => { sharedDisposals++; });
    manager.destroy();
    assert.equal(sharedDisposals, 0, 'manager teardown retains resources held by leases');
    first.release();
    assert.equal(sharedDisposals, 0);
    second.release();
    assert.equal(sharedDisposals, 1);
});

test('awaited component dispatch waits for all handlers including failure cleanup', async () => {
    const registry = new ComponentRegistry();
    registry.register(createInteractionComponentDefinition());
    const finishes = [];
    registry.register({ type: 'async-interaction-probe', version: 1, displayName: 'Probe', targets: ['object'],
        allowMultiple: true, defaultProperties: {}, propertySchema: {},
        createRuntime() { return { handleEvent() { return new Promise((resolve, reject) => finishes.push({ resolve, reject })); } }; } });
    const h = createRuntimeHarness(registry);
    const object = { id: 'awaited', data: { components: [
        registry.create('interaction', {}, { id: 'interaction', targetKind: 'object' }),
        ...['one', 'two'].map(id => registry.create('async-interaction-probe', {}, { id, targetKind: 'object' }))
    ] } };
    h.entities.set(object.id, object); h.runtime.attachObject(object); await waitForAsyncWork();
    let settled = false;
    const result = Promise.resolve(h.runtime.dispatchObjectEvent(object.id, 'interact', {}, { waitForCompletion: true }));
    const outcome = result.then(() => { settled = true; return 'ok'; }, () => { settled = true; return 'failed'; });
    try {
        await Promise.resolve(); assert.equal(settled, false);
        finishes[0].reject(Error('first failed'));
        await waitForAsyncWork(); assert.equal(settled, false, 'another handler is still completing');
    } finally { finishes.forEach(entry => entry.resolve()); await outcome; h.runtime.destroy(); }
    assert.equal(await outcome, 'failed');
});

test('awaited interaction includes nested trigger messages and refuses unacknowledged scheduled events before mutation', async () => {
    const registry = new ComponentRegistry();
    registry.register(createTriggerComponentDefinition());
    let finish, calls = 0;
    registry.register({ type: 'message-completion-probe', version: 1, displayName: 'Probe', targets: ['object'],
        defaultProperties: {}, propertySchema: {}, createRuntime() { return { handleEvent(name) {
            calls++;
            if (name === 'message') return new Promise(resolve => { finish = resolve; });
        } }; } });
    const h = createRuntimeHarness(registry);
    const object = { id: 'nested-await', data: { components: [
        registry.create('trigger', { event: 'interact', actions: [{ type: 'emit-message',
            target: { kind: 'object', objectId: 'self' }, message: 'nested' }] }, { id: 'trigger', targetKind: 'object' }),
        registry.create('message-completion-probe', {}, { id: 'probe', targetKind: 'object' })
    ] } };
    h.entities.set(object.id, object); h.runtime.attachObject(object); await waitForAsyncWork();
    let settled = false;
    const pending = h.runtime.dispatchObjectEvent(object.id, 'interact', {}, { waitForCompletion: true });
    pending.then(() => { settled = true; });
    await waitForAsyncWork();
    assert.equal(settled, false); assert.equal(typeof finish, 'function');
    finish(); assert.equal(await pending, true);
    assert.equal(h.runtime.activeMessages.size, 0);
    const record = h.runtime.componentIndex.get('probe');
    record.scheduledEvents = true;
    record.scheduleHandle = { queueEvent() { throw Error('must not enqueue'); }, dispose() {} };
    const before = calls;
    assert.throws(() => h.runtime.dispatchObjectEvent(object.id, 'interact', {}, { waitForCompletion: true }), /without completion tracking/);
    assert.equal(calls, before);
    assert.equal(h.runtime.activeMessages.size, 0);
    h.runtime.destroy();
});

for (const currentUserId of ['peer-key', 'owner-key']) {
    test(`awaited interaction preflight respects scheduled trigger audience for ${currentUserId}`, async t => {
        const registry = new ComponentRegistry();
        registry.register(createTriggerComponentDefinition());
        const h = createRuntimeHarness(registry, { currentUserId });
        t.after(() => h.runtime.destroy());
        const object = { id: 'scheduled-audience', data: { owner: 'owner-key', components: [
            registry.create('trigger', { event: 'interact', audience: 'everyone', actions: [] },
                { id: 'public', targetKind: 'object' }),
            registry.create('trigger', { event: 'interact', audience: 'owner', actions: [] },
                { id: 'private', targetKind: 'object' })
        ] } };
        h.entities.set(object.id, object);
        h.runtime.attachObject(object);
        await waitForAsyncWork();
        let publicCalls = 0, queued = 0;
        h.runtime.componentIndex.get('public').runtime.handleEvent = () => { publicCalls++; };
        const privateRecord = h.runtime.componentIndex.get('private');
        privateRecord.scheduledEvents = true;
        privateRecord.scheduleHandle = { queueEvent() { queued++; }, dispose() {} };
        if (currentUserId === 'peer-key') {
            assert.equal(await h.runtime.dispatchObjectEvent(object.id, 'interact', {}, { waitForCompletion: true }), true);
            assert.equal(publicCalls, 1);
        } else {
            assert.throws(() => h.runtime.dispatchObjectEvent(object.id, 'interact', {}, { waitForCompletion: true }), /without completion tracking/);
            assert.equal(publicCalls, 0, 'eligible scheduled handlers must refuse before any mutation');
        }
        assert.equal(queued, 0);
    });
}
