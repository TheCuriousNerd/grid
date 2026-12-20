// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import { cutStroke } from '../src/modules/core/ui/StrokeErase.js';
import { StrokeEntity, createStrokeGeometry, normalizeStrokeData } from '../src/modules/core/entities/default/StrokeEntity.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';

const ink = () => ({strokePoints:[[-1,0,0],[1,0,0]],strokeNormal:[0,0,1],strokeWidth:0.04,strokeThickness:0.01,color:'#ffcc00'});
const identity = new THREE.Matrix4();
const origin = new THREE.Vector3();

test('stroke depth is measurable, zero and legacy strokes stay flat, and rotated depth follows the drawing normal', () => {
    for(const [thickness,normal,axis] of [[0,[0,0,1],'z'],[0.07,[0,0,1],'z'],[0.08,[0,1,0],'y']]) {
        const geometry=createStrokeGeometry({...ink(),strokePoints:[[0,0,0]],strokeNormal:normal,strokeThickness:thickness});
        geometry.computeBoundingBox();
        assert.ok(Math.abs(geometry.boundingBox.max[axis]-geometry.boundingBox.min[axis]-thickness)<1e-7);
        geometry.dispose();
    }
    assert.equal(normalizeStrokeData({...ink(),strokeThickness:undefined}).thickness,0);
    for(const strokeBreaks of [[0],[2],[-1],[1.5],{}]) assert.throws(()=>createStrokeGeometry({...ink(),strokeBreaks}));
});

test('section eraser analytically cuts a sparse segment, keeps disconnected survivors and roundtrips through persisted geometry', async () => {
    const result=cutStroke(ink(),identity,origin,0.1);
    assert.deepEqual(result.strokeBreaks,[2]);
    assert.equal(result.strokePoints.length,4);
    assert.ok(Math.abs(result.strokePoints[1][0]+0.12)<1e-8);
    assert.ok(Math.abs(result.strokePoints[2][0]-0.12)<1e-8);
    assert.equal(result.strokeThickness,0.01);
    const entity=new StrokeEntity('ink','core:stroke',JSON.parse(JSON.stringify(result)),{modules:{get:()=>null}});
    await entity.onCreate();
    entity.mesh.updateMatrixWorld();
    const ray=new THREE.Raycaster(new THREE.Vector3(0,0,1),new THREE.Vector3(0,0,-1));
    assert.equal(ray.intersectObject(entity.mesh).length,0,'there is no geometry bridging the erased gap');
    ray.ray.origin.x=0.5;
    assert.ok(ray.intersectObject(entity.mesh).length>0,'untouched ink remains');
    entity.onDestroy();
});

test('eraser cuts crossing segments, endpoints, dots, and previously disconnected sections without inventing connections', () => {
    assert.equal(cutStroke(ink(),identity,new THREE.Vector3(0,5,0),0.1),undefined);
    assert.equal(cutStroke({...ink(),strokePoints:[[0,0,0]]},identity,origin,0.1),null);
    assert.equal(cutStroke(ink(),identity,origin,5),null);
    const endpoint=cutStroke(ink(),identity,new THREE.Vector3(-1,0,0),0.1);
    assert.deepEqual(endpoint.strokeBreaks,[]);
    assert.ok(endpoint.strokePoints[0][0]>-1);
    const broken={...ink(),strokePoints:[[-1,0,0],[-0.5,0,0],[0.5,0,0],[1,0,0]],strokeBreaks:[2]};
    assert.equal(cutStroke(broken,identity,origin,0.1),undefined,'empty gaps are not erased as imagined segments');
    const bent={...ink(),strokePoints:[[-1,0,0],[0,0,0],[1,0,0]]};
    const cut=cutStroke(bent,identity,origin,0.1);
    assert.deepEqual(cut.strokeBreaks,[2]);
    assert.equal(cut.strokePoints.length,4);
});

