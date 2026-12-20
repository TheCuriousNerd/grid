// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AvatarTrackingStream } from '../src/modules/core/presence/AvatarTrackingStream.js';
import { normalizeAvatarTrackingFrame } from '../shared/avatar-tracking-frame.js';
import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';

const hash = 'a'.repeat(64);
const pose = () => ({ version: 1, avatarHash: hash, bones: [['head', [0, 0, 0, 1]]], expressions: [['aa', 0.8]] });
function harness() {
    let now = 1000, current = pose(), room = 'room';
    const modules = new Map(), bus = new Map(), handlers = new Set(), sent = [], cleanup = [];
    const grid = { modules: { get: id => modules.get(id), on(name, fn) {
        const callbacks = bus.get(name) || []; callbacks.push(fn); bus.set(name, callbacks);
    } } };
    const settings = { share: true }, peer = { id: 'peer', publicKey: 'peer-key' };
    const network = { manager: { blockedPeers: new Set() }, api: {
        getPeers: () => [peer], getConnectionStatus: () => 'connected', chat: { getActiveRoomId: () => room },
        on: (_name, fn) => handlers.add(fn), off: (_name, fn) => handlers.delete(fn),
        sendSignedToPeer: async (...args) => { sent.push(args); }
    } };
    modules.set('core.network', network);
    const presence = { manager: { selfAvatar: { _avatarLease: { getSharedTrackingFrame: () => current } } },
        api: { isColocated: () => true, getPresence: () => ({ avatarModel: { hash } }), getTrackingSettings: () => settings } };
    modules.set('core.presence', presence);
    modules.set('core.spaces', { api: { getContext: () => ({ type: 'personal' }) } });
    modules.set('core.permissions', { api: { canUserVisitLayer: () => true } });
    const stream = new AvatarTrackingStream(grid, { use: fn => cleanup.push(fn) }, () => now);
    return { grid, modules, presence, network, stream, sent, settings, handlers, cleanup,
        emit(name, data) { for (const fn of bus.get(name) || []) fn(data); },
        frame(value) { current = value; }, room(value) { room = value; },
        async tick(ms = 50) { now += ms; stream.update(); await new Promise(resolve => setImmediate(resolve)); },
        event(patch = {}) { return { verified: true, signature: 'signed', fromPeerId: peer.id, signer: peer.publicKey,
            timestamp: now, clockId: 'clock', receiverClockId: 'clock', receivedNetworkAt: now,
            payload: { roomId: room, frame: pose() }, ...patch }; }
    };
}

test('tracking wire format is bounded, canonical, duplicate-free and strips unrelated data', () => {
    assert.deepEqual(normalizeAvatarTrackingFrame({ ...pose(), root: [100, 100, 100], port: 39530 }), pose());
    for (const bad of [null, {}, { ...pose(), version: 2 }, { ...pose(), avatarHash: 'path/to/avatar' },
        { ...pose(), bones: [['head', [NaN, 0, 0, 1]]] }, { ...pose(), bones: [['position', [0, 0, 0, 1]]] },
        { ...pose(), bones: [...pose().bones, ...pose().bones] },
        { ...pose(), expressions: [...pose().expressions, ...pose().expressions] },
        { ...pose(), expressions: Array.from({ length: 129 }, (_, i) => [`face${i}`, 0.5]) },
        { ...pose(), expressions: [['aa', 2]] }]) assert.equal(normalizeAvatarTrackingFrame(bad), null);
});

test('tracking shares at most 20 Hz, respects visibility/sharing, sends stop and does not accumulate signing work', async () => {
    const h = harness();
    await h.tick(); assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0][1], 'avatar-tracking'); assert.deepEqual(h.sent[0][2], { roomId: 'room', frame: pose() });
    assert.equal(h.sent[0][3].ephemeral, true); assert.equal(h.sent[0][3].isCurrent(), true);
    await h.tick(10); assert.equal(h.sent.length, 1);
    h.settings.share = false; assert.equal(h.sent[0][3].isCurrent(), false);
    await h.tick(); assert.equal(h.sent.at(-1)[2].frame, null);
    await h.tick(); assert.equal(h.sent.length, 2, 'only one stop while sharing is off');
    h.settings.share = true; h.network.manager.blockedPeers.add('peer-key');
    await h.tick(); assert.equal(h.sent.length, 2);
    h.network.manager.blockedPeers.clear(); h.modules.get('core.permissions').api.canUserVisitLayer = () => false;
    await h.tick(); assert.equal(h.sent.length, 2);
    h.modules.get('core.permissions').api.canUserVisitLayer = () => true;
    let finish;
    h.network.api.sendSignedToPeer = async (...args) => { h.sent.push(args); await new Promise(resolve => { finish = resolve; }); };
    await h.tick(); const count = h.sent.length;
    await h.tick(1000); assert.equal(h.sent.length, count);
    assert.equal(h.sent.at(-1)[3].isCurrent(), false, 'slow signing drops an expired sample');
    const late = h.sent.at(-1)[3]; h.emit('context:changed'); assert.equal(late.isCurrent(), false);
    finish(); await h.tick(); h.stream.destroy(); finish();
});

