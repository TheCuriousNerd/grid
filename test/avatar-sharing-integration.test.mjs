import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import { startServer } from '../server/server.js';
import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';
import { CryptoManager } from '../src/modules/core/crypto/CryptoManager.js';
import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';
import { FileManager } from '../src/modules/core/files/FileManager.js';
import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import { acquireAvatarModelWithFallback } from '../src/modules/core/presence/AvatarModel.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';

// Actual server, verified peer identities, presence packets, signed file
// transport and VRM parsing. Each profile has its own directory and blob cache;
// no DOM or GPU is needed to prove that an unseen avatar becomes loadable.
globalThis.WebSocket = WebSocket;
globalThis.ProgressEvent ||= class {};
const bind = (object, names) => Object.fromEntries(names.map(name => [name, object[name].bind(object)]));
async function until(predicate, label) {
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out: ${label}`);
}

async function client(name, dir, port) {
    await fs.mkdir(dir, { recursive: true });
    const modules = new Map(), bus = new Map(), preferences = new Map(), errors = [];
    const context = { type: 'personal', owner: null, targetLayer: 0 };
    const settings = {};
    const grid = { modules: {
        get: id => modules.get(id), getState: () => 'active',
        on(event, fn) { if (!bus.has(event)) bus.set(event, new Set()); bus.get(event).add(fn); },
        emit(event, data) { for (const fn of bus.get(event) || []) fn(data); }
    }, hooks: { async filter(_name, value) { return value; } } };
    const storage = {
        get: (key, fallback) => preferences.get(key) ?? fallback,
        set: (key, value) => preferences.set(key, value),
        getUserSettings: async () => settings,
        hasBlob: async hash => fs.access(path.join(dir, hash)).then(() => true, () => false),
        getBlobSize: async hash => fs.stat(path.join(dir, hash)).then(s => s.size, () => null),
        loadBlob: async hash => fs.readFile(path.join(dir, hash)).then(b => new Blob([b]), () => null),
        saveBlob: async (hash, blob) => { await fs.writeFile(path.join(dir, hash), new Uint8Array(await blob.arrayBuffer())); return true; },
        getBlobStats: async () => ({ remoteCacheBytes: 0, entries: [] })
    };
    modules.set('core.storage', { api: storage });
    const crypto = new CryptoManager(grid);
    crypto.keyPair = await globalThis.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    crypto.publicKeyHex = Buffer.from(await globalThis.crypto.subtle.exportKey('raw', crypto.keyPair.publicKey)).toString('hex');
    const profile = { name, publicKey: crypto.publicKeyHex, avatarModel: { kind: 'disc' } };
    context.owner = profile.publicKey;
    modules.set('core.crypto', { api: bind(crypto, ['sign', 'verify', 'getPublicKey']) });
    modules.set('core.users', { api: { getCurrentUser: () => profile, getPublicKey: () => profile.publicKey,
        getBlockedUsers: () => [], isFriend: () => false, addRemoteUser() {}, removeRemoteUser() {}, getRemoteUsers: () => [] } });
    modules.set('core.spaces', { api: { getContext: () => context, getActiveLayer: () => 0, getSpaceComponents: () => [] } });
    modules.set('core.permissions', { api: { canUserVisitLayer: () => true } });
    const net = new NetworkManager(grid);
    modules.set('core.network', { manager: net, api: { ...bind(net,
        ['broadcast', 'sendMessage', 'sendSignedToPeer', 'getPeerById', 'getPeerByPublicKey', 'on', 'off']),
    getConnectionStatus: () => net.connectionStatus } });
    const presence = new PresenceManager(grid);
    modules.set('core.presence', { manager: presence, api: bind(presence,
        ['getLocalPresence', 'getPresence', 'isColocated', 'getColocatedPublicKeys']) });
    await presence.init();
    const assets = new AssetManager(grid);
    modules.set('core.assets', { api: bind(assets, ['acquireModelAsset']) });
    let files;
    const reloadFiles = () => {
        files?.destroy();
        files = new FileManager(grid);
        modules.set('core.files', { manager: files, api: bind(files, ['ensureBlob', 'requestAvatarTransfer']) });
        files._setupTransferHandlers();
        grid.modules.emit('module:loaded', { id: 'core.files' });
        return files;
    };
    reloadFiles();
    async function connect() {
        net._identifySent = false; net.peers = []; net._pendingSends = [];
        const oldId = net.clientId;
        net.ws = new WebSocket(`ws://127.0.0.1:${port}`);
        net.ws.on('message', raw => {
            if (!net._acceptingMessages) return;
            net._messageQueue = net._messageQueue.then(() => net._handleMessage(JSON.parse(raw.toString())))
                .catch(error => errors.push(error));
        });
        await once(net.ws, 'open'); net.connectionStatus = 'connected';
        await until(() => net.clientId && net.clientId !== oldId, 'welcome');
    }
    async function disconnect() {
        net.connectionStatus = 'disconnected';
        clearTimeout(net._identifyRefreshTimer); net._identifyRefreshTimer = null;
        net._stopLatencySampling();
        const closed = once(net.ws, 'close'); net.ws.close(); await closed;
        await net._messageQueue;
    }
    function announce() {
        presence._onProfileUpdated(profile);
        presence._updateActivityFromContext();
        presence._broadcastPresence();
    }
    return { key: profile.publicKey, grid, profile, context, settings, storage, net, presence,
        get files() { return files; }, reloadFiles, connect, disconnect, announce,
        async destroy() { files.destroy(); presence.destroy(); assets.destroy(); net.destroy(); await net._messageQueue; net.destroy(); assert.deepEqual(errors, []); } };
}

