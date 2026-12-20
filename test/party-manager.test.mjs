// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { PartyManager } from '../src/modules/core/spaces/PartyManager.js';

function createEventBus(extra = {}) {
    const handlers = new Map();
    return {
        handlers,
        on(event, callback) {
            if (!handlers.has(event)) handlers.set(event, new Set());
            handlers.get(event).add(callback);
        },
        off(event, callback) {
            handlers.get(event)?.delete(callback);
        },
        async emit(event, payload) {
            const results = [];
            for (const callback of handlers.get(event) || []) {
                results.push(await callback(payload));
            }
            return results;
        },
        ...extra
    };
}

function createPartyMesh() {
    const endpoints = new Map();
    const deliveries = [];

    function add(publicKey, name) {
        const peerId = `peer-${publicKey}`;
        const storage = new Map();
        const network = createEventBus();
        const presence = createEventBus();
        const voiceBlocks = new Set();
        const voice = {
            setTransmissionBlocked(reason, blocked) {
                if (blocked) voiceBlocks.add(reason);
                else voiceBlocks.delete(reason);
                return voiceBlocks.has(reason);
            },
            isTransmissionBlocked: (reason) => voiceBlocks.has(reason)
        };
        const endpoint = {
            publicKey,
            name,
            peerId,
            network,
            voice,
            voiceBlocks,
            manager: null
        };
        endpoints.set(publicKey, endpoint);

        network.getPeers = () => Array.from(endpoints.values())
            .filter((candidate) => candidate.publicKey !== publicKey)
            .map((candidate) => ({
                id: candidate.peerId,
                publicKey: candidate.publicKey,
                name: candidate.name
            }));
        network.sendSignedToPeer = async (targetPeerId, type, payload) => {
            const target = Array.from(endpoints.values())
                .find((candidate) => candidate.peerId === targetPeerId);
            if (!target) return false;
            const signed = {
                signer: publicKey,
                signature: `signature:${publicKey}:${type}`,
                data: { type, payload: structuredClone(payload), timestamp: Date.now() }
            };
            deliveries.push({ mode: 'direct', from: publicKey, to: target.publicKey, type });
            await target.network.emit(type, {
                ...structuredClone(signed.data),
                fromPeerId: peerId,
                signer: publicKey,
                signature: signed.signature,
                verified: true
            });
            return signed;
        };
        network.broadcastSigned = async (type, payload) => {
            const signed = {
                signer: publicKey,
                signature: `signature:${publicKey}:${type}`,
                data: { type, payload: structuredClone(payload), timestamp: Date.now() }
            };
            deliveries.push({ mode: 'broadcast', from: publicKey, type });
            for (const target of endpoints.values()) {
                if (target.publicKey === publicKey) continue;
                await target.network.emit(type, {
                    ...structuredClone(signed.data),
                    fromPeerId: peerId,
                    signer: publicKey,
                    signature: signed.signature,
                    verified: true
                });
            }
            return signed;
        };

        const modules = new Map([
            ['core.network', { api: network }],
            ['core.users', { api: { getCurrentUser: () => ({ publicKey, name }) } }],
            ['core.storage', { api: {
                get: (key) => structuredClone(storage.get(key) || null),
                set: (key, value) => storage.set(key, structuredClone(value))
            } }],
            ['core.presence', { api: presence }],
            ['core.voice', { api: voice }],
            ['core.ui', { api: { showNotification() {} } }]
        ]);
        endpoint.manager = new PartyManager({ modules: { get: (id) => modules.get(id) } });
        return endpoint;
    }

    return {
        add,
        deliveries,
        remove(publicKey) {
            return endpoints.delete(publicKey);
        }
    };
}