test('remote tracking enforces identity, room, avatar, permissions, freshness and replay order', async () => {
    const h = harness();
    for (const patch of [{ verified: false }, { signature: '' }, { fromPeerId: 'other' }, { fromPeerId: null },
        { signer: 'other' }, { timestamp: -4000 }, { payload: { roomId: 'other', frame: pose() } },
        { payload: { roomId: 'room', frame: { ...pose(), avatarHash: 'b'.repeat(64) } } }]) {
        assert.equal(h.stream.receive(h.event(patch)), false);
    }
    const event = h.event(); assert.equal(h.stream.receive(event), true);
    assert.deepEqual(h.stream.getFrame('peer-key'), pose());
    assert.equal(h.stream.receive(event), false, 'replay');
    await h.tick(10); assert.equal(h.stream.receive(h.event()), false, 'rate cap');
    await h.tick(40); assert.equal(h.stream.receive(h.event()), true);
    h.room('elsewhere'); assert.equal(h.stream.getFrame('peer-key'), null); h.room('room');
    h.network.manager.blockedPeers.add('peer'); assert.equal(h.stream.getFrame('peer-key'), null);
    assert.equal(h.stream.receive(h.event()), false); h.network.manager.blockedPeers.clear();
    await h.tick(800); assert.equal(h.stream.getFrame('peer-key'), null);
    assert.equal(h.stream.receive(event), false, 'expiry retains the ordering watermark');
    assert.equal(h.stream.receive(h.event()), true);
    await h.tick(); assert.equal(h.stream.receive(h.event({ payload: { roomId: 'room', frame: null } })), true);
    assert.equal(h.stream.getFrame('peer-key'), null);
    h.presence.manager._paused = true;
    await h.tick(); assert.equal(h.stream.receive(h.event()), false);
    h.stream.destroy();
});

test('stream subscriptions clean up across two network reloads, dependency teardown, disable and destruction', async () => {
    const h = harness();
    for (let i = 0; i < 2; i++) {
        assert.equal(h.handlers.size, 1);
        h.stream.receive(h.event());
        h.emit('module:before-unload', { id: 'core.network' });
        assert.equal(h.handlers.size, 0); assert.equal(h.stream.remote.size, 0);
        h.emit('module:loaded', { id: 'core.network' });
        await h.tick();
    }
    for (const id of ['core.assets', 'core.entities', 'core.scene', 'core.users', 'core.spaces']) {
        h.stream.receive(h.event()); h.emit('module:before-unload', { id });
        assert.equal(h.stream.remote.size, 0); await h.tick();
    }
    h.presence.manager._paused = true; await h.tick(); assert.equal(h.sent.at(-1)[2].frame, null);
    h.presence.manager._paused = false; await h.tick(); assert.ok(h.sent.at(-1)[2].frame);
    h.stream.destroy(); for (const fn of h.cleanup) fn();
    h.emit('module:loaded', { id: 'core.network' }); assert.equal(h.handlers.size, 0);
});

test('ephemeral signed sends recheck scope/socket/congestion after signing and never enter the identify queue', async () => {
    const modules = new Map();
    const net = new NetworkManager({ modules: { get: id => modules.get(id), on() {} } });
    let resolveSign, signs = 0, valid = true;
    modules.set('core.crypto', { api: { sign: data => { signs++; return new Promise(resolve => { resolveSign = () => resolve({ data, signature: 'test', signer: 'key' }); }); } } });
    const socket = () => ({ readyState: 1, bufferedAmount: 0, sent: [], send(data) { this.sent.push(data); } });
    net.ws = socket(); net.connectionStatus = 'connected';
    const options = { ephemeral: true, isCurrent: () => valid };
    assert.equal(await net.sendSignedToPeer('peer', 'avatar-tracking', pose(), options), false);
    assert.equal(signs, 0); assert.equal(net._pendingSends.length, 0);
    net._identifySent = true;
    for (const change of [() => { valid = false; }, () => { net.ws = socket(); }, () => { net.ws.bufferedAmount = 65536; }, () => { net._identifySent = false; }]) {
        valid = true; net._identifySent = true; net.ws.bufferedAmount = 0;
        const pending = net.sendSignedToPeer('peer', 'avatar-tracking', pose(), options);
        change(); resolveSign(); assert.equal(await pending, false);
        assert.equal(net.ws.sent.length, 0); assert.equal(net._pendingSends.length, 0);
    }
    net._identifySent = true;
    const pending = net.sendSignedToPeer('peer', 'avatar-tracking', pose(), options);
    resolveSign(); assert.ok(await pending); assert.equal(net.ws.sent.length, 1);
});
