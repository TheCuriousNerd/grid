// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Electron 43 runtime probes. Serves a minified fixture on an isolated loopback
// origin, matching packaged Grid's HTTP renderer topology. No production data.
const {app,BrowserWindow}=require('electron');
const http=require('node:http');const fs=require('node:fs');const path=require('node:path');
app.setPath('userData',path.resolve('output/playwright/sandbox-user-data'));
let egress=0;
const root=path.resolve('output/playwright/sandbox-probe');
const server=http.createServer((req,res)=>{
    if(req.url.startsWith('/egress')){egress++;res.end('unexpected');return}
    const file=path.join(root,new URL(req.url,'http://localhost').pathname);
    if(!file.startsWith(root+path.sep)){res.writeHead(404).end();return}
    try{res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':'text/html');res.end(fs.readFileSync(file))}catch{res.writeHead(404).end()}
});
server.on('upgrade',(req,socket)=>{egress++;socket.destroy()});
app.whenReady().then(async()=>{
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const win=new BrowserWindow({width:1000,height:800,show:process.env.GRID_SANDBOX_SHOW==='1',webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
    win.webContents.on('console-message',event=>console.error('RENDERER', event.message));
    await win.loadURL(`http://127.0.0.1:${server.address().port}/test/fixtures/module-sandbox/index.html`);
    let results;
    for(let i=0;i<100;i++){
        results=await win.webContents.executeJavaScript('window.probeResults');
        if(results)break;
        await new Promise(r=>setTimeout(r,100));
    }
    const boundaries=await win.webContents.executeJavaScript('window.probeBoundaries');
    const summary={electron:process.versions.electron,chromium:process.versions.chrome,egress,results,boundaries};
    fs.writeFileSync('output/playwright/sandbox-runtime-results.json',JSON.stringify(summary,null,2));
    fs.writeFileSync('output/playwright/sandbox-runtime.png',(await win.webContents.capturePage()).toPNG());
    console.log(JSON.stringify(summary,null,2));
    app.exit(results?.length&&results.every(x=>x.pass)&&egress===0?0:1);
}).catch(e=>{console.error(e);app.exit(1)});
setTimeout(()=>{console.error('Probe timed out');app.exit(1)},20000).unref();
