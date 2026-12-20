// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { skyConfiguration, sampleProceduralSky, createProceduralSkyTexture } from '../src/modules/core/components/builtins/proceduralSky.js';
import { SpaceLightingComponentRuntime } from '../src/modules/core/components/builtins/SpaceLightingComponent.js';

test('sky direction agrees with sunlight; samples are continuous and finite at poles and seam', () => {
    const config = skyConfiguration({}, {x:0,y:-1,z:0});
    assert.deepEqual(config.sun, [-0,1,-0]);
    assert.ok(sampleProceduralSky(0,1,0,config)[0] > sampleProceduralSky(1,0,0,config)[0]*5);
    for (const direction of [[0,1,0],[0,-1,0],[-1,0,0],[1,0,0]]) {
        assert.ok(sampleProceduralSky(...direction,config).every(v => Number.isFinite(v) && v >= 0));
    }
    const left = sampleProceduralSky(-1,0.2,1e-8,config);
    const right = sampleProceduralSky(-1,0.2,-1e-8,config);
    left.forEach((v,i) => assert.ok(Math.abs(v-right[i]) < 1e-6));
    const texture = createProceduralSkyTexture(config,64,32);
    assert.equal(texture.mapping, THREE.EquirectangularReflectionMapping);
    assert.equal(texture.image.data.length,64*32*4);
    texture.dispose();
});

test('lighting edits reuse sky textures; sky changes and destruction dispose borrowed textures', () => {
    const component = {version:2,properties:{skyMode:'procedural',keyX:0,keyY:-1,keyZ:0}};
    let activeOwner, texture;
    const api = {applyLighting:()=>true,resetLighting:()=>true,
        applyAtmosphere(owner,value){activeOwner=owner;texture=value.texture;return true;},
        resetAtmosphere(owner){if(owner===activeOwner)texture=null;}};
    const runtime = new SpaceLightingComponentRuntime({getComponent:()=>component,grid:{modules:{get:()=>({api})}}});
    runtime.start(); const first=texture;
    let disposed=0;first.addEventListener('dispose',()=>disposed++);
    component.properties.fillIntensity=2;runtime.update();assert.equal(texture,first);
    component.properties.skyHaze=0.8;runtime.update();assert.notEqual(texture,first);assert.equal(disposed,1);
    const second=texture;second.addEventListener('dispose',()=>disposed++);
    runtime.destroy();assert.equal(texture,null);assert.equal(disposed,2);
    runtime.destroy();assert.equal(disposed,2);
});

import { resolveSkyTime } from '../src/modules/core/components/builtins/skyTime.js';
import { ProceduralSkyGenerator } from '../src/modules/core/components/builtins/proceduralSkyGpu.js';

test('day clock wraps, rotates sun path, fades illumination and respects duration', () => {
    const noon=resolveSkyTime({skyTimeOfDay:12});
    const midnight=resolveSkyTime({skyTimeOfDay:0});
    assert.ok(noon.direction.y < -.999);assert.ok(midnight.direction.y > .999);
    assert.equal(noon.sunlight,1);assert.equal(midnight.sunlight,0);
    assert.ok(midnight.ambient < .03);
    assert.equal(resolveSkyTime({skyTimeOfDay:18,skyDayMinutes:2,skyCycle:true},60).hour,6);
    assert.equal(resolveSkyTime({skyTimeOfDay:18,skyDayMinutes:2,skyCycle:false},60).hour,18);
    assert.ok(resolveSkyTime({skyTimeOfDay:6,skyNorth:90}).direction.z < -.999);
});

test('GPU sky preserves render and XR state even on a failed render; environments update sparsely', () => {
    const sky=new ProceduralSkyGenerator();const original={id:'main'};
    let current=original,renders=0,fail=false;
    const renderer={xr:{enabled:true},autoClear:false,getRenderTarget:()=>current,
        getActiveCubeFace:()=>2,getActiveMipmapLevel:()=>1,
        setRenderTarget(target){current=target;},render(){renders++;if(fail)throw new Error('GPU failure');}};
    const config=skyConfiguration({}, {x:0,y:-1,z:0});
    sky.render(renderer,config,0);assert.equal(renders,2);
    sky.render(renderer,config,.1);assert.equal(renders,3);
    sky.render(renderer,config,1.1);assert.equal(renders,5);
    fail=true;assert.throws(()=>sky.render(renderer,config,2),/GPU failure/);
    assert.equal(current,original);assert.equal(renderer.xr.enabled,true);assert.equal(renderer.autoClear,false);
    sky.dispose();
});

