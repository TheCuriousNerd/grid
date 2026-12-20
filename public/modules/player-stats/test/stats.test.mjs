// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import moduleDefinition, { mutate } from '../index.js';
const owner = '04' + 'a'.repeat(128), admin = '04' + 'b'.repeat(128), visitor = '04' + 'c'.repeat(128);
const scope = { owner, layer: 7 };
const ledger = () => ({ version: 1, revision: 0, definitions: { health: { label: 'Health', min: 0, max: 100, default: 100, enabled: true } }, players: { [owner]: { name: 'Owner', values: { health: 100 } }, [admin]: { name: 'Admin', values: { health: 100 } }, [visitor]: { name: 'Visitor', values: { health: 100 } } } });
function host() {
    const instance = { ...moduleDefinition, alive: true, ledger: ledger(), pending: new Map(), challenges: new Map(), lastQuery: new Map(), views: new Set(), scopeId: `${owner}:7`, lastSync: 0 };
    instance.grid = { modules: { get: () => null } }; instance.scope = () => scope; instance.me = () => owner; instance.selectScope = () => scope;
    instance.level = key => key === owner ? 4 : key === admin ? 3 : 1;
    instance.canView = () => true;
    instance.out = [];
    instance.send = async (key, payload) => { instance.out.push({ key, payload }); };
    instance.persist = next => { instance.saved = structuredClone(next); instance.ledger = next; };
    instance.changed = () => {};
    return instance;
}
async function query(host, signer) {
    await host.receive({ verified: true, signer, payload: { kind: 'query', id: crypto.randomUUID(), scope, name: signer === admin ? 'Admin' : 'Visitor' } });
    return host.out.at(-1).payload;
}
async function edit(host, signer, challenge, extra = {}) {
    await host.receive({ verified: true, signer, payload: { kind: 'mutate', id: crypto.randomUUID(), scope, challenge, baseRevision: host.ledger.revision, op: { type: 'adjust', player: visitor, stat: 'health', value: -15 }, ...extra } });
    return host.out.at(-1)?.payload;
}
test('finite values, defaults, custom definitions, clamp and reset', () => {
    const state = ledger();
    mutate(state, { type: 'adjust', player: visitor, stat: 'health', value: -1000 });
    assert.equal(state.players[visitor].values.health, 0);
    mutate(state, { type: 'define', stat: 'mana', definition: { label: 'Mana', min: 0, max: 50, default: 25, enabled: true } });
    assert.equal(state.players[visitor].values.mana, 25);
    mutate(state, { type: 'reset', player: visitor });
    assert.equal(state.players[visitor].values.health, 100);
    for (const value of [NaN, Infinity, '4']) assert.throws(() => mutate(state, { type: 'set', player: visitor, stat: 'health', value }));
    assert.throws(() => mutate(state, { type: 'define', stat: '__proto__', definition: {} }));
    assert.throws(() => mutate(state, { type: 'define', stat: 'health', definition: { ...state.definitions.health, enabled: false } }));
});
test('visitor mutation rejected at authority boundary; admin accepted', async () => {
    const h = host(); const v = await query(h, visitor);
    assert.match((await edit(h, visitor, v.challenge)).error, /Owner\/admin/);
    assert.equal(h.ledger.players[visitor].values.health, 100);
    const a = await query(h, admin); assert.equal((await edit(h, admin, a.challenge)).error, null);
    assert.equal(h.ledger.players[visitor].values.health, 85);
    assert.equal(h.saved.players[visitor].values.health, 85);
});
test('unsigned, foreign scope, replay, expired challenge, revoked admin and conflicting revision fail closed', async () => {
    const h = host();
    await h.receive({ verified: false, signer: owner, payload: { kind: 'query', id: 'x', scope } }); assert.equal(h.out.length, 0);
    await h.receive({ verified: true, signer: admin, payload: { kind: 'query', id: 'x', scope: { ...scope, layer: 8 } } }); assert.equal(h.out.length, 0);
    const a = await query(h, admin); await edit(h, admin, a.challenge);
    assert.match((await edit(h, admin, a.challenge)).error, /replayed/);
    const token = h.out.at(-1).payload.challenge;
    assert.match((await edit(h, admin, token, { baseRevision: -1 })).error, /changed/);
    h.challenges.set(admin, { token: 'expired', expires: 0 });
    assert.match((await edit(h, admin, 'expired')).error, /Expired/);
    const current = h.out.at(-1).payload.challenge; h.level = () => 1;
    assert.match((await edit(h, admin, current)).error, /Owner\/admin/);
    assert.equal(h.ledger.players[visitor].values.health, 85);
});
test('signed owner replies synchronize two clients; correlated responses only; late join and reconnect', async () => {
    const h = host();
    const client = { ...moduleDefinition, alive: true, pending: new Map(), scopeId: `${owner}:7`, seq: 0, acceptedSeq: 0 };
    client.scope = () => scope; client.selectScope = () => scope; client.me = () => admin;
    client.changed = () => {}; client.snapshot = () => structuredClone(client.remote);
    client.send = async (_, payload) => { await h.receive({ verified: true, signer: admin, payload }); const reply = h.out.at(-1).payload; await client.receive({ verified: true, signer: owner, payload: reply }); };
    const snapshot = await client.exchange('query', scope, { name: 'Admin' });
    assert.equal(snapshot.players[visitor].values.health, 100);
    await client.exchange('mutate', scope, { challenge: client.challenge, baseRevision: snapshot.revision, op: { type: 'set', player: visitor, stat: 'health', value: 20 } });
    assert.equal(client.remote.players[visitor].values.health, 20);
    const fake = { kind: 'reply', id: 'unsolicited', scope, state: ledger() };
    await client.receive({ verified: true, signer: owner, payload: fake });
    assert.equal(client.remote.players[visitor].values.health, 20);
    // Poll/reconnect gets the complete ledger, not a delta dependent on old state.
    h.lastQuery.clear(); client.remote = null;
    assert.equal((await client.exchange('query', scope, {})).players[visitor].values.health, 20);
});
test('failure to persist does not commit a mutation; snapshots cannot mutate host state', async () => {
    const h = host(); h.persist = () => { throw new Error('disk full'); };
    const a = await query(h, admin);
    assert.match((await edit(h, admin, a.challenge)).error, /disk full/);
    assert.equal(h.ledger.players[visitor].values.health, 100);
    const snapshot = h.snapshot(); snapshot.players[visitor].values.health = 0;
    assert.equal(h.ledger.players[visitor].values.health, 100);
});
test('disable removes network handlers, rejects outstanding requests and closes views', () => {
    const h = host(); let off = false, rejected = false;
    h.boundNetwork = { off: () => { off = true; } }; h.closeViews = () => {};
    h.pending.set('x', { timer: setTimeout(() => {}, 1000), reject: () => { rejected = true; } });
    h.onDisable(); assert.equal(h.alive, false); assert.ok(off && rejected); assert.equal(h.pending.size, 0);
});

