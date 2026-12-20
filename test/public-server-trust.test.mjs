// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    TRUST_STATES,
    findServerPin,
    buildServerPin,
    evaluateServerTrust,
    formatFingerprint,
    formatOwnerKey,
    isAutomaticTrustState,
    looksPrivateLiteral,
    isHardStopTrustState,
    parsePairingInvite,
    updateServerPin
} from '../src/modules/core/network/PublicServerTrust.js';

const FRIEND = `04${'1'.repeat(128)}`;
const STRANGER = `04${'2'.repeat(128)}`;
const ENEMY = `04${'3'.repeat(128)}`;
const SERVER_KEY = `04${'a'.repeat(128)}`;
const FINGERPRINT = 'b'.repeat(64);

function summary(overrides = {}) {
    return {
        serverPublicKey: SERVER_KEY,
        fingerprint: FINGERPRINT,
        ownerPublicKey: FRIEND,
        claimState: 'valid',
        generation: 1,
        validUntil: Date.now() + 60_000,
        rotations: [],
        ...overrides
    };
}

test('a new friend-owned server with a valid claim still asks', () => {
    const decision = evaluateServerTrust(summary(), {
        friendKeys: [FRIEND],
        peerNames: { [FRIEND]: 'Ada' }
    });
    assert.equal(decision.state, TRUST_STATES.VERIFIED_FRIEND);
    assert.equal(decision.canConnect, true);
    assert.equal(decision.requiresConfirmation, true);
    assert.equal(isAutomaticTrustState(decision.state), false);
    assert.match(decision.title, /Ada/);
});

test('a non-friend owner requires explicit confirmation and shows the fingerprint', () => {
    const decision = evaluateServerTrust(summary({ ownerPublicKey: STRANGER }), {
        friendKeys: [FRIEND]
    });
    assert.equal(decision.state, TRUST_STATES.UNCLAIMED);
    assert.equal(decision.canConnect, true);
    assert.equal(decision.requiresConfirmation, true);
    assert.match(decision.detail, new RegExp(formatFingerprint(FINGERPRINT)));
    assert.equal(isAutomaticTrustState(decision.state), false);
});

test('an unclaimed server requires confirmation', () => {
    const decision = evaluateServerTrust(
        summary({ ownerPublicKey: null, claimState: 'unclaimed', generation: null }),
        { friendKeys: [FRIEND] }
    );
    assert.equal(decision.state, TRUST_STATES.UNCLAIMED);
    assert.equal(decision.requiresConfirmation, true);
    assert.match(decision.detail, /does not claim an owner/);
});

test('a pin makes a non-friend server previously trusted', () => {
    const pin = buildServerPin(summary({ ownerPublicKey: STRANGER }), { address: '203.0.113.20:4312' });
    const decision = evaluateServerTrust(summary({ ownerPublicKey: STRANGER }), {
        friendKeys: [FRIEND],
        pin
    });
    assert.equal(decision.state, TRUST_STATES.PREVIOUSLY_TRUSTED);
    assert.equal(decision.canConnect, true);
    assert.equal(isAutomaticTrustState(decision.state), true);
});

test('a blocked owner is refused outright, even with a pin', () => {
    const pin = buildServerPin(summary({ ownerPublicKey: ENEMY }));
    const decision = evaluateServerTrust(summary({ ownerPublicKey: ENEMY }), {
        friendKeys: [ENEMY],
        blockedKeys: [ENEMY],
        pin
    });
    assert.equal(decision.state, TRUST_STATES.BLOCKED);
    assert.equal(decision.canConnect, false);
    assert.equal(isHardStopTrustState(decision.state), true);
});

test('a changed owner on a pinned server is a hard stop', () => {
    const pin = buildServerPin(summary({ ownerPublicKey: FRIEND }));
    const decision = evaluateServerTrust(
        summary({ ownerPublicKey: STRANGER, generation: 2 }),
        { friendKeys: [FRIEND, STRANGER], pin }
    );
    assert.equal(decision.state, TRUST_STATES.OWNERSHIP_CHANGED);
    assert.equal(decision.canConnect, false);
    assert.equal(isHardStopTrustState(decision.state), true);
    // Even a friend inheriting the server must not connect silently.
    assert.match(decision.detail, /Forget the saved server/);
});

test('a pinned server that drops its owner is a hard stop', () => {
    const pin = buildServerPin(summary());
    const decision = evaluateServerTrust(
        summary({ ownerPublicKey: null, claimState: 'unclaimed', generation: null }),
        { friendKeys: [FRIEND], pin }
    );
    assert.equal(decision.state, TRUST_STATES.OWNERSHIP_CHANGED);
    assert.equal(decision.canConnect, false);
});

