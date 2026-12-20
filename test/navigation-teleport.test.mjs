// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';
import uiModule from '../src/modules/core/ui/index.js';
import entitiesModule, { getSpawnFacingRotation } from '../src/modules/core/entities/index.js';

function commandHarness(moduleId) {
    const commands = new Map();
    const logs = [];
    const modules = new Map();
    const consoleApi = {
        registerCommand(name, callback, help, options) {
            commands.set(name, { callback, help, options });
            return () => commands.delete(name);
        },
        log(message, color, level) {
            logs.push({ message, color, level });
        }
    };
    modules.set('core.console', { api: consoleApi });
    return {
        commands,
        logs,
        modules,
        grid: { moduleId, modules: { get: (id) => modules.get(id) || null } },
        ctx: { use() {} }
    };
}

test('coordinate teleport preserves facing and resets smoothed movement', () => {
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 1000);
    camera.position.set(2, 3, 4);
    camera.lookAt(-3, 1, 8);
    camera.updateMatrixWorld(true);
    const facing = camera.quaternion.clone();
    const scene = {
        camera,
        velocity: new THREE.Vector3(4, 5, 6),
        walkVerticalVelocity: 5.5,
        walkGrounded: false,
        freeLookDelta: { x: 7, y: 8 }
    };
    let resetCalls = 0;
    scene.api = { resetMovement() {
        resetCalls++;
        scene.velocity.set(0, 0, 0);
        scene.walkVerticalVelocity = 0;
        scene.walkGrounded = true;
    } };
    const grid = { modules: { get: (id) => id === 'core.scene' ? scene : null } };
    const interactions = new WorldInteractions(grid);

    assert.equal(interactions.teleportTo({ x: -10, y: 2.5, z: 9 }), true);
    assert.deepEqual(camera.position.toArray(), [-10, 2.5, 9]);
    assert.ok(camera.quaternion.angleTo(facing) < 1e-12);
    assert.deepEqual(scene.velocity.toArray(), [0, 0, 0]);
    assert.equal(scene.walkVerticalVelocity, 0);
    assert.equal(scene.walkGrounded, true);
    assert.equal(resetCalls, 1);
    assert.deepEqual(scene.freeLookDelta, { x: 0, y: 0 });
});

test('coordinate teleport retains the legacy velocity fallback for older scene modules', () => {
    const camera = new THREE.PerspectiveCamera();
    const scene = {
        camera,
        velocity: new THREE.Vector3(2, 3, 4),
        freeLookDelta: { x: 1, y: 2 }
    };
    const grid = { modules: { get: (id) => id === 'core.scene' ? scene : null } };
    const interactions = new WorldInteractions(grid);

    assert.equal(interactions.teleportTo({ x: 1, y: 2, z: 3 }), true);
    assert.deepEqual(scene.velocity.toArray(), [0, 0, 0]);
    assert.deepEqual(scene.freeLookDelta, { x: 0, y: 0 });
});

test('coordinate teleport rejects non-finite positions without moving', () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(1, 2, 3);
    const scene = { camera, velocity: new THREE.Vector3(1, 1, 1), freeLookDelta: { x: 1, y: 1 } };
    const grid = { modules: { get: (id) => id === 'core.scene' ? scene : null } };
    const interactions = new WorldInteractions(grid);

    assert.equal(interactions.teleportTo({ x: Infinity, y: 0, z: 0 }), false);
    assert.deepEqual(camera.position.toArray(), [1, 2, 3]);
    assert.deepEqual(scene.velocity.toArray(), [1, 1, 1]);
    assert.deepEqual(scene.freeLookDelta, { x: 1, y: 1 });
});

