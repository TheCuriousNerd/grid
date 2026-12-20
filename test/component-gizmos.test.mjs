// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    createComponentGizmoController,
    createFrustumGizmo,
    createPathGizmo,
    createPoseMarkerGizmo,
    createWireRectGizmo,
    disposeComponentGizmo,
    forwardFromYawDegrees
} from '../src/modules/core/components/ComponentGizmos.js';
import {
    createSpaceSpawnPointComponentDefinition,
    SpaceSpawnPointComponentRuntime
} from '../src/modules/core/components/builtins/SpaceSpawnPointComponent.js';
import {
    createTransformAnimatorComponentDefinition,
    TransformAnimatorComponentRuntime
} from '../src/modules/core/components/builtins/TransformAnimatorComponent.js';
import {
    createDecalComponentDefinition,
    createLODGroupComponentDefinition,
    createMeshRendererComponentDefinition,
    createPostProcessStackComponentDefinition,
    createReflectionProbeComponentDefinition,
    createRenderVisibilityComponentDefinition
} from '../src/modules/core/components/builtins/RenderingFamilyComponents.js';
import { createParentAttachmentComponentDefinition }
    from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import { createPortalSpawnComponentDefinition }
    from '../src/modules/core/components/builtins/PortalSpawnComponent.js';
import { createRenderLightComponentDefinition }
    from '../src/modules/core/components/builtins/RenderLightComponent.js';
import { createCameraComponentDefinition }
    from '../src/modules/core/components/builtins/CameraComponent.js';

function countVertices(root) {
    let total = 0;
    root.traverse((node) => {
        total += node.geometry?.attributes?.position?.count || 0;
    });
    return total;
}

test('gizmo primitives stay non-pickable, unbounded, and disposable', () => {
    const built = [
        createWireRectGizmo({ width: 3, height: 2, normalLength: 1, componentId: 'a' }),
        createPathGizmo({
            points: [new THREE.Vector3(), new THREE.Vector3(1, 1, 1)],
            componentId: 'b'
        }),
        createPoseMarkerGizmo({ forward: new THREE.Vector3(1, 0, 0), componentId: 'c' }),
        createFrustumGizmo({ fieldOfView: 70, near: 0.5, far: 30, componentId: 'd' })
    ];
    for (const gizmo of built) {
        gizmo.traverse((node) => {
            assert.equal(node.userData.componentGizmo, true);
            assert.equal(node.userData.materialSurfaceIgnore, true);
            assert.equal(node.raycast(), undefined);
            if (node.geometry) assert.equal(node.geometry.boundingBox.isEmpty(), true);
        });
        disposeComponentGizmo(gizmo);
        assert.equal(gizmo.parent, null);
    }
});

test('a path gizmo tolerates degenerate input instead of throwing', () => {
    assert.equal(countVertices(createPathGizmo({ points: [] })), 0);
    assert.equal(countVertices(createPathGizmo({ points: [new THREE.Vector3()], markerSize: 0 })), 0);
    // One point plus markers is the "locate this thing" case: no line, just a cross.
    assert.equal(countVertices(createPathGizmo({
        points: [new THREE.Vector3()], markerSize: 0.1
    })), 6);
});

test('a frustum clamps a far plane that would swamp the scene', () => {
    const near = createFrustumGizmo({ near: 0.1, far: 20, maxDistance: 25 });
    assert.equal(near.userData.componentGizmoClamped, false);
    const far = createFrustumGizmo({ near: 0.1, far: 1000000, maxDistance: 25 });
    assert.equal(far.userData.componentGizmoClamped, true);
    const box = new THREE.Box3().setFromBufferAttribute(far.geometry.attributes.position);
    assert.ok(Math.abs(box.min.z) <= 25.001, `drawn depth ${box.min.z} stays bounded`);
});

test('yaw converts to the same forward direction the camera uses', () => {
    assert.ok(forwardFromYawDegrees(0).distanceTo(new THREE.Vector3(0, 0, -1)) < 1e-9);
    assert.ok(forwardFromYawDegrees(90).distanceTo(new THREE.Vector3(-1, 0, 0)) < 1e-9);
    assert.ok(forwardFromYawDegrees(180).distanceTo(new THREE.Vector3(0, 0, 1)) < 1e-9);
});

