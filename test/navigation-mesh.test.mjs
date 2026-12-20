// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    NavigationBuildCancelledError,
    buildNavigationMesh,
    canonicalNavigationJSON,
    navigationSHA256,
    validateNavigationData
} from '../src/modules/core/navigation/NavigationMesh.js';
import { NavigationService } from '../src/modules/core/navigation/NavigationService.js';

function floorSource(id = 'floor', {
    x = 0, y = 0, z = 0, width = 5, depth = 5, height = 0.2, area = 'default'
} = {}) {
    return {
        id,
        walkable: true,
        solid: true,
        area,
        shape: { type: 'box', size: { x: width, y: height, z: depth } },
        position: { x, y, z }
    };
}

const PROFILE = {
    cellSize: 0.5,
    cellHeight: 0.2,
    agentRadius: 0.25,
    agentHeight: 1.7,
    maxSlope: 45,
    stepHeight: 0.4
};

test('navigation content identity is stable and SHA-256 compatible', async () => {
    assert.equal(
        navigationSHA256('hello'),
        '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
    );
    assert.equal(
        canonicalNavigationJSON({ b: 2, a: new Set([2, 1]) }),
        '{"a":{"$set":[1,2]},"b":2}'
    );

    const left = floorSource('left', { x: -2.5, width: 5 });
    const right = floorSource('right', { x: 2.5, width: 5 });
    const first = await buildNavigationMesh({ sources: [right, left], profile: PROFILE });
    const second = await buildNavigationMesh({ sources: [left, right], profile: PROFILE });
    assert.equal(first.hash, second.hash);
    assert.deepEqual(first, second);
    assert.deepEqual(structuredClone(first), first);
    assert.deepEqual(validateNavigationData(first), []);
});

test('navigation builds are asynchronously cancellable', async () => {
    const controller = new AbortController();
    const pending = buildNavigationMesh({
        sources: [floorSource('large', { width: 20, depth: 20 })],
        profile: { ...PROFILE, cellSize: 0.1, agentRadius: 0, maxCells: 65536 }
    }, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (error) =>
        error instanceof NavigationBuildCancelledError
        && error.code === 'NAVIGATION_BUILD_CANCELLED');
});

test('off-mesh links connect otherwise disconnected walkable islands', async () => {
    const data = await buildNavigationMesh({
        sources: [
            floorSource('island-a', { x: -3, width: 2, depth: 2 }),
            floorSource('island-b', { x: 3, width: 2, depth: 2 })
        ],
        links: [{
            id: 'jump', start: { x: -3.25, y: 0.1, z: -0.25 },
            end: { x: 2.75, y: 0.1, z: -0.25 }, snapDistance: 1,
            bidirectional: true, area: 'jump', cost: 1.5
        }],
        profile: { ...PROFILE, agentRadius: 0 }
    });
    assert.equal(data.links[0].status, 'ready');
    const service = new NavigationService();
    service.install('test', 'islands', data);
    const path = service.findPath(
        'islands',
        { x: -3.25, y: 0.1, z: -0.25 },
        { x: 2.75, y: 0.1, z: -0.25 }
    );
    assert.equal(path.status, 'complete');
    assert.ok(path.cellIds.length >= 2);
});

test('A* queries are bounded, cached, and invalidated by obstacle lifetime', async () => {
    const data = await buildNavigationMesh({
        sources: [floorSource()],
        profile: PROFILE
    });
    const service = new NavigationService();
    service.install('mesh-owner', 'main', data);
    const start = { x: -1.75, y: 0.1, z: 0.25 };
    const end = { x: 1.75, y: 0.1, z: 0.25 };

    const first = service.findPath('main', start, end);
    assert.equal(first.status, 'complete');
    assert.equal(first.cacheHit, false);
    assert.equal(service.findPath('main', start, end).cacheHit, true);
    assert.equal(service.isPathCurrent('main', first), true);

    const bounded = service.findPath('main', start, end, {
        maxNodes: 1,
        allowPartial: false
    });
    assert.equal(bounded.status, 'budget-exhausted');

    service.upsertObstacle('obstacle-owner', {
        id: 'wall', meshId: 'main', shape: 'box',
        position: { x: 0, y: 0.1, z: 0 },
        halfExtents: { x: 0.3, y: 2, z: 10 }
    });
    assert.equal(service.isPathCurrent('main', first), false);
    const blocked = service.findPath('main', start, end);
    assert.ok(['partial', 'unreachable'].includes(blocked.status));
    assert.equal(blocked.obstacleRevision, 1);
    assert.equal(blocked.cacheHit, false);

    assert.equal(service.removeObstacle('other-owner', 'wall'), false);
    assert.equal(service.removeObstacle('obstacle-owner', 'wall'), true);
    assert.equal(service.getMeshStatus('main').obstacleRevision, 2);
});

test('path caches separate obstacle-aware and ignored-obstacle queries', async () => {
    const data = await buildNavigationMesh({
        sources: [floorSource()],
        profile: PROFILE
    });
    const start = { x: -1.75, y: 0.1, z: 0.25 };
    const end = { x: 1.75, y: 0.1, z: 0.25 };

    for (const ignoreFirst of [true, false]) {
        const service = new NavigationService();
        service.install('mesh-owner', 'main', data);
        service.upsertObstacle('obstacle-owner', {
            id: 'wall', meshId: 'main', shape: 'box',
            position: { x: 0, y: 0.1, z: 0 },
            halfExtents: { x: 0.3, y: 2, z: 10 }
        });

        const first = service.findPath('main', start, end, {
            ignoreObstacles: ignoreFirst
        });
        const second = service.findPath('main', start, end, {
            ignoreObstacles: !ignoreFirst
        });
        const ignored = ignoreFirst ? first : second;
        const obstacleAware = ignoreFirst ? second : first;

        assert.equal(first.cacheHit, false);
        assert.equal(second.cacheHit, false);
        assert.equal(ignored.status, 'complete');
        assert.ok(['partial', 'unreachable'].includes(obstacleAware.status));
        assert.equal(service.findPath('main', start, end, {
            ignoreObstacles: ignoreFirst
        }).cacheHit, true);
        assert.equal(service.findPath('main', start, end, {
            ignoreObstacles: !ignoreFirst
        }).cacheHit, true);
    }
});

test('navigation mutations are owner scoped and authority gated', async () => {
    const data = await buildNavigationMesh({ sources: [floorSource()], profile: PROFILE });
    const service = new NavigationService({
        authority(operation) {
            return operation !== 'obstacle';
        }
    });
    service.install('owner-a', 'main', data);
    assert.throws(() => service.install('owner-b', 'main', data), /belongs to another owner/);
    assert.throws(() => service.upsertObstacle('owner-a', {
        id: 'blocked', meshId: 'main', shape: 'sphere', position: { x: 0, y: 0, z: 0 }
    }), (error) => error.code === 'NAVIGATION_AUTHORITY_REJECTED');
    assert.equal(service.getStats().rejectedOperations, 1);
});
