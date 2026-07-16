import assert from 'node:assert/strict';
import test from 'node:test';

import { DirectMessageManager } from '../src/modules/core/chat/DirectMessageManager.js';
import { RoomChatManager } from '../src/modules/core/network/RoomChatManager.js';
import { CryptoManager } from '../src/modules/core/crypto/CryptoManager.js';

function eventBusApi(extra = {}) {
    const handlers = new Map();
    return {
        handlers,
        on(event, callback) { handlers.set(event, callback); },
        off(event, callback) {
            if (handlers.get(event) === callback) handlers.delete(event);
        },
        ...extra
    };
}

test('crypto signatures verify the original envelope and reject tampering', async () => {
    const cryptoManager = new CryptoManager({ modules: { get: () => null } });
    await cryptoManager.generateKeyPair();
    const signed = await cryptoManager.sign({
        type: 'direct-chat',
        payload: { text: 'hello', from: 'a', to: 'b' },
        timestamp: 42
    });

    assert.equal(await cryptoManager.verify(signed), true);
    assert.equal(await cryptoManager.verify({
        ...signed,
        data: { ...signed.data, payload: { ...signed.data.payload, text: 'changed' } }
    }), false);
});

test('direct messages use signed transport, reject unsigned input, and persist signatures', async () => {
    const files = new Map();
    const peer = { id: 'peer-1', publicKey: 'peer-key', name: 'Peer' };
    const networkApi = eventBusApi({
        getPeers: () => [peer],
        async sendSignedToPeer(peerId, type, payload) {
            assert.equal(peerId, peer.id);
            assert.equal(type, 'direct-chat');
            return {
                signer: 'own-key',
                signature: 'out-signature',
                data: { type, payload, timestamp: payload.timestamp + 1 }
            };
        }
    });
    const modules = new Map([
        ['core.network', { api: networkApi }],
        ['core.users', { api: { getPublicKey: () => 'own-key' } }],
        ['core.crypto', { api: {
            verify: async ({ data, signature, signer }) =>
                data?.type === 'direct-chat' && Boolean(signature) && Boolean(signer)
        } }],
        ['core.storage', { api: {
            get: () => null,
            readFile: async (filename) => structuredClone(files.get(filename) || null),
            saveFile: async (filename, value) => files.set(filename, structuredClone(value))
        } }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const manager = new DirectMessageManager({ modules: { get: (id) => modules.get(id) } });
    await manager.init();

    const outgoing = await manager.sendDirectMessage('peer-key', 'hello');
    assert.equal(outgoing.verified, true);
    assert.equal(outgoing.signature, 'out-signature');

    const receive = networkApi.handlers.get('direct-chat');
    receive({
        verified: false,
        signer: 'peer-key',
        payload: { id: 'bad', from: 'peer-key', to: 'own-key', text: 'forged' }
    });
    receive({
        verified: true,
        signer: 'peer-key',
        signature: 'in-signature',
        timestamp: Date.now(),
        fromPeerId: 'peer-1',
        payload: {
            id: 'incoming',
            from: 'peer-key',
            to: 'own-key',
            text: 'authenticated',
            timestamp: Date.now()
        }
    });

    const thread = manager.getThread('peer-key');
    assert.equal(thread.length, 2);
    assert.equal(thread[1].text, 'authenticated');
    assert.equal(thread[1].signature, 'in-signature');
    await manager.destroy();
    assert.equal(files.get('direct_messages.json').threads[0][1].length, 2);

    const reopened = new DirectMessageManager({ modules: { get: (id) => modules.get(id) } });
    await reopened.init();
    assert.equal(reopened.getThread('peer-key').length, 2);
    assert.equal(reopened.getThread('peer-key')[1].verified, true);
});

test('room chat broadcasts and accepts only signed room deltas', async () => {
    const broadcasts = [];
    const stored = new Map();
    const networkApi = eventBusApi({
        getConnectionStatus: () => 'connected',
        async broadcastSigned(type, payload) {
            broadcasts.push({ type, payload });
            return {
                signer: 'own-key',
                signature: 'room-signature',
                data: { type, payload, timestamp: Date.now() }
            };
        }
    });
    const modules = new Map([
        ['core.network', { api: networkApi, manager: { blockedPeers: new Set() } }],
        ['core.storage', { api: {
            get: (key) => structuredClone(stored.get(key) || null),
            set: (key, value) => stored.set(key, structuredClone(value)),
            saveFile: async () => ({ success: true })
        } }],
        ['core.crypto', { api: { verify: async ({ signature, signer }) =>
            Boolean(signature) && Boolean(signer) } }],
        ['core.users', { api: { getCurrentUser: () => ({
            id: 'own-id', publicKey: 'own-key', name: 'Own User', color: '#fff'
        }) } }],
        ['core.presence', { api: { getLocalPresence: () => ({ status: 'active' }) } }],
        ['core.spaces', { api: { getContext: () => ({ spaceId: 'room-one' }) } }]
    ]);
    const manager = new RoomChatManager({ modules: { get: (id) => modules.get(id) } });
    await manager.init();

    const outgoing = manager.sendMessage('signed room hello');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(broadcasts[0].type, 'room-chat');
    assert.equal(outgoing.authentication.verified, true);
    assert.equal(outgoing.authentication.signature, 'room-signature');

    const receive = networkApi.handlers.get('room-chat');
    const remoteMessage = {
        id: 'remote-message',
        roomId: 'room-one',
        text: 'remote signed room hello',
        createdAt: Date.now(),
        author: { id: 'remote-id', publicKey: 'remote-key', name: 'Remote' }
    };
    receive({ verified: false, payload: { delta: { kind: 'message', message: remoteMessage } } });
    assert.equal(manager.getRoomState('room-one').messages.length, 1);
    receive({
        verified: true,
        signer: 'remote-key',
        signature: 'remote-room-signature',
        timestamp: Date.now(),
        fromPeerId: 'peer-remote',
        payload: { delta: { kind: 'message', message: remoteMessage } }
    });
    const storedRemote = manager.getRoomState('room-one').messages[1];
    assert.equal(storedRemote.authentication.verified, true);
    assert.equal(storedRemote.authentication.signer, 'remote-key');

    manager.destroy();
    const reopened = new RoomChatManager({ modules: { get: (id) => modules.get(id) } });
    await reopened.init();
    assert.equal(reopened.getRoomState('room-one').messages[0].authentication.verified, true);

    const tamperedCache = stored.get('chatCache');
    tamperedCache.rooms['room-one'].messages[0].text = 'tampered after signing';
    stored.set('chatCache', tamperedCache);
    reopened.destroy();
    const tampered = new RoomChatManager({ modules: { get: (id) => modules.get(id) } });
    await tampered.init();
    assert.equal(tampered.getRoomState('room-one').messages[0].authentication, undefined);
});

test('signed non-message room deltas do not get requeued or block offline chat', async () => {
    let connected = true;
    const broadcasts = [];
    const stored = new Map();
    const networkApi = eventBusApi({
        getConnectionStatus: () => connected ? 'connected' : 'disconnected',
        async broadcastSigned(type, payload) {
            broadcasts.push({ type, payload });
            return {
                signer: 'own-key',
                signature: `signature-${broadcasts.length}`,
                data: { type, payload, timestamp: Date.now() }
            };
        }
    });
    const modules = new Map([
        ['core.network', { api: networkApi, manager: { blockedPeers: new Set() } }],
        ['core.storage', { api: {
            get: (key) => structuredClone(stored.get(key) || null),
            set: (key, value) => stored.set(key, structuredClone(value)),
            saveFile: async () => ({ success: true })
        } }],
        ['core.crypto', { api: { verify: async () => true } }],
        ['core.users', { api: { getCurrentUser: () => ({
            id: 'own-id', publicKey: 'own-key', name: 'Own User', color: '#fff'
        }) } }],
        ['core.presence', { api: { getLocalPresence: () => ({ status: 'active' }) } }],
        ['core.spaces', { api: { getContext: () => ({ spaceId: 'room-one' }) } }]
    ]);
    const manager = new RoomChatManager({ modules: { get: (id) => modules.get(id) } });
    await manager.init();

    manager.updatePlanItem('room-one', 'agenda', 'online plan change');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(manager.offlineQueue.length, 0);
    assert.equal(broadcasts[0].payload.delta.kind, 'plan');

    connected = false;
    manager.pinToPlan('room-one', { id: 'queued-pin', label: 'queued plan change' });
    const queuedMessage = manager.sendMessage('queued after plan delta');
    assert.deepEqual(manager.offlineQueue.map((delta) => delta.kind), ['plan', 'message']);

    connected = true;
    await manager._flushOfflineQueue();
    assert.equal(manager.offlineQueue.length, 0);
    assert.deepEqual(broadcasts.slice(1).map(({ payload }) => payload.delta.kind), ['plan', 'message']);
    assert.equal(queuedMessage.authentication.verified, true);

    manager.destroy();
});
