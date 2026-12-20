// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { TransformPreview, normalizeTransformPreview } from '../src/modules/core/spaces/TransformPreview.js';
import { Entity, getEntityPersistenceTransform } from '../src/modules/core/entities/Entity.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';
import SpacesModule from '../src/modules/core/spaces/index.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import { PartyManager } from '../src/modules/core/spaces/PartyManager.js';

test('loaded spaces preview APIs support world edits and use the replacement manager after reload', async t => {
    const calls = [];
    t.mock.method(SpaceManager.prototype, 'init', async function () {
        this.transformPreview = {
            begin: ids => { const token = { manager: this, ids }; calls.push(['begin', token]); return token; },
            send: (token, ended = false) => calls.push(['send', this, token, ended])
        };
    });
    t.mock.method(PartyManager.prototype, 'init', async () => {});
    const module = { ...SpacesModule, api: { ...SpacesModule.api } };
    const grid = { modules: { get: id => id === 'core.spaces' ? module : null } };
    const wi = Object.create(WorldInteractions.prototype);
    wi.grid = grid;
    wi._snapshotTransforms = () => [{ id: 'one' }];
    let previousManager;
    for (let load = 0; load < 2; load++) {
        await module.onLoad(grid, {});
        assert.notEqual(module.manager, previousManager);
        const before = wi._beginTransformEdit([], { live: true });
        const token = calls.at(-1)[1];
        assert.equal(token.manager, module.manager);
        assert.deepEqual(token.ids, ['one']);
        wi._previewTransformEdit(before);
        assert.deepEqual(calls.at(-1), ['send', module.manager, token, false]);
        wi._endTransformPreview(before);
        assert.deepEqual(calls.at(-1), ['send', module.manager, token, true]);
        previousManager = module.manager;
    }
});

function fixture(t) {
    const entities=new Map(),messages=[];
    let allowed=true;
    const manager={activeLayer:0,context:{type:'personal'},layerEntities:new Map([[0,new Set(['one','two'])]]),
        grid:{modules:{get:id=>id==='core.entities'?{api:{get:id=>entities.get(id)}}:id==='core.permissions'?{api:{can:()=>allowed}}:id==='core.users'?{api:{getCurrentUser:()=>({publicKey:'local'})}}:null}},
        _broadcastEntityDelta:(action,payload,scope)=>messages.push({action,payload,scope}),
        _sendEntityRequest:(action,payload,scope)=>messages.push({action,payload,scope})};
    for(const id of ['one','two']){
        const entity=new Entity(id,'core:cube',{position:{x:0,y:0,z:0}},manager.grid);
        entity.mesh=new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshBasicMaterial());
        entities.set(id,entity);
    }
    const preview=new TransformPreview(manager);manager.transformPreview=preview;
    t.after(()=>{preview.destroy();for(const e of entities.values())e.onDestroy();});
    return {preview,entities,messages,manager,setAllowed:value=>{allowed=value;}};
}
const packet=(sequence=1,ended=false)=>({gestureId:'test-gesture',sequence,ended,
    transforms:ended?[{entityId:'one'}]:[{entityId:'one',position:{x:2,y:3,z:4},rotation:{x:0,y:0,z:0},scale:{x:1,y:1,z:1}}]});

test('preview validation permits only bounded complete poses and end IDs',()=>{
    assert.ok(normalizeTransformPreview(packet()));
    assert.ok(normalizeTransformPreview(packet(2,true)));
    for(const value of [{...packet(),sequence:Infinity},{...packet(),gestureId:'<script>'},{...packet(),transforms:Array(129).fill(packet().transforms[0])},
        {...packet(),transforms:[{...packet().transforms[0],position:{x:NaN,y:0,z:0}}]},
        {...packet(),transforms:[{...packet().transforms[0],scale:{x:0,y:1,z:1}}]}])assert.equal(normalizeTransformPreview(value),null);
});

