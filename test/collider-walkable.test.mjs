import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import sceneModule, {
    DEFAULT_WALK_EYE_HEIGHT,
    computeWalkCeilingY,
    computeWalkGroundY,
    normalizeWalkCollider,
    resolveWalkHorizontalMovement
} from '../src/modules/core/scene/index.js';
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
        camera: { position: new THREE.Vector3(0, 4, 0) },
        walkColliders: new Map([['platform', platform]]),
        _getWalkGroundY: sceneModule._getWalkGroundY
    };
    sceneModule._updateWalkVertical.call(scene, 0.1);
    assert.equal(scene.walkGrounded, true);
    assert.equal(scene.walkVerticalVelocity, 0);
    assert.equal(scene.camera.position.y, 2 + DEFAULT_WALK_EYE_HEIGHT);

    scene.camera.position.set(3, 2 + DEFAULT_WALK_EYE_HEIGHT, 0);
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
        camera: { position: new THREE.Vector3(0, DEFAULT_WALK_EYE_HEIGHT, 0) },
        walkColliders: new Map([['slab', collider]])
    });
    const blocked = makeScene(solidSlab);
    sceneModule._updateWalkVertical.call(blocked, 0.1);
    assert.ok(Math.abs(blocked.camera.position.y - 2) < 1e-9,
        'the player head stops at the solid underside');
    assert.equal(blocked.walkVerticalVelocity, 0);
    assert.equal(blocked.walkGrounded, false);

    const passedThrough = makeScene(oneWaySlab);
    sceneModule._updateWalkVertical.call(passedThrough, 0.1);
    assert.ok(passedThrough.camera.position.y > 2,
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

test('collider runtime follows object transforms without adding pickable scene geometry', () => {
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
    assert.ok(computed.halfSize.x > 5.9 && computed.halfSize.x < 6.1);
    assert.ok(computed.halfSize.z > 1.9 && computed.halfSize.z < 2.1);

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
    runtime.destroy();
    assert.equal(colliders.size, 0);

    const definition = createColliderWalkableComponentDefinition();
    assert.deepEqual(definition.targets, ['object']);
    assert.equal(definition.allowMultiple, true);
});
