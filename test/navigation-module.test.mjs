// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { createCoreNavigationModule } from '../src/modules/core/navigation/index.js';

const FLOOR_SOURCE = Object.freeze({
    id: 'physics-collider:floor',
    enabled: true,
    walkable: true,
    solid: true,
    shape: { type: 'box', halfExtents: { x: 4, y: 0.1, z: 4 } },
    transform: {
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 }
    },
    metadata: { objectId: 'floor', componentId: 'floor-collider' }
});

function createComponentsStub() {
    const definitions = new Map();
    const registry = {};
    return {
        registry,
        definitions,
        api: {
            registerDefinition(definition, options) {
                const record = { definition, options };
                definitions.set(definition.type, record);
                let active = true;
                return () => {
                    if (!active || definitions.get(definition.type) !== record) return false;
                    active = false;
                    return definitions.delete(definition.type);
                };
            }
        }
    };
}

async function createHarness() {
    let components = createComponentsStub();
    const handlers = new Map();
    const modules = new Map();
    const activeIds = new Set();
    const entities = new Map();
    const scene = new THREE.Scene();
    modules.set('core.components', components);
    modules.set('core.physics', { api: {
        getNavigationBuildSources(references, options = {}) {
            if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            if (!references.some((entry) =>
                (typeof entry === 'string' ? entry : entry?.objectId) === 'floor')) {
                throw new Error('missing collider');
            }
            return structuredClone([FLOOR_SOURCE]);
        },
        segmentCast: () => [],
        getObjectProxyIds: (id) => [`proxy:${id}`],
        moveCharacter: () => null,
        getCharacterState: () => null
    } });
    modules.set('core.entities', { api: {
        get: (id) => entities.get(String(id)) || null,
        getAll: () => [...entities.values()]
    } });
    modules.set('core.spaces', { api: {
        getActiveLayer: () => 0,
        getActiveEntityIds: () => new Set(activeIds)
    } });
    modules.set('core.permissions', { api: { can: () => true } });
    modules.set('core.scene', { scene });
    const grid = {
        moduleId: 'core.navigation',
        modules: {
            get: (id) => modules.get(id) || null,
            on(event, handler) {
                if (!handlers.has(event)) handlers.set(event, new Set());
                handlers.get(event).add(handler);
            },
            emit() {}
        }
    };
    const disposables = [];
    const ctx = { use(value) { if (value) disposables.push(value); return value; } };
    const navigation = createCoreNavigationModule();
    modules.set('core.navigation', navigation);
    await navigation.onLoad(grid, ctx);
    return {
        navigation, modules, entities, activeIds, scene, grid,
        get components() { return components; },
        replaceComponents() {
            components = createComponentsStub();
            modules.set('core.components', components);
            return components;
        },
        emit(event, payload) {
            for (const handler of handlers.get(event) || []) handler(payload);
        },
        dispose() {
            navigation.onUnload();
            for (const disposable of [...disposables].reverse()) disposable?.();
        }
    };
}

test('core.navigation owner-registers all authoring definitions and survives components reload', async () => {
    const harness = await createHarness();
    const expected = [
        'ai-perception', 'behavior-tree', 'navigation-agent',
        'navigation-mesh', 'navigation-obstacle'
    ];
    assert.deepEqual([...harness.components.definitions.keys()].sort(), expected);
    for (const { options } of harness.components.definitions.values()) {
        assert.equal(options.owner, 'core.navigation');
        assert.equal(options.replace, true);
    }
    const token = harness.navigation.api.getRegistryToken();
    harness.emit('module:before-unload', { id: 'core.components' });
    assert.equal(harness.components.definitions.size, 0);
    const replacement = harness.replaceComponents();
    harness.emit('module:loaded', { id: 'core.components' });
    assert.deepEqual([...replacement.definitions.keys()].sort(), expected);
    assert.equal(harness.navigation.api.getRegistryToken(), token);
    harness.dispose();
    assert.equal(replacement.definitions.size, 0);
});

