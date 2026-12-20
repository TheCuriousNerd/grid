// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import definition, { normalizePanel, normalizePolicy } from '../index.js';
const owner='04'+'a'.repeat(128),a='04'+'b'.repeat(128),b='04'+'c'.repeat(128),stranger='04'+'d'.repeat(128);
const scope={owner,layer:7};
const party={id:'party-one',leader:a,members:[{publicKey:a},{publicKey:b}]};
function host(){
    const h={...definition,alive:true,scopeId:`${owner}:7`,partyClaims:new Map(),challenges:new Map(),out:[],
        ledger:{version:1,revision:1,definitions:{health:{label:'Health',min:0,max:100,default:100,enabled:true}},players:Object.fromEntries([owner,a,b,stranger].map(key=>[key,{name:key.slice(0,8),values:{health:80}}]))}};
    h.scope=()=>scope;h.me=()=>owner;h.level=key=>key===owner?4:1;h.canView=()=>true;
    h.apiOf=()=>null;h.persist=state=>{h.ledger=state;};h.changed=()=>{};
    h.send=async(key,payload)=>h.out.push({key,payload});
    return h;
}
async function query(h,key,party=null,challenge=h.challenges.get(key)?.token){
    const request={kind:'query',id:crypto.randomUUID(),scope,party,challenge};
    await h.receive({verified:true,signer:key,payload:request});return {reply:h.out.at(-1).payload,request};
}
test('owner filters replies to self unless two fresh signed party claims agree',async()=>{
    const h=host();let response=await query(h,a,party);
    assert.deepEqual(Object.keys(response.reply.state.players),[a]);
    await query(h,a,party);await query(h,b,party);response=await query(h,b,party);
    assert.deepEqual(Object.keys(response.reply.state.players).sort(),[a,b].sort());
    const fake={...party,members:[...party.members,{publicKey:stranger}]};
    response=await query(h,stranger,fake);response=await query(h,stranger,fake);
    assert.deepEqual(Object.keys(response.reply.state.players),[stranger]);
    response=await query(h,a,party);assert.equal(response.reply.state.players[stranger],undefined);
    await query(h,a,null);response=await query(h,b,party);
    assert.deepEqual(Object.keys(response.reply.state.players),[b]);
});
test('replaying an old party query cannot renew an expired visibility lease',async()=>{
    const h=host();await query(h,a,party);const signed=await query(h,a,party);await query(h,b,party);await query(h,b,party);
    h.partyClaims.get(a).expires=0;
    await h.receive({verified:true,signer:a,payload:signed.request});
    assert.equal(h.partyClaims.get(a).expires,0);
    const result=await query(h,b,party);assert.deepEqual(Object.keys(result.reply.state.players),[b]);
});
test('space policy is normalized and viewer policy writes are rejected at the authority boundary',async()=>{
    const h=host();await query(h,a);
    const config={panels:[{id:'vitals',title:'{player}',player:owner,accent:'#ff3344'}],autoOpen:true};
    await h.receive({verified:true,signer:a,payload:{kind:'mutate',id:'change',scope,challenge:h.challenges.get(a).token,baseRevision:1,op:{type:'policy',policy:config}}});
    assert.match(h.out.at(-1).payload.error,/Owner\/admin/);assert.equal(h.ledger.policy,undefined);
    h.level=key=>key===owner?4:key===a?3:1;await query(h,a);
    await h.receive({verified:true,signer:a,payload:{kind:'mutate',id:'admin',scope,challenge:h.challenges.get(a).token,baseRevision:1,op:{type:'policy',policy:config}}});
    assert.equal(h.out.at(-1).payload.error,null);assert.equal(h.ledger.policy.panels[0].player,'self');
    assert.equal(h.ledger.policy.autoOpen,true);assert.equal(h.ledger.policy.panels[0].accent,'#ff3344');
    assert.equal(Object.keys(h.out.at(-1).payload.state.players).length,4);
    assert.equal(normalizePolicy().autoOpen,false);
});
test('visitors receive shared defaults, no automatic HUD when off, one automatic HUD when on, and no repeated reopening',()=>{
    const widgets=new Map();let created=0,shown=0,removed=0;
    const ui={getWidget:id=>widgets.get(id),createWidget:opts=>{created++;const handle={show:()=>shown++};widgets.set(opts.id,handle);return handle;},removeWidget:id=>{removed++;widgets.delete(id);}};
    const m={...definition,alive:true,panels:[normalizePanel({id:'personal'})],personalPanels:[normalizePanel({id:'personal'})],hudWidgets:new Set(),hudViews:new Map(),scope:()=>scope,me:()=>a,canManageHere:()=>false,
        remote:{policy:normalizePolicy({panels:[{id:'space',title:'{player}',accent:'#ff3344'}]})},grid:{modules:{get:()=>null}},apiOf:()=>ui,renderPanels(){}};
    m.syncPanels();assert.equal(created,0);assert.equal(m.panels[0].id,'space');
    m.remote.policy.autoOpen=true;m.syncPanels();assert.equal(created,1);assert.ok(shown>0);
    const afterShow=shown;m.syncPanels();assert.equal(shown,afterShow);assert.equal(created,1);
    assert.equal(m.panels[0].accent,'#ff3344');assert.equal(m.personalPanels[0].id,'personal');
    assert.throws(()=>m.savePanels([]),/Owner\/admin/);
    m.removePanelWidgets();assert.equal(widgets.size,0);assert.equal(removed,1);
});
test('local snapshot immediately drops cached former party peers on leaving a party',()=>{
    const m={...definition,scope:()=>scope,selectScope:()=>scope,me:()=>a,level:()=>1,localParty:()=>null,lastSync:Date.now(),remote:{version:1,revision:1,players:{[a]:{values:{health:70}},[b]:{values:{health:80}}},definitions:{}}};
    assert.deepEqual(Object.keys(m.snapshot().players),[a]);
});

test('manual Show my panels works before a presentation context has been initialized',()=>{
    const widgets=new Map();let shown=0;
    const ui={getWidget:id=>widgets.get(id),createWidget:opts=>{const handle={show:()=>shown++};widgets.set(opts.id,handle);return handle;},removeWidget:id=>widgets.delete(id)};
    const m={...definition,alive:true,panels:[],personalPanels:[],hudWidgets:new Set(),hudViews:new Map(),scope:()=>scope,me:()=>a,canManageHere:()=>false,
        remote:{policy:normalizePolicy({autoOpen:false,panels:[{id:'space'}]})},grid:{modules:{get:()=>null}},apiOf:()=>ui,renderPanels(){}};
    m.showMyPanels();assert.equal(widgets.size,1);assert.ok(shown>0);
});