test('cycle advances only while enabled and stops after destruction', () => {
    const component={version:2,properties:{skySunControl:'time',skyTimeOfDay:12,skyCycle:true,skyDayMinutes:1,keyIntensity:1,fillIntensity:1}};
    let value;
    const api={applyLighting(_owner,next){value=next;return true;},resetLighting(){}};
    const runtime=new SpaceLightingComponentRuntime({getComponent:()=>component,grid:{modules:{get:()=>({api})}}});
    runtime.start();assert.ok(value.directionalDirection.y < -.99);
    runtime.updateFrame(30);assert.ok(value.directionalDirection.y > .99);assert.equal(value.directionalIntensity,0);
    component.properties.skyCycle=false;runtime.update();runtime.updateFrame(30);
    assert.ok(value.directionalDirection.y < -.99);
    runtime.destroy();runtime.updateFrame(30);assert.equal(runtime.elapsed,0);
});

import { resolveMoon } from '../src/modules/core/components/builtins/skyTime.js';
import { createSpaceLightingComponentDefinition } from '../src/modules/core/components/builtins/SpaceLightingComponent.js';

test('moon has independent elongation, month, inclined position and size', () => {
    const p={skyTimeOfDay:12,skyCycle:true,skyDayMinutes:1,moonCycleDays:30,moonAgeDays:0};
    const initial=resolveMoon(p,0), nextDay=resolveMoon(p,60),full=resolveMoon(p,60*15);
    assert.notDeepEqual(initial.direction,nextDay.direction,'same solar hour has a different moon position next day');
    assert.equal(full.phase,.5);assert.ok(full.direction[1]<-.99);
    assert.notDeepEqual(resolveMoon({...p,moonAgeDays:7,moonInclination:0}).direction,
        resolveMoon({...p,moonAgeDays:7,moonInclination:30}).direction);
    assert.equal(resolveMoon({...p,moonSize:2,moonEnabled:false}).size,2);
    assert.equal(resolveMoon({...p,moonEnabled:false}).enabled,false);
});

test('late visitor uses owner clock despite device skew; stale configuration and destroyed runtimes reject state', async () => {
    let now=1_000_000;let baseline;
    const component={version:2,properties:{skySunControl:'time',skyTimeOfDay:17,skyCycle:true,skyDayMinutes:1,keyIntensity:1,fillIntensity:1}};
    function client(authority){
        let light;
        const modules={
            'core.scene':{api:{applyLighting(_o,value){light=value;return true;},resetLighting(){}}},
            'core.network':{api:{getNetworkTime:()=>now,getClockDiagnostics:()=>({synchronized:true,clockId:'same-server'})}},
            'core.spaces':{api:{getContext:()=>({type:'personal'})}}
        };
        const context={getComponent:()=>component,grid:{modules:{get:id=>modules[id]}},
            replication:{isEnabled:()=>true,isShared:()=>true,isAuthority:()=>authority,
                publishBaseline:async state=>{baseline=state;}}};
        const runtime=new SpaceLightingComponentRuntime(context);runtime.start();
        return {runtime,light:()=>light};
    }
    const owner=client(true);await owner.runtime.onReplicationRegistered();
    baseline=owner.runtime.captureReplicatedState();now+=15000;
    const visitor=client(false);
    assert.equal(visitor.runtime.applyReplicatedState(baseline),true);
    assert.ok(Math.abs(visitor.runtime.elapsed-15)<.01);
    const expected=resolveSkyTime(component.properties,15);
    for(const key of ['x','y','z']) assert.ok(Math.abs(visitor.light().directionalDirection[key]-expected.direction[key])<1e-4);
    assert.ok(Math.abs(resolveMoon(component.properties,visitor.runtime.elapsed).phase-resolveMoon(component.properties,15).phase)<1e-5);
    assert.equal(visitor.runtime.applyReplicatedState({...baseline,configuration:'stale'}),false);
    visitor.runtime.destroy();assert.equal(visitor.runtime.applyReplicatedState(baseline),false);
    owner.runtime.destroy();
    const definition=createSpaceLightingComponentDefinition();
    assert.equal(definition.replication.runtime.authority,'layer-owner');
    assert.equal(definition.replication.runtime.validateState(baseline),true);
});

