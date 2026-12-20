// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { startServer } from '../../../../server/server.js';
import { NetworkManager } from '../../../../src/modules/core/network/NetworkManager.js';
import { CryptoManager } from '../../../../src/modules/core/crypto/CryptoManager.js';
import { PermissionManager } from '../../../../src/modules/core/permissions/PermissionManager.js';
import definition from '../index.js';
globalThis.WebSocket = WebSocket;
const wire = 'ext.player-stats:v2';
const waitFor = async fn => { for(let i=0;i<250;i++){ if(fn()) return; await new Promise(r=>setTimeout(r,10)); } throw new Error('Timed out waiting for verified transport'); };
async function runtime(name, port) {
    const modules = new Map(), preferences = new Map();
    const grid = { modules: { get: id => modules.get(id), emit() {} }, storage: { get: (key, fallback) => preferences.get(key) ?? fallback, set: (key, value) => preferences.set(key, structuredClone(value)) } };
    modules.set('core.storage', { api: { get: grid.storage.get, set: grid.storage.set, readFile: async()=>null, saveFile:async()=>{} } });
    const crypto = new CryptoManager(grid);
    crypto.keyPair = await globalThis.crypto.subtle.generateKey({ name:'ECDSA', namedCurve:'P-256' }, false, ['sign','verify']);
    crypto.publicKeyHex = Buffer.from(await globalThis.crypto.subtle.exportKey('raw',crypto.keyPair.publicKey)).toString('hex');
    const key = crypto.publicKeyHex;
    modules.set('core.crypto', { api: Object.fromEntries(['sign','verify','getPublicKey'].map(k=>[k,crypto[k].bind(crypto)])) });
    modules.set('core.users', { api: { getCurrentUser:()=>({ name, publicKey:key }), getPublicKey:()=>key, isFriend:()=>false, addRemoteUser(){}, removeRemoteUser(){}, getRemoteUsers:()=>[] } });
    const net = new NetworkManager(grid);
    net.discoverable = true; // These participants explicitly join the test roster.
    modules.set('core.network', { api: Object.fromEntries(['sendSignedToPublicKey','on','off'].map(k=>[k,net[k].bind(net)])) });
    const errors = [];
    net.ws = new WebSocket(`ws://127.0.0.1:${port}`);
    net.ws.on('message', raw => { net._messageQueue = net._messageQueue.then(()=>net._handleMessage(JSON.parse(raw.toString()))).catch(e=>errors.push(e)); });
    await once(net.ws,'open'); net.connectionStatus = 'connected'; await waitFor(()=>net.clientId);
    const stats = Object.assign(Object.create(definition), { grid, alive:true, pending:new Map(), challenges:new Map(), lastQuery:new Map(), views:new Set(), seq:0, acceptedSeq:0, lastSync:0 });
    stats.changed = () => {}; stats.render = () => {};
    net.on(wire, event => stats.receive(event));
    return { key, grid, net, modules, stats, errors, preferences };
}
test('real Grid sockets + P-256 verification + PermissionManager: visitor rejection, admin edit, late join, reload persistence, revocation', {timeout:15000}, async t => {
    process.env.GRID_DISABLE_P2P = 'true';
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'grid-stat-transport-'));
    const clients = []; let server;
    t.after(async()=>{ for(const c of clients)c.net.destroy(); for(const c of clients){await c.net._messageQueue;c.net.destroy();assert.deepEqual(c.errors,[]);} if(server){for(const ws of server.wss.clients)ws.terminate();await new Promise(r=>server.wss.close(r));await new Promise(r=>server.server.close(r));} await fs.rm(dir,{recursive:true,force:true}); });
    server = await startServer(28000+process.pid%1000,path.join(dir,'server'));
    const owner = await runtime('Owner',server.port); clients.push(owner);
    const guest = await runtime('Visitor',server.port); clients.push(guest);
    await waitFor(()=>owner.net.getPeerByPublicKey(guest.key)?.publicKeyVerified && guest.net.getPeerByPublicKey(owner.key)?.publicKeyVerified);
    const member = await runtime('Party member',server.port); clients.push(member);
    await waitFor(()=>owner.net.getPeerByPublicKey(member.key)?.publicKeyVerified && member.net.getPeerByPublicKey(owner.key)?.publicKeyVerified);
    const scope = {owner:owner.key,layer:0};
    for(const c of clients){c.stats.scope=()=>scope;c.stats.scopeId=null;}
    owner.modules.set('core.spaces',{api:{getLayerInfo:()=>({owner:owner.key}),getActiveLayer:()=>0}});
    const permissions = new PermissionManager(owner.grid);
    owner.modules.set('core.permissions',{api:{getLevel:permissions.getLevel.bind(permissions),canUserVisitLayer:permissions.canUserVisitLayer.bind(permissions)}});
    guest.modules.set('core.permissions',{api:{getLevel:()=>1}});
    assert.equal(permissions.grant(guest.key,1,0),true);
    member.modules.set('core.permissions',{api:{getLevel:()=>1}});
    assert.equal(permissions.grant(member.key,1,0),true);
    owner.stats.selectScope();
    await guest.stats.refresh();
    assert.equal(guest.stats.remote.players[guest.key].values.health,100);
    assert.deepEqual(Object.keys(guest.stats.remote.players),[guest.key]);
    const party={id:'shared-party',leader:guest.key,members:[{publicKey:guest.key},{publicKey:member.key}]};
    guest.modules.set('core.spaces',{api:{getParty:()=>party}});
    member.modules.set('core.spaces',{api:{getParty:()=>party}});
    await guest.stats.refresh(); await member.stats.refresh(); await member.stats.refresh(); await guest.stats.refresh();
    assert.deepEqual(Object.keys(guest.stats.remote.players).sort(),[guest.key,member.key].sort());
    assert.deepEqual(Object.keys(member.stats.remote.players).sort(),[guest.key,member.key].sort());
    guest.modules.get('core.spaces').api.getParty=()=>null;
    await guest.stats.refresh(); await member.stats.refresh();
    assert.deepEqual(Object.keys(guest.stats.remote.players),[guest.key]);
    assert.deepEqual(Object.keys(member.stats.remote.players),[member.key]);
    await assert.rejects(guest.stats.request({type:'policy',policy:{autoOpen:true,panels:[]}}),/Owner\/admin/);
    const forged = await guest.modules.get('core.crypto').api.sign({type:wire, payload:{kind:'mutate',id:'tampered',scope,challenge:guest.stats.challenge,baseRevision:owner.stats.ledger.revision,op:{type:'set',player:guest.key,stat:'health',value:1}}});
    forged.data.payload.op.value=2; // signature no longer covers these bytes
    guest.net.sendToPublicKey(owner.key,{signed:true,...forged});
    guest.net.sendToPublicKey(owner.key,{type:wire,payload:forged.data.payload}); // unsigned typed event
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(owner.stats.ledger.players[guest.key].values.health,100);

    await assert.rejects(guest.stats.request({type:'set',player:guest.key,stat:'health',value:1}),/Owner\/admin/);
    assert.equal(owner.stats.ledger.players[guest.key].values.health,100);
    assert.equal(permissions.grant(guest.key,3,0),true);

    await guest.stats.request({type:'policy',policy:{autoOpen:true,panels:[{id:'vitals',title:'{player}',accent:'#ff3344'}]}});
    await member.stats.refresh();
    assert.equal(member.stats.remote.policy.autoOpen,true);
    assert.equal(member.stats.remote.policy.panels[0].accent,'#ff3344');
    await guest.stats.request({type:'adjust',player:guest.key,stat:'health',value:-25});
    assert.equal(owner.stats.ledger.players[guest.key].values.health,75);
    assert.equal(guest.stats.remote.players[guest.key].values.health,75);
    owner.stats.scopeId=null; owner.stats.selectScope(); // same persisted owner namespace after module reload
    assert.equal(owner.stats.ledger.players[guest.key].values.health,75);
    guest.stats.remote=null; await guest.stats.refresh();
    assert.equal(guest.stats.remote.players[guest.key].values.health,75);
    assert.equal(permissions.grant(guest.key,1,0),true);
    await assert.rejects(guest.stats.request({type:'reset',player:guest.key}),/Owner\/admin/);
    assert.equal(owner.stats.ledger.players[guest.key].values.health,75);
    await guest.stats.refresh();
    assert.deepEqual(Object.keys(guest.stats.remote.players),[guest.key]);
});
