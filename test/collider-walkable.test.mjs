// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { SpatialQueryService } from '../src/modules/core/physics/SpatialQueryService.js';

import sceneModule, {
    DEFAULT_WALK_EYE_HEIGHT,
    computeWalkCeilingY,
    computeWalkGroundY,
    getFirstPersonCameraHeight,
    normalizeWalkCollider,
    resolveWalkHorizontalMovement,
    walkColliderPhysicsDescriptor
} from '../src/modules/core/scene/index.js';

const WALK_CAMERA_HEIGHT = getFirstPersonCameraHeight(true);
import {
    ColliderWalkableComponentRuntime,
    computeObjectWalkCollider,
    createColliderWalkableComponentDefinition
} from '../src/modules/core/components/builtins/ColliderWalkableComponent.js';

test('walk collider normalization and ground queries preserve the y=0 fallback', () => {
    const box = normalizeWalkCollider({
        shape: 'box',
        center: { x: 2, y: 1, z: 3 },
        halfSize: { x: 2, y: 1, z: 2 },
        walkable: true
    });
    const sphere = normalizeWalkCollider({
        shape: 'sphere',
        center: { x: -3, y: 1, z: 0 },
        radius: 2,
        walkable: true
    });

    assert.equal(computeWalkGroundY([], 10, 10), 0);
    assert.equal(computeWalkGroundY([box], 2, 3), 2);
    assert.equal(computeWalkGroundY([box], 20, 20), 0);
    assert.equal(computeWalkGroundY([sphere], -3, 0), 3);
    assert.equal(computeWalkGroundY([sphere], -1, 0), 1);
    assert.equal(computeWalkGroundY([box], 2, 3, 1.9), 0,
        'a surface above the falling player is not treated as ground');
});

test('ground queries respect the grid footprint and allow supporting surfaces below zero', () => {
    assert.equal(computeWalkGroundY([], 51, 0), -Infinity);
    assert.equal(computeWalkGroundY([], 0, 0, -1), -Infinity);
    const floor = { size: 10, circular: true, tileCount: 24 };
    assert.equal(computeWalkGroundY([], 4, 4, Infinity, floor), -Infinity);
    assert.equal(computeWalkGroundY([], 4, 0, Infinity, floor), 0);
    const betweenVertices = Math.PI / 48;
    assert.equal(computeWalkGroundY([], 4.999 * Math.cos(betweenVertices),
        -4.999 * Math.sin(betweenVertices), Infinity, floor), -Infinity,
    'support stops at the rendered polygon edge rather than the ideal arc');
    assert.equal(computeWalkGroundY([{
        shape: 'box', center: { x: 4, y: -3.5, z: 4 },
        halfSize: { x: 1, y: 0.5, z: 1 }
    }], 4, 4, 0, floor), -3);
});

test('legacy walk colliders adapt to bounded shared-query descriptors', () => {
    const solid = walkColliderPhysicsDescriptor({
        shape: 'box',
        center: { x: 1, y: 2, z: 3 },
        halfSize: { x: 4, y: 5, z: 6 },
        solid: true,
        walkable: false,
        objectId: 'wall'
    }, 'legacy:wall');
    assert.deepEqual(solid, {
        id: 'legacy:wall',
        shape: { type: 'box', halfExtents: { x: 4, y: 5, z: 6 } },
        position: { x: 1, y: 2, z: 3 },
        enabled: true,
        trigger: false,
        layers: 1,
        mask: 0xffff,
        configurationManaged: true,
        metadata: {
            objectId: 'wall',
            spatialKind: 'legacy-walk-collider',
            solid: true,
            walkable: false,
            oneWayWalkable: false
        }
    });
    assert.equal(walkColliderPhysicsDescriptor({ solid: false, walkable: false }, 'ignored'), null);
    assert.equal(walkColliderPhysicsDescriptor({ solid: false, walkable: true }, 'platform')
        .metadata.oneWayWalkable, true);
});

