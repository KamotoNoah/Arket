import {readFile} from "node:fs/promises";
import {decodeRecovery} from "../src/wallet/recovery";
import {deriveKeys} from "../src/wallet/keys";
import {financialPSBT} from "../src/wallet/psbt";
import type {SubmitRecord} from "../src/wallet/financial";
import type {relayFixture} from "./relay-fixture";
import {
  enterRestorePhrase,prepareOfferReview,confirmOffer,confirmTradeAction,openPayment,navigate,
  openDisclosure,openSettingsSection,
} from "../../scripts/live-browser";
import {ArkAddress} from "@arkade-os/sdk";
import type {boardingFixture} from "./boarding-fixture";
import {uiCapture} from "./ui-review";
import { expect, type Page, type Browser, type BrowserContext } from "@playwright/test";
export async function startExitVerifier(){
  await import(new URL("../public/wasm_exec.js",import.meta.url).href);
  const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
  const go=new runtime.Go();
  const wasm=await readFile(new URL("../public/exit-verify.wasm",import.meta.url));
  void go.run((await WebAssembly.instantiate(wasm,go.importObject)).instance);
}

export async function checkDeviceStatus(page:Page){
  await openDisclosure(page,"Exit access details");
  await page.getByRole("button",{name:"Check device status",exact:true}).click();
}

export async function disconnectCoordinator(f:Awaited<ReturnType<typeof boardingFixture>>,page:Page,
 {realDeadline,reopen}:{realDeadline?:boolean;reopen?:()=>Promise<void>}={}){
 let expire:(()=>Promise<void>)|undefined;
 f.serviceHook(async(request,phase)=>{
  if(phase!=="request"||request.operation==="configuration")return;
  // Expire only after the fixture actually receives the signed status request.
  // Retries still travel through the real worker, relay and channel.
  if(expire&&request.operation==="writer"&&JSON.parse(request.payload).command?.action==="status")
   await expire();
  return false;
 });
 await page.context().route(f.url+"/ark/**",route=>route.abort());
 if(reopen)await reopen();
 if(realDeadline)return;
 const worker=page.workers().find(worker=>worker.url().includes("/assets/worker-"));
 if(!worker)throw new Error("The recovery wallet worker is missing.");
 await worker.evaluate(()=>{
  // A writer status attempt combines the writer's 20s deadline with the
  // channel's 20s deadline. Leave single deadlines and other timers alone.
  const timeout=AbortSignal.timeout.bind(AbortSignal),any=AbortSignal.any.bind(AbortSignal);
  const deadlines=new WeakSet<AbortSignal>();
  AbortSignal.timeout=ms=>{
   const signal=timeout(ms);
   if(ms===20_000)deadlines.add(signal);
   return signal;
  };
  const pending=new Set<AbortController>();
  AbortSignal.any=signals=>{
   if(signals.length!==2||!signals.every(signal=>deadlines.has(signal)))return any(signals);
   const deadline=new AbortController();
   pending.add(deadline);
   const result=any([...signals,deadline.signal]);
   result.addEventListener("abort",()=>pending.delete(deadline),{once:true});
   return result;
  };
  Object.assign(self,{expireWriterStatus:()=>{
   // Ambiguous concurrent attempts keep their native deadlines.
   if(pending.size===1)for(const deadline of pending)deadline.abort(new DOMException("Status reply timed out","TimeoutError"));
  }});
 });
 expire=()=>worker.evaluate(()=>(self as typeof self&{expireWriterStatus:()=>void}).expireWriterStatus());
}

