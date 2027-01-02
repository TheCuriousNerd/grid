// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Privacy, presets, sharedProfile, iceServers } from '../src/modules/core/users/Privacy.js';
import { trustProfileHost } from '../src/modules/core/users/ServerTrust.js';
import { redactedDiagnostics, buildDiagnosticsReport } from '../src/modules/core/ui/NetworkDiagnosticsWindow.js';
import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';
import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';
import { SharedBrowserManager } from '../src/modules/core/browser/SharedBrowserManager.js';
import { FileManager } from '../src/modules/core/files/FileManager.js';
import { VoiceManager } from '../src/modules/core/voice/VoiceManager.js';

function fixture() {
    const saved = new Map();
    const prompts = [];
    const context = { type: 'plaza' };
    const modules = {
        'core.users': { api: { isFriend: key => key === 'friend' } },
        'core.ui': { api: { confirm: async opts => { prompts.push(opts); return true; } } },
        'core.spaces': { api: { getContext: () => context } },
        'core.storage': { api: { get: k => saved.get(k), set: (k,v) => saved.set(k,v) } }
    };
    const grid = { modules: { get: k => modules[k] } };
    const policy = modules['core.users'].privacy = new Privacy(grid);
    const net = new NetworkManager(grid);
    const packets = [];
    modules['core.network'] = { manager: net, api: {
        getPeers: () => net.peers,
        sendMessage: (id, msg) => packets.push([id, msg.payload])
    }};
    return { grid, modules, net, policy, context, prompts, packets };
}

test('message requests pair the live shared name with the signer key and keep consent session-only', async () => {
    const { modules, policy, prompts, net } = fixture();
    const key = '049476d2eef57fca1234';
    net.peers = [{ publicKey: key, publicKeyVerified: true, name: 'Guest' }];
    modules['core.presence'] = { api: { getPresence: k => k === key ? { name: 'River' } : null } };
    assert.equal(await policy.allow('messages', key), true);
    assert.equal(await policy.allow('messages', key), true);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].message, 'Allow messages from “\u2068River\u2069” (049476d2eef57fca…) for this session?');
    delete modules['core.presence'];
    await new Privacy(policy.grid).allow('messages', key);
    assert.match(prompts[1].message, /Guest.*049476d2eef57fca…/);
    await policy.allow('calls', key);
    assert.equal(prompts[2].message, 'Allow 049476d2eef57fca… for this session?');
});

test('message requests respect hidden names and keep the key readable for unusual names', async () => {
    const { modules, policy, prompts, net } = fixture();
    net.peers = [
        { publicKey: 'hidden', publicKeyVerified: true, name: 'Earlier name' },
        { publicKey: 'unknown', publicKeyVerified: false, name: 'Unverified' }
    ];
    modules['core.presence'] = { api: { getPresence: key => ({
        hidden: sharedProfile({ name: 'Secret' }, presets.Private),
        unusual: { name: 'A\n\u202eB\u2028C\u2029D' + 'x'.repeat(1000) }
    })[key] } };
    for (const key of ['hidden', 'unknown', 'unusual']) await policy.allow('messages', key);
    assert.equal(prompts[0].message, 'Allow messages from hidden… for this session?');
    assert.equal(prompts[1].message, 'Allow messages from unknown… for this session?');
    assert.doesNotMatch(prompts[2].message, /[\n\u202e\u2028\u2029]/);
    assert.match(prompts[2].message, /A +B C Dx{1,64}\u2069” \(unusual…\)/);
});

test('new profiles are hidden with Automatic STUN, independent gaze and opt-out redistribution', () => {
    const { net, policy, grid } = fixture();
    assert.equal(net.discoverable, false);
    assert.equal(policy.settings.gaze, false);
    assert.equal(policy.settings.redistribution, true);
    assert.equal(iceServers(grid).length, 2);
    policy.update({ ...presets.Private, upload: 256 });
    assert.deepEqual(iceServers(grid), []);
    assert.deepEqual(new Privacy(grid).settings, policy.settings);
    policy.update({ stun: 'Custom', stunUrl: 'https://invalid' });
    assert.deepEqual(iceServers(grid), []);
    policy.update({ stun: 'Custom', stunUrl: 'stun:example.org:3456' });
    assert.deepEqual(iceServers(grid), [{ urls: 'stun:example.org:3456' }]);
});

test('failed discovery opt-in never emits a public announcement', async () => {
    const { net, modules } = fixture();
    modules['core.storage'].api.setUserSetting = async () => false;
    const sent = [];
    net.send = m => sent.push(m);
    await net.setDiscoverable(true);
    assert.equal(net.discoverable, false);
    assert.equal(sent.some(m => m.payload.discoverable), false);
});