test('core.navigation builds through the physics clone bridge and owns debug lifetime', async () => {
    const harness = await createHarness();
    const owner = Symbol('mesh-owner');
    const sources = harness.navigation.api.resolveBuildSources([{ objectId: 'floor' }]);
    assert.deepEqual(sources, [FLOOR_SOURCE]);
    const mesh = await harness.navigation.api.buildMesh(owner, 'main', {
        sources,
        profile: {
            cellSize: 0.5, cellHeight: 0.2, agentRadius: 0.25,
            agentHeight: 1.7, maxSlope: 45, stepHeight: 0.4
        }
    });
    assert.ok(mesh.cells.length > 0);
    assert.equal(harness.navigation.api.getMeshStatus('main').hash, mesh.hash);
    const path = harness.navigation.api.findPath(
        'main', { x: -1.75, y: 0.1, z: 0.25 }, { x: 1.75, y: 0.1, z: 0.25 });
    assert.equal(path.status, 'complete');

    assert.equal(harness.navigation.api.setMeshDebug(Symbol('foreign'), 'main', {
        visible: true
    }), false);
    assert.equal(harness.navigation.api.setMeshDebug(owner, 'main', {
        visible: true, color: '#ff00ff'
    }), true);
    assert.equal(harness.scene.children.length, 1);
    assert.equal(harness.scene.children[0].visible, true);
    assert.equal(harness.navigation.api.removeMesh(Symbol('foreign'), 'main'), false);
    assert.equal(harness.navigation.api.removeMesh(owner, 'main'), true);
    assert.equal(harness.scene.children.length, 0);
    harness.dispose();
});

test('owner/server agents fail closed without Tier 12 authority and local motion stays transient', async () => {
    const harness = await createHarness();
    const meshOwner = Symbol('mesh-owner');
    await harness.navigation.api.buildMesh(meshOwner, 'main', {
        sources: structuredClone([FLOOR_SOURCE]),
        profile: {
            cellSize: 0.5, cellHeight: 0.2, agentRadius: 0.25,
            agentHeight: 1.7, maxSlope: 45, stepHeight: 0.4
        }
    });
    const entity = {
        id: 'agent-object', type: 'core:cube',
        data: { owner: 'owner-key', components: [] },
        position: new THREE.Vector3(-1.75, 0.1, 0.25),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    };
    entity.mesh.position.copy(entity.position);
    harness.entities.set(entity.id, entity);
    harness.activeIds.add(entity.id);
    const owner = Symbol('agent-owner');
    harness.navigation.api.upsertAgent(owner, {
        id: 'agent', meshId: 'main', position: entity.position,
        destination: { x: 1.75, y: 0.1, z: 0.25 },
        speed: 2, acceleration: 100, updateRateHz: 10,
        authority: { mode: 'owner', simulationId: 'agent', revision: 1 },
        metadata: { objectId: entity.id, componentId: 'agent-component' }
    });
    harness.navigation.onUpdate(0.1);
    assert.equal(harness.navigation.api.getAgentState('agent').status, 'observer');
    assert.equal(entity.position.x, -1.75);

    const providerOwner = Symbol('tier-12');
    const disposeProvider = harness.navigation.api.registerAuthorityProvider(providerOwner, {
        canSimulate: () => true,
        getEpoch: () => 1
    });
    harness.navigation.onUpdate(0.1);
    assert.ok(entity.position.x > -1.75);
    assert.ok(entity[Symbol.for('grid.entity.persistenceTransformOverride')]);

    assert.equal(harness.navigation.api.removeAgent(owner, 'agent'), true);
    assert.equal(entity.position.x, -1.75, 'teardown restores the authored position');
    assert.equal(entity[Symbol.for('grid.entity.persistenceTransformOverride')], undefined);
    assert.equal(disposeProvider(), true);
    harness.dispose();
});

