// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    SPATIAL_QUERY_LIMITS,
    SpatialQueryService,
    normalizeSpatialShape
} from '../src/modules/core/physics/SpatialQueryService.js';

test('spatial proxy lifecycle is owner-scoped, idempotent, and budgeted', () => {
    const service = new SpatialQueryService({ maxProxies: 2 });
    const owner = Symbol('owner');
    const staleOwner = Symbol('stale');

    assert.equal(service.registerProxy(owner, {
        id: 'sphere',
        shape: { type: 'sphere', radius: 1 },
        position: { x: 1, y: 2, z: 3 },
        metadata: { entityId: 'entity-a' }
    }), 'sphere');
    assert.equal(service.registerProxy(owner, {
        id: 'sphere',
        shape: { type: 'sphere', radius: 2 },
        position: { x: 2, y: 2, z: 3 }
    }), 'sphere', 'same-owner registration replaces rather than duplicates');
    assert.equal(service.proxies.size, 1);
    assert.throws(() => service.registerProxy(staleOwner, {
        id: 'sphere', shape: { type: 'sphere', radius: 1 }
    }), /another owner/);

    service.registerProxy(owner, {
        id: 'box', shape: { type: 'box', halfExtents: { x: 1, y: 2, z: 3 } }
    });
    assert.throws(() => service.registerProxy(owner, {
        id: 'over-budget', shape: { type: 'sphere', radius: 1 }
    }), /budget exhausted/);
    assert.equal(service.updateProxy(staleOwner, 'box', { position: { x: 4 } }), false);
    assert.equal(service.updateProxy(owner, 'box', {
        position: { x: 4, y: 0, z: 0 }, metadata: { componentId: 'component-a' }
    }), true);
    assert.equal(service.getProxy('box').position.x, 4);
    service.updateProxy(owner, 'box', {
        transform: { rotation: { z: Math.PI / 4 }, scale: { x: 2, y: 1, z: 1 } }
    });
    const rotated = service.getProxy('box');
    service.updateProxy(owner, 'box', { transform: { position: { x: 5, y: 0, z: 0 } } });
    assert.deepEqual(service.getProxy('box').rotation, rotated.rotation,
        'partial transform updates preserve omitted rotation and scale');
    assert.equal(service.unregisterProxy(staleOwner, 'box'), false);
    assert.equal(service.unregisterProxy(owner, 'missing'), false);
    assert.equal(service.unregisterProxy(owner, 'box'), true);
    assert.equal(service.unregisterProxy(owner, 'box'), false);
    assert.equal(service.unregisterOwner(owner), 1);
    assert.equal(service.unregisterOwner(owner), 0);
    assert.equal(service.proxies.size, 0);
});

test('ray and segment queries have stable ordering and reuse bounded out arrays', () => {
    const service = new SpatialQueryService({ maxResults: 2 });
    const owner = {};
    for (const id of ['z-peer', 'a-peer']) {
        service.registerProxy(owner, {
            id,
            shape: { type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } },
            position: { x: 3, y: 0, z: 0 },
            metadata: { id }
        });
    }
    service.registerProxy(owner, {
        id: 'far', shape: { type: 'sphere', radius: 0.5 }, position: { x: 6, y: 0, z: 0 }
    });

    const reusable = { point: {}, normal: {} };
    const out = [reusable, {}, {}];
    const hits = service.raycast({
        origin: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 },
        maxDistance: 10, maxResults: 99
    }, out);
    assert.strictEqual(hits, out);
    assert.equal(hits.length, 2, 'service-level result cap cannot be bypassed');
    assert.strictEqual(hits[0], reusable, 'caller-owned result records are reused');
    assert.deepEqual(hits.map((entry) => entry.proxyId), ['a-peer', 'z-peer']);
    assert.equal(hits[0].distance, 2.5);
    assert.deepEqual(hits[0].point, { x: 2.5, y: 0, z: 0 });
    assert.deepEqual(hits[0].normal, { x: -1, y: 0, z: 0 });

    const short = service.segmentCast({
        start: { x: 0, y: 0, z: 0 }, end: { x: 2.49, y: 0, z: 0 }
    });
    assert.equal(short.length, 0);
    assert.deepEqual(service.segmentCast({
        start: { x: 0, y: 0, z: 0 }, end: { x: 3, y: 0, z: 0 }
    }).map((entry) => entry.proxyId), ['a-peer', 'z-peer']);
});