// A module import may yield before the wallet installs its message handler.
// Keep startup RPCs queued while a fault bootstrap loads the actual worker.
export const workerFaultScript=(fault:string)=>`${fault}
const startupMessages=[];
const holdStartup=event=>{event.stopImmediatePropagation();startupMessages.push(event);};
self.addEventListener("message",holdStartup);
await import(new URL(self.location.href).searchParams.get("entry"));
self.removeEventListener("message",holdStartup);
for(const event of startupMessages)self.dispatchEvent(new MessageEvent("message",{data:event.data,ports:event.ports}));
`;
// Bounded test-only timings at the real UI/worker boundary. No command payloads,
// keys, invoices, chat or history are copied; this adds no awaited action work.
export async function observeMarketMessages(context:BrowserContext){
  await context.addInitScript(()=>{
    const trace:{events:{at:number;phase:string;method:string;operation?:string;status?:number;failed?:boolean;chars?:number}[];dropped:number}={events:[],dropped:0};
    Object.assign(window,{marketMessageTrace:trace});
    const record=(value:Omit<typeof trace.events[number],"at">)=>{if(trace.events.length===192){trace.events.shift();trace.dropped++;}trace.events.push({at:Math.round(performance.now()),...value});};
    const Native=Worker;
    window.Worker=class extends Native{
      constructor(...args:ConstructorParameters<typeof Worker>){
        super(...args);
        const pending=new Map<string,{method:string;operation?:string}>(),post=this.postMessage.bind(this);
        this.postMessage=(message,options)=>{
          const command=message?.command;
          if(command&&["service","serviceWatch","tradeEvidence","tradeAction","tradeObserved"].includes(command.method)&&pending.size<64){
            const value={method:command.method,operation:command.operation??command.action};pending.set(message.id,value);record({phase:"sent",...value});
          }
          Reflect.apply(post,this,[message,options]);
        };
        this.addEventListener("message",({data})=>{
          if(data.serviceEvent){record({phase:data.serviceEvent.change?"hint":"connection",method:"serviceWatch",failed:!!data.serviceEvent.error});return;}
          const value=pending.get(data.id);if(!value)return;pending.delete(data.id);
          const service=data.result?.service;
          record({phase:"reply",...value,status:service?.status,failed:!!data.error,chars:service?.payload?.length});
        });
      }
    };
  });
  return (page:Page)=>page.evaluate(()=>(window as typeof window&{marketMessageTrace:{events:{phase:string;method:string;operation?:string;failed?:boolean}[];dropped:number}}).marketMessageTrace);
}
export const password = "fixture-only-password";
// The recovery step shows twelve numbered cells and conceals them by default, so
// a reader reveals, reads and hides the words exactly as a person does.
export async function readRecoveryPhrase(page: Page) {
  const words = page.getByRole("group", { name: "Recovery phrase", exact: true }).locator("[data-phrase-word]");
  const show = page.getByRole("button", { name: "Show phrase", exact: true });
  await show.or(page.getByRole("button", { name: "Hide phrase", exact: true })).first().waitFor();
  if (await show.isVisible()) await show.click();
  await expect(words).toHaveCount(12);
  const phrase = (await words.allInnerTexts()).join(" ");
  await page.getByRole("button", { name: "Hide phrase", exact: true }).click();
  return phrase;
}
const onboardingTimeoutMs = 15_000;

export async function createWallet(page: Page, settings=true) {
  await page.getByRole("button",{name:"Create wallet",exact:true}).waitFor({timeout:onboardingTimeoutMs});
  await uiCapture(page,"onboarding","arrival");
  await page
    .getByRole("button", { name: "Create wallet", exact: true })
    .click();
  await page.getByRole("group", { name: "Recovery phrase", exact: true }).waitFor();
  await uiCapture(page,"onboarding","phrase-backup-concealed");
  const phrase = await readRecoveryPhrase(page);
  await page.getByLabel("I saved my recovery phrase").check();
  await page.getByRole("button",{name:"Continue",exact:true}).click();
  await uiCapture(page,"onboarding","create-password");
  await page.getByLabel("Choose a wallet password").fill(password);
  await page.getByRole("button",{name:"Save and open wallet",exact:true}).click();
  await expect(page.getByRole("region", { name: "Ark wallet" })).toBeVisible();
  await uiCapture(page,"onboarding","empty-home");
  if(settings)await navigate(page,"Settings");
  return phrase;
}

export async function createConnectedWallet(page: Page) {
  const phrase=await createWallet(page,false);
  await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/,{timeout:30000});
  return phrase;
}

