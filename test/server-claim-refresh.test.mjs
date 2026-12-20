// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';

const OWNER = `04${'1'.repeat(128)}`;
const OTHER = `04${'2'.repeat(128)}`;
const SERVER = `04${'a'.repeat(128)}`;
const DAY = 24 * 60 * 60 * 1000;

// A claim's validity is bounded, so a server whose owner never comes back to
// press "Renew" would silently stop being friend-verified on a timer — every
// friend would start seeing an unrecognized-server prompt for a server that
// never changed. These cover the renewal that prevents that, including the
// cases where it must NOT fire.
function createManager({
    ownerPublicKey = OWNER,
    claim = null,
    identityFails = false
} = {}) {
    const calls = [];
    const manager = Object.create(NetworkManager.prototype);
    manager.grid = { modules: { get: () => null } };
    Object.defineProperty(manager, 'crypto', {
        get: () => (ownerPublicKey ? { api: { getPublicKey: () => ownerPublicKey } } : null)
    });
    manager.getServerIdentity = async () => {
        calls.push(['getServerIdentity']);
        if (identityFails) throw new Error('unavailable');
        return { claim: claim ? { claim } : null };
    };
    manager.claimServer = async () => {
        calls.push(['claimServer']);
        return { record: { claim } };
    };
    manager._logDiagnostic = (type, payload) => calls.push(['diagnostic', type, payload?.message]);
    return { manager, calls };
}

function claimFor({ owner = OWNER, issuedAt, validUntil }) {
    return { serverPublicKey: SERVER, ownerPublicKey: owner, generation: 1, issuedAt, validUntil };
}

test('renews a claim that is inside the renewal window', async () => {
    const now = Date.now();
    const { manager, calls } = createManager({
        claim: claimFor({ issuedAt: now - 80 * DAY, validUntil: now + 10 * DAY })
    });
    const result = await manager.refreshOwnedServerClaim({ now });
    assert.ok(result);
    assert.ok(calls.some(([c]) => c === 'claimServer'));
    assert.ok(calls.some(([c, type]) => c === 'diagnostic' && type === 'server-claim-refreshed'));
});

test('renews a claim that has already lapsed', async () => {
    const now = Date.now();
    const { manager, calls } = createManager({
        claim: claimFor({ issuedAt: now - 200 * DAY, validUntil: now - 5 * DAY })
    });
    await manager.refreshOwnedServerClaim({ now });
    assert.ok(calls.some(([c]) => c === 'claimServer'));
    const diagnostic = calls.find(([c, type]) => c === 'diagnostic' && type === 'server-claim-refreshed');
    assert.match(diagnostic[2], /expired/);
});

test('leaves a claim with plenty of life alone', async () => {
    const now = Date.now();
    const { manager, calls } = createManager({
        claim: claimFor({ issuedAt: now - 1 * DAY, validUntil: now + 89 * DAY })
    });
    assert.equal(await manager.refreshOwnedServerClaim({ now }), null);
    assert.ok(!calls.some(([c]) => c === 'claimServer'), 'must not re-sign on every unlock');
});

test('a short-validity claim renews on its own schedule, not only in the last fortnight', async () => {
    const now = Date.now();
    // A 30-day claim with 9 days left is inside a third of its window, even
    // though it is outside the flat 14-day floor's usual case.
    const { manager, calls } = createManager({
        claim: claimFor({ issuedAt: now - 21 * DAY, validUntil: now + 9 * DAY })
    });
    await manager.refreshOwnedServerClaim({ now });
    assert.ok(calls.some(([c]) => c === 'claimServer'));

    // A very long claim still renews only near its end.
    const long = createManager({
        claim: claimFor({ issuedAt: now - 10 * DAY, validUntil: now + 350 * DAY })
    });
    await long.manager.refreshOwnedServerClaim({ now });
    assert.ok(!long.calls.some(([c]) => c === 'claimServer'));
});

test('never renews a claim belonging to another profile', async () => {
    const now = Date.now();
    const { manager, calls } = createManager({
        ownerPublicKey: OWNER,
        claim: claimFor({ owner: OTHER, issuedAt: now - 80 * DAY, validUntil: now + 1 * DAY })
    });
    assert.equal(await manager.refreshOwnedServerClaim({ now }), null);
    assert.ok(!calls.some(([c]) => c === 'claimServer'),
        'signing another profile\'s claim would be both wrong and impossible');
});

test('does nothing when there is no claim, no profile, or no server', async () => {
    const now = Date.now();

    const unclaimed = createManager({ claim: null });
    assert.equal(await unclaimed.manager.refreshOwnedServerClaim({ now }), null);
    assert.ok(!unclaimed.calls.some(([c]) => c === 'claimServer'));

    const locked = createManager({ ownerPublicKey: null, claim: claimFor({ issuedAt: 0, validUntil: 1 }) });
    assert.equal(await locked.manager.refreshOwnedServerClaim({ now }), null);
    assert.deepEqual(locked.calls, [], 'a locked profile must not even ask the backend');

    // Standalone / no backend: the identity read throws and is swallowed.
    const offline = createManager({ identityFails: true });
    assert.equal(await offline.manager.refreshOwnedServerClaim({ now }), null);
    assert.ok(!offline.calls.some(([c]) => c === 'claimServer'));
});

test('a destroyed manager stops mid-flight instead of racing its replacement', async () => {
    const now = Date.now();
    const { manager, calls } = createManager({
        claim: claimFor({ issuedAt: now - 80 * DAY, validUntil: now + 1 * DAY })
    });
    // A reload lands while the identity read is in flight.
    manager.getServerIdentity = async () => {
        calls.push(['getServerIdentity']);
        manager._destroyed = true;
        return { claim: { claim: claimFor({ issuedAt: now - 80 * DAY, validUntil: now + 1 * DAY }) } };
    };
    assert.equal(await manager.refreshOwnedServerClaim({ now }), null);
    assert.ok(!calls.some(([c]) => c === 'claimServer'),
        'a dead manager must not sign and POST alongside its replacement');
});

test('a renewal the backend refuses does not surface as an error', async () => {
    const now = Date.now();
    const { manager, calls } = createManager({
        claim: claimFor({ issuedAt: now - 80 * DAY, validUntil: now + 1 * DAY })
    });
    manager.claimServer = async () => {
        calls.push(['claimServer']);
        // What a renderer that is not the host machine gets back.
        throw new Error('Server ownership can only be changed from this machine');
    };
    assert.equal(await manager.refreshOwnedServerClaim({ now }), null);
    assert.ok(calls.some(([c]) => c === 'claimServer'));
    assert.ok(!calls.some(([c, type]) => c === 'diagnostic' && type === 'server-claim-refreshed'),
        'a refused renewal must not claim success');
});