test('eraser preserves local pose under rotated/scaled transforms and repeated cuts never reconnect gaps', () => {
    const matrix=new THREE.Matrix4().compose(new THREE.Vector3(4,5,6),new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0,1,0),Math.PI/2),new THREE.Vector3(2,2,2));
    const result=cutStroke(ink(),matrix,new THREE.Vector3(4,5,6),0.1);
    assert.deepEqual(result.strokeBreaks,[2]);
    assert.ok(Math.abs(result.strokePoints[1][0]+0.07)<1e-8);
    assert.ok(Math.abs(result.strokePoints[2][0]-0.07)<1e-8);
    const second=cutStroke(result,matrix,new THREE.Vector3(0.5,0,0).applyMatrix4(matrix),0.1);
    assert.equal(second.strokeBreaks.length,2);
    assert.equal(second.strokePoints.length,6);
});

test('one mixed eraser transaction persists shape edits and deletions with undo/redo, filters permissions/inactive objects and rejects concurrent changes', async () => {
    const entities=new Map(),commits=[],history=[];
    const grid={modules:{get:id=>id==='core.entities'?{api:{get:id=>entities.get(id)}}:id==='core.spaces'?{api:{commitEntityTransform:(id,patch)=>commits.push([id,structuredClone(patch)])}}:null}};
    for(const id of ['cut','remove','denied','inactive','changed']) {
        const entity=new StrokeEntity(id,'core:stroke',{...ink(),owner:id==='denied'?'denied':'allowed'},grid);
        await entity.onCreate();entities.set(id,entity);
    }
    const wi=Object.create(WorldInteractions.prototype);
    wi.grid=grid;wi.history={push:entry=>history.push(entry)};
    wi._activeEntityIds=()=>new Set(['cut','remove','denied','changed']);
    wi._canLocally=(action,owner)=>owner==='allowed';
    wi._serializeEntity=e=>({id:e.id,type:e.type,data:structuredClone(e.data)});
    wi._removeByIds=ids=>ids.forEach(id=>{entities.get(id)?.onDestroy();entities.delete(id);});
    wi._respawnSnapshots=async records=>{for(const record of records){const entity=new StrokeEntity(record.id,record.type,structuredClone(record.data),grid);await entity.onCreate();entities.set(record.id,entity);}};
    const before={strokePoints:ink().strokePoints,strokeBreaks:[]};
    const after=cutStroke(ink(),identity,origin,0.1);
    entities.get('changed').setStrokeData({strokePoints:[[-2,0,0],[2,0,0]]});
    assert.equal(wi.applyDrawingEraseEdits([
        {id:'cut',before,after}, {id:'remove',before,after:null},
        {id:'denied',before,after}, {id:'inactive',before,after:null}, {id:'changed',before,after}
    ]),true);
    assert.equal(history.length,1);
    assert.equal(entities.has('remove'),false);
    assert.deepEqual(entities.get('cut').data.strokeBreaks,[2]);
    assert.deepEqual(commits[0][1].propertyOverrides.strokeBreaks,[2]);
    assert.deepEqual(entities.get('denied').data.strokePoints,before.strokePoints);
    assert.equal(entities.has('inactive'),true);
    assert.deepEqual(entities.get('changed').data.strokePoints,[[-2,0,0],[2,0,0]]);
    await history[0].undo();
    assert.equal(entities.has('remove'),true);
    assert.deepEqual(entities.get('cut').data.strokePoints,before.strokePoints);
    assert.deepEqual(entities.get('cut').data.strokeBreaks,[]);
    history[0].redo();
    assert.equal(entities.has('remove'),false);
    assert.deepEqual(entities.get('cut').data.strokeBreaks,[2]);
    for(const entity of entities.values())entity.onDestroy();
});