test('walk physics bridge rolls back a partial mirror before falling back', () => {
    const registered = new Set();
    let registrationCount = 0;
    const api = {
        getRegistryToken: () => 'physics-generation',
        registerProxy(_owner, descriptor) {
            registrationCount++;
            if (registrationCount === 2) throw new Error('proxy budget exhausted');
            registered.add(descriptor.id);
            return descriptor.id;
        },
        updateProxy: () => false,
        unregisterProxy(_owner, id) { return registered.delete(id); },
        createController() {}
    };
    const scene = {
        grid: { modules: { get: (id) => id === 'core.physics' ? { api } : null } },
        walkColliders: new Map([
            ['one', normalizeWalkCollider({ solid: true })],
            ['two', normalizeWalkCollider({ solid: true })]
        ]),
        _walkPhysicsOwnerToken: Symbol('walk-proxies'),
        _walkPhysicsColliderIds: new Map(),
        _walkPhysicsRegisteredProxyIds: new Set(),
        _walkPhysicsColliderSequence: 0,
        _walkPhysicsApi: null,
        _walkPhysicsRegistryToken: null,
        _getWalkPhysicsApi: sceneModule._getWalkPhysicsApi,
        _walkPhysicsProxyId: sceneModule._walkPhysicsProxyId,
        _writeWalkPhysicsCollider: sceneModule._writeWalkPhysicsCollider,
        _rebindWalkPhysicsBridge: sceneModule._rebindWalkPhysicsBridge
    };

    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
        assert.equal(sceneModule._ensureWalkPhysicsBridge.call(scene), null);
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
    assert.equal(registered.size, 0, 'the first proxy is removed when a later registration fails');
    assert.equal(scene._walkPhysicsApi, null);
    assert.equal(scene._walkPhysicsRegistryToken, null);
});

test('walk horizontal resolution blocks walls, slides on the free axis, and steps onto low tops', () => {
    const wall = normalizeWalkCollider({
        shape: 'box',
        center: { x: 1, y: 1, z: 0 },
        halfSize: { x: 0.2, y: 1, z: 4 },
        solid: true,
        walkable: true
    });
    const blocked = resolveWalkHorizontalMovement({
        previous: { x: 0, z: 0 },
        desired: { x: 1, z: 1 },
        feetY: 0
    }, [wall]);
    assert.equal(blocked.blockedX, true);
    assert.equal(blocked.blockedZ, false);
    assert.ok(blocked.x >= 0 && blocked.x < 0.5, 'the player stops before the expanded wall face');
    assert.equal(blocked.z, 1, 'the free axis continues for wall sliding');

    const step = normalizeWalkCollider({
        shape: 'box',
        center: { x: 1, y: 0.2, z: 0 },
        halfSize: { x: 0.5, y: 0.2, z: 0.5 },
        solid: true,
        walkable: true
    });
    const stepped = resolveWalkHorizontalMovement({
        previous: { x: 0, z: 0 },
        desired: { x: 1, z: 0 },
        feetY: 0
    }, [step]);
    assert.deepEqual(stepped, { x: 1, z: 0, blockedX: false, blockedZ: false });
});

test('walk horizontal resolution lets an overlapped player move outward but not deeper', () => {
    const enclosingWall = normalizeWalkCollider({
        shape: 'box',
        center: { x: 0, y: 1, z: 0 },
        halfSize: { x: 1, y: 1, z: 1 },
        solid: true,
        walkable: false
    });
    const escaped = resolveWalkHorizontalMovement({
        previous: { x: 0, z: 0 },
        desired: { x: 2, z: 0 },
        feetY: 0
    }, [enclosingWall]);
    assert.deepEqual(escaped, { x: 2, z: 0, blockedX: false, blockedZ: false });

    const pushedDeeper = resolveWalkHorizontalMovement({
        previous: { x: 0.8, z: 0 },
        desired: { x: 0, z: 0 },
        feetY: 0
    }, [enclosingWall]);
    assert.equal(pushedDeeper.blockedX, true);
    assert.equal(pushedDeeper.x, 0.8,
        'movement toward the collider center remains blocked while overlapped');
});

test('walk vertical integration lands on authored platforms and steps down to the flat floor', () => {
    const platform = normalizeWalkCollider({
        shape: 'box',
        center: { x: 0, y: 1, z: 0 },
        halfSize: { x: 2, y: 1, z: 2 }
    });
    const scene = {
        walkMode: true,
        walkGrounded: false,
        walkVerticalVelocity: -5,
        camera: { position: new THREE.Vector3(0, 2.3 + WALK_CAMERA_HEIGHT, 0) },
        walkColliders: new Map([['platform', platform]]),
        _getWalkGroundY: sceneModule._getWalkGroundY
    };
    sceneModule._updateWalkVertical.call(scene, 0.1);
    assert.equal(scene.walkGrounded, true);
    assert.equal(scene.walkVerticalVelocity, 0);
    assert.equal(scene.camera.position.y, 2 + WALK_CAMERA_HEIGHT);

    scene.camera.position.set(3, 2 + WALK_CAMERA_HEIGHT, 0);
    scene.walkGrounded = true;
    sceneModule._updateWalkVertical.call(scene, 0.1);
    assert.equal(scene.walkGrounded, false, 'a drop larger than the step height starts a fall');
});