test('the gizmo controller honours both the property and editor focus', () => {
    const host = new THREE.Object3D();
    const properties = { showGizmo: false };
    let focused = false;
    const context = {
        object: { id: 'o', mesh: host },
        getComponent: () => ({ id: 'c1', properties }),
        isEditorFocused: () => focused
    };
    const controller = createComponentGizmoController(context, {
        build: ({ componentId }) => createPathGizmo({
            points: [new THREE.Vector3()], markerSize: 0.1, componentId
        })
    });

    assert.equal(controller.refresh(), null);
    assert.equal(host.children.length, 0);

    properties.showGizmo = true;
    assert.ok(controller.refresh());
    assert.equal(host.children.length, 1);

    properties.showGizmo = false;
    controller.refresh();
    assert.equal(host.children.length, 0, 'turning the property off removes the helper');

    focused = true;
    assert.ok(controller.refresh(), 'focus alone is enough to show it');
    controller.destroy();
    assert.equal(host.children.length, 0);
    assert.equal(controller.current, null);
});

test('a throwing gizmo builder never breaks its component runtime', () => {
    const host = new THREE.Object3D();
    const controller = createComponentGizmoController({
        object: { id: 'o', mesh: host },
        getComponent: () => ({ id: 'c1', properties: { showGizmo: true } }),
        isEditorFocused: () => false
    }, {
        build: () => { throw new Error('bad helper'); }
    });
    assert.equal(controller.refresh(), null);
    assert.equal(host.children.length, 0);
});

test('the spawn point marks its landing spot in space coordinates', () => {
    const scene = new THREE.Object3D();
    const properties = { x: 4, y: 2, z: -6, yaw: 90, showGizmo: true };
    const context = {
        target: { kind: 'space', id: '1' },
        getComponent: () => ({ id: 'spawn-1', properties }),
        isEditorFocused: () => false,
        grid: { modules: { get: (id) => id === 'core.scene' ? { scene } : null } }
    };
    const runtime = new SpaceSpawnPointComponentRuntime(context);
    runtime.start();

    const marker = runtime.gizmos.current;
    assert.ok(marker, 'a space component still gets a helper without an object mesh');
    assert.equal(marker.parent, scene);
    assert.ok(marker.position.distanceTo(new THREE.Vector3(4, 2, -6)) < 1e-9);
    const arrow = marker.getObjectByProperty('type', 'ArrowHelper');
    const facing = new THREE.Vector3(0, 1, 0).applyQuaternion(arrow.quaternion);
    assert.ok(facing.distanceTo(new THREE.Vector3(-1, 0, 0)) < 1e-6, 'yaw 90 faces -X');

    runtime.destroy();
    assert.equal(scene.children.length, 0);
});

test('the transform animator draws the route it will actually take', () => {
    const parent = new THREE.Object3D();
    const mesh = new THREE.Object3D();
    parent.add(mesh);
    const object = {
        id: 'mover',
        position: new THREE.Vector3(1, 0, 0),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh
    };
    const properties = {
        ...createTransformAnimatorComponentDefinition().defaultProperties,
        showGizmo: true,
        transformMode: 'relative',
        waypoints: [
            { position: { x: 0, y: 3, z: 0 }, duration: 1 },
            { position: { x: 5, y: 3, z: 0 }, duration: 1 }
        ]
    };
    const context = {
        object,
        component: { id: 'anim-1', properties },
        getComponent: () => ({ id: 'anim-1', properties }),
        setStatus() {},
        isEditorFocused: () => false,
        grid: { modules: { get: () => null } }
    };
    const runtime = new TransformAnimatorComponentRuntime(context);
    runtime.start();

    const path = runtime.gizmos.current;
    assert.ok(path, 'the authored path is drawn');
    assert.equal(path.parent, parent, 'the path lives in the frame its waypoints resolve in');
    const positions = path.geometry.attributes.position;
    // Base (1,0,0) -> base+wp1 (1,3,0) -> base+wp2 (6,3,0), relative mode.
    assert.deepEqual(
        [positions.getX(0), positions.getY(0), positions.getZ(0)], [1, 0, 0]);
    assert.deepEqual(
        [positions.getX(1), positions.getY(1), positions.getZ(1)], [1, 3, 0]);
    assert.deepEqual(
        [positions.getX(3), positions.getY(3), positions.getZ(3)], [6, 3, 0]);
    runtime.destroy();
});