test('a rolled-back ownership generation is a hard stop', () => {
    const pin = buildServerPin(summary({ generation: 3 }));
    const decision = evaluateServerTrust(summary({ generation: 2 }), {
        friendKeys: [FRIEND],
        pin
    });
    assert.equal(decision.state, TRUST_STATES.OWNERSHIP_CHANGED);
    assert.match(decision.detail, /older ownership claim/);
});

test('a moving-forward generation on the same owner still connects', () => {
    const pin = buildServerPin(summary({ generation: 1 }));
    const decision = evaluateServerTrust(summary({ generation: 2 }), {
        friendKeys: [FRIEND],
        pin
    });
    assert.equal(decision.state, TRUST_STATES.PREVIOUSLY_TRUSTED);
});

test('an unverifiable claim is refused rather than downgraded', () => {
    const decision = evaluateServerTrust(summary({ claimState: 'invalid' }), {
        friendKeys: [FRIEND]
    });
    assert.equal(decision.state, TRUST_STATES.INVALID_CLAIM);
    assert.equal(decision.canConnect, false);
    assert.equal(isHardStopTrustState(decision.state), true);
});

test('an expired claim never counts as friend-verified', () => {
    const decision = evaluateServerTrust(summary({ claimState: 'expired' }), {
        friendKeys: [FRIEND],
        peerNames: { [FRIEND]: 'Ada' }
    });
    assert.equal(decision.state, TRUST_STATES.UNCLAIMED);
    assert.equal(decision.requiresConfirmation, true);
    assert.match(decision.title, /Expired/);
});

test('a removed friend keeps the claim but loses automatic trust', () => {
    // Friend removed: no pin, no friend key. The claim is still valid, so
    // the server is offered — with confirmation, not silently.
    const decision = evaluateServerTrust(summary(), { friendKeys: [] });
    assert.equal(decision.state, TRUST_STATES.UNCLAIMED);
    assert.equal(decision.requiresConfirmation, true);

    // With a pin it stays connectable without a fresh prompt.
    const pinned = evaluateServerTrust(summary(), {
        friendKeys: [],
        pin: buildServerPin(summary())
    });
    assert.equal(pinned.state, TRUST_STATES.PREVIOUSLY_TRUSTED);
});

test('an invite pairs an unclaimed server without a fingerprint prompt', () => {
    const decision = evaluateServerTrust(
        summary({ ownerPublicKey: null, claimState: 'unclaimed', generation: null }),
        { invited: true }
    );
    assert.equal(decision.state, TRUST_STATES.UNCLAIMED);
    assert.equal(decision.canConnect, true);
    assert.equal(decision.requiresConfirmation, false);
    assert.match(decision.detail, /one-time invite/);
});

test('an invite does not override a block or an ownership change', () => {
    const blocked = evaluateServerTrust(summary({ ownerPublicKey: ENEMY }), {
        blockedKeys: [ENEMY],
        invited: true
    });
    assert.equal(blocked.state, TRUST_STATES.BLOCKED);

    const changed = evaluateServerTrust(summary({ ownerPublicKey: STRANGER }), {
        pin: buildServerPin(summary({ ownerPublicKey: FRIEND })),
        invited: true
    });
    assert.equal(changed.state, TRUST_STATES.OWNERSHIP_CHANGED);
});

// A trust decision is only as good as its behavior on input it did not
// expect. None of these may reach a state that connects without asking.
test('malformed or hostile input never reaches an automatic trust state', () => {
    const base = summary();
    const cases = [
        ['missing claimState', { ...base, claimState: undefined }, { friendKeys: [FRIEND] }],
        ['null owner with null friend key', { ...base, ownerPublicKey: null }, { friendKeys: [null] }],
        ['undefined owner', { ...base, ownerPublicKey: undefined }, { friendKeys: [undefined] }],
        ['empty-string owner', { ...base, ownerPublicKey: '' }, { friendKeys: [''] }],
        ['inherited peer name', base, { friendKeys: [], peerNames: { __proto__: { [FRIEND]: 'Ada' } } }],
        ['owner named constructor', { ...base, ownerPublicKey: 'constructor' }, { friendKeys: [] }],
        ['no summary', null, { friendKeys: [FRIEND] }],
        ['empty summary', {}, { friendKeys: [FRIEND] }],
        ['claimState unclaimed but owner set', { ...base, claimState: 'unclaimed' }, { friendKeys: [FRIEND] }]
    ];
    for (const [label, input, context] of cases) {
        const decision = evaluateServerTrust(input, context);
        assert.equal(isAutomaticTrustState(decision.state), false,
            `${label} must not connect without asking (got ${decision.state})`);
    }

    // The control: a genuine friend-owned valid claim still connects, so the
    // assertions above are not passing because everything is refused.
    assert.equal(evaluateServerTrust(base, { friendKeys: [FRIEND] }).state,
        TRUST_STATES.VERIFIED_FRIEND);
});