test('solid ceilings stop jumps while non-solid walkable surfaces remain one-way', () => {
    const solidSlab = normalizeWalkCollider({
        shape: 'box',
        center: { x: 0, y: 2.05, z: 0 },
        halfSize: { x: 2, y: 0.05, z: 2 },
        solid: true,
        walkable: true
    });
    const oneWaySlab = normalizeWalkCollider({
        ...solidSlab,
        solid: false
    });
    assert.ok(Math.abs(computeWalkCeilingY(
        [solidSlab], 0, 0, DEFAULT_WALK_EYE_HEIGHT, 2.1
    ) - 2) < 1e-9);
    assert.equal(computeWalkCeilingY(
        [oneWaySlab], 0, 0, DEFAULT_WALK_EYE_HEIGHT, 2.1
    ), null);

    const makeScene = (collider) => ({
        walkMode: true,
        walkGrounded: false,
        walkVerticalVelocity: 5.5,
        camera: { position: new THREE.Vector3(0, WALK_CAMERA_HEIGHT, 0) },
        walkColliders: new Map([['slab', collider]])
    });
    const blocked = makeScene(solidSlab);
    sceneModule._updateWalkVertical.call(blocked, 0.1);
    const cameraAtCeiling = 2 - DEFAULT_WALK_EYE_HEIGHT + WALK_CAMERA_HEIGHT;
    assert.ok(Math.abs(blocked.camera.position.y - cameraAtCeiling) < 1e-9,
        'the player head stops at the solid underside');
    assert.equal(blocked.walkVerticalVelocity, 0);
    assert.equal(blocked.walkGrounded, false);

    const passedThrough = makeScene(oneWaySlab);
    sceneModule._updateWalkVertical.call(passedThrough, 0.1);
    assert.ok(passedThrough.camera.position.y > cameraAtCeiling,
        'a walkable-only surface does not become an unintended ceiling');
    assert.ok(passedThrough.walkVerticalVelocity > 0);
});

test('scene walk collider registry is owner-token scoped and exposes only an opaque generation', () => {
    const scene = { walkColliders: new Map(), _walkColliderRegistryToken: {} };
    const api = {
        register: sceneModule.api.registerWalkCollider.bind(scene),
        update: sceneModule.api.updateWalkCollider.bind(scene),
        unregister: sceneModule.api.unregisterWalkCollider.bind(scene),
        generation: sceneModule.api.getWalkColliderRegistryToken.bind(scene)
    };
    const owner = Symbol('owner');
    const stale = Symbol('stale');
    assert.equal(api.register(owner, {
        shape: 'box', center: { x: 0, y: 1, z: 0 }, halfSize: { x: 1, y: 1, z: 1 }
    }), true);
    assert.equal(scene.walkColliders.size, 1);
    assert.equal(api.unregister(stale), false);
    assert.equal(scene.walkColliders.size, 1, 'a stale owner cannot remove the active collider');
    assert.equal(api.update(owner, {
        shape: 'sphere', center: { x: 2, y: 3, z: 4 }, radius: 5
    }), true);
    assert.equal(scene.walkColliders.get(owner).shape, 'sphere');
    assert.equal(api.generation(), scene._walkColliderRegistryToken);
    assert.notEqual(api.generation(), scene.walkColliders, 'the mutable registry remains private');
    assert.equal(api.unregister(owner), true);
    assert.equal(scene.walkColliders.size, 0);
});

