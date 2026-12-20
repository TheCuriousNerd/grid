// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// End-to-end smoke test against Grid's real renderer/preload/backend. An
// optional GRID_SANDBOX_APP selects the separately packaged test executable.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import WebSocket from 'ws';
import net from 'node:net';
const root=process.cwd();
const binary=process.env.GRID_SANDBOX_APP||path.join(root,'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
// Every run owns a new profile directory; stale installs/grants cannot turn a
// retry into a test of somebody else's existing session.
const data=path.join(root,`output/playwright/sandbox-grid-data-${Date.now()}-${process.pid}`);
const port=Number(process.env.GRID_SANDBOX_DEBUG_PORT||9347);
await fs.mkdir(path.join(root,'output/playwright'),{recursive:true});
// Refuse a collision before launching. Never attach to an unrelated app that
// happened to have the requested debug port open already.
await new Promise((resolve,reject)=>{const server=net.createServer();server.once('error',reject);server.listen(port,'127.0.0.1',()=>server.close(resolve));});
const child=spawn(binary,[...(process.env.GRID_SANDBOX_APP?[]:['electron/main.js']),`--remote-debugging-port=${port}`,'--guest','--discoverable=off'],{cwd:root,env:{...process.env,GRID_USER_DATA_DIR:data,GRID_DISABLE_P2P:'true'},stdio:['ignore','pipe','pipe']});
let log='';child.stdout.on('data',d=>log+=d);child.stderr.on('data',d=>log+=d);
let socket;let seq=0;const pending=new Map();const canaries=[];
try{
    let target;
    for(let i=0;i<200;i++){
        try{const tabs=await(await fetch(`http://127.0.0.1:${port}/json/list`)).json();target=tabs.find(x=>x.type==='page'&&x.url.includes('/index.html'));if(target)break}catch{}
        await new Promise(r=>setTimeout(r,100));
    }
    if(!target)throw new Error('Grid renderer did not open');
    socket=new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r,j)=>{socket.once('open',r);socket.once('error',j)});
    socket.on('message',buffer=>{const msg=JSON.parse(buffer);if(msg.method==='Network.requestWillBeSent'&&msg.params.request.url.includes('__sandbox_canary__'))canaries.push(msg.params.request.url);if(msg.id){const p=pending.get(msg.id);pending.delete(msg.id);msg.error?p?.reject(new Error(msg.error.message)):p?.resolve(msg.result)}});
    const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}))});
    const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.text+': '+JSON.stringify(r.exceptionDetails.exception));return r.result.value};
    await call('Network.enable');
    let ready=false;
    for(let i=0;i<200;i++){ready=await evaluate('!!window.grid?.modules?.isReady()');if(ready)break;await new Promise(r=>setTimeout(r,100))}
    if(!ready)throw new Error('Grid boot did not finish');
    const code='// grid-runtime: {"mode":"sandbox-v1","id":"ext.packaged-probe","permissions":["ui.text"]}\n'+`
        const r={window:typeof window,desktop:typeof gridDesktop,node:typeof process,origin:self.origin};
        try{indexedDB.open('host');r.storage='accessible'}catch(e){r.storage=e.name}
        try{await fetch(${JSON.stringify(new URL('/__sandbox_canary__',target.url).href)});r.fetch='allowed'}catch(e){r.fetch=e.name}
        try{self.location.href=${JSON.stringify(new URL('/__sandbox_canary__?navigation',target.url).href)};r.navigation='changed'}catch(e){r.navigation=e.name}
        export default {async onLoad(api){await api.ui.open('Packaged boundary probe',JSON.stringify(r));}};
    `;
    const results=await evaluate(`(async()=>{
        const m=window.grid.modules;const r=[];const check=(name,pass)=>{r.push({name,pass:!!pass});if(!pass)throw Error(name)};
        if(m.has('ext.sandbox-hello')) await m.reloadModule('ext.sandbox-hello');
        else await m.install('/modules/sandbox-hello.js');
        check('demo runs sandboxed',m.getExecutionMode('ext.sandbox-hello')==='sandbox-v1'&&m.getExecutionStatus('ext.sandbox-hello')==='running');
        check('trusted host text panel visible',document.body.innerText.includes('Sandbox module running.'));
        await m.loadFromCode(${JSON.stringify(code)});
        const p=Array.from(document.querySelectorAll('pre')).map(n=>n.textContent).find(t=>t.includes('"origin":"null"'));
        check('real renderer top-level boundary probe',!!p);
        const b=JSON.parse(p);check('opaque no host globals',b.origin==='null'&&b.window==='undefined'&&b.desktop==='undefined'&&b.node==='undefined');
        check('direct storage and fetch denied',b.storage==='SecurityError'&&b.fetch==='TypeError');
        check('worker cannot navigate',b.navigation!=='changed');
        await m.unloadModule('ext.packaged-probe',{force:true});
        for(let i=0;i<2;i++)await m.reloadModule('ext.sandbox-hello');
        check('twice reloaded one demo panel',Array.from(document.querySelectorAll('pre')).filter(n=>n.textContent.startsWith('Sandbox module running.')).length===1);
        for(const id of ['core.network','core.scene','core.entities','core.ui'])await m.reloadModule(id);
        check('UI reload revoked sandbox',m.getExecutionStatus('ext.sandbox-hello')==='stopped');
        await m.reloadModule('ext.sandbox-hello');await m.setEnabled('ext.sandbox-hello',false);check('disabled worker stopped',m.getExecutionStatus('ext.sandbox-hello')==='stopped');
        await m.setEnabled('ext.sandbox-hello',true);check('enabled fresh worker',m.getExecutionStatus('ext.sandbox-hello')==='running');
        check('core stays unrestricted',m.getExecutionMode('core.scene')==='unrestricted');
        return {checks:r,boundaries:b,modes:m.list().map(x=>({id:x.id,mode:x.executionMode,status:x.executionStatus})),origin:location.origin};
    })()`);
    const worldCode='// grid-runtime: {"mode":"sandbox-v1","id":"ext.world-probe","permissions":["ui.text","ui.controls","ui.widgets","storage","world.read","world.edit"]}\n'+`
        let state={marker:'sandbox-world-probe'};
        export default {
            async onLoad(api,ctx){
                const prior=await api.storage.get('probe-state');
                const widgetHandle=await api.widgets.create({id:'probe',title:'Worker widget',text:'Worker widget initial text',actions:[{id:'test',label:'Widget probe action'}],placement:'top-left'});
                await api.widgets.update(widgetHandle,{text:'Worker widget updated generation '+((prior?.generation||0)+1)});
                state={...state,widgetHandle};
                let staleWidgetHandleRejected=false;
                if(prior?.widgetHandle){try{await api.widgets.update(prior.widgetHandle,{text:'stale handle must fail'});}catch{staleWidgetHandleRejected=true;}}
                if(prior?.phase==='cleaned'){
                    await api.widgets.remove(widgetHandle);
                    let removedWidgetHandleRejected=false;
                    try{await api.widgets.update(widgetHandle,{text:'removed handle must fail'});}catch{removedWidgetHandleRejected=true;}
                    state={...state,id:prior.id,phase:'widgets-cleaned',generation:3,staleWidgetHandleRejected,removedWidgetHandleRejected,widgetRemoved:true};
                    await api.storage.set('probe-state',state);
                    await api.ui.open('World capability probe',JSON.stringify(state));
                    return;
                }
                if(prior?.phase==='prepared'){
                    const existing=await api.world.list({entityId:prior.id,limit:1});
                    const previousStateOk=ctx.previousState?.id===prior.id&&ctx.previousState?.marker===state.marker;
                    const updateCallbackRan=(ctx.previousState?.updates||0)>0;
                    const readyCallbackRan=ctx.previousState?.ready===true;
                    if(!existing.entities[0]?.owned)throw Error('Reload lost the authored owned object');
                    await api.world.removeComponent({entityId:prior.id,componentId:prior.lightId});
                    await api.world.removeComponent({entityId:prior.id,componentId:prior.materialId});
                    const componentsRemoved=(await api.world.components({entityId:prior.id})).length===0;
                    await api.world.remove({entityId:prior.id});
                    const entityRemoved=(await api.world.list({entityId:prior.id,limit:1})).entities.length===0;
                    state={...state,id:prior.id,phase:'cleaned',previousStateOk,updateCallbackRan,readyCallbackRan,componentsRemoved,entityRemoved,generation:2,staleWidgetHandleRejected};
                    await api.storage.set('probe-state',state);
                    const stored=await api.storage.get('probe-state');
                    await api.ui.open('World capability probe',JSON.stringify({...state,storageReload:stored.generation===2}));
                    return;
                }
                let changedEvents=0;
                api.events.on('world.changed',()=>changedEvents++);
                const entity=await api.world.create({type:'core:cube',position:{x:1,y:1,z:-4},name:'Sandbox module world probe',color:'#2188ff'});
                state={...state,id:entity.id,phase:'created'};
                await api.storage.set('probe-state',state);
                await api.world.transform({entityId:entity.id,transform:{position:{x:2,y:1.5,z:-4},scale:{x:1.2,y:1.2,z:1.2}}});
                await api.world.presentation({entityId:entity.id,properties:{color:'#56c890',opacity:0.8,wireframe:false}});
                await api.world.rename({entityId:entity.id,name:'Sandbox module world probe edited'});
                const light=await api.world.configureComponent({entityId:entity.id,type:'light',properties:{lightType:'point',color:'#ffffff',intensity:2,distance:8}});
                const material=await api.world.configureComponent({entityId:entity.id,type:'material-surface',properties:{mode:'surface-shader',shaderPreset:'stone',shaderIntensity:1,roughness:0.7}});
                await api.world.configureComponent({entityId:entity.id,type:'light',componentId:light.id,properties:{intensity:3}});
                const listing=await api.world.list({entityId:entity.id,limit:1});
                const components=await api.world.components({entityId:entity.id});
                const form=await api.ui.form.open({title:'World probe controls',controls:[{type:'text',text:'Automated API smoke; permission grant was automated.'},{type:'number',id:'probe-number',label:'Probe number',value:7,min:0,max:10,step:1},{type:'button',id:'probe-button',label:'Probe button'}]});
                state={...state,phase:'prepared',lightId:light.id,materialId:material.id,generation:1};
                await api.storage.set('probe-state',state);
                const stored=await api.storage.get('probe-state');
                await api.ui.open('World capability probe',JSON.stringify({...state,changedEvents,listing:listing.entities[0],components,storageReadback:stored.id===entity.id,formOpened:typeof form==='string'}));
            },
            onReady(){state.ready=true;},
            onUpdate(){state.updates=(state.updates||0)+1;},
            onUnload(){return state;}
        };
    `;
    results.world=await evaluate(`(async()=>{
        const m=window.grid.modules,r=[];const check=(name,pass)=>{r.push({name,pass:!!pass});if(!pass)throw Error(name)};
        await m.get('core.spaces').api.returnHome(0);
        const ui=m.get('core.ui').api;
        const originalConfirm=ui.confirm;
        let automatedGrants=0;
        ui.confirm=async function(options){if(options?.title==='Sandbox permissions: ext.world-probe'){automatedGrants++;return options.choices?.map(choice=>choice.id)??true;}return originalConfirm.call(this,options);};
        const beforeIds=new Set(m.get('core.spaces').api.getActiveEntityIds());
        const history=m.get('core.ui').worldInteractions.history;
        const widgetManager=m.get('core.ui').widgetManager;
        const widgetId='ext.world-probe:sandbox-widget:probe';
        const probeWidgets=()=>ui.listWidgets().filter(widget=>widget.id===widgetId);
        const beforeHistory=history.undoStack.length;
        const manager=m.get('core.spaces').manager;
        const owner=m.get('core.users').api.getCurrentUser().publicKey;
        const revisionBefore=manager._getWorldRevision(owner,0);
        let worldChanged=0;
        const onChanged=()=>worldChanged++;
        m.on('entity:changed',onChanged);
        const report=()=>Array.from(document.querySelectorAll('pre')).map(node=>node.textContent).filter(text=>text.includes('"marker":"sandbox-world-probe"')).map(text=>JSON.parse(text)).at(-1);
        let prepared,cleaned,widgetCleaned,savedWidgetLayout;
        try{
            await m.loadFromCode(${JSON.stringify(worldCode)});
            prepared=report();
            check('world probe runs with automated exact-source grant',automatedGrants===1&&m.getExecutionStatus('ext.world-probe')==='running');
            const firstWidget=ui.getWidget(widgetId);
            check('Worker creates an owned configurable managed widget with stable identity',typeof prepared.widgetHandle==='string'&&firstWidget?.owner==='ext.world-probe'&&firstWidget.kind===widgetId&&firstWidget.configurable===true&&widgetManager.kinds.get(widgetId)?.owner==='ext.world-probe'&&widgetManager.kinds.get(widgetId)?.meta.configurable===true);
            check('Worker widget update uses host text and declared action controls',firstWidget.body.textContent.includes('Worker widget updated generation 1')&&firstWidget.body.querySelector('[data-sandbox-widget-action="test"]')?.textContent==='Widget probe action'&&probeWidgets().length===1);
            // These are automated host layout APIs, not native user gestures.
            check('host can persist sandbox widget layout and visibility choices',ui.setWidgetPlacement(widgetId,'bottom-right',5)&&ui.setWidgetPosition(widgetId,123,234)&&ui.setWidgetMovementLocked(widgetId,true)&&ui.setWidgetVisible(widgetId,false)&&firstWidget.setCollapsed(true));
            savedWidgetLayout=JSON.parse(JSON.stringify(m.get('core.storage').api.get('widgetLayout:v1',{})[widgetId]));
            check('sandbox widget uses ordinary viewer layout storage',savedWidgetLayout.visible===false&&savedWidgetLayout.collapsed===true&&savedWidgetLayout.placement==='bottom-right'&&savedWidgetLayout.order===5&&savedWidgetLayout.movementLocked===true&&Number.isFinite(savedWidgetLayout.x)&&Number.isFinite(savedWidgetLayout.y));
            check('worker creates transforms renames and presents owned primitive',prepared?.phase==='prepared'&&prepared.listing?.owned===true&&prepared.listing.name==='Sandbox module world probe edited'&&prepared.listing.position.x===2&&prepared.listing.scale.x===1.2&&prepared.listing.appearance.color==='#56c890');
            check('worker configures bounded light and material rendering',prepared.components?.length===2&&prepared.components.some(c=>c.type==='light'&&c.properties.intensity===3)&&prepared.components.some(c=>c.type==='material-surface'&&c.properties.shaderPreset==='stone'));
            check('worker receives serializable world mutation events',prepared.changedEvents>=7);
            check('scoped storage readback and host rendered controls',prepared.storageReadback&&prepared.formOpened&&document.querySelector('[data-sandbox-control="probe-number"]')?.value==='7');
            check('world actions recorded seven undo entries',history.undoStack.length-beforeHistory===7);
            check('component undo uses real transaction history',await history.undo()&&m.get('core.components').api.getComponents({kind:'object',id:prepared.id}).find(c=>c.id===prepared.lightId)?.properties.intensity===2);
            check('component redo uses real transaction history',await history.redo()&&m.get('core.components').api.getComponents({kind:'object',id:prepared.id}).find(c=>c.id===prepared.lightId)?.properties.intensity===3);
            await manager._persistState();
            const durable=await m.get('core.storage').api.readFile('space_state.json');
            const saved=durable?.layers?.[0]?.entities?.find(entity=>entity.id===prepared.id);
            check('world changes reach actual profile persistence',saved?.data?.position?.x===2&&saved.data.name==='Sandbox module world probe edited'&&saved.data.components?.length===2);
            await manager._authoritativeBroadcastQueue;
            check('world commits advance owner signed replication revision',manager._getWorldRevision(owner,0)>=revisionBefore+7);
            check('world commits emit host entity change notifications',worldChanged>=7);
            await new Promise(resolve=>setTimeout(resolve,350));
            await m.reloadModule('ext.world-probe');
            cleaned=report();
            check('reload preserves bounded module state and scoped storage',cleaned?.phase==='cleaned'&&cleaned.previousStateOk&&cleaned.storageReload&&automatedGrants===1);
            const recreatedWidget=ui.getWidget(widgetId);
            check('module reload tears down old widget and recreates its stable identity once',recreatedWidget&&recreatedWidget!==firstWidget&&!firstWidget.el.isConnected&&recreatedWidget.id===widgetId&&recreatedWidget.owner==='ext.world-probe'&&probeWidgets().length===1&&document.querySelectorAll('[data-widget-id="'+widgetId+'"]').length===1);
            check('widget recreation preserves host visibility placement position collapse and lock',recreatedWidget.visible===false&&recreatedWidget.collapsed===true&&recreatedWidget.placement===savedWidgetLayout.placement&&recreatedWidget.order===savedWidgetLayout.order&&recreatedWidget.x===savedWidgetLayout.x&&recreatedWidget.y===savedWidgetLayout.y&&recreatedWidget.movementLocked===true&&JSON.stringify(m.get('core.storage').api.get('widgetLayout:v1',{})[widgetId])===JSON.stringify(savedWidgetLayout));
            check('new Worker widget handles reject the previous generation',cleaned.staleWidgetHandleRejected&&cleaned.widgetHandle!==prepared.widgetHandle&&recreatedWidget.body.textContent.includes('Worker widget updated generation 2'));
            check('worker ready and update lifecycle callbacks execute',cleaned.readyCallbackRan&&cleaned.updateCallbackRan);
            check('worker removes its components and entity after reload',cleaned.componentsRemoved&&cleaned.entityRemoved&&!m.get('core.entities').api.get(prepared.id));
            check('form teardown releases old generation controls',!document.querySelector('[data-sandbox-control="probe-number"]'));
            check('creation edits and cleanup retain ten undo entries',history.undoStack.length-beforeHistory===10);
            await manager._persistState();
            const cleanedDurable=await m.get('core.storage').api.readFile('space_state.json');
            check('worker cleanup reaches actual profile persistence',!cleanedDurable?.layers?.[0]?.entities?.some(entity=>entity.id===prepared.id));
            await m.reloadModule('ext.world-probe');
            widgetCleaned=report();
            check('second reload removes widget through Worker API without duplicates',widgetCleaned?.phase==='widgets-cleaned'&&widgetCleaned.generation===3&&widgetCleaned.widgetRemoved&&widgetCleaned.staleWidgetHandleRejected&&widgetCleaned.removedWidgetHandleRejected&&!ui.getWidget(widgetId)&&probeWidgets().length===0&&!recreatedWidget.el.isConnected);
            check('explicit widget removal preserves viewer layout for later recreation',JSON.stringify(m.get('core.storage').api.get('widgetLayout:v1',{})[widgetId])===JSON.stringify(savedWidgetLayout)&&automatedGrants===1);
            await m.unloadModule('ext.world-probe',{force:true});
            check('module unload releases sandbox widget kind ownership',!widgetManager.kinds.has(widgetId)&&!ui.getWidget(widgetId));
            return {checks:r,automatedPermissionGrant:true,automatedGrants,prepared,cleaned,widgetCleaned,savedWidgetLayout,widgetActionsClicked:false,nativeWidgetLayoutGestures:false,undoEntries:history.undoStack.length-beforeHistory,entityChangeEvents:worldChanged,revisionDelta:manager._getWorldRevision(owner,0)-revisionBefore,multiplayerDeliveryVerified:false};
        }finally{
            ui.confirm=originalConfirm;m.off('entity:changed',onChanged);
            if(m.has('ext.world-probe'))await m.unloadModule('ext.world-probe',{force:true});
            // Only objects newly created by this uniquely named probe are
            // candidates; never touch a pre-existing world entity.
            for(const id of m.get('core.spaces').api.getActiveEntityIds()){
                const entity=m.get('core.entities').api.get(id);
                if(!beforeIds.has(id)&&['Sandbox module world probe','Sandbox module world probe edited'].includes(entity?.data?.name))m.get('core.ui').api.removeEntity(id,'cleanup sandbox probe');
            }
        }
    })()`);
    results.checks.push(...results.world.checks);
    results.testDataDirectory=data;
    results.canaryRequests=canaries;
    await fs.writeFile('output/playwright/sandbox-grid-results.json',JSON.stringify(results,null,2));
    const shot=await call('Page.captureScreenshot');await fs.writeFile('output/playwright/sandbox-grid.png',Buffer.from(shot.data,'base64'));
    console.log(JSON.stringify(results,null,2));
    if(canaries.length)throw new Error('Network canary reached browser network stack');
    if(process.env.GRID_SANDBOX_KEEP==='1'){
        console.log('Keeping isolated preview running. PID '+child.pid);socket.close();child.unref();child.stdout.destroy();child.stderr.destroy();
    }else{await evaluate('window.grid.shutdown()');child.kill('SIGTERM');}
}catch(error){console.error(error);child.kill('SIGTERM');process.exitCode=1}finally{
    socket?.close();await fs.writeFile('output/playwright/sandbox-grid-launch.log',log);
}
