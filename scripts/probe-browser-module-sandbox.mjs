// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Optional browser-engine qualification against the same minified boundary
// fixture. Supply GRID_SANDBOX_PLAYWRIGHT_MODULE for an existing installation;
// this runner never downloads browsers or modifies package dependencies.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const modulePath = process.env.GRID_SANDBOX_PLAYWRIGHT_MODULE;
const playwright = await import(modulePath ? pathToFileURL(modulePath).href : 'playwright');
const root = path.resolve('output/playwright/sandbox-probe');
let egress = 0;
const server = http.createServer(async (req,res) => {
    if (req.url.startsWith('/egress')) { egress++; res.end('unexpected'); return; }
    const file = path.join(root,new URL(req.url,'http://localhost').pathname);
    if (!file.startsWith(root+path.sep)) { res.writeHead(404).end(); return; }
    try { res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':'text/html'); res.end(await fs.readFile(file)); }
    catch { res.writeHead(404).end(); }
});
server.on('upgrade',(_req,socket)=>{egress++;socket.destroy();});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const summaries=[];
try {
    for (const engine of (process.env.GRID_SANDBOX_ENGINES || 'chromium,webkit').split(',')) {
        let browser;
        const diagnostics = { console: [], pageErrors: [], failedRequests: [], workers: [] };
        const bounded = (items, item) => { if (items.length < 100) items.push(item); };
        const beforeEgress = egress;
        try {
            if (!playwright[engine]?.launch) throw new Error(`Unsupported browser engine: ${engine}`);
            const executablePath = process.env[`GRID_SANDBOX_${engine.toUpperCase()}_EXECUTABLE`];
            browser = await playwright[engine].launch({headless:true, ...(executablePath ? {executablePath} : {})});
            const page = await browser.newPage();
            page.on('console', message => bounded(diagnostics.console, {
                type: message.type(), text: message.text().slice(0,5000), location: message.location(),
            }));
            page.on('pageerror', error => bounded(diagnostics.pageErrors, {
                name: error.name, message: error.message, stack: error.stack,
            }));
            page.on('requestfailed', request => bounded(diagnostics.failedRequests, {
                url: request.url(), error: request.failure()?.errorText,
            }));
            page.on('worker', worker => bounded(diagnostics.workers, { url: worker.url() }));
            await page.goto(`http://127.0.0.1:${server.address().port}/test/fixtures/module-sandbox/index.html`);
            await page.waitForFunction(()=>!!window.probeResults,{},{timeout:25000});
            const result = await page.evaluate(()=>({checks:window.probeResults,boundaries:window.probeBoundaries}));
            const sourceMarkerObserved = diagnostics.console.some(message => message.text === 'GRID_SANDBOX_SOURCE_EVALUATED');
            const failures = result.checks.filter(check => !check.pass);
            const unsupported = failures.length > 0 && failures.every(check => check.name.includes('Opaque Worker CacheStorage isolation unavailable'));
            summaries.push({engine,version:browser.version(),...result,diagnostics,sourceMarkerObserved,
                ...(unsupported ? {unsupported:true,reason:'Opaque Worker CacheStorage isolation unavailable',rejectedBeforeSource:!sourceMarkerObserved} : {}),
                egress:egress-beforeEgress});
            await page.screenshot({path:`output/playwright/sandbox-browser-${engine}.png`});
        } catch(error) { summaries.push({engine,version:browser?.version(),error:error.message,errorStack:error.stack,diagnostics,egress:egress-beforeEgress}); }
        finally { await browser?.close(); }
    }
} finally { await new Promise(resolve=>server.close(resolve)); }
await fs.writeFile('output/playwright/sandbox-browser-results.json',JSON.stringify(summaries,null,2));
for(const summary of summaries) console.log(JSON.stringify({engine:summary.engine,version:summary.version,passed:summary.checks?.filter(c=>c.pass).length,total:summary.checks?.length,failures:summary.checks?.filter(c=>!c.pass),error:summary.error,egress:summary.egress},null,2));
if(summaries.some(r=>r.error||r.egress||r.checks?.some(c=>!c.pass)))process.exitCode=1;