test('layers, masks, active layers, permissions, predicates, and triggers compose', () => {
    let activeLayer = 'layer-a';
    const service = new SpatialQueryService({
        activeLayer: () => activeLayer,
        permissionFilter: (metadata, options) => metadata.allowed !== false
            && options.viewerId !== 'blocked-viewer'
    });
    const owner = {};
    const descriptor = (id, extra = {}) => ({
        id,
        shape: { type: 'sphere', radius: 0.4 },
        position: { x: 2, y: 0, z: 0 },
        layers: 0b0010,
        mask: 0b0100,
        metadata: { layerId: 'layer-a', allowed: true, category: 'target' },
        ...extra
    });
    service.registerProxy(owner, descriptor('solid'));
    service.registerProxy(owner, descriptor('trigger', { trigger: true }));
    service.registerProxy(owner, descriptor('denied', {
        metadata: { layerId: 'layer-a', allowed: false }
    }));
    service.registerProxy(owner, descriptor('other-layer', {
        metadata: { layerId: 'layer-b', allowed: true }
    }));

    const query = {
        origin: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 },
        maxDistance: 5, layers: 0b0100, mask: 0b0010, viewerId: 'viewer'
    };
    assert.deepEqual(service.raycast(query).map((entry) => entry.proxyId), ['solid']);
    assert.deepEqual(service.raycast({ ...query, triggers: 'include' })
        .map((entry) => entry.proxyId), ['solid', 'trigger']);
    assert.deepEqual(service.raycast({ ...query, triggers: 'only' })
        .map((entry) => entry.proxyId), ['trigger']);
    assert.equal(service.raycast({ ...query, layers: 1 }).length, 0);
    assert.equal(service.raycast({ ...query, mask: 1 }).length, 0);
    assert.equal(service.raycast({ ...query, viewerId: 'blocked-viewer' }).length, 0);
    assert.equal(service.raycast({ ...query, predicate: () => false }).length, 0);
    assert.equal(service.raycast({ ...query, excludeProxyIds: ['solid'] }).length, 0);
    assert.equal(service.getProxy('other-layer', query), null);
    assert.equal(service.getProxy('solid', query)?.id, 'solid');
    assert.equal(service.getProxy('trigger', query)?.id, 'trigger',
        'direct authorized reads preserve trigger inspection semantics');
    service.raycast({
        ...query,
        predicate(metadata) {
            metadata.layerId = 'layer-b';
            metadata.allowed = false;
            return true;
        }
    });
    assert.deepEqual(service.getProxy('solid').metadata, {
        layerId: 'layer-a', allowed: true, category: 'target'
    }, 'caller predicates receive metadata snapshots rather than mutable registry state');
    activeLayer = 'layer-b';
    assert.deepEqual(service.raycast(query).map((entry) => entry.proxyId), ['other-layer']);
    assert.deepEqual(service.raycast({ ...query, activeLayerOnly: false })
        .map((entry) => entry.proxyId), ['other-layer', 'solid']);
});

test('sphere, capsule, box, convex, and static mesh shapes support overlaps and casts', () => {
    const service = new SpatialQueryService({ maxCastSteps: 128 });
    const owner = {};
    service.registerProxy(owner, {
        id: 'sphere', shape: { type: 'sphere', radius: 0.5 }, position: { x: 0, y: 0, z: 0 }
    });
    service.registerProxy(owner, {
        id: 'capsule', shape: { type: 'capsule', radius: 0.35, halfHeight: 0.7 },
        position: { x: 3, y: 0, z: 0 }
    });
    service.registerProxy(owner, {
        id: 'box', shape: { type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } },
        position: { x: 6, y: 0, z: 0 }
    });
    service.registerProxy(owner, {
        id: 'convex',
        shape: {
            type: 'convex',
            vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]],
            indices: [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]
        },
        position: { x: 9, y: -0.5, z: -0.5 }
    });
    service.registerProxy(owner, {
        id: 'mesh',
        shape: {
            type: 'mesh', static: true,
            vertices: [[-1, -1, 0], [1, -1, 0], [0, 1, 0]], indices: [0, 1, 2]
        },
        position: { x: 12, y: 0, z: 0 },
        rotation: { x: 0, y: Math.PI / 2, z: 0 }
    });

    assert.deepEqual(service.overlapSphere({ center: { x: 0, y: 0, z: 0 }, radius: 0.1 })
        .map((entry) => entry.proxyId), ['sphere']);
    assert.deepEqual(service.overlapCapsule({
        a: { x: 3, y: -1, z: 0 }, b: { x: 3, y: 1, z: 0 }, radius: 0.1
    }).map((entry) => entry.proxyId), ['capsule']);
    assert.deepEqual(service.overlapBox({
        position: { x: 6, y: 0, z: 0 }, halfExtents: { x: 0.2, y: 0.2, z: 0.2 }
    }).map((entry) => entry.proxyId), ['box']);

    assert.equal(service.sphereCast({
        center: { x: -2, y: 0, z: 0 }, radius: 0.25,
        direction: { x: 1, y: 0, z: 0 }, distance: 4, maxResults: 1
    })[0].proxyId, 'sphere');
    assert.equal(service.capsuleCast({
        a: { x: 1, y: -0.5, z: 0 }, b: { x: 1, y: 0.5, z: 0 }, radius: 0.2,
        direction: { x: 1, y: 0, z: 0 }, distance: 4, maxResults: 1
    })[0].proxyId, 'capsule');
    assert.equal(service.boxCast({
        position: { x: 4, y: 0, z: 0 }, halfExtents: { x: 0.2, y: 0.2, z: 0.2 },
        direction: { x: 1, y: 0, z: 0 }, distance: 4, maxResults: 1
    })[0].proxyId, 'box');

    assert.equal(service.raycast({
        origin: { x: 8, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, maxDistance: 3
    })[0].proxyId, 'convex');
    assert.equal(service.raycast({
        origin: { x: 11, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, maxDistance: 2
    })[0].proxyId, 'mesh');

    const planeService = new SpatialQueryService();
    planeService.registerProxy(owner, {
        id: 'large-triangle',
        shape: {
            type: 'mesh', vertices: [[-5, 0, -5], [5, 0, -5], [0, 0, 5]], indices: [0, 1, 2]
        }
    });
    assert.equal(planeService.overlapCapsule({
        a: { x: 0, y: -1, z: 0 }, b: { x: 0, y: 1, z: 0 }, radius: 0.01
    })[0].proxyId, 'large-triangle', 'segment-to-face intersection participates in capsule overlap');
    assert.equal(planeService.overlapBox({
        position: { x: 0, y: 0, z: 0 }, halfExtents: { x: 0.1, y: 0.1, z: 0.1 }
    })[0].proxyId, 'large-triangle', 'triangle interiors participate in oriented-box overlap');
});

