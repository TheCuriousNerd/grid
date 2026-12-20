// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    MaterialSurfaceComponentRuntime,
    createMaterialSurfaceComponentDefinition
} from '../src/modules/core/components/builtins/MaterialSurfaceComponent.js';
import { indexRenderMaterialSlots } from '../src/modules/core/scene/RenderFeatureManager.js';

const definition = createMaterialSurfaceComponentDefinition();
const defaults = definition.defaultProperties;

function makeComponent(properties) {
    return {
        id: 'material-surface-1',
        type: 'material-surface',
        version: definition.version,
        enabled: true,
        properties: { ...defaults, ...properties }
    };
}

function makeContext(component, object) {
    let current = component;
    const context = {
        grid: {
            modules: {
                get: () => null,
                on() {},
                off() {}
            }
        },
        object,
        component: current,
        getComponent: () => current,
        setStatus() {},
        async resolveAsset(asset, property) {
            return { blob: new Blob([property]), referenceId: `ref:${property}` };
        },
        releaseAsset() {}
    };
    return {
        context,
        setComponent(next) {
            current = next;
            context.component = next;
        }
    };
}

/**
 * A host whose mesh holds two separately named child meshes, the shape an
 * unpacked model node or a multi-part primitive produces.
 */
function makeObject() {
    const mesh = new THREE.Group();
    mesh.name = 'Host';

    const seat = new THREE.Mesh(
        new THREE.BoxGeometry(),
        new THREE.MeshStandardMaterial({ name: 'Fabric', color: 0x808080 })
    );
    seat.name = 'Seat';
    mesh.add(seat);

    const legs = new THREE.Mesh(
        new THREE.BoxGeometry(),
        new THREE.MeshStandardMaterial({ name: 'Steel', color: 0x808080 })
    );
    legs.name = 'Legs';
    mesh.add(legs);

    return { id: 'chair', mesh, seat, legs };
}

function slotIds(object) {
    return indexRenderMaterialSlots(object.mesh).map((slot) => slot.id);
}

test('slot ids are relative to the object, not to its place in the scene', () => {
    const object = makeObject();
    const scene = new THREE.Scene();
    const bystander = new THREE.Object3D();
    scene.add(bystander);
    scene.add(object.mesh);

    const before = slotIds(object);
    assert.deepEqual(before, ['Legs[1]#0', 'Seat[0]#0']);

    // Grid's scene is flat, so a path that kept climbing past the object would
    // begin with the object's index among its scene siblings — and a saved
    // selector would break the moment an unrelated object came or went.
    scene.remove(bystander);
    assert.deepEqual(slotIds(object), before, 'removing an unrelated object changes nothing');

    object.mesh.removeFromParent();
    assert.deepEqual(slotIds(object), before, 'and the ids hold outside a scene too');
});

test('with no slots selected every material is affected, as before', async () => {
    const object = makeObject();
    const harness = makeContext(makeComponent({ tint: '#ff0000' }), object);
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();

    assert.notEqual(object.seat.material.name, undefined);
    assert.ok(object.seat.material.color.r > object.seat.material.color.g,
        'the seat is tinted red');
    assert.ok(object.legs.material.color.r > object.legs.material.color.g,
        'so are the legs');

    runtime.destroy();
});

test('selecting one slot leaves the other material untouched', async () => {
    const object = makeObject();
    const seatOriginal = object.seat.material;
    const legsOriginal = object.legs.material;

    const harness = makeContext(
        makeComponent({ tint: '#ff0000', materialSlots: ['Seat[0]#0'] }), object);
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();

    assert.ok(object.seat.material.color.r > object.seat.material.color.g,
        'the selected slot is tinted');
    assert.ok(Math.abs(object.legs.material.color.r - legsOriginal.color.r) < 1e-6
        && Math.abs(object.legs.material.color.g - legsOriginal.color.g) < 1e-6,
        'an unselected slot keeps its authored color exactly');

    runtime.destroy();
    assert.equal(object.seat.material, seatOriginal, 'teardown restores the authored material');
    assert.equal(object.legs.material, legsOriginal);
});

test('a slot that stops being targeted gets its authored material back', async () => {
    const object = makeObject();
    const authored = object.seat.material.color.clone();

    const harness = makeContext(
        makeComponent({ tint: '#ff0000', materialSlots: ['Seat[0]#0'] }), object);
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();
    assert.ok(object.seat.material.color.g < 1e-6, 'the seat starts tinted');

    // Re-target without a forced rebuild. Slot ids embed a mesh's sibling
    // index, so targeting can change when a mesh is added or removed under the
    // object — no property edit, and updateFrame reconciles with force off.
    harness.setComponent(makeComponent({ tint: '#ff0000', materialSlots: ['Legs[1]#0'] }));
    runtime.updateFrame(0);

    assert.ok(Math.abs(object.seat.material.color.g - authored.g) < 1e-6,
        'the seat must not keep a tint it is no longer targeted by');
    assert.ok(Math.abs(object.seat.material.color.r - authored.r) < 1e-6);
    assert.ok(object.legs.material.color.g < 1e-6, 'and the newly targeted slot is tinted');

    runtime.destroy();
});