test('collider runtime follows transforms and keeps optional visualization non-pickable', () => {
    const object = {
        id: 'platform',
        position: new THREE.Vector3(4, 2, -1),
        rotation: new THREE.Euler(0, Math.PI / 2, 0),
        scale: new THREE.Vector3(2, 1, 3),
        mesh: new THREE.Object3D()
    };
    object.mesh.position.copy(object.position);
    object.mesh.rotation.copy(object.rotation);
    object.mesh.scale.copy(object.scale);
    object.mesh.updateMatrixWorld(true);
    const component = {
        id: 'collider-1',
        properties: {
            shape: 'box', sizeX: 2, sizeY: 1, sizeZ: 4,
            offsetX: 0, offsetY: 0.5, offsetZ: 0,
            solid: true, walkable: true
        }
    };
    const computed = computeObjectWalkCollider(object, component);
    assert.equal(computed.objectId, 'platform');
    assert.ok(Math.abs(computed.center.y - 2.5) < 1e-9);
    assert.ok(Math.abs(computed.halfSize.x - 2) < 1e-9);
    assert.ok(Math.abs(computed.halfSize.z - 6) < 1e-9);

    assert.ok(new THREE.Quaternion().copy(computed.rotation).angleTo(object.mesh.quaternion) < 1e-7);

    const colliders = new Map();
    const sceneApi = {
        token: {},
        getWalkColliderRegistryToken() { return this.token; },
        updateWalkCollider(token, value) { colliders.set(token, value); return true; },
        unregisterWalkCollider(token) { return colliders.delete(token); }
    };
    const context = {
        object,
        component,
        getComponent: () => component,
        setStatus() {},
        grid: { modules: { get: (id) => id === 'core.scene' ? { api: sceneApi } : null } }
    };
    const runtime = new ColliderWalkableComponentRuntime(context);
    runtime.start();
    assert.equal(colliders.size, 1);
    assert.equal(object.mesh.children.length, 0, 'colliders do not create raycastable helper meshes');

    const definition = createColliderWalkableComponentDefinition();
    assert.deepEqual(definition.targets, ['object']);
    assert.equal(definition.allowMultiple, true);
    assert.equal(definition.defaultProperties.showGizmo, false);
    assert.equal(definition.propertySchema.showGizmo.type, 'boolean');

    component.properties.showGizmo = true;
    runtime.update();
    const gizmo = runtime.colliderGizmo;
    assert.equal(gizmo.parent, object.mesh);
    assert.equal(gizmo.userData.componentGizmo, true);
    assert.equal(gizmo.userData.walkColliderShape, 'box');
    assert.ok(gizmo.getWorldPosition(new THREE.Vector3()).distanceTo(
        new THREE.Vector3(computed.center.x, computed.center.y, computed.center.z)
    ) < 1e-9, 'the helper follows the actual world-space collider');
    assert.ok(gizmo.getWorldScale(new THREE.Vector3()).distanceTo(
        new THREE.Vector3(1, 1, 1)
    ) < 1e-9, 'the helper dimensions stay in world units under host scaling');
    assert.deepEqual(
        gizmo.children.map((child) => child.userData.walkColliderGizmoRole),
        ['solid-bounds', 'walkable-surface']
    );
    assert.ok(gizmo.getWorldQuaternion(new THREE.Quaternion()).angleTo(
        new THREE.Quaternion().copy(computed.rotation)
    ) < 1e-7, 'the helper retains collider rotation under host scaling');
    const solidPositions = gizmo.children[0].geometry.attributes.position.array;
    const maxSolidX = Math.max(...solidPositions.map((value, index) =>
        index % 3 === 0 ? Math.abs(value) : 0));
    assert.ok(Math.abs(maxSolidX - computed.halfSize.x) < 1e-6,
        'the solid helper shows the bounds used by Walk Mode');
    const gizmoHits = [];
    gizmo.traverse((node) => node.raycast?.({}, gizmoHits));
    assert.deepEqual(gizmoHits, [], 'the visualization never becomes a selection hit');

    const solidGeometry = gizmo.children[0].geometry;
    let geometryDisposals = 0;
    solidGeometry.addEventListener('dispose', () => geometryDisposals++);
    component.properties.shape = 'sphere';
    runtime.update();
    const sphereGizmo = runtime.colliderGizmo;
    assert.notEqual(sphereGizmo, gizmo);
    assert.equal(gizmo.parent, null);
    assert.equal(geometryDisposals, 1, 'shape edits dispose the previous helper');
    assert.equal(sphereGizmo.userData.walkColliderShape, 'sphere');
    assert.deepEqual(
        sphereGizmo.children.map((child) => child.userData.walkColliderGizmoRole),
        ['solid-bounds', 'walkable-surface']
    );
    const walkablePositions = sphereGizmo.children[1].geometry.attributes.position.array;
    const walkableY = [];
    for (let index = 1; index < walkablePositions.length; index += 3) {
        walkableY.push(walkablePositions[index]);
    }
    assert.ok(Math.min(...walkableY) >= -1e-6,
        'sphere visualization highlights only the curved upper walkable surface');

    const sphereGeometry = sphereGizmo.children[0].geometry;
    let sphereGeometryDisposals = 0;
    sphereGeometry.addEventListener('dispose', () => sphereGeometryDisposals++);
    component.properties.showGizmo = false;
    runtime.update();
    assert.equal(runtime.colliderGizmo, null);
    assert.equal(sphereGizmo.parent, null);
    assert.equal(sphereGeometryDisposals, 1);
    runtime.destroy();
    assert.equal(colliders.size, 0);
});