test('authority snapshots require the active provider, current epoch, and increasing sequence', async () => {
    const harness = await createHarness();
    const agentOwner = Symbol('agent-owner');
    const providerAOwner = Symbol('tier-12-a');
    const disposeA = harness.navigation.api.registerAuthorityProvider(providerAOwner, {
        canSimulate: () => false,
        getEpoch: () => 1
    });
    harness.navigation.api.upsertAgent(agentOwner, {
        id: 'observer', meshId: 'missing', position: { x: 0, y: 0, z: 0 },
        authority: { mode: 'owner', simulationId: 'observer' }
    });
    const snapshot = (authorityEpoch, sequence, x) => ({
        authorityEpoch,
        sequence,
        position: { x, y: 0, z: 0 },
        velocity: { x: 0, y: 0, z: 0 },
        status: 'moving'
    });

    assert.equal(harness.navigation.api.applyAuthoritativeAgentSnapshot(
        providerAOwner, 'observer', snapshot(1, 1, 1), 10
    ), true);
    assert.equal(harness.navigation.api.applyAuthoritativeAgentSnapshot(
        providerAOwner, 'observer', snapshot(1, 1, 2), 11
    ), false, 'duplicate sequences are rejected');
    assert.equal(harness.navigation.api.applyAuthoritativeAgentSnapshot(
        providerAOwner, 'observer', snapshot(0, 2, 2), 12
    ), false, 'stale authority epochs are rejected');

    const providerBOwner = Symbol('tier-12-b');
    const disposeB = harness.navigation.api.registerAuthorityProvider(providerBOwner, {
        canSimulate: () => false,
        getEpoch: () => 2
    });
    assert.equal(harness.navigation.api.applyAuthoritativeAgentSnapshot(
        providerAOwner, 'observer', snapshot(1, 2, 2), 13
    ), false, 'a registered but inactive provider cannot publish snapshots');
    assert.equal(harness.navigation.api.applyAuthoritativeAgentSnapshot(
        providerBOwner, 'observer', snapshot(1, 2, 2), 14
    ), false, 'the new provider cannot publish the prior epoch');
    assert.equal(harness.navigation.api.applyAuthoritativeAgentSnapshot(
        providerBOwner, 'observer', snapshot(2, 1, 3), 15
    ), true, 'a provider handoff synchronizes its epoch before the next simulation frame');
    assert.equal(harness.navigation.api.getAgentPresentationState('observer', 1).position.x, 3);

    harness.navigation.onDisable();
    assert.equal(harness.navigation.api.isEnabled(), false);
    assert.equal(harness.navigation.api.applyAuthoritativeAgentSnapshot(
        providerBOwner, 'observer', snapshot(2, 2, 4), 16
    ), false);
    assert.equal(harness.navigation.api.setAgentDestination(
        agentOwner, 'observer', { x: 4, y: 0, z: 0 }
    ), false);
    assert.equal(harness.navigation.api.canRunBehavior(
        { mode: 'owner', simulationId: 'observer' }
    ), false);
    assert.deepEqual(harness.navigation.api.sense('missing'), {
        status: 'disabled', sensorId: 'missing', results: []
    });
    harness.navigation.onEnable();
    assert.equal(harness.navigation.api.isEnabled(), true);
    assert.equal(harness.navigation.api.applyAuthoritativeAgentSnapshot(
        providerBOwner, 'observer', snapshot(2, 2, 4), 16
    ), true);

    assert.equal(disposeA(), true);
    assert.equal(disposeB(), true);
    harness.dispose();
});


