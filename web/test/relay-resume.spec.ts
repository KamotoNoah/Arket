import {test,expect} from "@playwright/test";
import {build} from "vite";
import {resolve} from "node:path";
import {writeFile,rm} from "node:fs/promises";
import {boardingFixture} from "./boarding-fixture";
import {createWallet,navigate,unlockWallet,password} from "./helpers";
import {deriveKeys,tradeIdentity} from "../src/wallet/keys";

test("relay startup defers absent routes during held configuration without retired dials",async({browser})=>{
 test.setTimeout(60000);
 const nodeEnv=process.env.NODE_ENV;
 const bundle=await build({configFile:false,logLevel:"silent",build:{write:false,minify:false,target:"esnext",rollupOptions:{input:resolve("web/test/relay-profile-worker.ts"),output:{inlineDynamicImports:true}}}}).finally(()=>{if(nodeEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=nodeEnv;});
 if(Array.isArray(bundle)||!("output" in bundle))throw new Error("Fixture worker build failed.");
 const chunk=bundle.output.find(item=>item.type==="chunk");if(!chunk||chunk.type!=="chunk")throw new Error("Fixture worker missing.");
 const file=new URL("../dist/worker-relay-profile.js",import.meta.url);await writeFile(file,chunk.code);
 const f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage();
 const blocked=f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="configuration")return false;});
 await context.route("https://**",route=>route.abort());
 await context.addInitScript(()=>{
  const Native=Worker,scope=window as typeof window&{relayWorker:Worker;relayCommands:string[]};scope.relayCommands=[];
  window.Worker=class extends Native{constructor(...args:ConstructorParameters<typeof Worker>){
   super(new URL("/worker-relay-profile.js"+(location.search.includes("relay-settings-fail")?"?failSettings=1":""),location.origin),args[1]);scope.relayWorker=this;
   const post=this.postMessage.bind(this);this.postMessage=((message,options)=>{scope.relayCommands.push(message?.command?.method);if(Array.isArray(options))post(message,options);else post(message,options);}) as Worker["postMessage"];
  }
  };
 });
 const sample=()=>page.evaluate(()=>new Promise<Record<string,number>>(resolve=>{
  const worker=(window as typeof window&{relayWorker:Worker}).relayWorker,id=crypto.randomUUID();
  const receive=({data}:MessageEvent)=>{if(data.id===id){worker.removeEventListener("message",receive);resolve(data.result);}};
  worker.addEventListener("message",receive);worker.postMessage({id,command:{method:"fixtureRelayCounts"}});
 }));
 try{
  await page.goto(f.url);const phrase=await createWallet(page);await navigate(page,"Home");
  await expect.poll(()=>f.serviceCalls.filter(call=>call.operation==="configuration").length).toBeGreaterThan(0);
  const startup=await sample();console.info(JSON.stringify({fixture:"held configuration startup",...startup}));
  if(!process.env.ARKET_RELAY_BASELINE){expect(startup.retiredDials).toBe(0);expect(startup.settingsReads).toBe(1);}
  // Known recipients would make the retired temporary owner dial even while
  // configuration is held. Seed routing only; no financial state or effects.
  const keys=deriveKeys(phrase),trade=crypto.randomUUID(),identity=tradeIdentity(keys,trade);
  keys.lifecycles.fill(0);keys.recovery.fill(0);keys.coordination.fill(0);
  await page.evaluate(async member=>{
   const db=await new Promise<IDBDatabase>((resolve,reject)=>{const request=indexedDB.open("arket.v2.market-operations:mutinynet:arket-local-v1");request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
   try{await new Promise<void>((resolve,reject)=>{const tx=db.transaction("members","readwrite");tx.objectStore("members").put(member);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});}finally{db.close();}
  },{id:trade,protocol:"arket.market.v1",actor:identity.actor,coordinator:{network:"mutinynet",authority:"a".repeat(64)}});
  await page.getByRole("button",{name:"Lock wallet",exact:true}).click();await unlockWallet(page);
  await page.waitForTimeout(250); // Fixed dial-observation window; configuration stays held.
  const known=await sample();console.info(JSON.stringify({fixture:"known recipient with absent routes and held configuration",...known}));
  if(!process.env.ARKET_RELAY_BASELINE)expect(known.retiredDials).toBe(0);
  await page.evaluate(async trade=>{
   const db=await new Promise<IDBDatabase>(resolve=>{const request=indexedDB.open("arket.v2.market-operations:mutinynet:arket-local-v1");request.onsuccess=()=>resolve(request.result);});
   try{await new Promise<void>((resolve,reject)=>{const tx=db.transaction("members","readwrite");tx.objectStore("members").delete(trade);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});}finally{db.close();}
  },trade);
  blocked();await page.getByRole("button",{name:"Lock wallet",exact:true}).click();await unlockWallet(page);
  await navigate(page,"Market");await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true");
  await page.waitForTimeout(200);const reads=f.serviceCalls.filter(call=>call.operation==="changes").length;
  await page.evaluate(()=>{
   (window as typeof window&{relayCommands:string[]}).relayCommands=[];
   let visible="hidden";Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>visible});
   document.dispatchEvent(new Event("visibilitychange"));window.dispatchEvent(new Event("offline"));window.dispatchEvent(new Event("online"));
   visible="visible";document.dispatchEvent(new Event("visibilitychange"));
   for(let i=0;i<10;i++){window.dispatchEvent(new Event("focus"));window.dispatchEvent(new Event("online"));}
  });
  if(process.env.ARKET_RELAY_BASELINE)await page.waitForTimeout(500);
  else await expect.poll(()=>f.serviceCalls.filter(call=>call.operation==="changes").length).toBe(reads+1);
  const commands=await page.evaluate(()=>(window as typeof window&{relayCommands:string[]}).relayCommands);
  if(!process.env.ARKET_RELAY_BASELINE)expect(commands.filter(method=>method==="resume")).toHaveLength(1);
  expect(commands.some(method=>["connect","configure","tradeAction","send"].includes(method))).toBe(false);
  const beforeFocus=await sample();await page.evaluate(()=>{for(let i=0;i<10;i++)window.dispatchEvent(new Event("focus"));});
  await page.waitForTimeout(250);if(!process.env.ARKET_RELAY_BASELINE)expect(f.serviceCalls.filter(call=>call.operation==="changes").length).toBe(reads+1);
  const afterFocus=await sample();expect(afterFocus.requests).toBe(beforeFocus.requests);expect(afterFocus.sockets).toBe(beforeFocus.sockets);
  console.info(JSON.stringify({fixture:"browser hidden/online/focus burst",wakeups:commands.filter(method=>method==="resume").length,cursorFollowups:f.serviceCalls.filter(call=>call.operation==="changes").length-reads,focusOnlyRequests:afterFocus.requests-beforeFocus.requests,focusOnlySockets:afterFocus.sockets-beforeFocus.sockets}));
  // An explicit lock ends the saved session; the next open uses the password.
  await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
  await page.goto(f.url+"?relay-settings-fail");
  await page.getByLabel("Wallet password",{exact:true}).fill(password);await page.getByRole("button",{name:"Unlock wallet",exact:true}).click();
  await expect.poll(async()=>(await sample()).settingsReads).toBe(1);
  await expect(page.getByRole("button",{name:"Unlock wallet",exact:true})).toBeEnabled();
  expect((await sample()).retiredDials).toBe(0);
  expect(await page.evaluate(async()=>{
   const db=await new Promise<IDBDatabase>(resolve=>{const request=indexedDB.open("arket.v2.vault:mutinynet:arket-local-v1");request.onsuccess=()=>resolve(request.result);});
   try{return await new Promise<boolean>(resolve=>{const request=db.transaction("vault").objectStore("vault").get("current");request.onsuccess=()=>resolve(!!request.result);});}finally{db.close();}
  })).toBe(true);
 }finally{await context.close();await f.close();await rm(file,{force:true});}
});
