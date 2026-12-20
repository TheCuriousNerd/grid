// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    RenderLightComponentRuntime,
    createRenderLightComponentDefinition
} from '../src/modules/core/components/builtins/RenderLightComponent.js';
import { fieldIsVisible } from '../src/modules/core/ui/ComponentEditor.js';

function createHost(properties = {}, { focused = false } = {}) {
    const definition = createRenderLightComponentDefinition();
    const component = {
        id: 'light-1',
        type: 'render-light',
        properties: { ...definition.defaultProperties, ...properties }
    };
    const object = { id: 'lamp', mesh: new THREE.Object3D() };
    const context = {
        object,
        component,
        getComponent: () => component,
        setStatus() {},
        isEditorFocused: () => focused,
        grid: { modules: { get: () => null } }
    };
    return { definition, component, object, context };
}

function gizmoShapes(runtime) {
    const shapes = [];
    runtime.gizmo?.traverse?.((node) => {
        if (node.geometry) shapes.push(node.geometry.attributes.position?.count || 0);
    });
    return shapes;
}

test('every Render Light property carries an editor label', () => {
    const definition = createRenderLightComponentDefinition();
    const unlabelled = Object.entries(definition.propertySchema)
        .filter(([, schema]) => !schema.label)
        .map(([key]) => key);
    assert.deepEqual(unlabelled, [], 'raw property keys must not reach the inspector');
    for (const key of Object.keys(definition.propertySchema)) {
        assert.ok(
            Object.prototype.hasOwnProperty.call(definition.defaultProperties, key),
            `${key} needs a default so the control starts populated`
        );
    }
});

test('light type controls which properties the inspector offers', () => {
    const { propertySchema } = createRenderLightComponentDefinition();
    const visible = (properties) => Object.entries(propertySchema)
        .filter(([, schema]) => fieldIsVisible(schema, properties))
        .map(([key]) => key);

    const point = visible({ type: 'point', castShadow: false });
    assert.ok(point.includes('range'), 'a point light has a falloff range');
    assert.ok(!point.includes('angle'), 'a point light has no cone');
    assert.ok(!point.includes('groundColor'), 'only hemisphere lights have a ground color');
    assert.ok(!point.includes('width'), 'only area lights have width');

    const hemisphere = visible({ type: 'hemisphere', castShadow: false });
    assert.ok(hemisphere.includes('groundColor'));
    assert.ok(!hemisphere.includes('range'));
    assert.ok(!hemisphere.includes('castShadow'), 'hemisphere lights cannot cast shadows');

    const spot = visible({ type: 'spot', castShadow: false });
    assert.ok(spot.includes('angle') && spot.includes('penumbra') && spot.includes('target'));

    const area = visible({ type: 'rect-area', castShadow: false });
    assert.ok(area.includes('width') && area.includes('height'));
    assert.ok(!area.includes('target'), 'area lights have no aim target');
});

test('shadow settings require both a shadow-capable type and shadows turned on', () => {
    const { propertySchema } = createRenderLightComponentDefinition();
    const shadowBias = propertySchema.shadowBias;
    assert.equal(fieldIsVisible(shadowBias, { type: 'spot', castShadow: true }), true);
    assert.equal(fieldIsVisible(shadowBias, { type: 'spot', castShadow: false }), false);
    // A record that enabled shadows as a spot light and was later switched to a
    // hemisphere light keeps castShadow true, but the settings no longer apply.
    assert.equal(fieldIsVisible(shadowBias, { type: 'hemisphere', castShadow: true }), false);
});

test('an unbounded point light still shows where it emits from', () => {
    const { context, component } = createHost({ type: 'point', range: 0, showGizmo: true });
    const runtime = new RenderLightComponentRuntime(context);
    runtime.start();

    assert.ok(runtime.gizmo, 'a range of 0 must not leave the light invisible in the editor');
    assert.equal(runtime.gizmo.parent, context.object.mesh);
    const vertexCounts = gizmoShapes(runtime);
    assert.equal(vertexCounts.length, 1, 'only the origin marker is drawn without a cutoff');
    assert.equal(vertexCounts[0], 6, 'the marker is a three-axis cross');

    component.properties.range = 8;
    runtime.update();
    assert.equal(gizmoShapes(runtime).length, 2, 'a finite range adds its shell');
    runtime.destroy();
    assert.equal(runtime.gizmo, null);
    assert.equal(context.object.mesh.children.length, 0, 'teardown detaches the helper');
});

test('gizmos are non-pickable and excluded from selection bounds', () => {
    const { context } = createHost({ type: 'point', range: 4, showGizmo: true });
    const runtime = new RenderLightComponentRuntime(context);
    runtime.start();
    runtime.gizmo.traverse((node) => {
        assert.equal(node.userData.componentGizmo, true);
        assert.equal(node.userData.componentId, 'light-1');
        assert.equal(node.raycast(), undefined, 'helpers must never become selection hits');
        if (node.geometry) {
            assert.equal(node.geometry.boundingBox.isEmpty(), true);
        }
    });
    runtime.destroy();
});