import { discCoverage, solarEclipseCoverage, moonIllumination } from '../src/modules/core/components/builtins/skyEclipses.js';

test('eclipse disc overlap distinguishes no eclipse, partial, total and annular alignment', () => {
    assert.equal(discCoverage(1,1,3),0);
    assert.equal(discCoverage(1,1,0),1);
    assert.equal(discCoverage(1,.5,0),.25);
    assert.ok(discCoverage(1,1,1)>0 && discCoverage(1,1,1)<1);
    assert.equal(solarEclipseCoverage([0,1,0],{enabled:true,direction:[0,1,0],size:.6},.55),1);
    assert.equal(solarEclipseCoverage([0,-1,0],{enabled:true,direction:[0,-1,0],size:.6},.55),0);
    assert.equal(solarEclipseCoverage([0,1,0],{enabled:true,direction:[0,1,0],size:.6},.55,false),0);
});

test('moon hemisphere illumination follows the sun, including opposite quarter phases', () => {
    assert.equal(moonIllumination([0,0,-1],[0,0,-1]),1,'full moon center');
    assert.equal(moonIllumination([0,0,-1],[0,0,1]),0,'new moon center');
    assert.ok(moonIllumination([.7,0,-.7],[1,0,0])>.7,'right side lit by right sun');
    assert.equal(moonIllumination([-.7,0,-.7],[1,0,0]),0);
    assert.ok(moonIllumination([-.7,0,-.7],[-1,0,0])>.7,'opposite quarter lights the left');
});

test('annual movement shifts lunar node alignment between successive new moons', () => {
    const p={skyCycle:true,skyTimeOfDay:12,skyDayMinutes:1,moonAgeDays:0,moonCycleDays:29.53,moonInclination:5.1};
    const first=resolveMoon(p,0),next=resolveMoon(p,29.53*60);
    assert.equal(first.phase,0);assert.ok(Math.abs(next.phase)<1e-10);
    assert.ok(Math.abs(next.direction[2])>.02,'new moon is away from the node the following month');
});

test('lunar texture frame stays continuous through zenith, nadir and a complete orbit', () => {
    const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0);
    for(const inclination of [0,5.1,90]) {
        let previous;
        for(let hour=0;hour<=24;hour+=.01) {
            const moon=resolveMoon({skyTimeOfDay:hour,moonAgeDays:0,moonInclination:inclination,skyNorth:73});
            for(const vector of [moon.direction,moon.right,moon.up]) assert.ok(Math.abs(dot(vector,vector)-1)<1e-10);
            assert.ok(Math.abs(dot(moon.direction,moon.right))<1e-10);
            assert.ok(Math.abs(dot(moon.direction,moon.up))<1e-10);
            if(previous) {
                assert.ok(dot(previous.right,moon.right)>.9999,'no right-axis flip');
                assert.ok(dot(previous.up,moon.up)>.9999,'no up-axis flip');
            }
            previous=moon;
        }
    }
});

test('daylight moon is above the horizon and separated from the sun', () => {
    const p={skyTimeOfDay:12,moonCycleDays:30,moonAgeDays:5,moonInclination:0};
    const moon=resolveMoon(p),sun=resolveSkyTime(p);
    assert.ok(moon.direction[1]>.4);
    assert.ok(sun.direction.y<-.99);
    assert.ok(Math.abs(moon.direction[0])>.8,'moon is offset from the noon sun');
});

