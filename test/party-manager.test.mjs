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
        const endpoint = { publicKey, name, peerId, network, manager: null };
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
            ['core.ui', { api: { showNotification() {} } }]
        ]);
        endpoint.manager = new PartyManager({ modules: { get: (id) => modules.get(id) } });
        return endpoint;
    }

    return { add, deliveries };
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

    for (const endpoint of [leader, joiner, outsider]) endpoint.manager.destroy();
});
