import {test,expect} from '@playwright/test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {WebSocketServer} from 'ws';

// Real packaged page + wallet worker, isolated relay and no funded profile/API.
async function fixture() {
  let origin='';
  const server=createServer(async(req,res)=>{
    const path=new URL(req.url!,origin).pathname;
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self' ws://127.0.0.1:*; worker-src 'self'; img-src 'self' data:; font-src 'self'");
    if(path==='/service.json'){res.setHeader('content-type','application/json');res.end(JSON.stringify({network:'mutinynet',coordinator:'arket-local-v1',service:'79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',relays:[origin.replace('http:','ws:')+'/relay']}));return;}
    if(path==='/probe'){res.statusCode=503;res.end('secret-response-canary');return;}
    if(path==='/hold'){setTimeout(()=>res.end('original response'),400);return;}
    try {
      const name=path==='/'?'index.html':path.slice(1);
      if(!/^[\w./-]+$/.test(name)||name.includes('..'))throw Error();
      const body=await readFile(resolve('web/dist',name));
      res.setHeader('content-type',name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':name.endsWith('.html')?'text/html':name.endsWith('.woff2')?'font/woff2':'application/octet-stream');res.end(body);
    } catch {res.statusCode=404;res.end();}
  });
  const relay=new WebSocketServer({server});
  relay.on('connection',socket=>socket.on('message',raw=>{
    const data=JSON.parse(String(raw));
    if(data[0]==='REQ')socket.send(JSON.stringify(['EOSE',data[1]]));
    if(data[0]==='EVENT')socket.send(JSON.stringify(['OK',data[1].id??'a'.repeat(64),false,'secret-relay-reason-canary']));
  }));
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  return {origin,async close(){for(const socket of relay.clients)socket.terminate();await new Promise<void>(resolve=>relay.close(()=>resolve()));await new Promise<void>(resolve=>server.close(()=>resolve()));}};
}

test('opt-in report captures real worker traffic, refuses sensitive fields and restores APIs',async({page},info)=>{
  const f=await fixture();const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  try {
    await page.addInitScript(()=>{(window as any).originalAPIs={fetch,WebSocket,send:WebSocket.prototype.send,get:IDBObjectStore.prototype.get};});
    await page.goto(f.origin+'/?diagnostics=1');
    await expect(page.getByRole('complementary',{name:'Performance recording'})).toBeVisible();
    // Wallet startup is lazy. Opening onboarding starts the real worker.
    await page.getByRole("button",{name:"Create wallet",exact:true}).click();
    await expect.poll(()=>page.evaluate(()=>(window as any).arketDiagnostics.report().workers[0]?.report?.rows)).toBeTruthy();
    // Onboarding needs no relay. Exercise the recorder in the actual worker.
    const worker=page.workers().find(w=>w.url().includes("worker"))!;
    await worker.evaluate(async()=>{
      const socket=new WebSocket(location.origin.replace("http:","ws:")+"/relay");
      try{await new Promise<void>((resolve,reject)=>{
        socket.onerror=()=>reject(Error("Worker relay unavailable"));
        socket.onopen=()=>socket.send(JSON.stringify(["REQ","diagnostic-probe",{limit:1}]));
        socket.onmessage=()=>resolve();
      });}finally{socket.close();}
    });
    await page.evaluate(async()=>{
      await fetch('/probe?phrase=secret-request-canary',{method:'POST',body:'secret-body-canary'});
      await new Promise<void>((resolve,reject)=>{
        const request=indexedDB.open('secret-account-canary');
        request.onupgradeneeded=()=>request.result.createObjectStore('secret-store-canary');
        request.onsuccess=()=>{const db=request.result,tx=db.transaction('secret-store-canary','readwrite');tx.objectStore('secret-store-canary').put('secret-value-canary','secret-key-canary');tx.oncomplete=()=>{db.close();resolve();};};request.onerror=()=>reject(request.error);
      });
      const socket=new WebSocket(location.origin.replace('http:','ws:')+'/relay?token=secret-socket-canary');
      (window as any).probeSocket=socket;
      await new Promise<void>(resolve=>{socket.onopen=()=>socket.send(JSON.stringify(['EVENT',{id:'a'.repeat(64),content:'secret-content-canary'}]));socket.onmessage=()=>resolve();});
      (window as any).arketDiagnostics.mark();
    });
    await page.getByRole('button',{name:/Recording/}).click();
    for(const width of [1440,768,390]){
      await page.setViewportSize({width,height:900});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      expect(await page.evaluate(()=>document.querySelector('[data-diagnostics]')!.getBoundingClientRect().bottom<=document.getElementById('root')!.getBoundingClientRect().top)).toBe(true);
      await page.screenshot({path:info.outputPath(`diagnostics-${width}.png`)});
    }
    const report=await page.evaluate(async()=>{(window as any).held=fetch('/hold').then(result=>result.text());return await (window as any).arketDiagnostics.stop();});
    expect(report.workers[0].report.stopped).toBe(true);
    expect(Object.keys(report.workers[0].report.rows).some(key=>key.startsWith('ws.sent:'))).toBe(true);
    expect(Object.keys(report.page.rows).some(key=>key.startsWith('nostr.rejected:'))).toBe(true);
    expect(report.page.rows['fetch.headers.503:app/request'].count).toBe(1);
    expect(report.page.fetchPending).toBe(1);
    expect(report.events.some((event:{event:string})=>event.event==='user:slow-or-failed')).toBe(true);
    expect(JSON.stringify(report)).not.toContain('canary');
    expect(await page.evaluate(()=>{const original=(window as any).originalAPIs;return fetch===original.fetch&&WebSocket===original.WebSocket&&WebSocket.prototype.send===original.send&&IDBObjectStore.prototype.get===original.get;})).toBe(true);
    expect(await page.evaluate(async()=>await (window as any).held)).toBe('original response');
    expect(await page.evaluate(()=>(window as any).probeSocket.readyState)).toBe(1);
    const saved=JSON.stringify(report.page);
    await page.evaluate(async()=>{await fetch('/probe');(window as any).probeSocket.send('[]');});
    expect(await page.evaluate(()=>JSON.stringify((window as any).arketDiagnostics.report().page))).toBe(saved);
    const download=page.waitForEvent('download');await page.getByRole('button',{name:'Download report',exact:true}).click();
    const file=await download;await file.saveAs(info.outputPath('report.json'));
    expect(JSON.parse(await readFile(info.outputPath('report.json'),'utf8')).schema).toBe('arket.diagnostics.v2');
    expect(errors).toEqual([]);
  } finally {await page.close();await f.close();}
});

test('timer completes, downloads and can record again with the same worker',async({page})=>{
  const f=await fixture();
  try {
    await page.goto(f.origin+'/?diagnostics=1');
    // Wallet startup is lazy. Opening onboarding starts the real worker.
    await page.getByRole("button",{name:"Create wallet",exact:true}).click();
    await expect.poll(()=>page.evaluate(()=>(window as any).arketDiagnostics?.report().workers[0]?.report)).toBeTruthy();
    const download=page.waitForEvent('download');
    await page.evaluate(async()=>{await (window as any).arketDiagnostics.stop();(window as any).arketDiagnostics.start({seconds:2});});
    await download;
    await expect(page.getByRole('button',{name:'Performance report ready'})).toBeVisible();
    const report=await page.evaluate(()=>(window as any).arketDiagnostics.report());
    expect(report.running).toBe(false);expect(report.durationMs).toBeGreaterThanOrEqual(1900);expect(report.durationMs).toBeLessThan(5000);
    expect(report.workers[0].report.stopped).toBe(true);
  } finally {await page.close();await f.close();}
});

test('ordinary tabs do not activate or load diagnostics',async({page})=>{
  const f=await fixture(),requests:string[]=[];page.on('request',request=>requests.push(request.url()));
  try {
    await page.goto(f.origin);await expect(page.getByRole('button',{name:'Create wallet',exact:true})).toBeVisible();
    expect(await page.evaluate(()=>'arketDiagnostics' in window)).toBe(false);
    await expect(page.locator('[data-diagnostics]')).toHaveCount(0);
    // The recorder's unique source string must be absent from loaded JS assets.
    for(const url of requests.filter(url=>url.endsWith('.js'))){const response=await page.request.get(url);expect(await response.text()).not.toContain('timer.lateMs');}
  } finally {await page.close();await f.close();}
});