test('remote point/break changes rebuild a live stroke geometry on update', async () => {
    const entity=new StrokeEntity('ink','core:stroke',ink(),{modules:{get:()=>null}});
    await entity.onCreate();
    const geometry=entity.mesh.geometry;
    Object.assign(entity.data,cutStroke(entity.data,identity,origin,0.1));
    entity.onUpdate(0);
    assert.notEqual(entity.mesh.geometry,geometry);
    entity.mesh.updateMatrixWorld();
    assert.equal(new THREE.Raycaster(new THREE.Vector3(0,0,1),new THREE.Vector3(0,0,-1)).intersectObject(entity.mesh).length,0);
    entity.onDestroy();
});

test('space property deltas apply validated section cuts to live strokes and saved snapshots only', async () => {
    const data=ink(),manager=Object.create(SpaceManager.prototype);
    const entity=new StrokeEntity('ink','core:stroke',data,{modules:{get:()=>null}});
    await entity.onCreate();
    const cut=cutStroke(data,identity,origin,0.1);
    const shape={strokePoints:cut.strokePoints,strokeBreaks:cut.strokeBreaks};
    const patch=manager._entityPropertyPatch(entity,{propertyOverrides:shape});
    assert.equal(manager._applyEntityPropertyPatch(entity,patch),true);
    assert.deepEqual(entity.data.strokeBreaks,[2]);
    const snapshot={id:'ink',type:'core:stroke',data:ink()};
    assert.equal(manager._applyEntityPropertyPatch(snapshot,shape),true);
    assert.deepEqual(snapshot.data.strokePoints,shape.strokePoints);
    const before=structuredClone(snapshot.data);
    for(const invalid of [{strokePoints:[]},{strokePoints:[[NaN,0,0]]},{...shape,strokeBreaks:[999]}]) {
        assert.equal(manager._applyEntityPropertyPatch(snapshot,invalid),false);
        assert.deepEqual(snapshot.data,before);
    }
    const cube={type:'core:cube',data:{}};
    assert.equal(manager._applyEntityPropertyPatch(cube,shape),false);
    assert.deepEqual(cube.data,{});
    entity.onDestroy();
});

test('point-budget protection preserves untouched sections and still permits whole-stroke removal', () => {
    const data=ink();
    // Use a weaving line to create more cut boundaries than the source budget.
    data.strokePoints=Array.from({length:1024},(_,i)=>[i%2?-1:1,i/100000,0]);
    assert.equal(cutStroke(data,identity,origin,0.1),undefined);
    assert.equal(cutStroke(data,identity,origin,0.1,true),null);
});

test('dense stroke buffers preserve triangle budgets, breaks and degenerate segments without padding geometry', () => {
    for(const thickness of [0,0.02]) {
        const points=Array.from({length:1024},(_,i)=>[i/100,Math.sin(i/20),0]);
        points[5]=points[4].slice();
        const geometry=createStrokeGeometry({...ink(),strokePoints:points,strokeThickness:thickness,strokeBreaks:[10,100]});
        const dotVertices=thickness?132:36,segmentVertices=thickness?36:6;
        assert.equal(geometry.attributes.position.count,1024*dotVertices+(1023-2-1)*segmentVertices);
        assert.ok(geometry.attributes.position.array instanceof Float32Array);
        assert.ok(geometry.attributes.normal.array.every(Number.isFinite));
        geometry.computeBoundingBox();
        assert.ok(geometry.boundingBox.max.x<10.3);
        geometry.dispose();
    }
});

test('committed erased shape stays stable over subsequent frames without repeated geometry rebuilds', async () => {
    const entity=new StrokeEntity('ink','core:stroke',ink(),{modules:{get:()=>null}});
    await entity.onCreate();
    entity.setStrokeData(cutStroke(entity.data,identity,origin,0.1));
    const geometry=entity.mesh.geometry;
    let disposed=0;geometry.addEventListener('dispose',()=>disposed++);
    for(let i=0;i<120;i++)entity.onUpdate(1/60);
    assert.equal(entity.mesh.geometry,geometry);
    assert.equal(disposed,0);
    entity.onDestroy();
});