test('navigation commands register metadata and resolve entity and colocated user targets', async () => {
    const harness = commandHarness('core.ui');
    const moved = [];
    const teleports = [];
    const board = {
        id: 'board-123',
        type: 'core:cube',
        data: { name: 'Project Board' },
        mesh: { visible: true }
    };
    const avatar = {
        id: 'avatar-key-alex',
        type: 'core:avatar',
        data: { name: 'Alex', publicKey: 'key-alex' },
        mesh: { visible: true }
    };
    harness.modules.set('core.entities', { api: { getAll: () => [board, avatar] } });
    harness.modules.set('core.spaces', { api: {
        getActiveEntityIds: () => new Set([board.id]),
        getContext: () => ({ type: 'personal', targetLayer: 0 }),
        getActiveLayer: () => 0,
        getLayerInfo: () => ({ id: 0, name: 'Home' })
    } });
    harness.modules.set('core.users', { api: {
        getCurrentUser: () => ({ id: 'local-id', publicKey: 'key-local', name: 'You' }),
        getRemoteUsers: () => [
            { id: 'peer-alex', publicKey: 'key-alex', name: 'Alex' },
            { id: 'peer-away', publicKey: 'key-away', name: 'Away User' }
        ]
    } });
    harness.modules.set('core.network', { api: {
        getPeers: () => [
            { id: 'peer-alex', publicKey: 'key-alex', name: 'Alex' },
            { id: 'peer-away', publicKey: 'key-away', name: 'Away User' }
        ],
        getPeerByPublicKey: (key) => key === 'key-alex'
            ? { id: 'peer-alex', publicKey: 'key-alex', name: 'Alex' }
            : { id: 'peer-away', publicKey: 'key-away', name: 'Away User' },
        getPeerById: () => null
    } });
    harness.modules.set('core.presence', { api: {
        getLocalPresence: () => ({ userId: 'local-id', publicKey: 'key-local', name: 'You' }),
        getRemotePresences: () => [
            { userId: 'alex-id', publicKey: 'key-alex', name: 'Alex' },
            { userId: 'away-id', publicKey: 'key-away', name: 'Away User' }
        ],
        getAvatarEntity: (key) => key === 'key-alex' ? avatar : null
    } });
    harness.modules.set('core.ui', { api: {
        goToEntity(id) {
            moved.push(id);
            return true;
        },
        teleportTo(position) {
            teleports.push(position);
            return true;
        }
    } });

    uiModule._registerConsoleCommands(harness.grid, harness.ctx);
    assert.deepEqual(harness.commands.get('goto').options.aliases, ['go', 'teleport']);
    assert.equal(harness.commands.get('goto').options.owner, 'core.ui');

    await harness.commands.get('goto').callback(['Project', 'Board']);
    await harness.commands.get('goto').callback(['user', 'Alex']);
    await harness.commands.get('goto').callback(['1', '2', '3']);
    await harness.commands.get('tp').callback(['-1', '0.5', '4']);
    await harness.commands.get('tp').callback(['1', 'not-a-number', '3']);
    await harness.commands.get('goto').callback(['user', 'Away', 'User']);
    assert.deepEqual(moved, ['board-123', 'avatar-key-alex']);
    assert.deepEqual(teleports, [
        { x: 1, y: 2, z: 3 },
        { x: -1, y: 0.5, z: 4 }
    ]);
    assert.ok(harness.logs.some(({ message }) => message.includes('remote user was not moved')));
    assert.ok(harness.logs.some(({ message }) => message.includes('all coordinates must be finite numbers')));
    assert.ok(harness.logs.some(({ message }) => message.includes("Use 'space visit <user>'")));
});