test('identity proof excludes private fields and local-only profile metadata', async () => {
    const { net, policy, modules } = fixture();
    const me = { name:'Secret', bio:'Secret', avatarDisc:{ label:'Secret' }, creationNote:'Secret' };
    modules['core.users'].api.getCurrentUser = () => me;
    policy.update({ name:'Friends', bio:'Hidden', avatar:'Hidden' });
    assert.equal(sharedProfile(me, policy.settings, true).name, me.name);
    const sent = [];
    net.send = m => sent.push(m);
    net._startLatencySampling = () => {};
    await net._identify();
    assert.doesNotMatch(JSON.stringify(sent), /Secret/);
});

test('presence restricts friends, pose, gaze, voice and layer details per verified recipient', async () => {
    const { net, policy, grid, packets, modules } = fixture();
    const pm = new PresenceManager(grid);
    pm.localPresence = { publicKey: 'self' };
    policy.update({ name:'Friends', avatar:'Friends', gaze:false });
    net.peers = ['friend','other','blocked','unknown'].map(id => ({ id, publicKey:id, publicKeyVerified:id !== 'unknown' }));
    net.blockedPeers.add('blocked');
    const payload = { name:'Alice', publicKey:'self', bio:'Private', avatarModel:{ hash:'model' },
        position:{ x:10 }, rotation:{ y:1 }, gaze:{ pitch:1 }, speaking:true, audioLevel:0.8,
        activity:{context:'plaza'}, editing:'secret' };
    // The room hint is computed asynchronously. A busy runner can take
    // longer than one timer tick to finish it.
    const hintReady = Promise.withResolvers();
    pm._markAppearanceChanged = () => hintReady.resolve(pm._hint);
    const send = () => pm._sendPresence(modules['core.network'], payload, true);
    send();
    assert.equal(packets.length, 0);
    assert.ok(await hintReady.promise);
    net.discoverable = true;
    pm._matches.set('friend','room');
    pm.remotePresences.set('friend',{roomHint:'room'});
    send();
    assert.equal(packets.length, 2);
    const [[,friend],[,other]] = packets;
    assert.equal(friend.name,'Alice');
    assert.equal(friend.position.x,10);
    assert.equal(friend.speaking,false);
    assert.equal(friend.gaze,null);
    assert.equal(friend.editing,undefined);
    assert.equal(other.name,'Grid user');
    assert.equal(other.position,undefined);
    assert.equal(other.avatarModel,null);
    assert.deepEqual(other.activity,{context:'elsewhere'});
    policy.update({ gaze:true, pose:false });
    send();
    assert.equal(packets[2][1].gaze.pitch,1);
    assert.equal(packets[2][1].position,undefined);
});

test('blocked roster keys suppress signed and unsigned traffic even after peer removal', async () => {
    const { net } = fixture();
    net.blockedPeers.add('b');
    await net._handleMessage({ type:'welcome', payload:{ id:'self', peers:[{id:'r',publicKey:'b'}] } });
    assert.equal(net.peers.length,0);
    net._emit = () => assert.fail('delivered blocked event');
    for (const type of ['broadcast','direct-message','ping']) {
        await net._handleMessage({ type, from:'r', data:{type:'voice-offer'} });
        await net._handleMessage({ type, from:'other', data:{signer:'b'} });
    }
});

test('incoming requests respect DND, friends, block list and revocation', async () => {
    const { policy, prompts, net } = fixture();
    assert.equal(await policy.allow('messages','friend'), true);
    assert.equal(prompts.length, 0);
    await Promise.all([policy.allow('messages','someone'), policy.allow('messages','someone')]);
    assert.equal(prompts.length, 1);
    policy.update({ dnd:true });
    assert.equal(await policy.allow('calls','friend'), false);
    assert.equal(await policy.allow('messages','someone'), false);
    policy.update({ messages:'Everyone' });
    net.blockedPeers.add('someone');
    assert.equal(await policy.allow('messages','someone'), false);
});

test('website approvals are grouped, origin bound, revocable and scoped by space', async () => {
    const { policy, prompts, context } = fixture();
    const screen = {};
    policy.screens.set(screen,'https://one.example');
    policy.screens.set({},'https://two.example');
    assert.ok(await policy.allowScreen(screen,'https://one.example/path?private'));
    assert.ok(await policy.allowScreen(null,'https://two.example/image'));
    assert.equal(await policy.allowScreen(null,'https://three.example'),false);
    assert.equal(prompts.length,1);
    assert.doesNotMatch(prompts[0].message,/private/);
    context.type = 'personal';
    assert.ok(await policy.allowScreen(screen,'https://one.example/'));
    assert.equal(prompts.length,2);
    policy.update({ trusted:['https://one.example'], external:'Block' });
    assert.equal(await policy.allowScreen(screen,'https://one.example'),false);
    policy.update({ external:'Ask first' });
    assert.ok(await policy.allowScreen(screen,'https://one.example'));
    assert.equal(prompts.length,2);
});