test('a selector matching nothing affects nothing', async () => {
    const object = makeObject();
    const legsBefore = object.legs.material.color.clone();
    const harness = makeContext(
        makeComponent({ tint: '#ff0000', materialSlots: ['Missing[9]#0'] }), object);
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();

    assert.ok(Math.abs(object.legs.material.color.r - legsBefore.r) < 1e-6);
    assert.ok(Math.abs(object.seat.material.color.r - legsBefore.r) < 1e-6);

    runtime.destroy();
});

test('base color multiplies by default and replaces when asked', async () => {
    const object = makeObject();
    // Authored grey, so a multiply and a replace give visibly different results.
    const authored = object.seat.material.color.clone();

    const multiplied = makeContext(makeComponent({ tint: '#ff0000' }), object);
    const first = new MaterialSurfaceComponentRuntime(multiplied.context);
    await first.start();
    const multiply = object.seat.material.color.clone();
    assert.ok(Math.abs(multiply.r - authored.r) < 1e-6,
        'multiplying by pure red keeps the authored red channel');
    assert.ok(multiply.g < 1e-6, 'and zeroes the others');
    first.destroy();

    const replaced = makeContext(
        makeComponent({ tint: '#ff0000', overrideBaseColor: true }), object);
    const second = new MaterialSurfaceComponentRuntime(replaced.context);
    await second.start();
    // An absolute base colour is what a glTF baseColorFactor needs; a
    // multiplier cannot express one over an arbitrary source.
    assert.ok(Math.abs(object.seat.material.color.r - 1) < 1e-6);
    assert.ok(object.seat.material.color.g < 1e-6);
    second.destroy();
});

test('emissive adds by default and replaces with a separate strength when asked', async () => {
    const object = makeObject();
    object.seat.material.emissive.setRGB(0.25, 0, 0);
    object.seat.material.emissiveIntensity = 2;

    const added = makeContext(
        makeComponent({ emissive: '#00ff00', emissiveIntensity: 1 }), object);
    const first = new MaterialSurfaceComponentRuntime(added.context);
    await first.start();
    // The additive path folds strength into the colour and normalizes
    // intensity, so the authored red survives alongside the added green.
    assert.ok(Math.abs(object.seat.material.emissive.r - 0.5) < 1e-6, 'authored 0.25 x 2');
    assert.ok(Math.abs(object.seat.material.emissive.g - 1) < 1e-6, 'plus the added green');
    assert.equal(object.seat.material.emissiveIntensity, 1);
    first.destroy();

    const replaced = makeContext(
        makeComponent({ emissive: '#00ff00', emissiveIntensity: 5, overrideEmissive: true }),
        object);
    const second = new MaterialSurfaceComponentRuntime(replaced.context);
    await second.start();
    // Colour and strength stay apart, so an authored emissive strength
    // survives a round trip instead of being folded into the colour.
    assert.ok(object.seat.material.emissive.r < 1e-6);
    assert.ok(Math.abs(object.seat.material.emissive.g - 1) < 1e-6);
    assert.equal(object.seat.material.emissiveIntensity, 5);
    second.destroy();

    assert.ok(Math.abs(object.seat.material.emissive.r - 0.25) < 1e-6,
        'teardown restores the authored emissive');
    assert.equal(object.seat.material.emissiveIntensity, 2);
});

test('the runtime publishes the slots its picker offers', async () => {
    const object = makeObject();
    const harness = makeContext(makeComponent({}), object);
    const runtime = new MaterialSurfaceComponentRuntime(harness.context);
    await runtime.start();

    const state = runtime.getEditorState();
    assert.deepEqual(state.slots.map((slot) => slot.id), ['Legs[1]#0', 'Seat[0]#0']);
    assert.deepEqual(state.slots.map((slot) => slot.label), ['Steel', 'Fabric']);

    runtime.destroy();
});

test('the schema exposes the shared slot picker and the two replace switches', () => {
    assert.equal(definition.version, 3);
    assert.deepEqual(defaults.materialSlots, []);
    assert.equal(defaults.overrideBaseColor, false);
    assert.equal(defaults.overrideEmissive, false);

    const slots = definition.propertySchema.materialSlots;
    assert.equal(slots.type, 'list');
    assert.equal(slots.items.editor, 'runtime-enum');
    assert.equal(slots.items.runtimeOptions, 'slots',
        'the picker reads the same runtime key as the rendering family');
    assert.equal(definition.propertySchema.overrideBaseColor.type, 'boolean');
    assert.equal(definition.propertySchema.overrideEmissive.type, 'boolean');
});
