import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../server/server.js';
import { WebSocket } from 'ws';
import { ProfileAdministration } from '../server/profile-administration.js';
import { makeSigningProfile, jsonApi, signedRequest, claimServerOwner } from './helpers/server-owner.mjs';

test('server administration authenticates roles, binds proofs, blocks disabled profiles and deletes only owned records', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-profile-admin-'));
    const owner = await makeSigningProfile(), admin = await makeSigningProfile(), user = await makeSigningProfile();
    const profiles = [owner, admin, user].map((p, i) => ({ id: `profile-${i}`, publicKey: p.publicKey, name: ['Owner', 'Admin', 'User'][i] }));
    fs.writeFileSync(path.join(dir, 'profiles_index.json'), JSON.stringify({ version: 1, profiles }));
    for (const [i, p] of profiles.entries()) {
        fs.writeFileSync(path.join(dir, `profile_vault_profile${i}.json`), '{}');
        fs.writeFileSync(path.join(dir, `profile_profile${i}_settings.json`), '{}');
    }
    fs.mkdirSync(path.join(dir, 'blobs')); fs.writeFileSync(path.join(dir, 'blobs', 'shared'), 'keep');
    const previous = process.env.GRID_DISABLE_P2P; process.env.GRID_DISABLE_P2P = 'true';
    const server = await startServer(0, dir);
    t.after(async () => {
        for (const ws of server.wss.clients) ws.terminate();
        await new Promise(resolve => server.wss.close(resolve));
        await new Promise(resolve => server.server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
        if (previous === undefined) delete process.env.GRID_DISABLE_P2P; else process.env.GRID_DISABLE_P2P = previous;
    });
    const port = server.port;
    const mobile = async (profile, enabled) => jsonApi(port, '/api/app-settings', { mobileAccess: enabled,
        requestProof: await signedRequest(port, profile, 'mobile-access', { mobileAccess: enabled }) }, 'PUT');
    const operation = async (profile, index, action, extra = {}) => {
        const body = { profileId: profiles[index].id, publicKey: profiles[index].publicKey, action, ...extra };
        return jsonApi(port, '/api/profile-administration/update', { operation: body,
            requestProof: await signedRequest(port, profile, 'profiles-update', body) });
    };
    assert.equal((await mobile(owner, true)).status, 403, 'unclaimed servers have no administrator');
    assert.equal((await claimServerOwner(port, owner)).status, 200);
    assert.equal((await jsonApi(port, '/api/app-settings', { mobileAccess: true }, 'PUT')).status, 403);
    assert.equal((await mobile(user, true)).status, 403);
    assert.equal((await mobile(owner, true)).status, 200);
    assert.equal((await operation(owner, 1, 'grant-admin')).status, 200);
    assert.equal((await mobile(admin, false)).status, 200);
    assert.equal((await operation(admin, 2, 'grant-admin')).status, 403, 'admins cannot promote others');
    assert.equal((await operation(admin, 0, 'disable')).status, 403, 'owner is protected');
    assert.equal((await operation(owner, 0, 'delete', { confirmName: 'Owner' })).status, 403);
    const body = { mobileAccess: true };
    const proof = await signedRequest(port, owner, 'mobile-access', body);
    assert.equal((await jsonApi(port, '/api/app-settings', { ...body, requestProof: proof }, 'PUT')).status, 200);
    assert.equal((await jsonApi(port, '/api/app-settings', { ...body, requestProof: proof }, 'PUT')).status, 400, 'proof replay is refused');
    const altered = await signedRequest(port, owner, 'mobile-access', { mobileAccess: false });
    assert.equal((await jsonApi(port, '/api/app-settings', { mobileAccess: true, requestProof: altered }, 'PUT')).status, 400);
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('profile connection timed out')), 3000);
        socket.on('error', reject);
        socket.on('message', bytes => {
            const msg = JSON.parse(bytes.toString());
            if (msg.type === 'identify-challenge') socket.send(JSON.stringify({ type: 'identify', payload: { publicKey: user.publicKey, name: 'User' } }));
            if (msg.type === 'welcome') { clearTimeout(timer); resolve(); }
        });
    });
    const disconnected = new Promise(resolve => socket.once('close', code => resolve(code)));
    assert.equal((await operation(admin, 2, 'disable')).status, 200);
    assert.equal(await disconnected, 1008, 'disabling an account ends its connected session');
    assert.equal((await jsonApi(port, '/api/profile-administration/access/profile-2')).body.allowed, false);
    const retainedHash = 'c'.repeat(64);
    fs.writeFileSync(path.join(dir, 'profile_profile2_inventory.json'), JSON.stringify({ file: { hash: retainedHash } }));
    fs.writeFileSync(path.join(dir, 'blobs', retainedHash), 'disabled profile file');
    fs.utimesSync(path.join(dir, 'blobs', retainedHash), new Date(0), new Date(0));
    assert.equal((await jsonApi(port, '/api/storage/blobs/gc', { keep: [] })).status, 200);
    assert.equal(fs.existsSync(path.join(dir, 'blobs', retainedHash)), true, 'disabled account references still protect blobs from GC');
    assert.equal((await jsonApi(port, '/api/storage/save', { filename: 'profile_profile2_settings.json', content: {} })).status, 403);
    assert.equal((await operation(admin, 2, 'enable')).status, 200);
    assert.equal((await jsonApi(port, '/api/profile-administration/access/profile-2')).body.allowed, true);
    assert.equal((await operation(admin, 2, 'delete', { confirmName: 'wrong' })).status, 400);
    assert.equal((await operation(admin, 2, 'delete', { confirmName: 'User' })).status, 200);
    assert.equal(fs.existsSync(path.join(dir, 'profile_vault_profile2.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'profile_profile2_settings.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'profile_vault_profile0.json')), true);
    assert.equal(fs.readFileSync(path.join(dir, 'blobs', 'shared'), 'utf8'), 'keep');
    assert.equal((await jsonApi(port, '/api/profile-administration/access/profile-2')).body.allowed, false);
    assert.equal((await jsonApi(port, '/api/storage/save', { filename: 'profile_administration.json', content: {} })).status, 403);
    assert.equal((await operation(owner, 1, 'revoke-admin')).status, 200);
    assert.equal((await mobile(admin, true)).status, 403, 'role revocation takes effect immediately');
    const list = await jsonApi(port, '/api/profile-administration/list', { requestProof: await signedRequest(port, owner, 'profiles-list') });
    assert.deepEqual(list.body.profiles.map(p => p.role), ['owner', 'user']);
});

test('delegated administration does not survive ownership changes or server identity resets', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-profile-roles-'));
    const owner = '04' + 'a'.repeat(128), admin = '04' + 'b'.repeat(128);
    let identity = { publicKeyHex: 'server', ownerPublicKey: owner, activeClaim: { claim: { generation: 1 } } };
    try {
        const service = new ProfileAdministration(dir, () => identity);
        service.state.admins[admin] = service._scope();
        assert.equal(service.role(admin), 'admin');
        identity = { ...identity, ownerPublicKey: 'new-owner' };
        assert.equal(service.role(admin), 'user');
        identity = { ...identity, ownerPublicKey: owner, publicKeyHex: 'new-server' };
        assert.equal(service.role(admin), 'user');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