test('typed celestial sizes exceed the convenient slider range', () => {
    const schema=createSpaceLightingComponentDefinition().propertySchema;
    assert.equal(resolveMoon({moonSize:25}).size,25);
    assert.equal(skyConfiguration({skySunSize:25},{x:0,y:-1,z:0}).sunSize,25);
    assert.equal(schema.moonSize.sliderMax,5);
    assert.equal(schema.moonSize.max,179);
    assert.equal(schema.skySunSize.sliderMax,5);
});

import { resolveMoonlight } from '../src/modules/core/components/builtins/skyEclipses.js';
test('reflected moonlight follows phase, horizon, visibility and lunar eclipse', () => {
    const moon={enabled:true,direction:[0,1,0],size:.52};
    assert.equal(resolveMoonlight([0,-1,0],moon,false),1);
    assert.equal(resolveMoonlight([0,1,0],moon,false),0);
    assert.equal(resolveMoonlight([1,0,0],moon,false),.25);
    assert.equal(resolveMoonlight([0,-1,0],{...moon,enabled:false}),0);
    assert.equal(resolveMoonlight([0,1,0],{...moon,direction:[0,-1,0]},false),0);
    assert.ok(resolveMoonlight([0,-1,0],moon,true)<.01);
});

test('cloud motion is deterministic and supports speed, wind, and pause', () => {
    const direction={x:0,y:-1,z:0};
    assert.deepEqual(skyConfiguration({skyCloudSpeed:.1,skyCloudWind:0},direction,10).cloudOffset,[1,0,0]);
    assert.ok(skyConfiguration({skyCloudSpeed:.1,skyCloudWind:90},direction,10).cloudOffset[2]>.99);
    assert.deepEqual(skyConfiguration({skyCloudAnimate:false},direction,10).cloudOffset,[0,0,0]);
});

test('night fill and moon light remain available, while overcast dims both lights', () => {
    let applied;
    const p={skyMode:'procedural',skySunControl:'time',skyTimeOfDay:0,moonCycleDays:30,moonAgeDays:15,moonInclination:0,skyEclipses:false,fillIntensity:.9,keyIntensity:1.6,skyClouds:0};
    const context={getComponent:()=>({version:2,properties:p}),grid:{modules:{get:()=>({api:{applyLighting(_o,v){applied=v;return true},applyAtmosphere(){return true},resetAtmosphere(){},resetLighting(){}}})}}};
    const runtime=new SpaceLightingComponentRuntime(context);runtime.start();
    assert.equal(applied.moonLight.intensity,.35);
    assert.ok(applied.hemisphereIntensity>.1);
    const clear=applied.hemisphereIntensity;p.skyClouds=1;runtime.update();
    assert.ok(applied.moonLight.intensity<.08);assert.ok(applied.hemisphereIntensity<clear);
    p.moonAgeDays=0;runtime.update();assert.equal(applied.moonLight.intensity,0);assert.ok(applied.hemisphereIntensity>0);
    p.skyCycle=false;p.skyCloudAnimate=true;runtime.updateFrame(2);assert.equal(runtime.elapsed,2);
    runtime.destroy();
});

import { sampleCloudDensity } from '../src/modules/core/components/builtins/skyClouds.js';
test('moving cloud field ranges from clear gaps to opaque occlusion at the sun', () => {
    const direction=[0,1,0];
    const config={clouds:.6,cloudScale:1,cloudOffset:[0,0,0]};
    const samples=Array.from({length:300},(_,i)=>sampleCloudDensity(direction,{...config,cloudOffset:[i*.1,0,0]}));
    assert.ok(Math.min(...samples)<.01);assert.ok(Math.max(...samples)>.99);
    assert.equal(sampleCloudDensity(direction,{...config,clouds:0}),0);
    assert.equal(sampleCloudDensity([0,-1,0],config),0);
    assert.equal(sampleCloudDensity(direction,config),sampleCloudDensity(direction,config));
    assert.ok(samples.every(v=>v>=0&&v<=1));
});

