// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import * as THREE from 'three';
import { startServer } from '../server/server.js';
import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';
import { CryptoManager } from '../src/modules/core/crypto/CryptoManager.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import PermissionModule from '../src/modules/core/permissions/index.js';
import { PermissionManager } from '../src/modules/core/permissions/PermissionManager.js';
import EntitiesModule from '../src/modules/core/entities/index.js';
import { CubeEntity } from '../src/modules/core/entities/default/CubeEntity.js';
import { StrokeEntity } from '../src/modules/core/entities/default/StrokeEntity.js';
import { PointerTools, normalizePointerTools } from '../src/modules/core/ui/PointerTools.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';

// Real server/sockets, signing, entity registry, drawing gesture code, spaces,
// property deltas and permissions. Only DOM/renderer surfaces are stand-ins;
// this is runtime integration coverage, not native mouse or visual QA.
globalThis.WebSocket = WebSocket;
const canvas = {
    getBoundingClientRect: () => ({left:0,top:0,width:800,height:600}),
    setPointerCapture() {}, hasPointerCapture: () => false, releasePointerCapture() {}
};
globalThis.document = {activeElement:null,elementFromPoint:()=>canvas,querySelectorAll:()=>[]};

async function waitFor(predicate, label, timeout = 5000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const result = predicate();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out: ${label}`);
}

function bindApi(target, names) {
    return Object.fromEntries(names.map(name => [name, target[name].bind(target)]));
}

async function runtime(name, dir, port) {
    const modules = new Map(), bus = new Map(), preferences = new Map();
    const grid = {
        hooks:{async filter(_name,value){return value;}},
        storage:{get:(key,fallback)=>preferences.get(key) ?? fallback,set:(key,value)=>preferences.set(key,structuredClone(value))},
        modules:{
            get:id=>modules.get(id) || null,
            getState:()=> 'active',
            on(event,fn){if(!bus.has(event))bus.set(event,new Set());bus.get(event).add(fn);},
            emit(event,data){for(const fn of bus.get(event)||[])fn(data);}
        }
    };
    await fs.mkdir(dir,{recursive:true});
    modules.set('core.storage',{api:{
        get:(key,fallback)=>preferences.get(key) ?? fallback,
        set:(key,value)=>preferences.set(key,structuredClone(value)),
        saveFile:async (name,data)=>fs.writeFile(path.join(dir,name),JSON.stringify(data)),
        readFile:async name=>{try{return JSON.parse(await fs.readFile(path.join(dir,name),'utf8'));}catch(error){if(error.code==='ENOENT')return null;throw error;}}
    }});
    const crypto = new CryptoManager(grid);
    crypto.keyPair = await globalThis.crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);
    crypto.publicKeyHex = Buffer.from(await globalThis.crypto.subtle.exportKey('raw',crypto.keyPair.publicKey)).toString('hex');
    modules.set('core.crypto',{api:bindApi(crypto,['sign','verify','getPublicKey'])});
    const key = crypto.publicKeyHex;
    modules.set('core.users',{api:{getCurrentUser:()=>({name,publicKey:key}),getPublicKey:()=>key,isFriend:()=>false,addRemoteUser(){},removeRemoteUser(){},getRemoteUsers:()=>[]}});
    const camera = new THREE.PerspectiveCamera(60,4/3,0.1,100);
    camera.updateMatrixWorld();
    const scene = {camera,scene:new THREE.Scene(),renderer:{domElement:canvas},api:{getViewMode:()=> 'perspective'}};
    modules.set('core.scene',scene);
    const entities = {...EntitiesModule,api:{...EntitiesModule.api},grid,types:new Map(),entities:new Map(),
        _acceptingTypeReconciliation:true,_typeReconciliationQueue:Promise.resolve()};
    for(const [name,fn] of Object.entries(entities.api))if(typeof fn==='function')entities.api[name]=fn.bind(entities);
    modules.set('core.entities',entities);
    entities.api.registerType('core:stroke',StrokeEntity,{owner:'core.entities'});
    const spaces = new SpaceManager(grid);
    spaces.layerInfo.set(0,{id:0,owner:key,name:'Test drawing',created:Date.now()});
    spaces.layerEntities.set(0,new Set());
    modules.set('core.spaces',{manager:spaces,api:{...bindApi(spaces,['commitEntityTransform','getLayerInfo','getContext','getEntityLayerId','refreshEntityVisibility']),
        beginTransformPreview:ids=>spaces.transformPreview.begin(ids),updateTransformPreview:token=>spaces.transformPreview.send(token),endTransformPreview:token=>spaces.transformPreview.send(token,true),getActiveLayer:()=>spaces.activeLayer,getActiveEntityIds:()=>spaces.layerEntities.get(spaces.activeLayer)}});
    spaces._setupEntityTracking();
    const permissions = {...PermissionModule,grid,manager:new PermissionManager(grid),remotePermissions:new Map(),remoteSessionPermissions:new Map(),api:{}};
    for(const [name,fn] of Object.entries(PermissionModule.api))if(typeof fn==='function')permissions.api[name]=fn.bind(permissions);
    modules.set('core.permissions',permissions);
    const net = new NetworkManager(grid);
    net.discoverable = true; // These participants explicitly join the test roster.
    modules.set('core.network',{manager:net,api:{...bindApi(net,['broadcast','broadcastSigned','sendMessage','sendToPublicKey','sendSignedToPeer','sendSignedToPublicKey','getPeerById','getPeerByPublicKey','on','off']),getConnectionStatus:()=>net.connectionStatus}});
    net.on('broadcast',spaces._onRemoteEntityBroadcast);
    net.on('broadcast',spaces._onPlazaSyncRequest);
    net.on('plaza-sync-response',spaces._onPlazaSyncResponse);
    net.on('layer-entity',spaces._onSignedLayerEntity);
    net.on('layer-entity-request',spaces._onLayerEntityRequest);
    net.on('space-layer-request',spaces._onLayerRequest);
    net.on('space-layer-response',spaces._onLayerResponse);
    const wi = Object.create(WorldInteractions.prototype), history=[];
    wi.grid=grid;wi.history={push:entry=>history.push(entry)};
    modules.set('core.ui',{api:{spawnEntityFromData:wi.spawnEntityFromData.bind(wi)}});
    const pointer = new PointerTools(grid,{},wi);
    pointer.preferences=normalizePointerTools({left:'draw'});
    const errors=[];
    async function connect() {
        net._identifySent=false;net.peers=[];net._pendingSends=[];
        net.ws=new WebSocket(`ws://127.0.0.1:${port}`);
        net.ws.on('message',raw=>{
            if(!net._acceptingMessages)return;
            net._messageQueue=net._messageQueue.then(()=>net._handleMessage(JSON.parse(raw.toString()))).catch(error=>errors.push(error));
        });
        await once(net.ws,'open');net.connectionStatus='connected';
        const oldId=net.clientId;
        await waitFor(()=>net.clientId && net.clientId!==oldId,'welcome');
    }
    async function disconnect() {
        net.connectionStatus='disconnected';
        clearTimeout(net._identifyRefreshTimer);net._identifyRefreshTimer=null;
        net._stopLatencySampling();
        const closed=once(net.ws,'close');net.ws.close();await closed;
        await net._messageQueue;
    }
    async function dispose() {
        pointer.cancel();spaces.transformPreview.destroy();net.destroy();spaces._acceptingWorldSaveOperations=false;
        await net._messageQueue;net.destroy();
        await Promise.all([spaces._remoteLayerWork,spaces._authoritativeBroadcastQueue,spaces._worldRestoreQueue]);
        clearTimeout(spaces.persistTimer);clearTimeout(spaces.plazaPersistTimer);
        await spaces._persistQueue;
        for(const entity of entities.entities.values())entity.onDestroy();
        assert.deepEqual(errors,[],'runtime message handling errors');
    }
    async function draw({x=300,endX=500,y=300,thickness=0.01,right=false}={}) {
        pointer.preferences=normalizePointerTools({...pointer.preferences,drawingTool:'brush',thickness,...(right?{right:'draw',rightDragCamera:false}:{})});
        const event=extra=>({button:right?2:0,buttons:right?2:1,pointerId:1,clientX:x,clientY:y,preventDefault(){},stopPropagation(){},...extra});
        const existing=new Set(entities.entities.keys());
        assert.equal(pointer.begin(event()),true);
        if(endX!==x)pointer.move(event({clientX:endX}));
        pointer.release(event({clientX:endX}));
        return await waitFor(()=>[...entities.entities.values()].find(e=>!existing.has(e.id)),'drawing spawned');
    }
    function erase(mode='sections',x=400,y=300) {
        pointer.preferences=normalizePointerTools({...pointer.preferences,drawingTool:'erase',eraserMode:mode});
        const event={button:0,buttons:1,pointerId:2,clientX:x,clientY:y,preventDefault(){},stopPropagation(){}};
        pointer.begin(event);pointer.release(event);
        return history.at(-1);
    }
    async function snapshotFrom(owner) {
        const requestId=globalThis.crypto.randomUUID();
        const pending=spaces._waitForLayerResponse(requestId,owner.key);
        assert.equal(net.sendToPublicKey(owner.key,{type:'space-layer-request',requestId,ownerPublicKey:owner.key,layerId:0}),true);
        const response=await pending;
        assert.equal(response.verified,true);assert.equal(response.denied,false);
        spaces._syncSuspendDepth++;
        try{for(const id of [...entities.entities.keys()])entities.api.remove(id);}finally{spaces._syncSuspendDepth--;}
        spaces.layerEntities.set(-2,new Set());spaces.remoteEntityIdMap.clear();
        for(const record of response.snapshot.entities){spaces.remoteEntityIdMap.set(record.id,record.id);await spaces._applyDeltaLive({action:'spawn',entity:record},-2);}
        spaces._recordWorldRevision(owner.key,0,response.worldRevision);
        return response;
    }
    return {key,grid,entities,spaces,permissions,net,pointer,history,wi,connect,disconnect,dispose,draw,erase,snapshotFrom};
}