export async function setupParticipants(pages: Page[], setup:(page:Page)=>Promise<void>) {
  // Capture runs write the same onboarding screenshots for each participant.
  if(process.env.ARKET_UI_REVIEW){
    for(const page of pages)await setup(page);
    return;
  }
  const results=await Promise.allSettled(pages.map(setup));
  for(const result of results)if(result.status==="rejected")throw result.reason;
}
// Interrupt the approving wallet after the coordinator has acted, before the
// wallet can store its receipt. Recovery may retry the same signed request.
export async function interruptApproval(f:Awaited<ReturnType<typeof boardingFixture>>,id:string,page:Page,
  action:"paid"|"release"|"evidence"|"withdraw",approve:()=>Promise<void>){
  let lost:string|undefined;
  const stop=f.serviceHook(async(request,phase)=>{
    if(phase!=="reply"||request.operation!=="command")return;
    const {command}=JSON.parse(request.payload);
    if(command.trade_id===id&&command.action===action){
      lost??=command.command_id;
      return false;
    }
  });
  try{
    await approve();
    await expect.poll(()=>lost,{timeout:30000}).toBeTruthy();
    await page.reload();
  }finally{stop();}
  await unlockWallet(page);
  return ()=>{
    const calls=f.serviceCalls.filter(c=>c.operation==="command"&&c.trade===id&&c.action===action);
    expect(new Set(calls.map(c=>c.command))).toEqual(new Set([lost]));
  };
}

export async function submitStatementWithoutChat(page:Page, text:string) {
  await page.getByLabel("Statement for the platform").fill(text);
  await page.getByRole("radio",{name:/Share no chat/}).check();
  await page.getByRole("button",{name:"Send my statement",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Statement received",exact:true})).toBeVisible();
}
export async function unlockWallet(page: Page, settings=true) {
  const unlocked=page.locator("[data-application].is-unlocked");
  const field=page.getByLabel("Wallet password",{exact:true});
  await field.or(unlocked).filter({visible:true}).first().waitFor({timeout:30000});
  if(!await unlocked.isVisible()){
    await uiCapture(page,"onboarding","locked");
    await field.fill(password);
    await page.getByRole("button",{name:"Unlock wallet",exact:true}).click();
  }
  await expect(unlocked).toBeVisible();
  if(settings)await navigate(page,"Settings");
}
export async function openMarket(page:Page,connected=true){
  await navigate(page,"Market");
  if(connected)await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true");
}
export async function openBitcoinRecovery(page: Page) {
  await openSettingsSection(page,"advanced");
  const open = page.getByRole("button", {name: "Open unilateral exit", exact: true});
  if (await open.isVisible()) await open.click();
  const recovery = page.getByRole("region", {name: "Unilateral exit", exact: true});
  await expect(recovery).toBeVisible();
  return recovery;
}
export async function enableSpending(page:Page){
  await openSettingsSection(page,"advanced");
  const enable=page.getByRole("button",{name:"Enable exit access",exact:true});
  if(await enable.isVisible())await enable.click();
  else await expect(page.getByRole("button",{name:"Disable exit access",exact:true})).toBeVisible();
  await openSettingsSection(page,"advanced");
}
export async function connectWallet(page:Page){
  await navigate(page,"Settings");
  await openSettingsSection(page,"advanced");
  const action=page.getByRole("button",{name:"Reconnect wallet",exact:true});
  await action.click();await expect(action).toBeEnabled();
  await navigate(page,"Home");
}

// Spend the entire restored balance so unrelated wallet change cannot mask
// an unspendable trade output. Check the new recipient output on the ledger.
export async function spendRestoredBalance(page:Page, fixture:Awaited<ReturnType<typeof boardingFixture>>, address:string, amount:number) {
  const start=fixture.coins.length, finalizations=fixture.calls.finalizeArk;
  await openPayment(page,"ark");
  await page.getByLabel("Recipient").fill(address);
  await page.getByLabel("Amount in sats").fill(String(amount));
  await page.getByRole("button",{name:"Review payment",exact:true}).click();
  // Restored balances can be visible before the trade reservations are reconciled.
  const send=page.getByRole("button",{name:`Send ${amount} sats`,exact:true});
  await expect(send).toBeEnabled({timeout:30000});
  await send.click();
  await expect.poll(()=>fixture.calls.finalizeArk,{timeout:30000,message:"Finalize the restored wallet payment once"}).toBe(finalizations+1);
  await expect(page.getByRole("heading",{name:"Bitcoin sent",exact:true})).toBeVisible();
  const script=Buffer.from(ArkAddress.decode(address).pkScript).toString("hex");
  expect(fixture.coins.slice(start).filter(coin=>coin.script===script && !coin.isSpent && coin.amount===String(amount))).toHaveLength(1);
  expect(fixture.calls.finalizeArk).toBe(finalizations+1);
}
export async function waitForExitCoverage(page:Page,count:number){
  await navigate(page,"Settings");
  await openDisclosure(page,"Payment recovery details");
  await expect(page.getByText(`Backed up for unilateral exit · ${count} ${count === 1 ? "output" : "outputs"}`,{exact:true})).toBeVisible({timeout:30000});
  await navigate(page,"Home");
}
// The review closes before the deposit has reached Ark. Wait for admission
// of this offer before measuring whether its room reflects the new state.
export async function expectPublished(page:Page,f:Awaited<ReturnType<typeof boardingFixture>>){
  const room=page.locator("[data-trade-state]");
  const id=await room.getAttribute("data-trade-id");
  if(!id)throw new Error("Missing offer ID after approval");
  await expectOfferState(page,f,id,"listed");
  return id;
}

export async function expectOfferState(page:Page,f:Awaited<ReturnType<typeof boardingFixture>>,id:string,state:"listed"|"withdrawn"){
  // The coordinator settles the deposit before the wallet can display its new state.
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000,message:`Coordinator offer state: ${state}`}).toBe(state);
  const room=page.locator("[data-trade-state]");
  await expect(room).toHaveAttribute("data-trade-id",id);
  await expect(room).toHaveAttribute("data-trade-state",state);
}