import { skyHorizonVisibility, SKY_HORIZON_DEPTH } from '../src/modules/core/components/builtins/skyHorizon.js';
test('celestial visibility spans the whole atmospheric ground transition', () => {
    assert.equal(skyHorizonVisibility(.01),1);
    assert.equal(skyHorizonVisibility(0),1);
    assert.equal(skyHorizonVisibility(-SKY_HORIZON_DEPTH/2),.5);
    assert.equal(skyHorizonVisibility(-SKY_HORIZON_DEPTH),0);
    assert.equal(skyHorizonVisibility(-1),0);
    let previous=1;
    for(let i=0;i<=1000;i++) {
        const value=skyHorizonVisibility(-SKY_HORIZON_DEPTH*i/1000);
        assert.ok(value<=previous && previous-value<.002);previous=value;
    }
});

test('sun pixels remain visible below the geometric horizon and vanish at the ground fade edge', () => {
    for(const y of [-.001,-.03,-.065,-.129,-.14]) {
        const x=Math.sqrt(1-y*y);
        const cfg=skyConfiguration({skyClouds:0},{x:-x,y:-y,z:0});
        const lit=sampleProceduralSky(x,y,0,cfg);
        const unlit=sampleProceduralSky(x,y,0,{...cfg,enabled:false});
        const energy=lit.reduce((sum,v,i)=>sum+v-unlit[i],0);
        if(y>-.13) assert.ok(energy>0,`sun remains visible at ${y}`);
        else assert.ok(Math.abs(energy)<1e-10);
    }
});

import { sampleCloudTransmission } from '../src/modules/core/components/builtins/skyClouds.js';
test('CPU sky preserves clear pixels at zero thickness and attenuates the sun through dense clouds', () => {
    const clear=skyConfiguration({skyClouds:0},{x:0,y:-1,z:0});
    const transparent={...clear,clouds:1,cloudThickness:0};
    for(const enabled of [false,true]) {
        for(const ray of [[0,1,0],[1,0,0],[0,-1,0]]) {
            assert.deepEqual(sampleProceduralSky(...ray,{...transparent,enabled}),
                sampleProceduralSky(...ray,{...clear,enabled}));
        }
    }
    const sunEnergy=cfg=>{
        const lit=sampleProceduralSky(0,1,0,{...cfg,enabled:true});
        const unlit=sampleProceduralSky(0,1,0,{...cfg,enabled:false});
        return lit.reduce((sum,v,i)=>sum+v-unlit[i],0);
    };
    const fullSun=sunEnergy(clear);
    assert.ok(fullSun>30);
    const dense={...clear,clouds:1,cloudThickness:3};
    assert.ok(sunEnergy(dense)<fullSun*.001);
    assert.ok(Math.abs(sunEnergy(dense)/fullSun-sampleCloudTransmission([0,1,0],dense))<1e-12);
});

test('cloud volume transmission darkens monotonically with thickness and preserves empty sky', () => {
    const ray=[0,1,0], cfg={clouds:1,cloudScale:1,cloudOffset:[0,0,0]};
    const thin=sampleCloudTransmission(ray,{...cfg,cloudThickness:.2});
    const thick=sampleCloudTransmission(ray,{...cfg,cloudThickness:3});
    assert.ok(thin>thick);assert.ok(thick<.001,'dense cloud hides HDR celestial discs');
    assert.equal(sampleCloudTransmission(ray,{...cfg,cloudThickness:0}),1);
    assert.equal(sampleCloudTransmission(ray,{...cfg,clouds:0}),1);
    assert.equal(sampleCloudTransmission([0,-1,0],cfg),1);
    let previous=1;
    for(let thickness=0;thickness<=20;thickness+=.1) {
        const t=sampleCloudTransmission(ray,{...cfg,cloudThickness:thickness});
        assert.ok(t<=previous && t>=0);previous=t;
    }
});

test('cloud volume samples remain continuous as shared wind advances', () => {
    const cfg={clouds:.6,cloudScale:1,cloudThickness:3};
    let previous;
    for(let x=0;x<4;x+=.001) {
        const t=sampleCloudTransmission([0,1,0],{...cfg,cloudOffset:[x,0,0]});
        if(previous!==undefined) assert.ok(Math.abs(t-previous)<.03);
        previous=t;
    }
});