test('local previews are throttled, pin authored snapshots, respect permission changes and end in their original scope',t=>{
    const h=fixture(t),entity=h.entities.get('one');
    const token=h.preview.begin(['one']);
    entity.position.x=2;h.preview.send(token);
    for(let i=0;i<100;i++){entity.position.x+=0.001;h.preview.send(token);}
    assert.equal(h.messages.length,1,'a mousemove/frame burst sends at most once per 50ms');
    assert.equal(getEntityPersistenceTransform(entity).position.x,0,'autosaves retain pre-drag position');
    h.setAllowed(false);token.lastSent=0;h.preview.send(token);assert.equal(h.messages.length,1,'revoked objects are not previewed');
    h.manager.context={type:'plaza'};h.manager.activeLayer=-1;
    h.preview.send(token,true);
    assert.equal(h.messages[1].scope.context,'layer','end cannot be sent to the newly active world');
    assert.equal(h.messages[1].payload.preview.ended,true);
    assert.equal(h.preview.local.size,0);
    assert.equal(getEntityPersistenceTransform(entity),entity,'end releases snapshot pin');
});

test('remote preview changes live pose only; cancellation, duplicate packets and timeout restore the authored pose',t=>{
    const h=fixture(t),entity=h.entities.get('one');
    assert.equal(h.preview.receive(packet(),0),true);
    entity.onUpdate(0);
    assert.deepEqual(entity.mesh.position.toArray(),[2,3,4]);
    assert.equal(getEntityPersistenceTransform(entity).position.x,0);
    assert.equal(h.preview.receive(packet(),0),false,'same sequence cannot replay');
    h.preview.receive(packet(2,true),0);
    assert.equal(entity.position.x,0);assert.equal(entity._suspendParentAttachment,undefined);
    assert.equal(getEntityPersistenceTransform(entity),entity);
    h.preview.receive(packet(3),0);h.preview.expire(Date.now()+3000);
    assert.equal(entity.position.x,0);
    assert.equal(h.preview.remote.size,0);
});

test('local editing ignores peer previews, preserves attachment fallback pose, and teardown clears all state',t=>{
    const h=fixture(t),entity=h.entities.get('one');
    entity.position.x=5;
    entity._parentAttachmentTransformEdit={authored:{position:{x:1,y:0,z:0},rotation:{x:0,y:0,z:0},scale:{x:1,y:1,z:1}}};
    const token=h.preview.begin(['one']);
    assert.equal(getEntityPersistenceTransform(entity).position.x,1);
    h.preview.receive(packet(),0);assert.equal(entity.position.x,5,'a peer cannot overwrite an active local edit');
    token.reconcilePersistenceTransform();assert.equal(getEntityPersistenceTransform(entity),entity,'ordinary final commit adopts live pose');
    h.preview.send(token,true);h.preview.destroy();
    assert.equal(h.preview.timer,null);assert.equal(h.preview.sequences.size,0);
});

test('Move tool and carried-object drag feed preview updates from the actual movement paths',()=>{
    const wi=Object.create(WorldInteractions.prototype),before=[];
    let previews=0;
    wi._previewTransformEdit=value=>{assert.equal(value,before);previews++;};
    const entity={position:new THREE.Vector3(),rotation:new THREE.Euler()};
    wi.moveState={entity,stage:'horizontal',lastX:20,lastY:20,undoBefore:before};
    wi._raycastGround=()=>new THREE.Vector3(2,0,3);
    wi._applyMovePosition();assert.deepEqual(entity.position.toArray(),[2,0,3]);assert.equal(previews,1);
    const camera=new THREE.PerspectiveCamera();camera.updateMatrixWorld();
    wi.grid={modules:{get:()=>({camera})}};
    wi._mouseRay=()=>new THREE.Ray(new THREE.Vector3(),new THREE.Vector3(0,0,-1));
    wi._updateDropTargetHighlight=()=>{};wi._updateDomDropHover=()=>{};
    wi.dragState={members:[{entity,offset:new THREE.Vector3()}],distance:3,camYaw:wi._cameraYaw(camera),lastX:20,lastY:20,undoBefore:before};
    wi._updateDragPosition();assert.deepEqual(entity.position.toArray(),[0,0,-3]);assert.equal(previews,2);
});

test('spaces teardown cancels unfinished local poses before autosave pins are released',t=>{
    const h=fixture(t),entity=h.entities.get('one');
    const token=h.preview.begin(['one']);
    entity.position.x=7;h.preview.send(token);
    h.preview.destroy();
    assert.equal(entity.position.x,0);
    assert.equal(getEntityPersistenceTransform(entity),entity);
    assert.equal(h.preview.local.size,0);
    assert.equal(h.messages.at(-1).payload.preview.ended,true);
});
