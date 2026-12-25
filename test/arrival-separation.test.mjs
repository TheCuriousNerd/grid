// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    ARRIVAL_WINDOW_MS, ArrivalSeparation, LATE_OVERLAP_GRACE_MS, OVERLAP_DISTANCE
} from '../src/modules/core/presence/ArrivalSeparation.js';
import SceneModule from '../src/modules/core/scene/index.js';
import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';

const spawn = { x: 0, y: 4.7, z: 10 };
const apart = (a, b) => Math.hypot(a.x - b.x, a.z - b.z) >= OVERLAP_DISTANCE;
const person = (publicKey, position) => ({ publicKey, position });

test('arriving alone or beside someone keeps the authored spawn pose', () => {
    const arrival = new ArrivalSeparation();
    arrival.arrive(0);
    for (const others of [[], [person('b', { ...spawn, x: 2 })], [person('b', { ...spawn, y: 20 })]]) {
        assert.equal(arrival.resolve({ now: 10, position: spawn, publicKey: 'a', others }), null);
    }
});

// Every client acts on where the others were `lag` ago, as presence delivers it.
function arriveTogether(keys, lag) {
    const clients = keys.map(() => new ArrivalSeparation());
    const history = [keys.map(() => ({ ...spawn }))];
    const moves = keys.map(() => 0);
    clients.forEach((client) => client.arrive(0));
    for (let now = 0; now < 30_000; now += 100) {
        const current = history.at(-1);
        const seen = history[Math.max(0, history.length - 1 - lag / 100)];
        history.push(clients.map((client, at) => {
            const destination = client.resolve({
                now, position: current[at], publicKey: keys[at],
                others: keys.map((key, index) => person(key, seen[index])).filter((_, index) => index !== at)
            });
            if (destination) moves[at]++;
            return destination || current[at];
        }));
    }
    return { positions: history.at(-1), moves };
}

test('two people arriving together step clear of each other without drifting away', () => {
    for (const lag of [0, 200, 400]) {
        for (let index = 0; index < 300; index++) {
            const keys = [`peer-${index}`, `peer-${index * 7 + 1000}`];
            const { positions, moves } = arriveTogether(keys, lag);
            const label = `${keys.join(' / ')} at ${lag} ms`;
            assert.ok(apart(...positions), label);
            assert.ok(Math.max(...moves) <= 2, `${label} moved ${moves}`);
            for (const position of positions) {
                assert.ok(Math.hypot(position.x - spawn.x, position.z - spawn.z) <= 7, label);
            }
        }
    }
});

test('a dozen people arriving together all end up apart and near the spawn point', () => {
    for (let round = 0; round < 20; round++) {
        const { positions } = arriveTogether(Array.from({ length: 12 }, (_, at) => `r${round}-${at}`), 200);
        positions.forEach((position, at) => {
            assert.ok(Math.hypot(position.x - spawn.x, position.z - spawn.z) <= 15, `round ${round}`);
            positions.slice(at + 1).forEach((other) => assert.ok(apart(position, other), `round ${round}`));
        });
    }
});

test('someone already settled is left alone while a newcomer steps aside', () => {
    const settled = new ArrivalSeparation();
    settled.arrive(0);
    settled.resolve({ now: 0, position: spawn, publicKey: 'z', others: [] });
    const now = ARRIVAL_WINDOW_MS + 1;
    settled.resolve({ now, position: spawn, publicKey: 'z', others: [] });
    assert.equal(settled.resolve({
        now: now + 100, position: spawn, publicKey: 'z', others: [person('a', spawn)]
    }), null);
});

test('peers discovered late separate by moving exactly one of them', () => {
    const late = ARRIVAL_WINDOW_MS + 60_000;
    const moved = [['a', 'b'], ['b', 'a']].map(([self, other]) => {
        const client = new ArrivalSeparation();
        const input = { position: spawn, publicKey: self, others: [person(other, spawn)] };
        assert.equal(client.resolve({ ...input, now: late }), null, 'waits for the other client first');
        return client.resolve({ ...input, now: late + LATE_OVERLAP_GRACE_MS + 1 }) !== null;
    });
    assert.deepEqual(moved, [true, false]);
});

test('walking up to someone after arriving never moves you', () => {
    const client = new ArrivalSeparation();
    client.arrive(0);
    client.resolve({ now: 0, position: spawn, publicKey: 'a', others: [] });
    const near = { ...spawn, x: 6 };
    for (const now of [ARRIVAL_WINDOW_MS + 1, ARRIVAL_WINDOW_MS + LATE_OVERLAP_GRACE_MS * 2]) {
        assert.equal(client.resolve({ now, position: near, publicKey: 'a', others: [person('b', near)] }), null);
    }
});

test('an unreachable or crowded slot is skipped, and no slot means no move', () => {
    const client = new ArrivalSeparation();
    client.arrive(0);
    const input = { now: 1, position: spawn, publicKey: 'a', others: [person('b', spawn)] };
    assert.equal(client.resolve({ ...input, canReach: () => false }), null);
    const onlyLeft = client.resolve({ ...input, canReach: (from, to) => to.x < from.x - 1 });
    assert.ok(onlyLeft.x < spawn.x);
});

test('presence moves the player only for people it can place in this space', () => {
    let context = { type: 'plaza' };
    const moves = [];
    const scene = { api: {
        getPlayerPose: () => ({ position: { ...spawn }, rotation: { x: 0, y: 0, z: 0 } }),
        getViewMode: () => scene.view,
        setPlayerPosition: (position) => { moves.push(position); return true; }
    } };
    const spaces = { api: { getContext: () => context } };
    const manager = new PresenceManager({ modules: { get: (id) => ({ 'core.scene': scene, 'core.spaces': spaces })[id] || null } });
    manager.localPresence = { publicKey: 'a' };
    manager.avatarEntities.set('b', {});
    const place = (activity, extra = {}) => manager.remotePresences.set('b', { position: spawn, activity, ...extra });

    manager.arrival.arrive(0);
    place({ context: 'personal', owner: 'b' });
    assert.equal(manager._separateArrival(1), false, 'someone in another space');
    place({ context: 'plaza' }, { poseHidden: true });
    assert.equal(manager._separateArrival(2), false, 'someone hiding their pose');
    place({ context: 'plaza' });
    scene.view = 'flatland';
    assert.equal(manager._separateArrival(3), false, 'a canvas view');
    scene.view = 'spatial';
    assert.equal(manager._separateArrival(4), true);
    assert.equal(moves.length, 1);
    assert.ok(apart(moves[0], spawn));
});

test('Walk mode refuses to step through a wall or off the floor, and Fly mode does not care', () => {
    const wall = {
        shape: 'box', solid: true, walkable: false,
        center: { x: 1.5, y: 1.5, z: 0 }, halfSize: { x: 0.1, y: 1.5, z: 4 }
    };
    const scene = {
        walkMode: true, viewMode: 'spatial',
        walkColliders: new Map([['wall', wall]]),
        _gridFloorBounds: { floorEnabled: true, size: 10, tileCount: 10, circular: false }
    };
    const can = (x, z) => SceneModule.canStepTo.call(scene, { x: 0, y: 0, z: 0 }, { x, y: 0, z });
    assert.equal(can(2.5, 0), false, 'through the wall');
    assert.equal(can(-2.5, 0), true, 'open floor');
    assert.equal(can(0, 7), false, 'past the edge of the floor');
    scene.walkMode = false;
    assert.equal(can(2.5, 0), true);
});