test('an inherited peer name does not become a display name', () => {
    const decision = evaluateServerTrust(summary(), {
        friendKeys: [FRIEND],
        peerNames: { __proto__: { [FRIEND]: 'Attacker' } }
    });
    assert.equal(decision.ownerName, null);
    assert.ok(!decision.title.includes('Attacker'));
});

test('a server with no identity at all is refused', () => {
    const decision = evaluateServerTrust(null, { friendKeys: [FRIEND] });
    assert.equal(decision.state, TRUST_STATES.INVALID_CLAIM);
    assert.equal(decision.canConnect, false);
});

test('pins carry identity and address history, never secrets', () => {
    const pin = buildServerPin(summary(), { address: 'grid.example.com:4312', label: 'Ada\'s box' });
    assert.deepEqual(Object.keys(pin).sort(), [
        'addresses', 'fingerprint', 'firstTrustedAt', 'generation',
        'label', 'lastConnectedAt', 'ownerPublicKey', 'serverPublicKey'
    ]);
    assert.deepEqual(pin.addresses, ['grid.example.com:4312']);

    const moved = updateServerPin(pin, summary({ generation: 2 }), { address: '203.0.113.20:4312' });
    assert.deepEqual(moved.addresses, ['203.0.113.20:4312', 'grid.example.com:4312']);
    assert.equal(moved.generation, 2);
    assert.equal(moved.firstTrustedAt, pin.firstTrustedAt);

    // Re-connecting from a known address moves it to the front without
    // duplicating it, and the history stays bounded.
    let bounded = moved;
    for (let i = 0; i < 12; i += 1) {
        bounded = updateServerPin(bounded, summary(), { address: `host-${i}.example:4312` });
    }
    assert.equal(bounded.addresses.length, 8);
    const again = updateServerPin(bounded, summary(), { address: bounded.addresses[3] });
    assert.equal(again.addresses.length, 8);
    assert.equal(new Set(again.addresses).size, 8);
});

test('a pin never lets a stale generation outrank a newer one', () => {
    const pin = buildServerPin(summary({ generation: 4 }));
    const stale = updateServerPin(pin, summary({ generation: 2 }));
    assert.equal(stale.generation, 4);
});

test('fingerprint and owner-key rendering are stable and short', () => {
    assert.equal(formatFingerprint('a'.repeat(64)), 'AAAA-AAAA-AAAA-AAAA-AAAA');
    assert.equal(formatFingerprint('short'), '');
    assert.equal(formatOwnerKey(FRIEND), '0411111111…111111');
    assert.equal(formatOwnerKey(null), '');
});

test('parses well-formed pairing invites and rejects malformed ones', () => {
    const parsed = parsePairingInvite(
        `grid://connect?host=203.0.113.20&port=4312&key=${FINGERPRINT}&token=abcdefghijklmnop`);
    assert.deepEqual(parsed, {
        address: '203.0.113.20:4312',
        fingerprint: FINGERPRINT,
        token: 'abcdefghijklmnop'
    });

    const named = parsePairingInvite('grid://connect?host=grid.example.com');
    assert.equal(named.address, 'grid.example.com');
    assert.equal(named.token, null);

    const v6 = parsePairingInvite('grid://connect?host=2001%3Adb8%3A%3A20&port=4312');
    assert.equal(v6.address, '[2001:db8::20]:4312');

    assert.equal(parsePairingInvite('https://evil.example/connect?host=x'), null);
    assert.equal(parsePairingInvite('grid://connect?port=4312'), null);
    assert.equal(parsePairingInvite('grid://connect?host=a&port=99999x'), null);
    assert.equal(parsePairingInvite(`grid://connect?host=a&key=nothex`), null);
    assert.equal(parsePairingInvite('grid://connect?host=a&token=short'), null);
    assert.equal(parsePairingInvite('grid://connect?host=a&token=has spaces and more'), null);
    assert.equal(parsePairingInvite(''), null);
    assert.equal(parsePairingInvite(null), null);
});