async function fixture(t) {
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'grid-live-movement-'));
    process.env.GRID_DISABLE_P2P='true';
    let server;
    const clients=[];
    t.after(async()=>{
        try{for(const client of clients)client.net.destroy();for(const client of clients)await client.dispose();}
        finally{if(server){for(const ws of server.wss.clients)ws.terminate();await new Promise(resolve=>server.wss.close(resolve));await new Promise(resolve=>server.server.close(resolve));}await fs.rm(dir,{recursive:true,force:true});}
    });
    server=await startServer(29000+process.pid%1000,path.join(dir,'server'));
    const a=await runtime('Drawing Alice',path.join(dir,'alice'),server.port);clients.push(a);
    const b=await runtime('Drawing Bob',path.join(dir,'bob'),server.port);clients.push(b);
    await a.connect();await b.connect();
    await waitFor(()=>a.net.getPeerByPublicKey(b.key)?.publicKeyVerified && b.net.getPeerByPublicKey(a.key)?.publicKeyVerified,'verified peer roster');
    return {a,b,dir};
}

test('owner and visitor drag previews reach peers before release, stay out of snapshots, cancel/expire, and settle on final commit', {timeout:15000}, async t=>{
    const {a,b}=await fixture(t);
    assert.equal(a.permissions.manager.grant(b.key,2,0),true);
    b.permissions.remoteSessionPermissions.set(a.key,{0:2});
    b.spaces.context={type:'visiting',owner:a.key,targetLayer:0};b.spaces.activeLayer=-2;
    b.spaces.layerEntities.set(-2,new Set());b.spaces.remoteEntityIdMaps.set(-2,b.spaces.remoteEntityIdMap);
    const line=await a.draw();await waitFor(()=>b.entities.api.get(line.id),'initial line');
    const original=a.entities.api.get(line.id).position.clone();
    const revision=b.spaces._getWorldRevision(a.key,0);
    const before=a.wi._beginTransformEdit([a.entities.api.get(line.id)], {live:true});
    a.entities.api.get(line.id).position.x=2;
    a.wi._previewTransformEdit(before);
    await waitFor(()=>b.entities.api.get(line.id).position.x===2,'owner motion visible before release');
    assert.equal(a.spaces._snapshotLayer(0).entities[0].data.position.x,original.x,'sender autosave stays authored');
    assert.equal(b.spaces._snapshotLayer(-2).entities[0].data.position.x,original.x,'receiver snapshot stays authored');
    assert.equal(b.spaces._getWorldRevision(a.key,0),revision,'preview does not advance durable revisions');
    a.wi._cancelTransformEdit(before);
    await waitFor(()=>b.entities.api.get(line.id).position.x===original.x,'cancel restored peer');
    const visitorBefore=b.wi._beginTransformEdit([b.entities.api.get(line.id)], {live:true});
    b.entities.api.get(line.id).position.x=3;
    b.wi._previewTransformEdit(visitorBefore);
    await waitFor(()=>a.entities.api.get(line.id).position.x===3,'visitor motion authorized and visible to owner');
    assert.equal(a.spaces._snapshotLayer(0).entities[0].data.position.x,original.x);
    const historyCount=b.history.length;
    b.wi._pushTransformUndo('move',visitorBefore);
    assert.equal(b.history.length,historyCount+1,'one drag creates one undo entry');
    await waitFor(()=>a.spaces._snapshotLayer(0).entities[0].data.position.x===3,'visitor final position committed');
    await a.spaces._authoritativeBroadcastQueue;await b.net._messageQueue;
    assert.equal(b.spaces._snapshotLayer(-2).entities[0].data.position.x,3);
    assert.equal(a.spaces.transformPreview.remote.size,0);
    b.history.at(-1).undo();
    await waitFor(()=>a.entities.api.get(line.id).position.x===original.x,'undo restored owner');
    b.history.at(-1).redo();
    await waitFor(()=>a.entities.api.get(line.id).position.x===3,'redo restored final position');
    const disconnected=a.wi._beginTransformEdit([a.entities.api.get(line.id)], {live:true});
    a.entities.api.get(line.id).position.x=4;a.wi._previewTransformEdit(disconnected);
    await waitFor(()=>b.entities.api.get(line.id).position.x===4,'preview before disconnect');
    b.spaces.transformPreview.expire(Date.now()+3000);
    assert.equal(b.entities.api.get(line.id).position.x,3,'abandoned preview times out to authored pose');
    a.wi._cancelTransformEdit(disconnected);
});

