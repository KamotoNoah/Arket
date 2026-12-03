import {chooseReceiveFormat} from "../../scripts/live-browser";
import {test,expect} from "@playwright/test";
import {build} from "vite";
import {resolve} from "node:path";
import {writeFile,rm} from "node:fs/promises";
import {boardingFixture,bitcoinRequestCounts} from "./boarding-fixture";
import {createWallet,connectWallet,workerProfiler,navigate,openPayment,confirmOffer,prepareOfferReview,confirmTradeAction} from "./helpers";

test("ordinary receiving profile: one SDK polling owner and no unchanged balance work",async({browser})=>{
 test.setTimeout(90000);
 const source=process.env.ARKET_PROFILE_SOURCE??process.cwd();
 const byteAccounting=process.env.ARKET_PROFILE_BYTES==="1";
 const nodeEnv=process.env.NODE_ENV;
 const bundle=await build({root:source,resolve:{alias:[{find:"../src/wallet/worker",replacement:resolve(source,"web/src/wallet/worker.ts")},{find:"../src/wallet/financial",replacement:resolve(source,"web/src/wallet/financial.ts")}]},configFile:false,logLevel:"silent",build:{write:false,minify:false,target:"esnext",
  rollupOptions:{input:resolve(process.cwd(),"web/test/maintenance-profile-worker.ts"),output:{inlineDynamicImports:true}}}}).finally(()=>{if(nodeEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=nodeEnv;});
 if(Array.isArray(bundle)||!("output" in bundle))throw new Error("fixture worker build failed");
 const code=bundle.output.find(item=>item.type==="chunk")!;
 if(code.type!=="chunk")throw new Error("fixture worker missing");
 const workerFile=new URL("../dist/worker-maintenance-profile.js",import.meta.url);
 await writeFile(workerFile,code.code);
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();
 await context.route("https://**",route=>route.abort());
 await context.addInitScript(()=>{
  (window as any).profilePhases=[];
  const Original=Worker;
  (window as any).Worker=class extends Original{constructor(_url:string|URL,options?:WorkerOptions){super(new URL("/worker-maintenance-profile.js",location.origin),options);(window as any).profileWalletWorker=this;this.addEventListener("message",({data})=>{if(data.arketPhase)(window as any).profilePhases.push(data.arketPhase);});}};
 });
 const sample=()=>page.evaluate(bytes=>new Promise<Record<string,number>>(resolve=>{
  const worker=(window as any).profileWalletWorker as Worker,id=crypto.randomUUID();
  const receive=(event:MessageEvent)=>{if(event.data.id===id){worker.removeEventListener("message",receive);resolve(event.data.result);}};
  worker.addEventListener("message",receive);worker.postMessage({id,command:{method:"fixtureCounters",bytes}});
 }),byteAccounting);
 try{
  const setupAt=performance.now();await page.goto(f.url);await createWallet(page);await connectWallet(page);
  const automatedSetupMs=performance.now()-setupAt;
  await page.getByRole("button",{name:"Receive",exact:true}).click();await chooseReceiveFormat(page,"Bitcoin");
  await expect(page.locator("[data-receive-code]")).toHaveText(/^bitcoin:tb1p/);
  const address=(await page.locator("[data-receive-code]").textContent())!.split("?")[0];
  await page.keyboard.press("Escape");
  await expect.poll(()=>f.calls.boardingProbes).toBeGreaterThan(0);
  const tracing=async(enabled:boolean)=>page.evaluate(enabled=>new Promise<void>(resolve=>{
   const worker=(window as any).profileWalletWorker as Worker,id=crypto.randomUUID();
   const receive=({data}:MessageEvent)=>{if(data.id===id){worker.removeEventListener("message",receive);resolve();}};
   worker.addEventListener("message",receive);worker.postMessage({id,command:{method:"fixtureTracing",enabled,owners:enabled}});
  }),enabled);
  if(process.env.ARKET_PROFILE_OWNERS==="1")await tracing(true);
  const before={...await sample(),boardingReads:f.calls.boardingProbes,indexerReads:f.calls.vtxos},started=performance.now();
  // This is a fixed measurement window, not a sleep used to establish behavior.
  await new Promise(resolve=>setTimeout(resolve,21000));
  const after={...await sample(),boardingReads:f.calls.boardingProbes,indexerReads:f.calls.vtxos};
  const idle=Object.fromEntries(Object.entries(after).map(([key,value])=>[key,value-(before[key as keyof typeof before]??0)]));
  const depositAt=performance.now();await f.deposit(address,42000);
  await expect.poll(()=>f.calls.finalize,{timeout:30000}).toBe(1);
  await expect(page.locator("[data-wallet-total]")).toHaveText(/^42,000\s*sats$/);
  console.info(JSON.stringify({fixture:"ordinary idle receiving",source:process.env.ARKET_PROFILE_LABEL??"current",samples:1,
   bitcoinRequests:bitcoinRequestCounts(f.bitcoinRequests),windowMs:Math.round(depositAt-started),idle,depositToObservedMs:Math.round(performance.now()-depositAt),
   registrations:f.calls.register,finalizations:f.calls.finalize,liveNetwork:false}));
  if(process.env.ARKET_PROFILE_OWNERS==="1")await tracing(false);
  if(!process.env.ARKET_PROFILE_BASELINE){expect(idle.balanceReads).toBe(0);expect(idle.reconciliationRequests).toBe(0);expect(idle.boardingReads).toBeLessThanOrEqual(3);}
  await page.keyboard.press("Escape");await navigate(page,"Home");
  const worker=page.workers().find(worker=>worker.url().includes("worker-"))!;
  const profiler=await workerProfiler(browser,worker.url(),page);
  try{
   const retainedBefore=await profiler.collect(),mainBefore=await profiler.collectPage();
   const readsBefore=await sample(),requestsBefore=f.calls.vtxos,bitcoinBefore=f.bitcoinRequests.length;
   await openPayment(page,"ark");
   await page.getByLabel("Recipient",{exact:true}).fill((await page.evaluate(()=>new Promise<string>(resolve=>{
    const wallet=(window as any).profileWalletWorker as Worker,id=crypto.randomUUID();
    const receive=(event:MessageEvent)=>{if(event.data.id===id){wallet.removeEventListener("message",receive);resolve(event.data.result.state.address);}};
    wallet.addEventListener("message",receive);wallet.postMessage({id,command:{method:"inspect"}});
   }))));
   await page.getByLabel("Amount in sats",{exact:true}).fill("10000");
   await page.getByRole("button",{name:"Review payment",exact:true}).click();
   await page.evaluate(()=>document.addEventListener("click",()=>{
    const start=performance.now(),observer=new MutationObserver(()=>{
     if([...document.querySelectorAll('[role="status"]')].some(node=>/Sending your payment/.test(node.textContent??""))){(window as any).profileFeedback=performance.now()-start;observer.disconnect();}
    });observer.observe(document.body,{childList:true,subtree:true,characterData:true});
   },{once:true,capture:true}));
   if(process.env.ARKET_PROFILE_PHASES==="1")await page.evaluate(()=>new Promise<void>(resolve=>{
    const worker=(window as any).profileWalletWorker as Worker,id=crypto.randomUUID();
    const done=({data}:MessageEvent)=>{if(data.id===id){worker.removeEventListener("message",done);resolve();}};
    worker.addEventListener("message",done);worker.postMessage({id,command:{method:"fixtureTracing",enabled:true}});
   }));
   await profiler.start();const sendAt=performance.now();
   await page.getByRole("button",{name:"Send 10000 sats",exact:true}).click();
   await expect(page.getByRole("dialog").getByText(/Bitcoin sent|Payment observed|Payment complete in Ark/).first()).toBeVisible();
   const observedMs=performance.now()-sendAt,attribution=await profiler.stop(),readsAfter=await sample();
   console.info(JSON.stringify({fixture:"ordinary SDK send comparison",byteAccounting,phaseTracing:process.env.ARKET_PROFILE_PHASES==="1",source:process.env.ARKET_PROFILE_LABEL??"current",samples:1,outputs:1,
    bitcoinRequests:bitcoinRequestCounts(f.bitcoinRequests.slice(bitcoinBefore)),phases:await page.evaluate(()=>(window as any).profilePhases),excludedSetupMs:automatedSetupMs,feedbackDOMMs:await page.evaluate(()=>(window as any).profileFeedback),observedMs,indexerRequests:f.calls.vtxos-requestsBefore,
    work:Object.fromEntries(Object.entries(readsAfter).map(([key,value])=>[key,value-readsBefore[key as keyof typeof readsBefore]])),
    ...attribution,retainedBefore,retainedAfter:await profiler.collect(),mainBefore,mainAfter:await profiler.collectPage(),
    byteFields:byteAccounting?"serialized payload lengths; accounting overhead included":"not collected; byte counters disabled",
    scope:"same SDK/provider/history; setup excluded from send window; 50ms V8 high-water samples, forced-GC retained samples; DOM feedback is not physical paint; fixture only"}));
   expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
   if(!process.env.ARKET_PROFILE_BASELINE)expect(readsAfter.preflightReads-readsBefore.preflightReads).toBe(0);
  }finally{await profiler.close();}
  if(process.env.ARKET_PROFILE_OWNERS){
   const timing=()=>page.evaluate(()=>new Promise<Record<string,number>>(resolve=>{
    const worker=(window as any).profileWalletWorker as Worker,id=crypto.randomUUID();
    const receive=({data}:MessageEvent)=>{if(data.id===id){worker.removeEventListener("message",receive);resolve(data.result.state.timings??{});}};
    worker.addEventListener("message",receive);worker.postMessage({id,command:{method:"inspect"}});
   }));
   await page.keyboard.press("Escape");await navigate(page,"Market");
   const maker=process.env.ARKET_PROFILE_MAKER==="seller"?"seller":"buyer";
   await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(page,{role:maker});
   await confirmOffer(page);
   await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","draft");
   const detailed=process.env.ARKET_PROFILE_OWNERS==="1";
   if(detailed)await tracing(true);
   const before=await sample(),timingBefore=await timing(),started=performance.now();
   await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
   await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","listed",{timeout:30000});
   const elapsedMs=performance.now()-started,after=await sample(),timingAfter=await timing();if(detailed)await tracing(false);
   const phases=await page.evaluate(()=>(window as any).profilePhases);
   console.info(JSON.stringify({fixture:"offer publication attribution",maker,detailed,elapsedMs,
    work:Object.fromEntries(Object.entries(after).map(([key,value])=>[key,value-(before[key]??0)])),
    timings:Object.fromEntries(Object.entries(timingAfter).map(([key,value])=>[key,value-(timingBefore[key]??0)])),
    phases:detailed?phases.filter((phase:{at:number})=>phase.at>=performance.timeOrigin+started):[],
    scope:"fixture only; inclusive stage waits overlap, detailed stack sampling adds overhead; no live settlement claim"}));
   if(detailed)await tracing(true);
   const idleBefore=await sample(),reads=f.calls.vtxos,boarding=f.calls.boardingProbes,idleAt=performance.now();
   await new Promise(resolve=>setTimeout(resolve,21000));
   const idleAfter=await sample();if(detailed)await tracing(false);
   console.info(JSON.stringify({fixture:"funded SDK and offer idle attribution",maker,detailed,windowMs:Math.round(performance.now()-idleAt),
    indexerReads:f.calls.vtxos-reads,boardingReads:f.calls.boardingProbes-boarding,
    work:Object.fromEntries(Object.entries(idleAfter).map(([key,value])=>[key,value-(idleBefore[key]??0)])),
    scope:"same maintained SDK wallet after offer publication; fixture only; caller labels, no raw stacks or financial contents"}));
  }
 }finally{await context.close();await f.close();await rm(workerFile,{force:true});}
});