// Save a real wallet contribution without admitting it to the coordinator.
export async function interruptPublication(page:Page,f:Awaited<ReturnType<typeof boardingFixture>>,
  relay:Awaited<ReturnType<typeof relayFixture>>,phrase:string){
  f.serviceHook(async(request,phase)=>{
    if(phase==="request"&&request.operation==="execute"&&JSON.parse(request.payload).preparation?.command.action==="funding"){
      await f.fulfillService(request,503,{code:"fixture_unavailable",message:"Fixture funding unavailable."});
      return false;
    }
  });
  await navigate(page,"Market");
  await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page,{role:"buyer"});await confirmOffer(page);
  await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
  await expect(page.getByRole("alert")).toContainText("The trade service is temporarily unavailable. Check progress before trying again.");
  await expect(page.getByRole("alert")).not.toContainText("Fixture funding unavailable");
  const keys=deriveKeys(phrase);
  try{
    const submissions=()=>{
      const events=[...relay.records.values()];
      return events.flatMap(event=>{
        try{
          const {entity,payload}=decodeRecovery(keys.recovery,event,events);
          return payload.stage==="submit"?[{entity,event,submit:payload as SubmitRecord}]:[];
        }catch{return [];} // Chunk events do not decode on their own.
      });
    };
    await expect.poll(()=>submissions().length,{timeout:15000}).toBe(1);
    const [{entity,event,submit}]=submissions(),tx=financialPSBT(submit.request.signedArkTx);
    expect(entity).toBe(`financial:${tx.id}:submit`);
    expect(submit.funding?.snapshot.state).toBe("draft");
    expect(f.calls.submitArk).toBe(0);
    return {entity,event,account:keys.accountID,outputs:tx.outputsLength};
  }finally{keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
}