test('cloud evolution changes density continuously without wind and zero freezes shape', () => {
    const direction={x:0,y:-1,z:0};
    const p={skyCloudSpeed:0,skyCloudEvolutionSpeed:.1,skyClouds:.6};
    const initial=skyConfiguration(p,direction,0), evolved=skyConfiguration(p,direction,30);
    assert.deepEqual(evolved.cloudOffset,[0,0,0]);
    assert.equal(evolved.cloudEvolution,3);
    const rays=Array.from({length:40},(_,i)=>new THREE.Vector3(Math.cos(i),.3,Math.sin(i)).normalize().toArray());
    assert.ok(rays.some(ray=>Math.abs(sampleCloudDensity(ray,initial)-sampleCloudDensity(ray,evolved))>.1));
    for(const elapsed of [1,30,600]) {
        assert.deepEqual(skyConfiguration({...p,skyCloudEvolutionSpeed:0},direction,elapsed),initial);
        assert.equal(skyConfiguration({...p,skyCloudAnimate:false},direction,elapsed).cloudEvolution,0);
        const a=skyConfiguration(p,direction,elapsed),b=skyConfiguration(p,direction,elapsed+.001);
        for(const ray of rays) assert.ok(Math.abs(sampleCloudTransmission(ray,a)-sampleCloudTransmission(ray,b))<.001);
    }
});

test('evolution alone advances the shared sky clock and late clients reproduce cloud occlusion', async t => {
    let now=1_000_000;
    t.mock.method(globalThis.performance,'now',()=>now);
    const component={version:2,properties:{skyMode:'procedural',skySunControl:'time',skyCycle:false,
        skyCloudSpeed:0,skyCloudEvolutionSpeed:.1,skyClouds:.6,skyTimeOfDay:12}};
    function client(authority) {
        let config;
        const modules={
            'core.scene':{api:{applyLighting:()=>true,applyAtmosphere:()=>true,resetAtmosphere(){},resetLighting(){},
                renderAtmosphereTexture(_generator,value){config=value;return null;}}},
            'core.network':{api:{getNetworkTime:()=>now,getClockDiagnostics:()=>({synchronized:true,clockId:'same-server'})}},
            'core.spaces':{api:{getContext:()=>({type:'personal'})}}
        };
        const context={getComponent:()=>component,grid:{modules:{get:id=>modules[id]}},
            replication:{isEnabled:()=>true,isShared:()=>true,isAuthority:()=>authority,publishBaseline:async()=>{}}};
        const runtime=new SpaceLightingComponentRuntime(context);runtime.start();
        return {runtime,config:()=>config};
    }
    const owner=client(true);await owner.runtime.onReplicationRegistered();
    const baseline=owner.runtime.captureReplicatedState();assert.equal(baseline.playing,true);
    now+=30000;owner.runtime.updateFrame(.001);
    const visitor=client(false);assert.equal(visitor.runtime.applyReplicatedState(baseline),true);
    assert.ok(owner.config().cloudEvolution>0);
    assert.equal(visitor.config().cloudEvolution,owner.config().cloudEvolution);
    assert.deepEqual(owner.config().sun,visitor.config().sun);
    assert.deepEqual(owner.config().cloudOffset,[0,0,0]);
    assert.equal(sampleCloudTransmission([0,1,0],owner.config()),sampleCloudTransmission([0,1,0],visitor.config()));
    component.properties.skyCloudEvolutionSpeed=0;owner.runtime.update();
    assert.equal(owner.runtime.applyReplicatedState(baseline),false,'old speed configuration is rejected');
    assert.equal(owner.runtime.captureReplicatedState().playing,false);
    owner.runtime.updateFrame(10);assert.equal(owner.runtime.elapsed,0);
    component.properties.skyCloudEvolutionSpeed=.1;component.properties.skyCloudAnimate=false;owner.runtime.update();
    assert.equal(owner.runtime.captureReplicatedState().playing,false);
    owner.runtime.updateFrame(10);assert.equal(owner.config().cloudEvolution,0);
    owner.runtime.destroy();visitor.runtime.destroy();
});

import { skyPaletteConfiguration, sampleSkyGradient, applySkyLowerOverlay } from '../src/modules/core/components/builtins/skyPalette.js';
import { toSceneLighting } from '../src/modules/core/components/builtins/SpaceLightingComponent.js';