test('obstacles that start before mesh construction retain their scheduled retry', async () => {
    const harness = await createHarness();
    const registry = new ComponentRegistry();
    registry.register(harness.components.definitions.get('navigation-obstacle').definition);
    const manager = new ComponentRuntimeManager(
        harness.grid, registry, { get: () => null }, { api: {} });
    const authored = registry.create('navigation-obstacle', {
        navigationMesh: { componentId: 'late-mesh' },
        sizeX: 1, sizeY: 2, sizeZ: 1
    }, { id: 'early-obstacle', targetKind: 'object' });
    const unchanged = structuredClone(authored);
    const object = {
        id: 'early-wall', data: { components: [authored] },
        position: new THREE.Vector3(0, 0.5, 0),
        rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1)
    };
    harness.entities.set(object.id, object);
    harness.activeIds.add(object.id);
    const meshOwner = Symbol('mesh-owner');
    const buildMesh = () => harness.navigation.api.buildMesh(meshOwner, 'navmesh:late-mesh', {
        sources: structuredClone([FLOOR_SOURCE]),
        profile: { cellSize: 0.5, cellHeight: 0.2, agentRadius: 0.25,
            agentHeight: 1.7, maxSlope: 45, stepHeight: 0.4 }
    });
    try {
        manager.attachObject(object);
        const record = manager.getRecord(authored.id);
        await record.taskChain;
        assert.ok(record.runtime, 'a missing startup mesh must not destroy the obstacle runtime');
        assert.notEqual(record.status.state, 'error');
        assert.equal(manager.scheduler.getTaskStatus(authored.id)?.length, 1,
            'the scheduled retry exists before any mesh is installed');
        manager.scheduler.runFrame(0.1);
        assert.deepEqual(record.status, { state: 'loading', message: 'Waiting for Navigation Mesh' });
        assert.equal(harness.navigation.navigation.obstacles.size, 0);

        await buildMesh();
        manager.scheduler.runFrame(0.1);
        assert.equal(record.status.state, 'ready');
        assert.equal(harness.navigation.navigation.obstacles.size, 1);
        assert.ok(harness.navigation.navigation.obstacles.has('navobstacle:early-obstacle'));
        assert.deepEqual(authored, unchanged, 'waiting and retrying never edits authored component data');
        assert.throws(() => harness.navigation.api.upsertObstacle(Symbol('foreign-owner'), {
            id: 'navobstacle:early-obstacle', meshId: 'navmesh:late-mesh',
            shape: 'sphere', position: { x: 0, y: 0, z: 0 }, radius: 1
        }), /belongs to another owner/);

        harness.navigation.api.removeMesh(meshOwner, 'navmesh:late-mesh');
        manager.scheduler.runFrame(0.1);
        assert.equal(record.status.state, 'loading');
        assert.ok(record.runtime, 'temporary mesh loss also retains the retry');
        await buildMesh();
        manager.scheduler.runFrame(0.1);
        assert.equal(record.status.state, 'ready');
        assert.equal(harness.navigation.navigation.obstacles.size, 1);
    } finally {
        manager.destroy();
        harness.dispose();
    }
});

test('obstacle mesh waiting does not hide permanent authority or budget failures', async () => {
    const harness = await createHarness();
    const meshOwner = Symbol('mesh-owner');
    await harness.navigation.api.buildMesh(meshOwner, 'navmesh:ready', {
        sources: structuredClone([FLOOR_SOURCE]),
        profile: { cellSize: 0.5, cellHeight: 0.2, agentRadius: 0.25,
            agentHeight: 1.7, maxSlope: 45, stepHeight: 0.4 }
    });
    const component = { id: 'denied-obstacle', properties: { navigationMesh: { componentId: 'ready' } } };
    const runtime = harness.components.definitions.get('navigation-obstacle').definition.createRuntime({
        grid: harness.grid,
        object: { id: 'wall', position: new THREE.Vector3(), scale: new THREE.Vector3(1, 1, 1) },
        getComponent: () => component,
        setStatus() {}
    });
    try {
        harness.navigation.navigation.authority = (operation) => operation !== 'obstacle';
        assert.throws(() => runtime.start(), (error) => error.code === 'NAVIGATION_AUTHORITY_REJECTED');
        harness.navigation.navigation.authority = null;
        harness.navigation.navigation.limits.maxObstacles = 0;
        assert.throws(() => runtime.start(), /obstacle budget exhausted/);
        assert.equal(harness.navigation.navigation.obstacles.size, 0);
    } finally {
        runtime.destroy();
        harness.dispose();
    }
});
