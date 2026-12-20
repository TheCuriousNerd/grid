// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../server/server.js';
import { WebSocket } from 'ws';
import { ProfileAdministration } from '../server/profile-administration.js';
import { makeSigningProfile, jsonApi, signedRequest, claimServerOwner } from './helpers/server-owner.mjs';

test('administrators can disable guest creation and entry without deleting guest data, and the policy persists', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-guest-policy-'));
    const owner = await makeSigningProfile(), admin = await makeSigningProfile(), guest = await makeSigningProfile();
    const profiles = [owner, admin, guest].map((p, i) => ({ id: `profile-${i}`, publicKey: p.publicKey,
        name: ['Owner', 'Admin', 'Guest'][i], guest: i === 2 }));
    const index = { version: 1, profiles };
    fs.writeFileSync(path.join(dir, 'profiles_index.json'), JSON.stringify(index));
    const vault = JSON.stringify({ protection: 'guest', ciphertext: 'keep' });
    fs.writeFileSync(path.join(dir, 'profile_vault_profile2.json'), vault);
    const hash = 'd'.repeat(64);
    fs.writeFileSync(path.join(dir, 'profile_profile2_inventory.json'), JSON.stringify({ file: { hash } }));
    fs.mkdirSync(path.join(dir, 'blobs')); fs.writeFileSync(path.join(dir, 'blobs', hash), 'guest bytes');
    fs.utimesSync(path.join(dir, 'blobs', hash), new Date(0), new Date(0));
    const previous = process.env.GRID_DISABLE_P2P; process.env.GRID_DISABLE_P2P = 'true';
    let server = await startServer(0, dir);
    const close = async () => {
        for (const ws of server.wss.clients) ws.terminate();
        await new Promise(resolve => server.wss.close(resolve));
        await new Promise(resolve => server.server.close(resolve));
    };
    t.after(async () => { await close(); fs.rmSync(dir, { recursive: true, force: true });
        if (previous === undefined) delete process.env.GRID_DISABLE_P2P; else process.env.GRID_DISABLE_P2P = previous; });
    const set = async (signer, allowed) => {
        const body = { guestProfilesAllowed: allowed };
        return jsonApi(server.port, '/api/profile-administration/guest-access', { ...body,
            requestProof: await signedRequest(server.port, signer, 'guest-access', body) });
    };
    assert.equal((await jsonApi(server.port, '/api/app-settings')).body.guestProfilesAllowed, true);
    assert.equal((await set(owner, false)).status, 403, 'unclaimed servers have no administrator');
    assert.equal((await claimServerOwner(server.port, owner)).status, 200);
    assert.equal((await jsonApi(server.port, '/api/profile-administration/guest-access', { guestProfilesAllowed: false })).status, 403);
    assert.equal((await set(guest, false)).status, 403);
    const operation = { profileId: profiles[1].id, publicKey: admin.publicKey, action: 'grant-admin' };
    assert.equal((await jsonApi(server.port, '/api/profile-administration/update', { operation,
        requestProof: await signedRequest(server.port, owner, 'profiles-update', operation) })).status, 200);
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('guest connection timed out')), 3000);
        socket.on('error', reject);
        socket.on('message', bytes => { const msg = JSON.parse(bytes.toString());
            if (msg.type === 'identify-challenge') socket.send(JSON.stringify({ type: 'identify', payload: { publicKey: guest.publicKey, name: 'Guest' } }));
            if (msg.type === 'welcome') { clearTimeout(timer); resolve(); }
        });
    });
    const disconnected = new Promise(resolve => socket.once('close', code => resolve(code)));
    assert.equal((await set(admin, false)).status, 200);
    assert.equal(await disconnected, 1008);
    assert.equal((await jsonApi(server.port, '/api/profile-administration/access/profile-2')).body.status, 'guests-disabled');
    assert.equal((await jsonApi(server.port, '/api/profile-administration/access/profile-0')).body.allowed, true);
    assert.equal((await jsonApi(server.port, '/api/storage/load/profile_vault_profile2.json')).status, 404);
    const save = (filename, content) => jsonApi(server.port, '/api/storage/save', { filename, content });
    assert.equal((await save('profile_vault_newguest.json', { protection: 'guest' })).status, 403);
    assert.equal((await save('PROFILE_VAULT_NEWGUEST.JSON', JSON.stringify({ protection: 'guest' }))).status, 403);
    assert.equal((await save('profiles_index.json', { ...index, profiles: [...profiles,
        { id: 'new-guest', publicKey: '04' + 'a'.repeat(128), guest: true }] })).status, 403);
    assert.equal((await save('profiles_index.json', { ...index, profiles: profiles.map(p => ({ ...p, guest: false })) })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/api/storage/file/profiles_index.json`, { method: 'DELETE' })).status, 403);
    assert.equal((await save('profiles_index.json', { ...index, profiles: [...profiles,
        { id: 'full-profile', publicKey: '04' + 'b'.repeat(128), guest: false }] })).status, 200, 'full-profile creation remains available');
    assert.equal((await jsonApi(server.port, '/api/storage/blobs/gc', { keep: [] })).status, 200);
    assert.equal(fs.existsSync(path.join(dir, 'blobs', hash)), true, 'blocked guests retain blob references');
    assert.equal(fs.readFileSync(path.join(dir, 'profile_vault_profile2.json'), 'utf8'), vault);
    const tampered = await signedRequest(server.port, owner, 'guest-access', { guestProfilesAllowed: false });
    assert.equal((await jsonApi(server.port, '/api/profile-administration/guest-access', { guestProfilesAllowed: true, requestProof: tampered })).status, 400);
    await close(); server = await startServer(0, dir);
    assert.equal((await jsonApi(server.port, '/api/app-settings')).body.guestProfilesAllowed, false);
    assert.equal((await jsonApi(server.port, '/api/server-identity')).body.administration.guestProfilesAllowed, false);
    assert.equal((await jsonApi(server.port, '/api/profile-administration/access/profile-2')).body.allowed, false);
    const body = { guestProfilesAllowed: true }, proof = await signedRequest(server.port, admin, 'guest-access', body);
    assert.equal((await jsonApi(server.port, '/api/profile-administration/guest-access', { ...body, requestProof: proof })).status, 200);
    assert.equal((await jsonApi(server.port, '/api/profile-administration/guest-access', { ...body, requestProof: proof })).status, 400);
    assert.equal((await jsonApi(server.port, '/api/profile-administration/access/profile-2')).body.allowed, true);
    assert.equal((await jsonApi(server.port, '/api/storage/load/profile_vault_profile2.json')).status, 200);
    const settingsFile = path.join(dir, 'app_settings.json');
    fs.renameSync(settingsFile, `${settingsFile}.saved`); fs.mkdirSync(settingsFile);
    assert.equal((await set(owner, false)).status, 500);
    assert.equal((await jsonApi(server.port, '/api/app-settings')).body.guestProfilesAllowed, true,
        'failed persistence leaves the running policy unchanged');
    fs.rmdirSync(settingsFile); fs.renameSync(`${settingsFile}.saved`, settingsFile);
});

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