function closeColor(actual, expected, epsilon = 1e-6) {
    actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) < epsilon, `${actual} != ${expected}`));
}
test('custom sky gradients interpolate in linear light and support alpha, moved, removed and single stops', () => {
    const palette = skyPaletteConfiguration({ skyColorMode: 'gradient', skyGradient: [
        { t: 1, color: '#0000ff' }, { t: 0, color: '#ff000080' }
    ] });
    closeColor(sampleSkyGradient(0, palette), [1, 0, 0, 128 / 255]);
    closeColor(sampleSkyGradient(Math.sin(Math.PI / 4), palette), [.5, 0, .5, (1 + 128 / 255) / 2]);
    closeColor(sampleSkyGradient(1, palette), [0, 0, 1, 1]);
    const single = skyPaletteConfiguration({ skyColorMode: 'gradient', skyGradient: [{ t: .7, color: '#00ff00' }] });
    closeColor(sampleSkyGradient(0, single), [0, 1, 0, 1]);
    closeColor(sampleSkyGradient(1, single), [0, 1, 0, 1]);
    const short = skyPaletteConfiguration({ skyColorMode: 'gradient', skyGradientHeight: 30,
        skyGradient: [{ t: 0, color: '#ff0000' }, { t: 1, color: '#0000ff' }] });
    closeColor(sampleSkyGradient(.5, short), [0, 0, 1, 1]);
    assert.equal(skyPaletteConfiguration({skyGradient:[], skyColorMode:'gradient'}).gradientEnabled, false);
});
test('full-sphere sky continues below the horizon while legacy hemispheres and surface lights stay unchanged', () => {
    const properties = { sunEnabled: false, skyClouds: 0, skyBrightness: 1 };
    const legacy = skyConfiguration(properties, { x: 0, y: -1, z: 0 });
    const explicit = skyConfiguration({ ...properties, skyColorMode: 'natural', skyFullSphere: false, skyLowerOverlay: false }, { x: 0, y: -1, z: 0 });
    for (const direction of [[0,1,0], [0,-1,0], [1,0,0]]) {
        closeColor(sampleProceduralSky(...direction, legacy), sampleProceduralSky(...direction, explicit));
    }
    const full = skyConfiguration({ ...properties, skyFullSphere: true }, { x: 0, y: -1, z: 0 });
    closeColor(sampleProceduralSky(0,-1,0,full), sampleProceduralSky(0,1,0,full));
    assert.notDeepEqual(sampleProceduralSky(0,-1,0,full), sampleProceduralSky(0,-1,0,legacy));
    const custom = { ...properties, skyFullSphere: true, skyColorMode: 'gradient', skyGradient:[{t:0,color:'#ff0000'},{t:1,color:'#0000ff'}] };
    const sky = skyConfiguration(custom, { x: 0, y: -1, z: 0 });
    closeColor(sampleProceduralSky(1,0,0,sky), [1,0,0]);
    closeColor(sampleProceduralSky(0,-1,0,sky), [0,0,1]);
    assert.deepEqual(toSceneLighting(custom), toSceneLighting(properties), 'sky authoring does not overwrite ambient or directional lighting');
});
test('lower-half overlay blends over both sky coverage modes without leaking above the horizon', () => {
    for (const skyFullSphere of [false, true]) {
        const properties = { sunEnabled:false, skyClouds:0, skyFullSphere, skyLowerOverlay:true, skyLowerColor:'#00ff00' };
        const base = skyConfiguration({ ...properties, skyLowerOpacity:0 }, {x:0,y:-1,z:0});
        const half = skyConfiguration({ ...properties, skyLowerOpacity:.5 }, {x:0,y:-1,z:0});
        const opaque = skyConfiguration({ ...properties, skyLowerOpacity:1 }, {x:0,y:-1,z:0});
        const bottom = sampleProceduralSky(0,-1,0,base);
        closeColor(sampleProceduralSky(0,-1,0,half), bottom.map((v,i) => (v + Number(i === 1))/2));
        closeColor(sampleProceduralSky(0,-1,0,opaque), [0,1,0]);
        closeColor(sampleProceduralSky(0,1,0,opaque), sampleProceduralSky(0,1,0,base));
        closeColor(applySkyLowerOverlay([.3,.4,.5], 0, opaque.palette), [.3,.4,.5]);
    }
    const sharp = skyPaletteConfiguration({skyLowerOverlay:true,skyLowerColor:'#00ff00',skyLowerFeather:0});
    closeColor(applySkyLowerOverlay([.3,.4,.5], -.000001, sharp), [0,1,0]);
    closeColor(applySkyLowerOverlay([.3,.4,.5], .000001, sharp), [.3,.4,.5]);
});
test('palette uniforms update live after stop removal and malformed numeric controls remain bounded', () => {
    const sky = new ProceduralSkyGenerator();
    const renderer = {xr:{enabled:false},autoClear:true,getRenderTarget:()=>null,getActiveCubeFace:()=>0,getActiveMipmapLevel:()=>0,setRenderTarget(){},render(){}};
    const config = skyConfiguration({skyColorMode:'gradient',skyFullSphere:true,skyLowerOverlay:true,skyLowerOpacity:2,skyLowerFeather:NaN,skyGradientHeight:0}, {x:0,y:-1,z:0});
    sky.render(renderer, config);
    const u = sky.material.uniforms;
    assert.equal(u.skyFullSphere.value, 1);
    assert.equal(u.skyGradientCount.value, 3);
    assert.equal(u.skyLowerOpacity.value, 1);
    assert.ok(Number.isFinite(u.skyLowerDepth.value));
    assert.ok(u.skyGradientHeight.value > 0);
    config.palette = skyPaletteConfiguration({skyColorMode:'gradient',skyGradient:[{t:.4,color:'#00ff00'}]});
    sky.render(renderer, config);
    assert.equal(u.skyGradientCount.value, 1, 'removed stops are no longer sampled');
    assert.equal(u.skyFullSphere.value, 0);
    assert.equal(u.skyLowerOverlay.value, 0);
    assert.deepEqual(u.skyGradientColors.value[0].toArray(), [0,1,0,1]);
    sky.dispose();
});