// A pin is keyed by the identity that was current when it was made. After a
// rotation the server presents a NEW key plus the signed links proving the
// old one authorised it — so a lookup by the new key alone would report a
// server the user has trusted for months as unrecognized, which is exactly
// what the rotation chain exists to prevent.
test('a pin is found through a verified rotation chain', () => {
    const OLD = `04${'a'.repeat(128)}`;
    const MID = `04${'b'.repeat(128)}`;
    const NEW = `04${'c'.repeat(128)}`;
    const pin = buildServerPin({ ...summary(), serverPublicKey: OLD });

    // Direct hit still works.
    assert.equal(findServerPin([pin], { serverPublicKey: OLD }), pin);

    // One rotation.
    assert.equal(
        findServerPin([pin], {
            serverPublicKey: MID,
            rotations: [{ oldServerPublicKey: OLD, newServerPublicKey: MID }]
        }),
        pin);

    // Two rotations, pin at the very start.
    assert.equal(
        findServerPin([pin], {
            serverPublicKey: NEW,
            rotations: [
                { oldServerPublicKey: OLD, newServerPublicKey: MID },
                { oldServerPublicKey: MID, newServerPublicKey: NEW }
            ]
        }),
        pin);

    // A pin mid-chain resolves too.
    const midPin = buildServerPin({ ...summary(), serverPublicKey: MID });
    assert.equal(
        findServerPin([midPin], {
            serverPublicKey: NEW,
            rotations: [
                { oldServerPublicKey: OLD, newServerPublicKey: MID },
                { oldServerPublicKey: MID, newServerPublicKey: NEW }
            ]
        }),
        midPin);
});

test('an unrelated key is never resolved by a rotation chain', () => {
    const OLD = `04${'a'.repeat(128)}`;
    const NEW = `04${'c'.repeat(128)}`;
    const STRANGER = `04${'d'.repeat(128)}`;
    const pin = buildServerPin({ ...summary(), serverPublicKey: STRANGER });
    assert.equal(
        findServerPin([pin], {
            serverPublicKey: NEW,
            rotations: [{ oldServerPublicKey: OLD, newServerPublicKey: NEW }]
        }),
        null);

    // No chain, no match, and malformed input is simply a miss.
    assert.equal(findServerPin([pin], { serverPublicKey: NEW }), null);
    assert.equal(findServerPin([pin], { serverPublicKey: NEW, rotations: 'nope' }), null);
    assert.equal(findServerPin(null, { serverPublicKey: NEW }), null);
    assert.equal(findServerPin([pin], null), null);
});

test('a cyclic rotation chain terminates instead of hanging', () => {
    const A = `04${'a'.repeat(128)}`;
    const B = `04${'b'.repeat(128)}`;
    const pin = buildServerPin({ ...summary(), serverPublicKey: A });
    // A -> B -> A. Nothing leads to the presented key, so this must simply
    // return null rather than loop.
    assert.equal(
        findServerPin([pin], {
            serverPublicKey: `04${'f'.repeat(128)}`,
            rotations: [
                { oldServerPublicKey: A, newServerPublicKey: B },
                { oldServerPublicKey: B, newServerPublicKey: A }
            ]
        }),
        null);
});

test('looksPrivateLiteral routes only genuine private literals to the LAN path', () => {
    for (const address of [
        '127.0.0.1', '10.0.0.1', '192.168.1.1', '172.16.0.1', '172.31.255.255',
        '100.64.0.1', '169.254.1.1', '[::1]', '[fd7a:115c::1]', '[fe80::1]',
        '192.168.1.1:312', '[fd00::1]:4312'
    ]) {
        assert.equal(looksPrivateLiteral(address), true, `${address} is private`);
    }
    for (const address of [
        '8.8.8.8', '172.32.0.1', '100.128.0.1', 'grid.example.com',
        '[2606:4700::1111]', 'grid.example.com:4312',
        // Not addresses at all: calling these private would send them down the
        // LAN path to fail with an unrelated message.
        '192.168.999.999', '10.0.0.256', '999.999.999.999', '192.168.1'
    ]) {
        assert.equal(looksPrivateLiteral(address), false, `${address} is not a private literal`);
    }
});

test('pairing invites accept exactly one shape and reject paths', () => {
    const key = 'a'.repeat(64);
    assert.ok(parsePairingInvite(`grid://connect?host=203.0.113.20&key=${key}`));

    // Anything but the exact `grid://connect?` prefix is refused. The literal
    // prefix check is the real gate here — the hostname/path checks inside
    // are belt and braces for anyone who loosens it later.
    for (const link of [
        `grid://connect/anything?host=203.0.113.20&key=${key}`,
        `grid://connect/?host=203.0.113.20&key=${key}`,
        'grid://elsewhere?host=203.0.113.20',
        'grid://connect#host=203.0.113.20',
        'GRID://connect?host=203.0.113.20'
    ]) {
        assert.equal(parsePairingInvite(link), null, `${link} must be refused`);
    }
});