test('owner rejects unauthorized or out-of-layer live movement requests over the real peer transport', {timeout:15000}, async t=>{
    const {a,b}=await fixture(t);
    assert.equal(a.permissions.manager.grant(b.key,1,0),true);
    const line=await a.draw(),original=line.position.x;
    const replies=[];b.net.on('layer-entity-response',message=>replies.push(message));
    for (const entityId of [line.id,'missing-object']) {
        const previous=replies.length;
        b.net.sendToPublicKey(a.key,{type:'layer-entity-request',ownerPublicKey:a.key,layerId:0,action:'preview',
            preview:{gestureId:crypto.randomUUID(),sequence:1,ended:false,
                transforms:[{entityId,position:{x:9,y:0,z:0},rotation:{x:0,y:0,z:0},scale:{x:1,y:1,z:1}}]}});
        await waitFor(()=>replies.length>previous,'preview permission denial');
        assert.equal(replies.at(-1).denied,true);
        assert.equal(line.position.x,original);
        assert.equal(a.spaces.transformPreview.remote.size,0);
    }
});

test('Plaza drag previews are temporary, visible while held, and cancel without changing replicated records', {timeout:15000}, async t=>{
    const {a,b}=await fixture(t);
    for(const client of [a,b]){client.spaces.context={type:'plaza',owner:null,targetLayer:-1};client.spaces.activeLayer=-1;client.spaces.layerEntities.set(-1,new Set());}
    const line=await a.draw();await waitFor(()=>b.entities.api.get(line.id),'initial Plaza line');
    const before=a.wi._beginTransformEdit([a.entities.api.get(line.id)], {live:true}),original=a.entities.api.get(line.id).position.x;
    a.entities.api.get(line.id).position.x=2;a.wi._previewTransformEdit(before);
    await waitFor(()=>b.entities.api.get(line.id).position.x===2,'Plaza movement before release');
    assert.equal(b.spaces.plazaState.entities[0].data.position.x,original);
    a.wi._cancelTransformEdit(before);await waitFor(()=>b.entities.api.get(line.id).position.x===original,'Plaza cancel');
});