test('cloud colors are independent of the atmosphere and propagate to the live GPU uniforms', () => {
    const props = {skyColorMode:'gradient',skyGradient:[{t:0,color:'#223344'}],skyCloudColorMode:'custom',skyCloudLitColor:'#ff0000',skyCloudShadowColor:'#0000ff'};
    const clear = skyConfiguration({...props,skyClouds:0,sunEnabled:false},{x:0,y:-1,z:0});
    const natural = skyConfiguration({...props,skyCloudColorMode:'natural',skyClouds:0,sunEnabled:false},{x:0,y:-1,z:0});
    closeColor(sampleProceduralSky(0,1,0,clear),sampleProceduralSky(0,1,0,natural));
    const clouds = skyConfiguration({...props,skyClouds:1,sunEnabled:false},{x:0,y:-1,z:0});
    const green = skyConfiguration({...props,skyClouds:1,sunEnabled:false,skyCloudLitColor:'#00ff00',skyCloudShadowColor:'#00ff00'},{x:0,y:-1,z:0});
    assert.notDeepEqual(sampleProceduralSky(0,1,0,clouds),sampleProceduralSky(0,1,0,green));
    assert.deepEqual(toSceneLighting(props),toSceneLighting({}), 'cloud palette does not recolor scene lights');
    const sky = new ProceduralSkyGenerator();
    const renderer = {xr:{enabled:false},autoClear:true,getRenderTarget:()=>null,getActiveCubeFace:()=>0,getActiveMipmapLevel:()=>0,setRenderTarget(){},render(){}};
    sky.render(renderer, clouds);
    assert.equal(sky.material.uniforms.skyCloudColorsEnabled.value,1);
    assert.deepEqual(sky.material.uniforms.skyCloudLitColor.value.toArray(),[1,0,0]);
    assert.deepEqual(sky.material.uniforms.skyCloudShadowColor.value.toArray(),[0,0,1]);
    sky.render(renderer, natural);
    assert.equal(sky.material.uniforms.skyCloudColorsEnabled.value,0);
    sky.dispose();
});