export async function configureRecovery(page:Page,relays:string[]){
  await navigate(page,"Settings");
  await openSettingsSection(page,"recovery");
  await openDisclosure(page,"Advanced recovery service addresses");
  await page.getByLabel("Backup service address 1",{exact:true}).fill(relays[0]);
  await page.getByLabel("Backup service address 2",{exact:true}).fill(relays[1]);
  await uiCapture(page,"settings","recovery-setup");
  await page.getByRole("button",{name:"Check recovery backups",exact:true}).click();
  await expect(page.locator('[data-backup-audit="complete"]')).toBeVisible({timeout:30000});
  // Verification can continue the phrase opener after publishing protection.
  // Wait for this explicit action to finish before measuring routine navigation.
  await expect(page.getByRole("button",{name:"Check recovery backups",exact:true})).toBeEnabled({timeout:30000});
  await uiCapture(page,"settings","recovery-ready");
  await openSettingsSection(page,"advanced");
  await openDisclosure(page,"Payment recovery details");
}
export async function restoreWallet(page: Page, phrase: string,ordinaryOnly=false) {
  await page
    .getByRole("button", { name: "Restore wallet", exact: true })
    .click({timeout:onboardingTimeoutMs});
  await uiCapture(page,"onboarding","restore");
  await enterRestorePhrase(page,phrase,ordinaryOnly);
  await uiCapture(page,"onboarding",ordinaryOnly?"ordinary-import-confirmed":"restore-password");
  await page.getByLabel("Choose a wallet password").fill(password);
  await page.getByRole("button", { name: "Restore my wallet" }).click();
  // A restored account can reopen its saved destination rather than Home.
  await expect(page.getByRole("button",{name:"Lock wallet",exact:true})).toBeVisible();
  await navigate(page,"Settings");
}