test('new spawns default upright and face the user without replacing authored rotation', async () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(4, 3, 2);
    camera.lookAt(0, 1, 0);
    camera.updateMatrixWorld(true);
    const emitted = [];
    const modules = new Map([
        ['core.scene', { camera }]
    ]);
    const grid = {
        hooks: { filter: async (_name, data) => data },
        modules: {
            get: (id) => modules.get(id) || null,
            emit: (...args) => emitted.push(args)
        }
    };
    class FacingEntity {
        constructor(id, type, data) {
            this.id = id;
            this.type = type;
            this.data = data;
            this.rotation = new THREE.Euler(
                data.rotation?.x || 0,
                data.rotation?.y || 0,
                data.rotation?.z || 0
            );
            this.mesh = null;
        }
        async onCreate() {}
    }
    const receiver = Object.assign(Object.create(entitiesModule), {
        grid,
        types: new Map([['test:panel', { classRef: FacingEntity, owner: 'test' }]]),
        entities: new Map()
    });

    const position = { x: -1, y: 1, z: -4 };
    const expected = getSpawnFacingRotation(camera, position);
    const flat = getSpawnFacingRotation(camera, position, { flat: true });
    const flatNormal = new THREE.Vector3(0, 0, 1).applyEuler(new THREE.Euler(
        flat.x,
        flat.y,
        flat.z
    ));
    assert.ok(flatNormal.distanceTo(new THREE.Vector3(0, 1, 0)) < 1e-12);
    const spawned = await entitiesModule.api.spawn.call(receiver, 'test:panel', {
        id: 'default-facing',
        position
    });
    assert.equal(spawned.rotation.x, 0);
    assert.equal(spawned.rotation.y, Math.atan2(5, 6));
    assert.equal(spawned.rotation.y, expected.y);
    assert.equal(spawned.rotation.z, 0);

    const authoredRotation = { x: 0.2, y: -0.7, z: 0.3 };
    const authored = await entitiesModule.api.spawn.call(receiver, 'test:panel', {
        id: 'authored-facing',
        position,
        rotation: authoredRotation
    });
    assert.deepEqual(authored.data.rotation, authoredRotation);
    assert.equal(emitted.filter(([name]) => name === 'entity:spawned').length, 2);
});

test('entity commands expose metadata, list matches, and route strict spawn syntax through UI', async () => {
    const harness = commandHarness('core.entities');
    const spawnCalls = [];
    const board = {
        id: 'board-123',
        type: 'core:cube',
        data: { name: 'Project Board' },
        position: { x: 1, y: 2, z: 3 },
        mesh: { visible: true }
    };
    harness.modules.set('core.entities', { api: {
        getAll: () => [board],
        getTypes: () => ['core:cube']
    } });
    harness.modules.set('core.spaces', { api: { getActiveEntityIds: () => new Set([board.id]) } });
    harness.modules.set('core.ui', { api: {
        async spawnEntity(type, position) {
            spawnCalls.push({ type, position });
            return { id: 'spawned-1' };
        }
    } });
    harness.modules.set('core.scene', { api: {
        getPlacementPose: (options) => {
            assert.deepEqual(options, { distance: 5, minY: 0.5 });
            return { position: { x: 11, y: 1, z: -2 } };
        }
    } });

    entitiesModule._registerConsoleCommands(harness.grid, harness.ctx);
    assert.deepEqual(harness.commands.get('entity').options.aliases, ['entities']);
    assert.equal(harness.commands.get('entity').options.owner, 'core.entities');

    await harness.commands.get('entity').callback(['list', 'project']);
    assert.ok(harness.logs.some(({ message }) => message.includes('Project Board')));

    await harness.commands.get('spawn').callback(['cube', '1', '2']);
    assert.equal(spawnCalls.length, 0);
    await harness.commands.get('spawn').callback(['cube', '1', '2', '3']);
    assert.deepEqual(spawnCalls, [{ type: 'core:cube', position: { x: 1, y: 2, z: 3 } }]);
    await harness.commands.get('spawn').callback(['cube']);
    assert.deepEqual(spawnCalls.at(-1), {
        type: 'core:cube',
        position: { x: 11, y: 1, z: -2 }
    });
});