test('Flatland Ground survives a signed layer snapshot, live reset and rejoin', {timeout:15000}, async t=>{
    const {a,b}=await fixture(t);
    for (const client of [a,b]) {
        client.entities.api.registerType('core:cube',CubeEntity,{owner:'core.entities'});
    }
    assert.equal(a.permissions.manager.grant(b.key,2,0),true);
    b.permissions.remoteSessionPermissions.set(a.key,{0:2});
    const cube=await a.wi.spawnEntityFromData('core:cube',{
        position:{x:18,y:0.25,z:0.25},flatlandPresentation:'ground'
    });
    b.spaces.context={type:'visiting',owner:a.key,targetLayer:0};
    b.spaces.activeLayer=-2;
    b.spaces.remoteEntityIdMaps.set(-2,b.spaces.remoteEntityIdMap);
    await b.snapshotFrom(a);
    const visitorPolicy=()=>b.entities.api.getFlatlandPresentationPolicy(b.entities.api.get(cube.id));
    assert.equal(visitorPolicy(),'ground');
    // High jitter grades an open WebSocket as unstable. The final edit
    // still has to arrive even if there is no later revision to force resync.
    a.net.connectionStatus='unstable';
    a.wi.setEntityPresentation(cube.id,{flatlandPresentation:'default'});
    await waitFor(()=>visitorPolicy()==='upright','visitor receives default');
    a.wi.setEntityPresentation(cube.id,{flatlandPresentation:'ground'});
    await waitFor(()=>visitorPolicy()==='ground','visitor receives Ground');
    await b.snapshotFrom(a);
    assert.equal(visitorPolicy(),'ground');
});