test('redacted reports exclude addresses, free text, samples and identity', () => {
    const data = redactedDiagnostics({ connection:{ url:'secret',clientId:'secret',peerCount:3 },
        traffic:{ sent:{ bytes:5, types:{secret:17} } }, clock:{ samples:['secret'] },
        latency:{ last:10, p95:'secret' }, log:[{message:'secret'}] });
    assert.equal(data.connection.peerCount,3);
    assert.equal(data.latency.last,10);
    assert.doesNotMatch(JSON.stringify(data)+buildDiagnosticsReport(data),/secret/);
});

test('only selected browser controllers have input authority and screen hosts cannot grant it', async () => {
    const { grid, modules } = fixture();
    const host = { viewers:new Set(['a','b']), shareEnabled:true, controlSupported:true };
    const manager = Object.assign(Object.create(SharedBrowserManager.prototype), {
        grid, hosts:new Map([['s',host]]), _advanceHostRevision() {}, _broadcastHostState() {}
    });
    modules['core.ui'].api.confirm = async () => ['v1'];
    assert.ok(await manager.setHostControl('s',true));
    assert.equal(manager._controls(host,'a'),false);
    assert.equal(manager._controls(host,'b'),true);
    await manager.setHostControl('s',false);
    assert.equal(manager._controls(host,'b'),false);
    host.controlSupported = false;
    assert.equal(await manager.setHostControl('s',true),false);
});

test('cached redistribution opt-out bypasses even an eligible manifest', async () => {
    const { grid, policy, modules } = fixture();
    const hash = 'f'.repeat(64);
    modules['core.presence'] = { api:{isColocated:()=>true} };
    const files = Object.assign(Object.create(FileManager.prototype), { grid,
        _collectCurrentSpaceFileManifests:()=>[{hash}], hasBlobFor:async()=>true });
    const eligible = () => files._mayReseedInSpace(hash,'viewer',{type:'plaza'});
    assert.ok(await eligible());
    policy.update({ redistribution:false });
    assert.equal(await eligible(),false);
});

test('limited transfers reserve shared payload time and cancellation releases the wait', async () => {
    const files = Object.create(FileManager.prototype);
    files.activeUploads = new Map();
    const a = {}, b = {};
    const first = files._paceUpload(a, 128 * 1024, 128);
    const afterFirst = files._uploadAfter;
    const second = files._paceUpload(b, 128 * 1024, 128);
    assert.equal(files._uploadAfter, afterFirst + 1000);
    files._cancelUpload(a);
    files._cancelUpload(b);
    await Promise.all([first, second]);
    assert.equal(b.cancelPacing, undefined);
});

test('cancelling an incoming voice offer during the prompt never opens a microphone', async () => {
    const { grid, net } = fixture();
    net.peers = [{id:'peer',publicKey:'caller',publicKeyVerified:true}];
    const voice = new VoiceManager(grid);
    voice._createPeerConnection = () => assert.fail('opened a cancelled connection');
    const result = voice._handleVoiceOffer('peer',{});
    voice._handleVoiceEnd('peer');
    assert.equal(await result,false);
});

test('remote profile hosts ask before opening, remember approval and flag changes', async t => {
    let fingerprint = 'a'.repeat(64);
    t.mock.method(globalThis, 'fetch', async () => Response.json({fingerprint,privacy:'Operator statement'}));
    const storage = new Map();
    Object.defineProperty(globalThis,'localStorage',{ configurable:true, value:storage });
    storage.setItem = storage.set.bind(storage);
    storage.getItem = storage.get.bind(storage);
    const prompts = [];
    const visit = () => trustProfileHost(new URL('https://grid.example/'), message => {
        prompts.push(message);
        return prompts.length === 1;
    });
    await visit(); await visit();
    assert.equal(prompts.length,1);
    assert.match(prompts[0], /Operator statement/);
    fingerprint = 'b'.repeat(64);
    await assert.rejects(visit(),/cancelled/);
    assert.match(prompts[1], /changed/);
    assert.equal(storage.getItem('grid-host-trust:https://grid.example'), 'a'.repeat(64));
});
