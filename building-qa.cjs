const {app,BrowserWindow}=require('electron');
const fs=require('fs'),path=require('path'),express=require('express');
app.setPath('userData',fs.mkdtempSync(path.join(require('os').tmpdir(),'grid-icon-')));
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
app.whenReady().then(async()=>{
const server=express().get("/modules/building.js",(_,res)=>res.sendFile(path.resolve("public/modules/building.js"))).use(express.static('dist')).listen(0,'127.0.0.1');
await new Promise(r=>server.once('listening',r));
const w=new BrowserWindow({width:1350,height:920,show:false,webPreferences:{backgroundThrottling:false,sandbox:true,contextIsolation:true}});
const wc=w.webContents,run=code=>wc.executeJavaScript(code,true);
wc.on('console-message',e=>{if(e.level==='error'||e.message.includes('ext.building'))console.log(e.message.slice(0,160))});
const wait=async code=>{for(let i=0;i<50;i++){if(await run('!!('+code+')'))return;await sleep(130)}throw Error(code+' '+await run('document.body.innerText.slice(-180)'))};
const check=async code=>{if(!await run(code))throw Error(code);console.log('pass',code)};
const url='http://127.0.0.1:'+server.address().port+'/?standalone=1&guest=1&discoverable=0';
await w.loadURL(url);
await wait("window.grid?.modules.get('core.feedback')");
await sleep(800);
await run(`var id='ext.building', key=id+':launcher', ui=()=>grid.modules.get('core.ui'), widget=()=>ui().api.getWidget(key),
button=()=>widget().body.querySelector('button'), wins=()=>grid.modules.get(id).tool.windows;
document.querySelector('.tour-skip')?.click();ui().cyberdeck.open(null,'modules');true`);
await wait("document.querySelector('.cyb-mod-import-input')");
await run(`(async()=>{const data=new DataTransfer(), el=document.querySelector('.cyb-mod-import-input');
data.items.add(new File([await (await fetch('/modules/building.js')).blob()],'building.js',{type:'text/javascript'}));
el.files=data.files;el.dispatchEvent(new Event('change'))})()`);
await wait("document.querySelector('.cyb-mod-review-install')");
await run("document.querySelector('.cyb-mod-review-install').click()");
await wait("widget()?.visible");
await run("for(const win of [...ui().windowManager.windows])win.close();true");
await check("!!button().querySelector('svg[data-icon=cube]')");
await check("widget().cornerSlot.corner==='bottom-right'");
await run("button().click();true");
await check("wins().length===1");
await run(`
var tool=()=>grid.modules.get(id).tool, scene=()=>grid.modules.get('core.scene'), canvas=scene().renderer.domElement,
all=()=>grid.modules.get('core.entities').api.getAll().filter(o=>o.type==='ext.building:piece'),
get=p=>all().find(o=>o.data.building.piece===p),pick=p=>document.querySelector('[data-piece="'+p+'"]').click(),
mode=m=>document.querySelector('[data-mode="'+m+'"]').click(),
field=n=>document.querySelector('.grid-builder [name='+n+']'),
coords=(x,y,z)=>{const p=new THREE.Vector3(x,y,z).project(scene().camera);return [(p.x+1)*innerWidth/2,(1-p.y)*innerHeight/2]},
aim=(...pos)=>{const [x,y]=coords(...pos);canvas.dispatchEvent(new MouseEvent('mousemove',{clientX:x,clientY:y,bubbles:true}));const p=tool().aim(x,y);return [p?.entity?.id,p?.center?.toArray(),p?.rotation,document.querySelector('.grid-builder .status').innerText]},
click=(...pos)=>{const [x,y]=coords(...pos);for(const t of ['pointerdown','pointerup']) canvas.dispatchEvent(new PointerEvent(t,{clientX:x,clientY:y,bubbles:true,pointerType:'mouse',pointerId:23,button:0,detail:1}))},
wheel=(deltaY,shiftKey=false)=>canvas.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY,shiftKey}));
tool().wi.teleportTo({x:30,y:13,z:6},{lookAt:{x:17,y:2.5,z:-3}});true`);
await sleep(650);
const use=async (init,pos)=>{console.log(init,await run(init+';aim('+pos+')'));await run('click('+pos+')');await sleep(500)};
await run(`var change=(n,v)=>{let f=field(n);f.value=v;f.dispatchEvent(new Event("change",{bubbles:true}))},
tab=name=>[...document.querySelectorAll('.grid-builder nav button')].find(b=>b.textContent===name).click(),
shade='#39b19c', tinted=()=>field('color').value===shade && !field('resetTint').disabled,
at=(x,y,z)=>all().some(e=>e.position.distanceTo(new THREE.Vector3(x,y,z))<.001&&e.data.color===shade);

var checkAt=(p,x,y,z)=>all().some(e=>e.data.building.piece===p&&e.position.distanceTo(new THREE.Vector3(x,y,z))<.001),
show=(x,y,z,tx,ty,tz)=>tool().wi.teleportTo({x,y,z},{lookAt:{x:tx,y:ty,z:tz}});
true`);
const snap=async name=>{await sleep(1900);fs.writeFileSync('roof-'+name+'.png',(await wc.capturePage()).toPNG())};
const expect=async (init,pos,p,x,y,z)=>{
    await use(init,pos);
    if(!await run("checkAt('"+p+"',"+[x,y,z].join(',')+")")){
        console.log('actual',await run("all().map(e=>[e.data.building.piece,e.position.toArray(),e.rotation.y])"));
        await snap('error');throw Error('failed '+[p,x,y,z])
    }
};
const point=async(init,where,expected)=>{
   const data=await run(init+";aim("+where+")");
   console.log('hover',data);
   if(!expected.every((n,i)=>Math.abs(n-data[1]?.[i])<.001)) {await snap('error'); throw Error('preview '+expected)}
};
await expect("change('color','#dbcebb');pick('block')",'18,0,-6','block',18,0,-6);
await expect("true",'18,0,-3','block',18,0,-3);
await expect("true",'18,0,0','block',18,0,0);
await expect("tab('Roofing');change('finish','plaster');change('color','#368784');pick('roof')",'18,3,0','roof',18,3,0);
await point("pick('flat')","19.21,3.31,1.2",[18,3,3]);
await point("true","16.85,4.46,-1.1",[18,4.5,-3]);
await point("pick('gable')","17.65,4.54,-1.26",[16.5,3,0]);
await point("true","18.35,4.54,-1.26",[19.5,3,0]);
await point("change('align','left')","18.9,4.31,-0.8",[16.5,3,0]);
await point("change('align','pointer');pick('slope')","18.12,3.91,0",[18,3,0]);
await expect("true","18.12,3.91,0",'slope',18,3,0);
await point("pick('flat')","18.3,4.51,-1.2",[18,4.5,-3]);
await snap('flat');
await expect('true',"18.3,4.51,-1.2",'flat',18,4.5,-3);
await expect("pick('ceiling')","18,4.66,-3",'ceiling',18,4.5,-3);
await point("pick('roof')","18,4.66,-3.73",[18,4.5,-6]);
await expect("true","18,4.66,-4.36",'roof',18,3,-6);
await expect("pick('gable');change('finish','wood');change('color','#d9904c')","18.65,4.16,-5.5",'gable',19.5,3,-6);
await expect("true","17.35,4.16,-5.5",'gable',16.5,3,-6);
await expect("true","17.35,4.15,-0.48",'gable',16.5,3,0);
await expect("pick('infill')","16.72,4.66,-3",'infill',16.5,3,-3);
await expect("true","19.28,4.66,-3",'infill',19.5,3,-3);
await run("pick('gable');show(25.5,6.3,1.9,17,2.4,-1.5);true");await sleep(1150);
await point("true","18.65,4.15,-0.48",[19.5,3,0]);await snap('gable');
await expect("true","18.65,4.15,-0.48",'gable',19.5,3,0);
await run("tool().stop();show(26,7.7,4,17,2.2,-1);true");await snap('done');
console.log('built',await run("all().map(e=>[e.data.building.piece,e.position.toArray(),e.rotation.y])"));
await run("grid.modules.reloadModule(id).then(()=>true)");await check("all().length===14&&all().every(e=>!e.isUnavailableType)");
await w.loadURL(url);await wait("window.grid?.modules.get('ext.building')");await sleep(1700);
await check("grid.modules.get('core.entities').api.getAll().filter(o=>o.type==='ext.building:piece').length===14");
app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
setTimeout(()=>app.exit(2),75000);