test('rotated slabs use sloped surfaces and reject the empty corners of their enclosing bounds', () => {
    const mesh = new THREE.Object3D();
    mesh.position.y = 3;
    mesh.rotation.z = Math.PI / 6;
    const collider = computeObjectWalkCollider({ id: 'ramp', mesh }, {
        properties: { sizeX: 6, sizeY: 0.2, sizeZ: 2 }
    });
    const slope = Math.tan(Math.PI / 6);
    const thickness = 0.1 / Math.cos(Math.PI / 6);
    for (const x of [-1, 0, 1]) {
        assert.ok(Math.abs(computeWalkGroundY([collider], x, 0)
            - (3 + x * slope + thickness)) < 1e-9);
        assert.ok(Math.abs(computeWalkCeilingY([collider], x, 0, 0, 6, 0.01)
            - (3 + x * slope - thickness - 0.01 * slope)) < 1e-9);
    }
    assert.equal(computeWalkGroundY([collider], 3, 0), 0,
        'there is no floating support beyond the tilted slab');
    const belowHighEnd = resolveWalkHorizontalMovement({
        previous: { x: 1.5, z: -2 }, desired: { x: 1.5, z: 2 }, feetY: 0
    }, [collider]);
    assert.equal(belowHighEnd.blockedZ, false, 'the empty space below a ramp stays traversable');

    const service = new SpatialQueryService();
    service.registerProxy('test', walkColliderPhysicsDescriptor(collider, 'ramp'));
    const [hit] = service.raycast({ origin: { x: 1, y: 6, z: 0 }, direction: { x: 0, y: -1, z: 0 } });
    assert.ok(Math.abs(hit.point.y - computeWalkGroundY([collider], 1, 0)) < 1e-9,
        'shared physics and fallback walking agree on the rotated surface');
    assert.ok(Math.abs(hit.normal.x + 0.5) < 1e-9);
    assert.equal(service.overlapSphere({ center: { x: -2, y: 4, z: 0 }, radius: 0.1 }).length, 0);
});

test('yaw rotation preserves thin walls without blocking their enclosing empty corners', () => {
    const mesh = new THREE.Object3D();
    mesh.position.y = 1;
    mesh.rotation.y = Math.PI / 4;
    const collider = computeObjectWalkCollider({ mesh }, {
        properties: { sizeX: 0.2, sizeY: 2, sizeZ: 8, walkable: false }
    });
    assert.equal(resolveWalkHorizontalMovement({
        previous: { x: -2, z: 0 }, desired: { x: 2, z: 0 }, feetY: 0
    }, [collider]).blockedX, true);
    const around = resolveWalkHorizontalMovement({
        previous: { x: 2, z: -3 }, desired: { x: 2, z: -1 }, feetY: 0
    }, [collider]);
    assert.equal(around.blockedZ, false);
    assert.equal(around.z, -1);
});

test('colliders include parent rotation, reflected scale, and rotated local offsets', () => {
    const parent = new THREE.Object3D();
    parent.rotation.y = 0.7;
    parent.position.set(4, 5, 6);
    const mesh = new THREE.Object3D();
    mesh.rotation.z = 0.4;
    mesh.scale.set(-2, 3, 4);
    parent.add(mesh);
    const component = { properties: { sizeX: 2, sizeY: 4, sizeZ: 6, offsetX: 1, offsetY: 2 } };
    const collider = computeObjectWalkCollider({ mesh }, component);
    const expectedCenter = new THREE.Vector3(1, 2, 0).applyMatrix4(mesh.matrixWorld);
    assert.ok(new THREE.Vector3().copy(collider.center).distanceTo(expectedCenter) < 1e-9);
    assert.ok(new THREE.Vector3().copy(collider.halfSize).distanceTo(new THREE.Vector3(2, 6, 12)) < 1e-9);
    assert.ok(new THREE.Quaternion().copy(collider.rotation)
        .angleTo(mesh.getWorldQuaternion(new THREE.Quaternion())) < 1e-7);
    const fallback = computeObjectWalkCollider({
        position: mesh.position, rotation: mesh.rotation, scale: mesh.scale
    }, component);
    assert.ok(new THREE.Quaternion().copy(fallback.rotation).angleTo(mesh.quaternion) < 1e-7);
});