test('acceptInvite signs the complete join flow and adds the joiner on both sides', async () => {
    const mesh = createPartyMesh();
    const leader = mesh.add('leader-key', 'Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    const outsider = mesh.add('outsider-key', 'Outsider');
    await Promise.all([leader.manager.init(), joiner.manager.init(), outsider.manager.init()]);

    leader.manager.createParty({ id: 'party-secure' });
    assert.equal(await leader.manager.inviteUser('joiner-key'), true);
    const [token] = joiner.manager.pendingInvites.keys();
    assert.ok(token, 'the verified typed invite reaches the intended joiner');

    assert.equal(await joiner.manager.acceptInvite(token), true);
    assert.deepEqual(
        leader.manager.getMembers().map((member) => member.publicKey).sort(),
        ['joiner-key', 'leader-key']
    );
    assert.deepEqual(
        joiner.manager.getMembers().map((member) => member.publicKey).sort(),
        ['joiner-key', 'leader-key']
    );
    assert.ok(mesh.deliveries.some((delivery) => delivery.mode === 'direct'
        && delivery.type === 'party:invite'));
    assert.ok(mesh.deliveries.some((delivery) => delivery.mode === 'direct'
        && delivery.type === 'party:response'));
    assert.ok(mesh.deliveries.some((delivery) => delivery.mode === 'broadcast'
        && delivery.type === 'party:update'));

    for (const endpoint of [leader, joiner, outsider]) endpoint.manager.destroy();
});

test('party state and controls reject forged signers and accept the current leader', async () => {
    const mesh = createPartyMesh();
    const leader = mesh.add('leader-key', 'Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    const outsider = mesh.add('outsider-key', 'Outsider');
    await Promise.all([leader.manager.init(), joiner.manager.init(), outsider.manager.init()]);
    leader.manager.createParty({ id: 'party-secure' });
    await leader.manager.inviteUser('joiner-key');
    await joiner.manager.acceptInvite(joiner.manager.pendingInvites.keys().next().value);

    const forgedParty = joiner.manager.getParty();
    forgedParty.controls.followLeader = false;
    forgedParty.controls.groupMute = true;
    await joiner.network.emit('party:update', {
        type: 'party:update',
        payload: { party: forgedParty, reason: 'forged' },
        fromPeerId: outsider.peerId,
        signer: 'outsider-key',
        signature: 'valid-outsider-signature',
        verified: true
    });
    assert.equal(joiner.manager.getParty().controls.followLeader, true);
    assert.equal(joiner.manager.getParty().controls.groupMute, false);

    await joiner.network.emit('party:update', {
        type: 'party:update',
        payload: { party: forgedParty, reason: 'forwarded-signature' },
        fromPeerId: outsider.peerId,
        signer: 'leader-key',
        signature: 'replayed-leader-signature',
        verified: true
    });
    assert.equal(joiner.manager.getParty().controls.followLeader, true,
        'a leader signature forwarded by the wrong transport peer is rejected');

    leader.manager.party.controls.followLeader = false;
    await leader.manager._broadcastState('leader-update');
    assert.equal(joiner.manager.getParty().controls.followLeader, false,
        'a typed state update from the current leader is accepted');

    await joiner.network.emit('party:controls', {
        type: 'party:controls',
        payload: {
            partyId: 'party-secure',
            controller: 'outsider-key',
            controls: { followLeader: false, groupMute: true, sharedWaypoints: [] }
        },
        fromPeerId: outsider.peerId,
        signer: 'outsider-key',
        signature: 'valid-outsider-signature',
        verified: true
    });
    assert.equal(joiner.manager.getParty().controls.groupMute, false);

    leader.manager.party.controls.groupMute = true;
    await leader.manager._broadcastControls('leader-control');
    assert.equal(joiner.manager.getParty().controls.groupMute, true,
        'an authorized leader control update is accepted');
    assert.equal(
        joiner.voice.isTransmissionBlocked('core.spaces:party-group-mute'),
        true,
        'the remote control applies a Party-scoped transmission block'
    );

    leader.manager.party.controls.groupMute = false;
    await leader.manager._broadcastControls('leader-release');
    assert.equal(
        joiner.voice.isTransmissionBlocked('core.spaces:party-group-mute'),
        false,
        'the remote release removes only the Party-scoped block'
    );

    for (const endpoint of [leader, joiner, outsider]) endpoint.manager.destroy();
});

test('pending invitations are read-only projections and invite targets use the live roster', async () => {
    const mesh = createPartyMesh();
    const leader = mesh.add('leader-key', 'Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    await Promise.all([leader.manager.init(), joiner.manager.init()]);

    leader.manager.createParty({ id: 'party-invites' });
    assert.equal(await leader.manager.inviteUser('joiner-key'), true);

    const incoming = joiner.manager.getPendingInvites();
    const outgoing = leader.manager.getPendingInvites();
    assert.equal(Object.isFrozen(incoming), true);
    assert.equal(Object.isFrozen(incoming[0]), true);
    assert.deepEqual(
        {
            direction: incoming[0].direction,
            partyId: incoming[0].partyId,
            from: incoming[0].from.name,
            memberCount: incoming[0].memberCount
        },
        {
            direction: 'incoming',
            partyId: 'party-invites',
            from: 'Leader',
            memberCount: 1
        }
    );
    assert.equal(outgoing[0].target.name, 'Joiner');
    assert.throws(() => { incoming[0].partyId = 'tampered'; }, TypeError);
    assert.equal(joiner.manager.getPendingInvites()[0].partyId, 'party-invites',
        'callers cannot mutate the manager invite record');

    for (const endpoint of [leader, joiner]) endpoint.manager.destroy();

    let friends = [
        { publicKey: 'friend-key', alias: 'Current Friend' },
        { publicKey: 'offline-key', alias: 'Offline Friend' }
    ];
    const modules = new Map([
        ['core.users', { api: {
            getCurrentUser: () => ({ publicKey: 'self-key', name: 'Me' }),
            getFriends: () => friends,
            getRemoteUsers: () => []
        } }],
        ['core.network', { api: {
            getPeers: () => [
                { id: 'self-peer', publicKey: 'self-key', name: 'Me' },
                { id: 'friend-peer', publicKey: 'friend-key', name: 'Old Peer Name' },
                { id: 'nearby-peer', publicKey: 'nearby-key', name: 'Nearby Person' }
            ]
        } }]
    ]);
    const manager = new PartyManager({ modules: { get: (id) => modules.get(id) } });
    manager.friends = [{ publicKey: 'removed-key', name: 'Removed Friend' }];

    assert.deepEqual(manager.getInviteTargets(), [
        { publicKey: 'friend-key', name: 'Current Friend', isFriend: true },
        { publicKey: 'nearby-key', name: 'Nearby Person', isFriend: false }
    ]);

    friends = [];
    assert.deepEqual(manager.getInviteTargets(), [
        { publicKey: 'nearby-key', name: 'Nearby Person', isFriend: false },
        { publicKey: 'friend-key', name: 'Old Peer Name', isFriend: false }
    ], 'friend removal is reflected without restarting PartyManager');
});

test('a non-leader departure is signed and converges the remaining party roster', async () => {
    const mesh = createPartyMesh();
    const leader = mesh.add('leader-key', 'Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    await Promise.all([leader.manager.init(), joiner.manager.init()]);

    leader.manager.createParty({ id: 'party-leave' });
    await leader.manager.inviteUser('joiner-key');
    await joiner.manager.acceptInvite(joiner.manager.getPendingInvites()[0].token);
    assert.equal(joiner.manager.leaveParty('left'), true);

    // leaveParty remains a synchronous local action; signed transport settles
    // asynchronously so the close button never waits on a disconnected peer.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(joiner.manager.getParty(), null);
    assert.deepEqual(
        leader.manager.getMembers().map((member) => member.publicKey),
        ['leader-key']
    );
    assert.ok(mesh.deliveries.some((delivery) => delivery.mode === 'broadcast'
        && delivery.from === 'joiner-key' && delivery.type === 'party:member-left'));

    for (const endpoint of [leader, joiner]) endpoint.manager.destroy();
});

test('late and reloaded presence sources bind once and release the previous source', async () => {
    const moduleEvents = createEventBus();
    const modules = new Map([
        ['core.users', { api: {
            getCurrentUser: () => ({ publicKey: 'self-key', name: 'Me' }),
            getFriends: () => []
        } }]
    ]);
    const grid = {
        modules: {
            get: (id) => modules.get(id),
            on: moduleEvents.on,
            off: moduleEvents.off
        }
    };
    const manager = new PartyManager(grid);
    await manager.init();
    manager.createParty({ id: 'party-presence' });
    manager._addOrUpdateMember({ publicKey: 'friend-key', name: 'Friend' });
    manager._scheduleEmit = () => {};

    const first = createEventBus();
    modules.set('core.presence', { api: first });
    await moduleEvents.emit('module:loaded', { id: 'core.presence' });
    assert.equal(first.handlers.get('presence-update')?.size, 1);
    await first.emit('presence-update', {
        publicKey: 'friend-key',
        name: 'Friend Online',
        speaking: true,
        audioLevel: 0.7
    });
    assert.equal(manager.party.members.get('friend-key').name, 'Friend Online');
    assert.equal(manager.party.members.get('friend-key').activity.speaking, true);

    const second = createEventBus();
    modules.set('core.presence', { api: second });
    await moduleEvents.emit('module:reloaded', { id: 'core.presence' });
    assert.equal(first.handlers.get('presence-update')?.size || 0, 0);
    assert.equal(first.handlers.get('user-enter')?.size || 0, 0);
    assert.equal(first.handlers.get('user-leave')?.size || 0, 0);
    assert.equal(second.handlers.get('presence-update')?.size, 1);

    await moduleEvents.emit('module:loaded', { id: 'core.presence' });
    assert.equal(second.handlers.get('presence-update')?.size, 1,
        'repeated lifecycle events refresh instead of stacking handlers');
    manager.destroy();
    assert.equal(second.handlers.get('presence-update')?.size || 0, 0);
    assert.equal(moduleEvents.handlers.get('module:loaded')?.size || 0, 0);
    assert.equal(moduleEvents.handlers.get('module:reloaded')?.size || 0, 0);
});

test('Party group mute survives manager reload and leave removes only its voice block', async () => {
    const moduleEvents = createEventBus();
    const blocks = new Set(['test:other-block']);
    const voice = {
        setTransmissionBlocked(reason, blocked) {
            if (blocked) blocks.add(reason);
            else blocks.delete(reason);
            return blocks.has(reason);
        }
    };
    const modules = new Map([
        ['core.users', { api: {
            getCurrentUser: () => ({ publicKey: 'self-key', name: 'Me' }),
            getFriends: () => []
        } }],
        ['core.voice', { api: voice }]
    ]);
    const grid = {
        modules: {
            get: (id) => modules.get(id),
            on: moduleEvents.on,
            off: moduleEvents.off
        }
    };
    const manager = new PartyManager(grid);
    await manager.init();
    manager.createParty({
        id: 'party-muted',
        controls: { followLeader: false, groupMute: true, sharedWaypoints: [] }
    });
    assert.equal(blocks.has('core.spaces:party-group-mute'), true);

    const carried = manager.captureState();
    manager.destroy({ preserveState: true });
    assert.equal(blocks.has('core.spaces:party-group-mute'), true,
        'spaces hot reload keeps the live Party block in place');

    const reloaded = new PartyManager(grid);
    await reloaded.init(carried);
    assert.equal(blocks.has('core.spaces:party-group-mute'), true);
    assert.equal(reloaded.leaveParty('left'), true);
    assert.equal(blocks.has('core.spaces:party-group-mute'), false);
    assert.equal(blocks.has('test:other-block'), true,
        'leaving cannot clear another voice transmission block');
    reloaded.destroy();
});

test('verified leader dissolution revokes pending invitations before they can ghost-join', async () => {
    const mesh = createPartyMesh();
    const leader = mesh.add('leader-key', 'Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    await Promise.all([leader.manager.init(), joiner.manager.init()]);

    leader.manager.createParty({ id: 'party-dissolved' });
    await leader.manager.inviteUser('joiner-key');
    const token = joiner.manager.getPendingInvites()[0].token;
    assert.equal(leader.manager.leaveParty('dissolved'), true);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(joiner.manager.getPendingInvites().length, 0);
    assert.equal(await joiner.manager.acceptInvite(token), false);
    assert.equal(joiner.manager.getParty(), null);
    for (const endpoint of [leader, joiner]) endpoint.manager.destroy();
});

test('successful join consumes same-party invitations and stale accepts cannot reinflate it', async () => {
    const mesh = createPartyMesh();
    const leader = mesh.add('leader-key', 'Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    await Promise.all([leader.manager.init(), joiner.manager.init()]);

    leader.manager.createParty({ id: 'party-one-join' });
    await leader.manager.inviteUser('joiner-key');
    await leader.manager.inviteUser('joiner-key');
    const pending = [...joiner.manager.pendingInvites.values()];
    const stale = structuredClone(pending[1]);
    assert.equal(await joiner.manager.acceptInvite(pending[0].token), true);
    assert.equal(joiner.manager.getPendingInvites().length, 0,
        'joining consumes every invitation for the party');

    const joined = joiner.manager.getParty();
    stale.token = 'stale-same-party-token';
    joiner.manager.pendingInvites.set(stale.token, stale);
    assert.equal(await joiner.manager.acceptInvite(stale.token), false);
    assert.deepEqual(joiner.manager.getParty(), joined,
        'a stale snapshot cannot replace the live joined roster');

    for (const endpoint of [leader, joiner]) endpoint.manager.destroy();
});

test('an unreachable inviter leaves a retryable invite and never installs a local party', async () => {
    const mesh = createPartyMesh();
    const leader = mesh.add('leader-key', 'Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    await Promise.all([leader.manager.init(), joiner.manager.init()]);

    leader.manager.createParty({ id: 'party-unreachable' });
    await leader.manager.inviteUser('joiner-key');
    const token = joiner.manager.getPendingInvites()[0].token;
    mesh.remove('leader-key');

    assert.equal(await joiner.manager.acceptInvite(token), false);
    assert.equal(joiner.manager.getParty(), null);
    assert.deepEqual(
        {
            count: joiner.manager.getPendingInvites().length,
            accepting: joiner.manager.getPendingInvites()[0].accepting,
            error: joiner.manager.getPendingInvites()[0].acceptError
        },
        { count: 1, accepting: false, error: 'unreachable' }
    );

    for (const endpoint of [leader, joiner]) endpoint.manager.destroy();
});

test('a missed dissolution is answered with a signed rejection instead of a ghost join', async () => {
    const mesh = createPartyMesh();
    const leader = mesh.add('leader-key', 'Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    await Promise.all([leader.manager.init(), joiner.manager.init()]);

    leader.manager.createParty({ id: 'party-missed-dissolve' });
    await leader.manager.inviteUser('joiner-key');
    const token = joiner.manager.getPendingInvites()[0].token;
    const broadcast = leader.network.broadcastSigned;
    leader.network.broadcastSigned = async (type, payload) => {
        if (type === 'party:update' && payload?.dissolved) {
            return {
                signer: 'leader-key',
                signature: 'missed-dissolution',
                data: { type, payload: structuredClone(payload), timestamp: Date.now() }
            };
        }
        return await broadcast(type, payload);
    };

    leader.manager.leaveParty('dissolved');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(joiner.manager.getPendingInvites().length, 1,
        'the test intentionally drops the dissolution update');
    assert.equal(await joiner.manager.acceptInvite(token), false);
    assert.equal(joiner.manager.getParty(), null);
    assert.equal(joiner.manager.getPendingInvites().length, 0,
        'the former leader explicitly rejects the stale invitation');

    for (const endpoint of [leader, joiner]) endpoint.manager.destroy();
});

test('a dissolution arriving before an older join confirmation cancels the pending join', async () => {
    const mesh = createPartyMesh();
    const leader = mesh.add('leader-key', 'Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    await Promise.all([leader.manager.init(), joiner.manager.init()]);

    leader.manager.createParty({ id: 'party-reordered-dissolve' });
    await leader.manager.inviteUser('joiner-key');
    const token = joiner.manager.getPendingInvites()[0].token;
    const broadcast = leader.network.broadcastSigned;
    let heldUpdate = null;
    leader.network.broadcastSigned = async (type, payload) => {
        if (type === 'party:update' && payload?.reason === 'member-joined') {
            const timestamp = Date.now();
            const signature = 'held-member-state';
            heldUpdate = {
                type,
                payload: structuredClone(payload),
                timestamp,
                fromPeerId: leader.peerId,
                signer: leader.publicKey,
                signature,
                verified: true
            };
            return {
                signer: leader.publicKey,
                signature,
                data: { type, payload: structuredClone(payload), timestamp }
            };
        }
        return await broadcast(type, payload);
    };

    const accepting = joiner.manager.acceptInvite(token);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(heldUpdate, 'the leader confirmation is deliberately held back');
    assert.equal(joiner.manager.getParty(), null,
        'sending the response alone is not local membership');

    leader.manager.leaveParty('dissolved');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await accepting, false);
    assert.equal(joiner.manager.getPendingInvites().length, 0);
    await joiner.network.emit('party:update', heldUpdate);
    assert.equal(joiner.manager.getParty(), null,
        'an older leader state cannot revive a join after dissolution');

    for (const endpoint of [leader, joiner]) endpoint.manager.destroy();
});

test('a timed-out confirmation remains retryable and succeeds only after leader state arrives', async () => {
    const mesh = createPartyMesh();
    const leader = mesh.add('leader-key', 'Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    await Promise.all([leader.manager.init(), joiner.manager.init()]);

    leader.manager.createParty({ id: 'party-retry' });
    await leader.manager.inviteUser('joiner-key');
    const token = joiner.manager.getPendingInvites()[0].token;
    joiner.manager.acceptTimeoutMs = 5;
    const broadcast = leader.network.broadcastSigned;
    let dropFirstConfirmation = true;
    leader.network.broadcastSigned = async (type, payload) => {
        if (dropFirstConfirmation && type === 'party:update'
            && payload?.reason === 'member-joined') {
            dropFirstConfirmation = false;
            return {
                signer: leader.publicKey,
                signature: 'dropped-confirmation',
                data: { type, payload: structuredClone(payload), timestamp: Date.now() }
            };
        }
        return await broadcast(type, payload);
    };

    assert.equal(await joiner.manager.acceptInvite(token), false);
    assert.equal(joiner.manager.getParty(), null);
    assert.equal(joiner.manager.getPendingInvites()[0].acceptError, 'timeout');

    joiner.manager.acceptTimeoutMs = 100;
    assert.equal(await joiner.manager.acceptInvite(token), true,
        'the leader rebroadcasts state for an already admitted signed retry');
    assert.equal(joiner.manager.getParty().id, 'party-retry');
    assert.equal(joiner.manager.getPendingInvites().length, 0);

    for (const endpoint of [leader, joiner]) endpoint.manager.destroy();
});

test('declining after a lost confirmation withdraws the leader-side admission', async () => {
    const mesh = createPartyMesh();
    const leader = mesh.add('leader-key', 'Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    await Promise.all([leader.manager.init(), joiner.manager.init()]);

    leader.manager.createParty({ id: 'party-withdraw' });
    await leader.manager.inviteUser('joiner-key');
    const token = joiner.manager.getPendingInvites()[0].token;
    joiner.manager.acceptTimeoutMs = 5;
    const broadcast = leader.network.broadcastSigned;
    leader.network.broadcastSigned = async (type, payload) => {
        if (type === 'party:update' && payload?.reason === 'member-joined') {
            return {
                signer: leader.publicKey,
                signature: 'lost-member-confirmation',
                data: { type, payload: structuredClone(payload), timestamp: Date.now() }
            };
        }
        return await broadcast(type, payload);
    };

    assert.equal(await joiner.manager.acceptInvite(token), false);
    assert.equal(joiner.manager.getParty(), null);
    assert.deepEqual(
        leader.manager.getMembers().map((member) => member.publicKey).sort(),
        ['joiner-key', 'leader-key'],
        'the leader admitted the signed join before its confirmation was lost'
    );

    assert.equal(await joiner.manager.declineInvite(token, 'declined'), true);
    assert.deepEqual(
        leader.manager.getMembers().map((member) => member.publicKey),
        ['leader-key'],
        'the signed token-bound withdrawal removes the ghost admission'
    );
    assert.equal(leader.manager._admittedInvites.has(token), false);
    assert.equal(joiner.manager.getPendingInvites().length, 0);
    assert.ok(mesh.deliveries.some((delivery) => delivery.mode === 'broadcast'
        && delivery.from === 'leader-key' && delivery.type === 'party:update'),
    'the leader rebroadcasts the corrected authoritative roster');

    for (const endpoint of [leader, joiner]) endpoint.manager.destroy();
});

test('only one cross-party acceptance can be pending at a time', async () => {
    const mesh = createPartyMesh();
    const firstLeader = mesh.add('first-leader-key', 'First Leader');
    const secondLeader = mesh.add('second-leader-key', 'Second Leader');
    const joiner = mesh.add('joiner-key', 'Joiner');
    await Promise.all([
        firstLeader.manager.init(),
        secondLeader.manager.init(),
        joiner.manager.init()
    ]);

    firstLeader.manager.createParty({ id: 'party-first' });
    secondLeader.manager.createParty({ id: 'party-second' });
    await firstLeader.manager.inviteUser('joiner-key');
    await secondLeader.manager.inviteUser('joiner-key');
    const invites = joiner.manager.getPendingInvites();
    const firstToken = invites.find((invite) => invite.partyId === 'party-first').token;
    const secondToken = invites.find((invite) => invite.partyId === 'party-second').token;

    const broadcast = firstLeader.network.broadcastSigned;
    let heldUpdate = null;
    firstLeader.network.broadcastSigned = async (type, payload) => {
        if (type === 'party:update' && payload?.reason === 'member-joined') {
            const timestamp = Date.now();
            const signature = 'held-first-party-confirmation';
            heldUpdate = {
                type,
                payload: structuredClone(payload),
                timestamp,
                fromPeerId: firstLeader.peerId,
                signer: firstLeader.publicKey,
                signature,
                verified: true
            };
            return {
                signer: firstLeader.publicKey,
                signature,
                data: { type, payload: structuredClone(payload), timestamp }
            };
        }
        return await broadcast(type, payload);
    };

    const firstAccept = joiner.manager.acceptInvite(firstToken);
    assert.equal(await joiner.manager.acceptInvite(secondToken), false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(heldUpdate, 'the first leader confirmation remains pending');
    assert.deepEqual(
        secondLeader.manager.getMembers().map((member) => member.publicKey),
        ['second-leader-key'],
        'the blocked second acceptance never admits a second remote roster'
    );
    assert.equal(
        mesh.deliveries.filter((delivery) => delivery.mode === 'direct'
            && delivery.from === 'joiner-key'
            && delivery.type === 'party:response').length,
        1,
        'only the first party receives an acceptance response'
    );

    await joiner.network.emit('party:update', heldUpdate);
    assert.equal(await firstAccept, true);
    assert.equal(joiner.manager.getParty().id, 'party-first');
    assert.equal(joiner.manager.getPendingInvites()
        .some((invite) => invite.token === secondToken), true);

    for (const endpoint of [firstLeader, secondLeader, joiner]) {
        endpoint.manager.destroy();
    }
});

test('permanent destroy clears live Party state while reload destroy preserves it', async () => {
    const moduleEvents = createEventBus();
    const blocks = new Set();
    const modules = new Map([
        ['core.users', { api: {
            getCurrentUser: () => ({ publicKey: 'self-key', name: 'Me' }),
            getFriends: () => []
        } }],
        ['core.voice', { api: {
            setTransmissionBlocked(reason, blocked) {
                if (blocked) blocks.add(reason);
                else blocks.delete(reason);
            }
        } }]
    ]);
    const grid = {
        modules: {
            get: (id) => modules.get(id),
            on: moduleEvents.on,
            off: moduleEvents.off
        }
    };
    const manager = new PartyManager(grid);
    await manager.init();
    manager.createParty({
        id: 'party-destroy',
        controls: { followLeader: false, groupMute: true, sharedWaypoints: [] }
    });
    manager.pendingInvites.set('pending-token', {
        token: 'pending-token',
        direction: 'incoming',
        party: manager.getParty(),
        from: { publicKey: 'self-key', name: 'Me' }
    });
    const listener = () => {};
    manager.on('party:update', listener);
    const state = manager.captureState();
    manager.destroy({ preserveState: true });
    assert.ok(state.party);
    assert.equal(state.pendingInvites.size, 1);
    assert.equal(state.eventListeners.get('party:update').has(listener), true);
    assert.equal(blocks.has('core.spaces:party-group-mute'), true);

    const reloaded = new PartyManager(grid);
    await reloaded.init(state);
    reloaded.destroy();
    assert.equal(reloaded.party, null);
    assert.equal(reloaded.pendingInvites.size, 0);
    assert.equal(reloaded.eventListeners.size, 0);
    assert.equal(blocks.has('core.spaces:party-group-mute'), false);
});
