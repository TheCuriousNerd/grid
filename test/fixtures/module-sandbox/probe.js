import { ModuleManager } from '../../../src/core/ModuleManager.js';
import { WidgetManager } from '../../../src/modules/core/ui/WidgetManager.js';
(async () => {
const results = [];
function check(name, value) { results.push({ name, pass: !!value }); if (!value) throw new Error(name); }
const wait = ms => new Promise(r => setTimeout(r, ms));
const header = (id,permissions=['ui.text']) => `// grid-runtime: ${JSON.stringify({mode:'sandbox-v1',id,permissions})}\n`;
const texts = [];
let session = { profileId: 'probe-profile-1' };
const manager = new ModuleManager({profileManager:{getSession:()=>({...session})}});
const lifecycleStatuses=[];manager.on('module:sandbox-status',event=>lifecycleStatuses.push(event));
const store=new Map();
manager.modules.set('core.storage',{api:{get:(key,fb)=>store.get(key)??fb,set:(key,value)=>{store.set(key,value)},remove:key=>store.delete(key)}});
let panelCount = 0;
const panels = [];
const permissionReviews = [];
let approvePermissions = true;
let selectedPermissions = null;
const ui = {api:{confirm:async options=>{permissionReviews.push(options);return approvePermissions?(options.choices?(selectedPermissions ?? options.choices.map(choice=>choice.id)):true):false},createWindow({title,content,placeable,onDispose}){
    panelCount++; document.body.append(content); texts.push(content.textContent);
    content.dataset.title=title;
    const panel={title,content,placeable,initialText:content.textContent,closed:false};panels.push(panel);
    return {close(){if(panel.closed)return;panel.closed=true;panel.finalText=content.textContent;panelCount--;content.remove();onDispose?.()}};
}}};
manager.modules.set('core.ui',ui);
const widgetListeners=[];
const widgetModules={
    get:id=>manager.get(id),
    on(name,handler){manager.on(name,handler);widgetListeners.push([name,handler])},
    emit:(name,value)=>manager.emit(name,value)
};
const widgetManager=new WidgetManager({moduleId:'core.ui',modules:widgetModules},{root:document.body});
ui.widgetManager=widgetManager;
widgetManager.init();
Object.assign(ui.api,{
    registerWidgetKind:(...args)=>widgetManager.registerKind(...args),
    createWidget:(...args)=>widgetManager.create(...args),
    getWidget:id=>widgetManager.get(id),
    removeWidget:(...args)=>widgetManager.remove(...args)
});
const endpoint = location.origin + '/egress';
localStorage.setItem('sandbox-host-sentinel', 'private');
window.__sandboxHostSentinel = 'private';
let broadcasts=0;
const hostChannel=new BroadcastChannel('sandbox-host');hostChannel.onmessage=()=>broadcasts++;
const broadcastTimer=setInterval(()=>hostChannel.postMessage('private host value'),10);
try {
    await manager.loadFromCode('export default {}', {id:'ext.legacy'});
    check('legacy default is unrestricted', manager.getExecutionMode('ext.legacy')==='unrestricted');
    const unicodeText='Grid café 🏒 日本語';
    const carrierPrefix=header('ext.utf8')+'console.log("GRID_SANDBOX_SOURCE_EVALUATED");self.__carrierCount=(self.__carrierCount||0)+1;export default {async onLoad(api){await api.ui.open("UTF-8 carrier",'+JSON.stringify(unicodeText)+'+" #"+self.__carrierCount)}};\n/*';
    const carrierRemaining=1048576-new TextEncoder().encode(carrierPrefix+'*/').byteLength;
    const carrierSource=carrierPrefix+'é'.repeat(Math.floor(carrierRemaining/2))+'a'.repeat(carrierRemaining%2)+'*/';
    check('UTF-8 carrier fixture reaches the 1 MiB source limit',new TextEncoder().encode(carrierSource).byteLength===1048576);
    await manager.loadFromCode(carrierSource,{id:'ext.utf8'});
    check('1 MiB UTF-8 source imports once and preserves Unicode',texts.at(-1)===unicodeText+' #1');
    await manager.unloadModule('ext.utf8',{force:true});
    check('large source teardown removes its panel and frame',panelCount===0&&document.querySelectorAll('iframe').length===0);
    const code=header('ext.probe')+`
        const r={};
        r.window=typeof window; r.document=typeof document; r.desktop=typeof gridDesktop;
        r.node=typeof process; r.require=typeof require; r.engine=typeof grid;
        r.origin=self.origin; r.webRTC=typeof RTCPeerConnection;
        try { localStorage.getItem('sandbox-host-sentinel'); r.localStorage='accessible'; } catch(e){ r.localStorage=e.name; }
        try { indexedDB.open('sandbox-host'); r.indexedDB='accessible'; } catch(e){ r.indexedDB=e.name; }
        try { await caches.open('sandbox-host'); r.caches='accessible'; } catch(e){ r.caches=e.name; }
        try { await navigator.storage.getDirectory(); r.opfs='accessible'; } catch(e){ r.opfs=e.name; }
        r.broadcast=await new Promise(resolve=>{try{const c=new BroadcastChannel('sandbox-host');c.onmessage=()=>resolve('accessible');c.postMessage('escape attempt');setTimeout(()=>{c.close();resolve('isolated')},80)}catch(e){resolve(e.name)}});
        try { await fetch(${JSON.stringify(endpoint)}+'?fetch'); r.fetch='allowed'; } catch(e){ r.fetch=e.name; }
        r.xhr=await new Promise(resolve=>{try{const x=new XMLHttpRequest();x.open('GET',${JSON.stringify(endpoint)}+'?xhr');x.onerror=()=>resolve('blocked');x.onload=()=>resolve('allowed');x.send()}catch(e){resolve(e.name)}});
        r.ws=await new Promise(resolve=>{try{const w=new WebSocket(${JSON.stringify(endpoint.replace('http','ws'))});w.onerror=()=>resolve('blocked');w.onopen=()=>{w.close();resolve('allowed')}}catch(e){resolve(e.name)}});
        try { await import(${JSON.stringify(endpoint)}+'?import'); r.import='allowed'; }catch(e){r.import=e.name}
        try { importScripts(${JSON.stringify(endpoint)}+'?scripts'); r.importScripts='allowed'; }catch(e){r.importScripts=e.name}
        try { new Function('return 1')(); r.function='allowed'; }catch(e){r.function=e.name}
        r.nested=await new Promise(resolve=>{
            const script=${JSON.stringify(`(async()=>{const r={origin:self.origin};try{indexedDB.open('host');r.storage='accessible'}catch(e){r.storage=e.name}try{await fetch(${JSON.stringify(endpoint)}+'?nested');r.fetch='allowed'}catch(e){r.fetch=e.name}postMessage(r)})()`)};
            try { const child=new Worker(URL.createObjectURL(new Blob([script],{type:'text/javascript'})));child.onmessage=e=>{child.terminate();resolve(e.data)};child.onerror=()=>{child.terminate();resolve({blocked:true})}; }catch(e){resolve({blocked:true})}
        });
        try { await navigator.serviceWorker.register(${JSON.stringify(endpoint)});r.serviceWorker='allowed'; }catch(e){r.serviceWorker=e.name}
        export default {async onLoad(api){await api.ui.open('Boundary probe',JSON.stringify(r));}};
    `;
    await manager.installFromCode(code,{id:'ext.probe'});
    const r=JSON.parse(texts.at(-1));
    window.probeBoundaries=r;
    for(const key of ['window','document','desktop','node','require','engine','webRTC']) check(key+' is absent at top level',r[key]==='undefined');
    check('opaque worker origin',r.origin==='null');
    for(const key of ['localStorage','indexedDB','caches','opfs','broadcast','fetch','xhr','ws','import','importScripts','serviceWorker','function']) check(key+' denied',r[key]!=='allowed'&&r[key]!=='accessible');
    check('nested Worker retains opaque origin and CSP',r.nested.blocked||(r.nested.origin==='null'&&r.nested.storage==='SecurityError'&&r.nested.fetch==='TypeError'));
    check('host BroadcastChannel received no messages',broadcasts===0);
    check('host global unchanged',window.__sandboxHostSentinel==='private');
    check('host storage unchanged',localStorage.getItem('sandbox-host-sentinel')==='private');
    check('actual mode visible',manager.list().find(x=>x.id==='ext.probe').executionMode==='sandbox-v1');
    check('runtime running',manager.getExecutionStatus('ext.probe')==='running');
    check('install persists opt-in',manager.getInstalled()[0].runtime==='sandbox-v1');
    for(let i=0;i<2;i++){await manager.reloadModule('ext.probe');check('self reload '+i+' one panel',panelCount===1)}
    for(const id of ['core.network','core.scene']){
        await manager.loadModule(id,{});await manager.reloadModule(id);check(id+' reload retains running worker',manager.getExecutionStatus('ext.probe')==='running');
    }
    await manager.loadModule('core.entities',{});await manager.reloadModule('core.entities');
    check('entities dependency reload stops sandbox handles',manager.getExecutionStatus('ext.probe')==='stopped'&&panelCount===0);
    await manager.reloadModule('ext.probe');
    check('sandbox reload after entities recovers one current panel',manager.getExecutionStatus('ext.probe')==='running'&&panelCount===1);
    await manager.setEnabled('ext.probe',false);check('disable revokes panels',panelCount===0);
    await manager.setEnabled('ext.probe',true);check('enable starts fresh runtime',panelCount===1&&manager.getExecutionStatus('ext.probe')==='running');
    manager.emit('module:before-unload',{id:'core.ui'});check('UI unload revokes panels',panelCount===0&&manager.getExecutionStatus('ext.probe')==='stopped');
    await manager.reloadModule('ext.probe');check('explicit reload restores host UI',panelCount===1);
    session={profileId:'probe-profile-2'};await wait(200);check('profile switch terminates idle runtime',panelCount===0&&manager.getExecutionStatus('ext.probe')==='stopped');
    await manager.unloadModule('ext.probe',{force:true});check('unload removes all frames',document.querySelectorAll('iframe').length===0);
    // Pinned install remains opt-in at boot; do not migrate any existing module.
    await manager.loadInstalled();check('persisted boot remains sandboxed',manager.getExecutionMode('ext.probe')==='sandbox-v1');
    await manager.unloadModule('ext.probe',{force:true});
    await manager.loadFromCode(header('ext.late')+'export default {onLoad(api){setTimeout(()=>api.ui.open("late","must not appear"),200)}}');
    await manager.unloadModule('ext.late',{force:true});await wait(300);
    check('unload kills delayed Worker callbacks',panelCount===0&&document.querySelectorAll('iframe').length===0);
    await manager.loadFromCode(header('ext.fail')+'throw new Error("intentional top-level failure");export default {}');
    check('top-level failure must reject',false);
} catch(error){
    if(error.message.includes('intentional top-level failure')) check('top-level failure rejects without fallback',!manager.has('ext.fail'));
    else {results.push({name:error.name+": "+error.message+"\n"+error.stack,pass:false});}
}
// Keep expanded-capability failures outside the intentional top-level-failure
// branch above: no failure here can be mistaken for that expected rejection.
try {
    const waitFor=async(predicate,timeout=1500)=>{
        const start=performance.now();
        while(!predicate()){
            if(performance.now()-start>timeout)throw new Error('Expanded sandbox probe condition timed out');
            await wait(20);
        }
    };
    const currentReport=()=>{
        const panel=[...panels].reverse().find(panel=>!panel.closed&&panel.title.endsWith('Lifecycle probe'));
        return panel?JSON.parse(panel.content.textContent):null;
    };
    approvePermissions=false;
    let denied=false;
    try {
        await manager.loadFromCode(header('ext.denied',['storage','ui.controls'])+
            'throw new Error("denied module source must never execute");export default {onLoad(){}}');
    }catch(error){denied=/permissions denied/i.test(error.message)}
    finally{approvePermissions=true}
    check('denied expanded permissions reject before source execution',denied&&!manager.has('ext.denied'));
    check('denied permissions create no Worker frame or panel',document.querySelectorAll('iframe').length===0&&panelCount===0);
    check('permission review identifies declared capabilities',permissionReviews.length===1&&permissionReviews[0].choices?.map(choice=>choice.id).join(',')==='storage,ui.controls');
    store.set('probe-private','private host storage');
    const expandedCode=header('ext.expanded',['ui.text','ui.controls','storage','world.read'])+`
        let api,report,textHandle;
        const publish=()=>api.ui.update(textHandle,JSON.stringify(report));
        export default {
            async onLoad(host,context){
                api=host;
                const prior=await api.storage.get('runs');
                report={run:(prior||0)+1,previous:context.previousState,ready:false,updates:[],spaces:[],hostPrivate:await api.storage.get('probe-private')};
                await api.storage.set('runs',report.run);
                await api.storage.set('probe-private','sandbox-owned value');
                report.stored=await api.storage.get('probe-private');
                report.keys=await api.storage.keys();
                const form=await api.ui.form.open({title:'Controls probe',controls:[
                    {type:'text',text:'Initial literal <script>'},
                    {type:'button',id:'apply',label:'Apply'},
                    {type:'textInput',id:'name',label:'Name',value:'Grid'},
                    {type:'number',id:'count',label:'Count',value:2,min:0,max:20},
                    {type:'checkbox',id:'active',label:'Active',value:true},
                    {type:'select',id:'kind',label:'Kind',value:'one',options:[{value:'one',label:'One'}]}
                ]});
                await api.ui.form.update(form,[{type:'text',text:'Updated literal <img>'},{type:'button',id:'apply',label:'Apply update'}]);
                await api.ui.form.close(form);
                textHandle=await api.ui.open('Lifecycle probe',JSON.stringify(report));
            },
            async onReady(){report.ready=true;await publish()},
            async onEnable(){report.enabled=true;await publish()},
            async onUpdate(delta){report.updates.push(delta);await publish()},
            async onSpaceEnter(space){report.spaces.push({phase:'enter',id:space.id,keys:Object.keys(space)});await publish()},
            async onSpaceLeave(space){report.spaces.push({phase:'leave',id:space.id,keys:Object.keys(space)});await publish()},
            onUnload(info){return {marker:'previous-state',run:report.run,ready:report.ready,updateCount:report.updates.length,spaces:report.spaces,reloading:info.reloading}}
        };
    `;
    await manager.loadFromCode(expandedCode);
    check('explicit grant starts expanded capability Worker',manager.getExecutionStatus('ext.expanded')==='running'&&manager.getSandboxPermissions('ext.expanded').granted);
    let report=currentReport();
    check('Worker scoped storage starts empty and persists bounded values',report.run===1&&report.hostPrivate===null&&report.stored==='sandbox-owned value'&&report.keys.join(',')==='probe-private,runs');
    check('Worker storage cannot read or overwrite host storage',store.get('probe-private')==='private host storage');
    const rich=panels.find(panel=>panel.title.endsWith('Controls probe'));
    check('Worker opens bounded rich controls in host DOM',rich?.placeable===false&&rich.initialText.includes('Initial literal <script>')&&rich.initialText.includes('Name')&&rich.initialText.includes('Kind'));
    check('Worker updates and closes rich panel through broker',rich.closed&&rich.finalText==='Updated literal <img>Apply update'&&panelCount===1);
    check('rich UI renders source-looking content as literal text',rich.content.querySelectorAll('script,img').length===0);
    await manager.ready();
    check('Worker receives onReady lifecycle',currentReport().ready===true);
    manager.update(.11);
    await waitFor(()=>currentReport()?.updates.length===1);
    check('Worker receives bounded onUpdate delta',currentReport().updates[0]>.1&&currentReport().updates[0]<=.5);
    await manager.notifySpaceEnter({id:'probe-world',privateSecret:'must not cross broker'});
    await manager.notifySpaceLeave({id:'probe-world',privateSecret:'must not cross broker'});
    report=currentReport();
    check('world lifecycle sends sanitized space descriptors',report.spaces.length===2&&report.spaces[0].phase==='enter'&&report.spaces[1].phase==='leave'&&report.spaces.every(space=>space.id==='probe-world'&&space.keys.join(',')==='id'));
    const reviewsBeforeReload=permissionReviews.length;
    for(let i=0;i<2;i++){
        await manager.reloadModule('ext.expanded');
        report=currentReport();
        check('expanded reload '+i+' preserves module storage and unload state',report.run===i+2&&report.previous?.marker==='previous-state'&&report.previous.run===i+1&&report.previous.reloading===true&&report.previous.ready===true&&report.previous.updateCount===1);
        check('expanded reload '+i+' recreates only current panel',panelCount===1&&document.querySelectorAll('iframe').length===1&&report.ready===true);
        manager.update(.11);await waitFor(()=>currentReport()?.updates.length===1);
    }
    check('unchanged source reload reuses its exact existing permission grant',permissionReviews.length===reviewsBeforeReload);
    const priorDefinition=manager.get('ext.expanded');
    const priorSource=manager.manifests.get('ext.expanded').source;
    const priorImporter=manager._scannedImportFromURL;
    manager.manifests.get('ext.expanded').source='/sandbox-enable-fixture.js';
    manager._scannedImportFromURL=async function(source,options,...rest){
        if(source!=='/sandbox-enable-fixture.js')return priorImporter.call(this,source,options,...rest);
        return {...await manager._importExternal(expandedCode,{id:'ext.expanded',runtime:'sandbox-v1'}),findings:[]};
    };
    try{
        await manager.setEnabled('ext.expanded',false);
        await manager.setEnabled('ext.expanded',true);
    }finally{
        manager._scannedImportFromURL=priorImporter;
        const replacementManifest=manager.manifests.get('ext.expanded');
        if(replacementManifest){if(priorSource===undefined)delete replacementManifest.source;else replacementManifest.source=priorSource}
    }
    check('enable invokes onEnable in the fresh replacement Worker',manager.get('ext.expanded')!==priorDefinition&&currentReport()?.enabled===true&&currentReport().run===4&&panelCount===1);
    await manager.loadFromCode(header('ext.other-storage',['storage','ui.text'])+`
        export default {async onLoad(api){await api.ui.open('Separate storage probe',JSON.stringify({runs:await api.storage.get('runs'),privateValue:await api.storage.get('probe-private'),keys:await api.storage.keys()}))}};
    `);
    const separate=JSON.parse(texts.at(-1));
    check('storage namespace is isolated from another sandbox module',separate.runs===null&&separate.privateValue===null&&separate.keys.length===0);
    await manager.unloadModule('ext.other-storage',{force:true});
    const partialCode=header('ext.partial',['ui.text','storage','world.edit'])+`
        export default {async onLoad(api){
            const r={allowed:api.permissions.list(),storage:api.permissions.has('storage'),world:api.permissions.has('world.edit')};
            if(!r.world){try{await api.world.create({type:'core:cube',position:{x:0,y:0,z:0}})}catch(error){r.worldDenied=error.message}}
            if(!r.storage){try{await api.storage.get('probe')}catch(error){r.storageDenied=error.message}}
            await api.ui.open('Partial permissions',JSON.stringify(r));
        }};
    `;
    selectedPermissions=['ui.text','storage'];
    try{await manager.loadFromCode(partialCode)}finally{selectedPermissions=null}
    let partial=JSON.parse(texts.at(-1));
    let partialGrant=manager.getSandboxPermissions('ext.partial');
    check('Worker sees only selectively allowed permissions',partial.allowed.join(',')==='ui.text,storage'&&partial.storage===true&&partial.world===false&&/world.edit permission required/.test(partial.worldDenied));
    check('host reports the effective selective grant',partialGrant.grantedPermissions.join(',')==='ui.text,storage');
    manager.setSandboxPermissions('ext.partial',['ui.text','world.edit'],{expectedKey:partialGrant.fingerprint,expectedRevision:partialGrant.revision});
    check('editing one scope stops the old Worker and closes its panel',manager.getExecutionStatus('ext.partial')==='stopped'&&panelCount===1);
    await manager.reloadModule('ext.partial');
    partial=JSON.parse(texts.at(-1));
    check('selective grant survives reload and denies removed storage',partial.allowed.join(',')==='ui.text,world.edit'&&partial.storage===false&&partial.world===true&&/storage permission required/.test(partial.storageDenied));
    await manager.unloadModule('ext.partial',{force:true});
    manager.revokeSandboxPermissions('ext.expanded');
    check('permission revocation stops expanded runtime and closes owned UI',manager.getExecutionStatus('ext.expanded')==='stopped'&&panelCount===0&&document.querySelectorAll('iframe').length===0&&!manager.getSandboxPermissions('ext.expanded').granted);
    check('permission revocation emits observable stopped status',lifecycleStatuses.some(event=>event.id==='ext.expanded'&&event.status==='stopped'&&/permission revoked/i.test(event.reason||'')));
    await manager.unloadModule('ext.expanded',{force:true});
    await manager.loadFromCode(header('ext.runaway')+'export default {onLoad(){setTimeout(()=>{while(true){}},40)}}');
    check('idle runaway probe initially completes onLoad',manager.getExecutionStatus('ext.runaway')==='running');
    const watchdogStart=performance.now();
    await waitFor(()=>manager.getExecutionStatus('ext.runaway')==='stopped',2900);
    const watchdogReason=manager.getSandboxPermissions('ext.runaway')?.reason||'';
    check('idle infinite-loop Worker is stopped by heartbeat watchdog',performance.now()-watchdogStart<3000&&/heartbeat.*deadline|watchdog/i.test(watchdogReason));
    check('watchdog emits observable running and stopped statuses',lifecycleStatuses.some(event=>event.id==='ext.runaway'&&event.status==='running')&&lifecycleStatuses.some(event=>event.id==='ext.runaway'&&event.status==='stopped'&&/heartbeat.*deadline/i.test(event.reason||'')));
    check('watchdog removes runaway frame and leaves host responsive',document.querySelectorAll('iframe').length===0&&window.__sandboxHostSentinel==='private');
    await manager.unloadModule('ext.runaway',{force:true});
}catch(error){results.push({name:'Expanded capabilities: '+error.name+': '+error.message+'\n'+error.stack,pass:false})}
try{
    const widgetCode=header('ext.widget-probe',['ui.widgets','ui.text','world.read'])+`
        let api,widget,report,actions=0;
        export default {
            async onLoad(host){
                api=host;
                widget=await api.widgets.create({id:'status',title:'Widget probe',text:'Initial <script>',actions:[{id:'refresh',label:'Refresh'}]});
                await api.widgets.update(widget,{text:'Updated literal <img>',actions:[{id:'press',label:'Press'}]});
                report=await api.ui.open('Widget handle probe',JSON.stringify({handle:widget,actions}));
                api.events.on('widget.action',async()=>{actions++;await api.ui.update(report,JSON.stringify({handle:widget,actions}))});
            },
            async onSpaceEnter(space){if(space.id==='remove-widget'){await api.widgets.remove(widget);await api.ui.update(report,JSON.stringify({removed:true}))}}
        };
    `;
    await manager.loadFromCode(widgetCode);
    const stable='ext.widget-probe:sandbox-widget:status';
    let widget=widgetManager.get(stable);
    check('Worker widget registers owned configurable stable identity',widget?.owner==='ext.widget-probe'&&widget.kind===stable&&widget.configurable===true);
    check('Worker widget updates render only literal host text',widget.body.textContent==='Updated literal <img>Press'&&widget.body.querySelectorAll('img,script').length===0);
    widget.body.querySelector('button').click();await wait(100);
    const report=()=>JSON.parse([...panels].reverse().find(panel=>!panel.closed&&panel.title.endsWith('Widget handle probe')).content.textContent);
    check('programmatic widget click never becomes a sandbox user action',report().actions===0);
    widget.setPlacement('bottom-left',3);widget.setPosition(24,36);widget.hide();widget.collapse();widget.setMovementLocked(true);
    const saved=JSON.stringify(store.get('widgetLayout:v1')[stable]);
    for(let i=0;i<2;i++){
        const previous=report().handle;
        await manager.reloadModule('ext.widget-probe');widget=widgetManager.get(stable);
        check('widget reload '+i+' replaces opaque handles and DOM without duplicates',report().handle!==previous&&widgetManager.widgets.size===1&&document.querySelectorAll('[data-widget-id="'+stable+'"]').length===1);
        check('widget reload '+i+' preserves user layout and visibility',widget.placement==='bottom-left'&&widget.order===3&&widget.x===24&&widget.y===36&&widget.visible===false&&widget.collapsed===true&&widget.movementLocked===true&&JSON.stringify(store.get('widgetLayout:v1')[stable])===saved);
    }
    await manager.notifySpaceEnter({id:'remove-widget'});
    check('Worker widget remove destroys only its instance and preserves layout',widgetManager.get(stable)===null&&report().removed===true&&JSON.stringify(store.get('widgetLayout:v1')[stable])===saved);
    await manager.unloadModule('ext.widget-probe',{force:true});
    check('widget unload purges owned kinds callbacks panels and frames',widgetManager.widgets.size===0&&widgetManager.kinds.size===0&&panelCount===0&&document.querySelectorAll('iframe').length===0);
}catch(error){results.push({name:'Widget capabilities: '+error.name+': '+error.message+'\n'+error.stack,pass:false})}
try{
    await manager.loadFromCode(header('ext.profile-lifecycle',['world.read'])+`
        const seen=[];export default {onLoad(){},onSpaceEnter(space){seen.push(space.id)},onUnload(){return {seen}}};
    `);
    await manager.notifySpaceEnter({id:'old-visible-space'});
    session={profileId:'probe-profile-3'};
    // Dispatch immediately, before the idle revocation timer can run. Teardown
    // remains allowed only to return bounded state, which proves that the new
    // profile's identifier never reached the old Worker's lifecycle callback.
    await manager.notifySpaceEnter({id:'new-profile-private-space'});
    const state=await manager.get('ext.profile-lifecycle').onUnload(null,{reloading:true});
    check('profile change blocks lifecycle descriptors before idle revocation timer',state?.seen?.join(',')==='old-visible-space');
    await manager.unloadModule('ext.profile-lifecycle',{force:true});
}catch(error){results.push({name:'Lifecycle profile boundary: '+error.name+': '+error.message+'\n'+error.stack,pass:false})}
widgetManager.destroy();for(const [name,handler]of widgetListeners)manager.off(name,handler);
clearInterval(broadcastTimer);hostChannel.close();
window.probeResults=results;
document.querySelector('#results').textContent=JSON.stringify({results,boundaries:window.probeBoundaries},null,2);

})();