test('automatic primary/fallback avatar loading crosses real signed transport and survives reconnect and two reloads', { timeout: 30000 }, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-avatar-sharing-'));
    const oldP2P = process.env.GRID_DISABLE_P2P;
    process.env.GRID_DISABLE_P2P = 'true';
    const clients = [];
    let server;
    t.after(async () => {
        try { for (const item of clients) await item.destroy(); }
        finally {
            if (server) {
                for (const socket of server.wss.clients) socket.terminate();
                await new Promise(resolve => server.wss.close(resolve));
                await new Promise(resolve => server.server.close(resolve));
            }
            if (oldP2P === undefined) delete process.env.GRID_DISABLE_P2P; else process.env.GRID_DISABLE_P2P = oldP2P;
            await fs.rm(dir, { recursive: true, force: true });
        }
    });
    server = await startServer(30000 + process.pid % 1000, path.join(dir, 'server'));
    const owner = await client('Avatar owner', path.join(dir, 'owner'), server.port); clients.push(owner);
    const viewer = await client('Avatar visitor', path.join(dir, 'viewer'), server.port); clients.push(viewer);
    viewer.context.type = 'visiting'; viewer.context.owner = owner.key;
    const primaryBlob = makeMinimalVRMBlob({ hierarchy: true }), fallbackBlob = makeMinimalVRMBlob();
    const meta = async blob => ({ kind: 'vrm', size: blob.size,
        hash: createHash('sha256').update(new Uint8Array(await blob.arrayBuffer())).digest('hex') });
    const fallback = await meta(fallbackBlob), primary = { ...await meta(primaryBlob), fallback };
    assert.ok(primary.size > fallback.size);
    owner.profile.avatarModel = primary;
    await owner.storage.saveBlob(primary.hash, primaryBlob);
    await owner.storage.saveBlob(fallback.hash, fallbackBlob);
    await owner.connect(); await viewer.connect();
    const introduce = async () => {
        await until(() => owner.net.getPeerByPublicKey(viewer.key)?.publicKeyVerified
            && viewer.net.getPeerByPublicKey(owner.key)?.publicKeyVerified, 'verified identities');
        owner.announce(); viewer.announce();
        await until(() => viewer.presence.isColocated(owner.key, { requireActivity: true })
            && owner.presence.isColocated(viewer.key, { requireActivity: true }), 'same-space presence');
    };
    await introduce();
    for (const motion of ['crouch', 'crouchWalk', 'idle']) {
        owner.presence.localPresence.motion = motion; owner.announce();
        await until(() => viewer.presence.getPresence(owner.key)?.motion === motion, `remote ${motion} posture`);
    }
    // A lower-budget viewer automatically requests only the lighter fallback.
    viewer.settings.avatarResourceLimits = { remote: { bytes: fallback.size } };
    await assert.rejects(acquireAvatarModelWithFallback(viewer.grid, primary, { publicKey: owner.key }));
    await until(() => viewer.storage.hasBlob(fallback.hash), 'automatic fallback bytes');
    assert.equal(await viewer.storage.hasBlob(primary.hash), false);
    const lightLease = await acquireAvatarModelWithFallback(viewer.grid, primary, { publicKey: owner.key });
    lightLease.release();
    // Reconnect and reload twice, then let normal avatar acquisition request
    // the missing primary. Neither profile places a world file or clicks Share.
    await viewer.disconnect();
    for (let cycle = 0; cycle < 2; cycle++) { owner.reloadFiles(); viewer.reloadFiles(); }
    await viewer.connect(); await introduce();
    viewer.settings.avatarResourceLimits = {};
    const heldFallback = await acquireAvatarModelWithFallback(viewer.grid, primary, { publicKey: owner.key });
    assert.equal(heldFallback.retryPrimary, true);
    heldFallback.release();
    await until(() => viewer.storage.hasBlob(primary.hash), 'automatic primary bytes after reconnect');
    const lease = await acquireAvatarModelWithFallback(viewer.grid, primary, { publicKey: owner.key });
    assert.notEqual(lease.retryPrimary, true);
    lease.release();
    assert.equal(owner.files.files.size, 0); assert.equal(viewer.files.files.size, 0);
    assert.equal(await owner.storage.hasBlob(primary.hash), true);
});
