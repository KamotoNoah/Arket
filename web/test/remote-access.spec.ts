import {test,expect,chromium} from "@playwright/test";
import {createServer} from "node:https";
import {request as proxyRequest} from "node:http";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {relayFixture} from "./relay-fixture";
import {boardingFixture} from "./boarding-fixture";
import {createWallet,unlockWallet} from "./helpers";
import {navigate,prepareOfferReview,openDisclosure} from "../../scripts/live-browser";

test("HTTPS proxy supports wallet, secure sessions and payment-method offers",async()=>{
 test.setTimeout(60000);
 const files=await mkdtemp(join(tmpdir(),"arket-https-")),f=await boardingFixture(),backup=await relayFixture();
 await promisify(execFile)("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost","-keyout",join(files,"key.pem"),"-out",join(files,"cert.pem")]);
 let origin="";
 const proxy=createServer({key:await readFile(join(files,"key.pem")),cert:await readFile(join(files,"cert.pem"))},(request,response)=>{
  // Preserve the actual browser Host, with TLS terminated before Go.
  const upstream=proxyRequest(f.url+request.url,{method:request.method,headers:request.headers},result=>{
   if(request.url==="/service.json"){
    const chunks:Buffer[]=[];result.on("data",chunk=>chunks.push(chunk));result.on("end",()=>{
     const config=JSON.parse(Buffer.concat(chunks).toString());config.relays=["/relay"];
     const headers={...result.headers};delete headers["content-length"];response.writeHead(result.statusCode!,headers);response.end(JSON.stringify(config));
    });
   }else{response.writeHead(result.statusCode!,result.headers);result.pipe(response);}

  });
  upstream.on("error",()=>{response.writeHead(502);response.end();});request.pipe(upstream);
 });
 await new Promise<void>(resolve=>proxy.listen(0,"127.0.0.1",resolve));
 origin=`https://localhost:${(proxy.address() as {port:number}).port}`;
 const config=await f.configuration(),connection=await(await fetch(f.url+"/service.json")).json();
 f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="configuration"){await f.fulfillService(request,200,{...config,arkURL:origin+"/ark",bitcoinURL:origin+"/bitcoin/api",recoveryRelays:["/relay",origin.replace("https:","wss:")+"/backup"]});return false;}});
 proxy.on("upgrade",(request,socket,head)=>{
  const native=process.env.ARKET_SERVICE_RELAYS?.split(",")[0];
  const relay=new URL(request.url==="/native-relay"&&native?native:request.url==="/backup"?backup.url:connection.relays[0]);
  const upstream=proxyRequest({hostname:relay.hostname,port:relay.port,path:relay.pathname,headers:request.headers});
  upstream.on("upgrade",(response,remote,received)=>{socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(response.headers).map(([k,v])=>`${k}: ${v}`).join("\r\n")}\r\n\r\n`);if(head.length)remote.write(head);if(received.length)socket.write(received);socket.pipe(remote);remote.pipe(socket);socket.on("error",()=>remote.destroy());remote.on("error",()=>socket.destroy());});
  upstream.on("error",()=>socket.destroy());upstream.end();
 });
 const browser=await chromium.launch({headless:true,executablePath:process.env.ARKET_CHROMIUM,args:["--no-proxy-server"]});
 const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:390,height:844}});
 await context.route("https://**",route=>new URL(route.request().url()).hostname==="localhost"?route.continue():route.abort());
 try{
  const page=await context.newPage();await page.goto(origin);
  expect(await page.evaluate(()=>isSecureContext&&!!crypto.subtle)).toBe(true);
  if(process.env.ARKET_SERVICE_RELAYS)expect(await page.evaluate(async()=>{
   const ws=new WebSocket(location.origin.replace(/^https:/,"wss:")+"/native-relay");
   return await new Promise<boolean>((resolve,reject)=>{
    const timeout=setTimeout(()=>{ws.close();reject(Error("Stock relay WSS readiness timed out."));},5000);
    ws.onopen=()=>ws.send(JSON.stringify(["REQ","native-ready",{ids:["0".repeat(64)],limit:1}]));
    ws.onerror=()=>{clearTimeout(timeout);reject(Error("Stock relay WSS failed."));};
    ws.onmessage=event=>{const frame=JSON.parse(event.data);if(frame[0]==="EOSE"&&frame[1]==="native-ready"){clearTimeout(timeout);ws.close();resolve(true);}};
   });
  })).toBe(true);
  await createWallet(page);await navigate(page,"Home");
  await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true");
  expect(await context.cookies()).toEqual([]);
  expect(f.serviceCalls.some(call=>call.operation==="authenticate")).toBe(true);
  await page.getByRole("button",{name:"Receive",exact:true}).click();await expect(page.locator("[data-receive-code]")).toContainText("tark");await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(page,{method:"Wise"});
  await expect(page.getByRole("dialog",{name:"Create an offer"})).toContainText("Wise");await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"Lock wallet",exact:true}).click();await unlockWallet(page);
  await navigate(page,"Settings");await openDisclosure(page,"Advanced recovery service addresses");
  await expect(page.getByLabel("Backup service address 1",{exact:true})).toHaveValue(origin.replace("https:","wss:")+"/relay");
  await expect(page.getByLabel("Backup service address 2",{exact:true})).toHaveValue(origin.replace("https:","wss:")+"/backup");
  await page.getByRole("button",{name:"Check recovery backups",exact:true}).click();
  await expect(page.locator('[data-backup-audit="complete"]')).toBeVisible();
  expect(f.calls.submitArk).toBe(0);expect(f.calls.register).toBe(0);
 }finally{
  await context.close();await browser.close();proxy.closeAllConnections();await new Promise<void>(resolve=>proxy.close(()=>resolve()));await f.close();await backup.close();await rm(files,{recursive:true,force:true});
 }
});