test('opening the component card reveals the gizmo without editing the object', () => {
    const { context } = createHost({ type: 'spot', range: 6 }, { focused: false });
    const runtime = new RenderLightComponentRuntime(context);
    runtime.start();
    assert.equal(runtime.gizmo, null, 'an unfocused light with the toggle off stays clean');

    context.isEditorFocused = () => true;
    runtime.setEditorFocused(true);
    assert.ok(runtime.gizmo, 'focusing the card shows the helper');

    context.isEditorFocused = () => false;
    runtime.setEditorFocused(false);
    assert.equal(runtime.gizmo, null, 'and closing it puts the helper away again');
    runtime.destroy();
});

test('every light type emits from exactly its authored offset', () => {
    // Three.js seeds several light types at (0, 1, 0); that default must not
    // survive into a light whose inspector reports a different local offset.
    for (const type of ['point', 'spot', 'directional', 'hemisphere', 'rect-area']) {
        const { context } = createHost({ type, offset: { x: 2, y: -1, z: 0.5 } });
        const runtime = new RenderLightComponentRuntime(context);
        runtime.start();
        context.object.mesh.updateMatrixWorld(true);
        const emitted = runtime.light.getWorldPosition(new THREE.Vector3());
        assert.ok(
            emitted.distanceTo(new THREE.Vector3(2, -1, 0.5)) < 1e-9,
            `${type} light emits from ${emitted.toArray()} instead of its authored offset`
        );
        runtime.destroy();
    }
});

test('an aimed light orients its cone toward the authored target', () => {
    const { context } = createHost({
        type: 'spot',
        range: 5,
        angle: 30,
        target: { x: 0, y: 0, z: -4 },
        showGizmo: true
    });
    const runtime = new RenderLightComponentRuntime(context);
    runtime.start();
    context.object.mesh.updateMatrixWorld(true);
    runtime.updateFrame();

    // The cone is authored along +Y and aimed by the world sync, so its tip
    // must end up pointing at the target rather than straight up.
    const aimed = new THREE.Vector3(0, 1, 0)
        .applyQuaternion(runtime.gizmo.getWorldQuaternion(new THREE.Quaternion()));
    assert.ok(aimed.distanceTo(new THREE.Vector3(0, 0, -1)) < 1e-6, `cone aimed ${aimed.toArray()}`);
    runtime.destroy();
});

test('an area light draws its rectangle and marks the emitting face', () => {
    const { context } = createHost({
        type: 'rect-area', width: 4, height: 2, showGizmo: true
    });
    const runtime = new RenderLightComponentRuntime(context);
    runtime.start();

    const rect = [];
    runtime.gizmo.traverse((node) => {
        if (node.isLineSegments && node.geometry.attributes.position.count === 8) {
            rect.push(node);
        }
    });
    assert.equal(rect.length, 1, 'the authored rectangle is drawn once');
    const corners = rect[0].geometry.attributes.position.array;
    const maxX = Math.max(...[...corners].filter((_, index) => index % 3 === 0).map(Math.abs));
    const maxY = Math.max(...[...corners].filter((_, index) => index % 3 === 1).map(Math.abs));
    assert.ok(Math.abs(maxX - 2) < 1e-6, 'half width matches the authored width');
    assert.ok(Math.abs(maxY - 1) < 1e-6, 'half height matches the authored height');

    const arrow = runtime.gizmo.getObjectByProperty('type', 'ArrowHelper');
    assert.ok(arrow, 'the emitting face is marked');
    const facing = new THREE.Vector3(0, 1, 0).applyQuaternion(arrow.quaternion);
    assert.ok(
        facing.distanceTo(new THREE.Vector3(0, 0, -1)) < 1e-6,
        'Three.js area lights emit along their local -Z'
    );
    runtime.destroy();
});

test('the helper tracks a moving, rescaled host without inheriting its scale', () => {
    const { context } = createHost({
        type: 'point', range: 3, offset: { x: 1, y: 0, z: 0 }, showGizmo: true
    });
    const runtime = new RenderLightComponentRuntime(context);
    assert.equal(runtime.needsUpdate, true, 'the helper must be re-synced as the host moves');
    runtime.start();

    context.object.mesh.position.set(10, 5, -2);
    context.object.mesh.scale.set(4, 1, 7);
    context.object.mesh.updateMatrixWorld(true);
    runtime.updateFrame();

    const worldScale = runtime.gizmo.getWorldScale(new THREE.Vector3());
    assert.ok(
        worldScale.distanceTo(new THREE.Vector3(1, 1, 1)) < 1e-6,
        `range shell stays in world units, got ${worldScale.toArray()}`
    );
    const worldPosition = runtime.gizmo.getWorldPosition(new THREE.Vector3());
    assert.ok(
        worldPosition.distanceTo(new THREE.Vector3(14, 5, -2)) < 1e-6,
        `helper follows the scaled offset, got ${worldPosition.toArray()}`
    );
    runtime.destroy();
});