test('deleting a stat removes the definition and all player values, including optional and default stats', () => {
    const state = ledger();
    mutate(state,{type:'define',stat:'mana',definition:{label:'Mana',min:0,max:50,default:25,enabled:true}});
    mutate(state,{type:'remove',stat:'mana'});
    assert.equal(Object.hasOwn(state.definitions,'mana'),false);
    for(const player of Object.values(state.players)) assert.equal(Object.hasOwn(player.values,'mana'),false);
    assert.equal(state.players[owner].values.health,100);
    assert.throws(()=>mutate(state,{type:'remove',stat:'__proto__'}),/Unknown stat/);
    assert.throws(()=>mutate(state,{type:'remove',stat:'missing'}),/Unknown stat/);
    mutate(state,{type:'remove',stat:'health'});
    assert.deepEqual(state.definitions,{});
    mutate(state,{type:'reset',player:owner});
    assert.deepEqual(state.players[owner].values,{});
});

test('stat deletion uses the signed owner/admin authority boundary', async () => {
    const h=host(); const v=await query(h,visitor);
    const rejected=await edit(h,visitor,v.challenge,{op:{type:'remove',stat:'health'}});
    assert.match(rejected.error,/Owner\/admin/);assert.ok(h.ledger.definitions.health);
    const a=await query(h,admin);
    const accepted=await edit(h,admin,a.challenge,{op:{type:'remove',stat:'health'}});
    assert.equal(accepted.error,null);assert.deepEqual(h.ledger.definitions,{});
    for(const player of Object.values(h.saved.players))assert.deepEqual(player.values,{});
});