test('rendering-family components no longer ask authors to write JSON', () => {
    const definitions = [
        createMeshRendererComponentDefinition(),
        createLODGroupComponentDefinition(),
        createDecalComponentDefinition(),
        createReflectionProbeComponentDefinition(),
        createPostProcessStackComponentDefinition()
    ];
    for (const definition of definitions) {
        for (const [key, schema] of Object.entries(definition.propertySchema)) {
            assert.notEqual(schema.type, 'any',
                `${definition.type}.${key} still falls back to a raw JSON textarea`);
            assert.ok(schema.label, `${definition.type}.${key} has no label`);
        }
    }
});

test('LOD levels and material slots are structured, not free text', () => {
    const lod = createLODGroupComponentDefinition().propertySchema.levels;
    assert.equal(lod.type, 'list');
    assert.equal(lod.items.type, 'struct');
    // selectLODLevel reads exactly these keys, so the form must offer them.
    for (const field of ['distance', 'screenFraction', 'children']) {
        assert.ok(lod.items.fields[field], `LOD levels must expose ${field}`);
    }

    for (const definition of [
        createMeshRendererComponentDefinition(),
        createReflectionProbeComponentDefinition()
    ]) {
        const slots = definition.propertySchema.materialSlots;
        assert.equal(slots.type, 'list');
        assert.equal(slots.items.editor, 'runtime-enum');
        assert.equal(slots.items.runtimeOptions, 'slots',
            'the picker reads the slot list the runtime publishes');
    }
});

test('object references are pickers, and layer masks are bit checkboxes', () => {
    const parent = createParentAttachmentComponentDefinition().propertySchema.parentObjectId;
    assert.equal(parent.editor, 'objectRef');
    assert.equal(parent.type, 'string',
        'the stored shape stays a string so no component version bump is needed');

    const portal = createPortalSpawnComponentDefinition().propertySchema.targetObjectId;
    assert.equal(portal.editor, 'objectRef');
    assert.equal(portal.type, 'string');
    assert.equal(portal.selfValue, 'self', 'the legacy self sentinel stays selectable');

    for (const [definition, key] of [
        [createRenderLightComponentDefinition(), 'layerMask'],
        [createMeshRendererComponentDefinition(), 'layerMask'],
        [createRenderVisibilityComponentDefinition(), 'layerMask'],
        [createCameraComponentDefinition(), 'cullingMask']
    ]) {
        const schema = definition.propertySchema[key];
        assert.equal(schema.editor, 'bitmask', `${definition.type}.${key} is still a raw integer`);
        assert.equal(schema.type, 'integer', 'the mask stays an integer on disk');
        assert.ok(schema.description, `${definition.type}.${key} needs to explain layer 0`);
    }
});

test('no built-in property reaches the inspector as a raw key or a bare enum value', () => {
    const definitions = [
        createParentAttachmentComponentDefinition(),
        createPortalSpawnComponentDefinition(),
        createCameraComponentDefinition(),
        createRenderLightComponentDefinition(),
        createMeshRendererComponentDefinition(),
        createRenderVisibilityComponentDefinition(),
        createLODGroupComponentDefinition(),
        createDecalComponentDefinition(),
        createReflectionProbeComponentDefinition(),
        createPostProcessStackComponentDefinition()
    ];
    for (const definition of definitions) {
        for (const [key, schema] of Object.entries(definition.propertySchema)) {
            if (schema.editor === 'hidden') continue;
            assert.ok(schema.label, `${definition.type}.${key} falls back to a humanized key`);
            if (schema.type === 'enum') {
                assert.ok(
                    (schema.options || []).every((option) => option && typeof option === 'object'),
                    `${definition.type}.${key} shows raw option values`
                );
            }
            if (schema.type === 'number' && schema.max !== undefined) {
                assert.ok(schema.step !== undefined,
                    `${definition.type}.${key} has no step, so its spinner guesses`);
            }
        }
    }
});

test('post-process passes expose the effects the renderer actually supports', () => {
    const passes = createPostProcessStackComponentDefinition().propertySchema.passes;
    assert.equal(passes.type, 'list');
    const effect = passes.items.fields.effect;
    assert.equal(effect.type, 'enum');
    const values = effect.options.map((option) => option.value);
    assert.ok(values.includes('none') && values.includes('bloom') && values.includes('custom'));
    // Custom GLSL is the only case that needs a source box.
    assert.deepEqual(
        passes.items.fields.fragmentBody.visibleWhen,
        { property: 'effect', equals: 'custom' }
    );
});