test('public spawn action checks permissions and records undo only after success', async () => {
    let allowed = false;
    let spawnCount = 0;
    const spawned = {
        id: 'spawned-1',
        type: 'core:cube',
        data: {},
        position: { x: 1, y: 2, z: 3 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 }
    };
    const modules = new Map([
        ['core.spaces', { api: { getContext: () => ({ type: 'personal' }), getActiveLayer: () => 0 } }],
        ['core.permissions', { api: { can: () => allowed } }],
        ['core.entities', { api: { spawn: async () => {
            spawnCount++;
            return spawned;
        } } }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const interactions = new WorldInteractions(grid);

    assert.equal(await interactions.spawnEntity('core:cube', { x: 1, y: 2, z: 3 }), null);
    assert.equal(spawnCount, 0);
    assert.equal(interactions.history.undoStack.length, 0);

    allowed = true;
    assert.equal(await interactions.spawnEntity('core:cube', { x: 1, y: 2, z: 3 }), spawned);
    assert.equal(spawnCount, 1);
    assert.equal(interactions.history.undoStack.length, 1);
    assert.equal(interactions.history.undoStack[0].label, 'spawn');
});

test('active Users policy blocks navigation live and scopes visiting admin grants to the owner', async () => {
    const harness = commandHarness('core.ui');
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(8, 9, 10);
    const policy = { type: 'space-users', enabled: true, properties: { disableTeleportToSpawn: true } };
    let activeLayer = -2;
    let role = 2;
    const roleChecks = [];
    const notifications = [];
    harness.modules.set('core.scene', { camera });
    harness.modules.set('core.spaces', { api: {
        getActiveLayer: () => activeLayer,
        getSpaceComponents: (layer) => layer === -2 ? [policy] : [],
        getContext: () => ({ type: 'visiting', owner: 'remote-owner', targetLayer: 7 })
    } });
    harness.modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: 'visitor' }) } });
    harness.modules.set('core.permissions', { api: { getLevel: (...args) => { roleChecks.push(args); return role; } } });
    const interactions = new WorldInteractions(harness.grid);
    harness.modules.set('core.ui', { api: {
        teleportTo: (...args) => interactions.teleportTo(...args),
        goToEntity: () => { throw new Error('Blocked commands must not resolve or navigate targets'); },
        showNotification: (message) => notifications.push(message)
    } });
    const destination = { x: 1, y: 2, z: 3 };
    assert.equal(interactions.teleportTo(destination, { kind: 'spawn' }), false);
    assert.deepEqual(camera.position.toArray(), [8, 9, 10]);
    assert.equal(interactions.teleportTo(destination), true, 'spawn-only restriction allows general navigation');
    policy.properties.disableTeleportation = true;
    camera.position.set(8, 9, 10);
    assert.equal(interactions.teleportTo(destination), false);
    assert.deepEqual(camera.position.toArray(), [8, 9, 10]);
    uiModule._registerConsoleCommands(harness.grid, harness.ctx);
    for (const args of [['1', '2', '3'], ['board'], ['user', 'Alex']]) {
        await harness.commands.get('goto').callback(args);
    }
    await harness.commands.get('tp').callback(['1', '2', '3']);
    assert.equal(harness.logs.filter(({ message }) => /Teleportation is disabled/.test(message)).length, 4);
    assert.deepEqual(camera.position.toArray(), [8, 9, 10]);
    assert.deepEqual(roleChecks.at(-1), ['visitor', 7, { ownerPublicKey: 'remote-owner' }]);
    role = 3;
    assert.equal(interactions.teleportTo(destination, { kind: 'spawn' }), true, 'admins bypass both settings');
    role = 4;
    assert.equal(interactions.teleportTo(destination), true, 'owners bypass both settings');
    role = 1;
    policy.enabled = false;
    assert.equal(interactions.teleportTo(destination), true, 'disabled Users component has no effect');
    policy.enabled = true;
    activeLayer = 0;
    assert.equal(interactions.teleportTo(destination), true, 'overlay Users component has no effect');
    assert.ok(notifications.some((message) => /Teleporting to spawn is disabled/.test(message)));
});