test('serialized shape inputs reject unbounded or unsupported mesh work', () => {
    assert.equal(SPATIAL_QUERY_LIMITS.maxCastSteps, 128);
    assert.throws(() => normalizeSpatialShape({
        type: 'mesh', static: false,
        vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]]
    }), /must be static/);
    assert.throws(() => normalizeSpatialShape({
        type: 'convex',
        vertices: Array.from({ length: 33 }, (_, index) => [index, index % 2, index % 3])
    }), /provide triangle indices/);
    assert.throws(() => normalizeSpatialShape({
        type: 'mesh',
        vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
        indices: [0, 1, 99]
    }), /out of range/);
});

test('capsule escape sweeps preserve later mesh surfaces and default initial-hit query semantics', () => {
    const service = new SpatialQueryService();
    service.registerProxy('room', { id: 'room', shape: {
        type: 'mesh', vertices: [
            [-3, 0, -3], [3, 0, -3], [3, 0, 3], [-3, 0, 3],
            [-3, 2, -3], [3, 2, -3], [3, 2, 3], [-3, 2, 3]
        ], indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]
    } });
    const query = { a: { x: 0, y: 0.25, z: 0 }, b: { x: 0, y: 1.35, z: 0 },
        radius: 0.3, direction: { x: 0, y: 1, z: 0 }, distance: 2, maxResults: 1 };
    assert.equal(service.capsuleCast(query)[0].distance, 0);
    const hits = service.capsuleCast({ ...query, initialOverlap: 'escape' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].proxyId, 'room');
    assert.ok(Math.abs(hits[0].distance - 0.35) < 0.001);
    assert.ok(hits[0].normal.y < -0.9);
    assert.equal(service.capsuleCast({ ...query, initialOverlap: 'escape',
        direction: { x: 0, y: -1, z: 0 } })[0].distance, 0, 'deepening initial contacts still block');
    assert.deepEqual(service.capsuleCast({ ...query, initialOverlap: 'escape',
        predicate: () => false }), [], 'mesh surface sweeps still honor query filters');
});

test('solver proxy synchronization reuses resting geometry and refreshes moved geometry', () => {
    const service = new SpatialQueryService();
    const owner = Symbol('resting-shape');
    service.registerProxy(owner, {
        id: 'resting-box', shape: { type: 'box', halfExtents: { x: 1, y: 1, z: 1 } }
    });
    const proxy = service.proxies.get('resting-box');
    const transform = {
        position: proxy.transform.position.clone(),
        rotation: proxy.transform.rotation.clone(),
        scale: proxy.transform.scale.clone()
    };
    const restingShape = proxy.worldShape;
    for (let i = 0; i < 100; i++) assert.equal(service._moveProxy(owner, proxy.id, transform), true);
    assert.strictEqual(proxy.worldShape, restingShape, 'resting steps must not rebuild world geometry');
    transform.position.x = 5;
    assert.equal(service._moveProxy(Symbol('foreign'), proxy.id, transform), false);
    assert.strictEqual(proxy.worldShape, restingShape);
    assert.equal(service._moveProxy(owner, proxy.id, transform), true);
    assert.notStrictEqual(proxy.worldShape, restingShape);
    assert.equal(service.raycast({ origin: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, maxDistance: 10 })[0].distance, 4);
    transform.scale.x = 2;
    service._moveProxy(owner, proxy.id, transform);
    assert.equal(service.raycast({ origin: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, maxDistance: 10 })[0].distance, 3);
    transform.rotation.setFromAxisAngle(transform.position.clone().set(0, 0, 1), Math.PI / 2);
    service._moveProxy(owner, proxy.id, transform);
    assert.ok(Math.abs(service.raycast({ origin: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, maxDistance: 10 })[0].distance - 4) < 1e-8);
});