// Fixture-only V8 attribution, bounded sampling, and forced-GC retained samples.
export async function workerProfiler(browser:Browser,url:string,page?:Page){
  const cdp=await browser.newBrowserCDPSession(),targets=await cdp.send("Target.getTargets");
  const pageSession=page?await page.context().newCDPSession(page):undefined;
  const contextID=pageSession?(await pageSession.send("Target.getTargetInfo")).targetInfo.browserContextId:undefined;
  const target=targets.targetInfos.find((target:{type:string;url:string;browserContextId?:string})=>(!contextID||target.browserContextId===contextID)&&target.type==="worker"&&(target.url===url||target.url.startsWith(url)));
  if(!target)throw new Error("Profile worker unavailable");
  const {sessionId}=await cdp.send("Target.attachToTarget",{targetId:target.targetId,flatten:false});
  let id=0;const requests=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void}>();
  cdp.on("Target.receivedMessageFromTarget",({sessionId:session,message})=>{if(session===sessionId){const result=JSON.parse(message);const pending=requests.get(result.id);requests.delete(result.id);if(result.error)pending?.reject(new Error("Fixture profiler command failed"));else pending?.resolve(result);}});
  const send=(method:string,params={})=>new Promise<any>((resolve,reject)=>{const request=++id;requests.set(request,{resolve,reject});void cdp.send("Target.sendMessageToTarget",{sessionId,message:JSON.stringify({id:request,method,params})}).catch(error=>{requests.delete(request);reject(error);});});
  await send("Profiler.enable");await send("Profiler.setSamplingInterval",{interval:1000});
  let sampler:ReturnType<typeof setInterval>|undefined,sampling=false,heapSamples=0,sampledHeapPeakBytes=0,sampledMainHeapPeakBytes=0,sampleFailures=0;
  let allocations=false;
  return {async collectPage(){
    if(!pageSession)return undefined;
    await pageSession.send("HeapProfiler.collectGarbage");return (await pageSession.send("Runtime.getHeapUsage")).usedSize;
  },async collect(){await send("HeapProfiler.collectGarbage");return (await send("Runtime.getHeapUsage")).result.usedSize;},
    async start(options:{allocations?:boolean}={}){
    allocations=options.allocations===true;
    if(allocations)await send("HeapProfiler.startSampling",{samplingInterval:32768,includeObjectsCollectedByMajorGC:true,includeObjectsCollectedByMinorGC:true});
    heapSamples=0;sampledHeapPeakBytes=0;sampledMainHeapPeakBytes=0;sampleFailures=0;
    sampler=setInterval(async()=>{
      if(sampling)return;
      sampling=true;
      try{const {result}=await send("Runtime.getHeapUsage");heapSamples++;sampledHeapPeakBytes=Math.max(sampledHeapPeakBytes,result.usedSize);
        if(pageSession){const main=await pageSession.send("Runtime.getHeapUsage");sampledMainHeapPeakBytes=Math.max(sampledMainHeapPeakBytes,main.usedSize);}}
      catch{sampleFailures++;}
      finally{sampling=false;}
    },50);
    await send("Runtime.evaluate",{expression:`globalThis.__arketProfileStall={last:performance.now(),maxMs:0,samples:0};globalThis.__arketProfileTimer=setInterval(()=>{const s=globalThis.__arketProfileStall,now=performance.now();s.maxMs=Math.max(s.maxMs,now-s.last-20);s.last=now;s.samples++;},20);`});
    await send("Profiler.start");},async stop(){
    clearInterval(sampler);
    const {result:{profile}}=await send("Profiler.stop");
    let sampledAllocatedBytes:number|undefined;
    if(allocations){
      const {result:{profile:allocation}}=await send("HeapProfiler.stopSampling");
      sampledAllocatedBytes=0;const pending=[allocation.head];
      while(pending.length){const node=pending.pop()!;sampledAllocatedBytes+=node.selfSize;pending.push(...node.children);}
    }
    const nodes=new Map<number,any>(profile.nodes.map((node:any)=>[node.id,node]));
    const parents=new Map<number,number>();
    for(const node of profile.nodes){
      for(const child of node.children??[])parents.set(child,node.id);
    }
    const self=new Map<string,number>(),inclusive=new Map<string,number>();
    let sampledBusyMs=0;
    for(let i=0;i<profile.samples.length;i++){
      let node=nodes.get(profile.samples[i]);
      if(node?.callFrame.functionName==="(idle)")continue;
      const duration=profile.timeDeltas[i]/1000;
      sampledBusyMs+=duration;
      const frame=(entry:any)=>`${entry.callFrame.functionName||"(anonymous)"}:${Number(entry.callFrame.lineNumber)+1}`;
      if(node)self.set(frame(node),(self.get(frame(node))??0)+duration);
      // Attribute a sample once per frame even when recursion repeats it.
      const seen=new Set<string>();
      while(node){
        const name=frame(node);
        if(!seen.has(name))inclusive.set(name,(inclusive.get(name)??0)+duration);
        seen.add(name);
        node=nodes.get(parents.get(node.id)!);
      }
    }
    const top=(values:Map<string,number>)=>[...values].sort((a,b)=>b[1]-a[1]).slice(0,10)
      .map(([frame,ms])=>({frame,ms:Math.round(ms)}));
    const {result:heap}=await send("Runtime.getHeapUsage");
    const {result:{result:{value:workerStalls}}}=await send("Runtime.evaluate",{expression:`clearInterval(globalThis.__arketProfileTimer);JSON.stringify(globalThis.__arketProfileStall)`,returnByValue:true});
    return {sampledAllocatedBytes,sampledBusyMs,workerStalls:JSON.parse(workerStalls),topSelf:top(self),topInclusive:top(inclusive),heapSamples,sampledHeapPeakBytes,sampledMainHeapPeakBytes:pageSession?sampledMainHeapPeakBytes:undefined,sampleFailures,
      heapUsedBytes:heap.usedSize,heapTotalBytes:heap.totalSize};
  },async close(){clearInterval(sampler);await send("Runtime.evaluate",{expression:"clearInterval(globalThis.__arketProfileTimer)"});await cdp.send("Target.detachFromTarget",{sessionId});await cdp.detach();await pageSession?.detach();}};
}


// Funding fixtures use the Ark destination even when Receive offers multiple rails.
export function receiveArkAddress(request:string){
  return request.startsWith("bitcoin:") ? new URL(request).searchParams.get("ark")! : request;
}
