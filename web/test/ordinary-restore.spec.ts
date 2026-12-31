import {receiveArkAddress,createWallet,restoreWallet,unlockWallet} from "./helpers";
import {takeOffer,navigate,openSettingsSection,prepareOfferReview,confirmOffer,confirmTradeAction,openSavedTrade} from "../../scripts/live-browser";
import {test,expect} from "@playwright/test";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {ArkAddress} from "@arkade-os/sdk";
import {uiCapture} from "./ui-review";
import {details} from "../src/trade/model";
import type {WalletState} from "../src/wallet/types";

for(const ordinary of [false,true])test(`create, clear isolated data, ${ordinary?"ordinary":"Arket"} restore and first offer`,async({browser})=>{
 test.setTimeout(120000);
 const relays=await Promise.all([relayFixture(),relayFixture(),relayFixture()]),f=await boardingFixture({recoveryRelays:relays.map(r=>r.url),extraServiceRelays:["ws://127.0.0.1:1"]}),context=await browser.newContext();
 await context.addInitScript(()=>{
  const Native=Worker;window.Worker=class extends Native{constructor(...args:ConstructorParameters<typeof Worker>){super(...args);this.addEventListener("message",({data})=>{const state=data.state??data.result?.state;if(state)Object.assign(window,{restoreState:state});});}};
 });
 const page=await context.newPage(),view=()=>page.evaluate(()=>(window as typeof window&{restoreState:WalletState}).restoreState);
 try{
  await page.goto(f.url);const phrase=await createWallet(page);
  await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
  const cdp=await context.newCDPSession(page);await cdp.send("Storage.clearDataForOrigin",{origin:f.url,storageTypes:"all"});await cdp.detach();
  await page.reload();await restoreWallet(page,phrase,ordinary);
  await expect.poll(async()=>(await view()).marketRecoveryRequired,{timeout:15000}).toBe(false);
  await page.reload();await unlockWallet(page);
  await expect.poll(async()=>(await view()).marketRecoveryRequired).toBe(false);
  await navigate(page,"Settings");await openSettingsSection(page,"recovery");
  await expect(page.getByRole("button",{name:"Download unilateral exit records",exact:true})).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
  if(!ordinary){
   await page.getByRole("button",{name:"Check backups again",exact:true}).click();
   await expect(page.getByRole("heading",{name:"No trade records to back up yet",exact:true})).toBeVisible();
   await uiCapture(page,"restore-publish","empty-backups");
  }
  relays[2].rejectWrites=true;relays[2].disconnectOnRead=true;relays[2].disconnect();
  await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);await page.keyboard.press("Escape");
  await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);await expect(page.locator("[data-wallet-balance]")).toContainText("300,000");
  await navigate(page,"Market");await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(page,{role:ordinary?"buyer":"seller"});
  await confirmOffer(page);const before={service:f.serviceCalls.length,submit:f.calls.submitArk,finalize:f.calls.finalizeArk,timings:(await view()).timings},started=performance.now();
  const id=(await page.locator("[data-trade-id]").getAttribute("data-trade-id"))!;
  let lost=false;const publishIDs=new Set<string>();
  const stop=f.serviceHook(async(request,phase)=>{
   if(request.operation!=="command"&&request.operation!=="execute")return;
   const payload=JSON.parse(request.payload),c=payload.completion?.command??payload.command;
   if(c?.action!=="publish"||c.trade_id!==id)return;publishIDs.add(c.command_id);
   if(!ordinary&&phase==="reply"&&(request.operation==="command"||payload.authorization.command.phase==="finalize")){lost=true;return false;}
  });
  await confirmTradeAction(page,"Lock 5,000 sats and publish offer",{manualPairing:!ordinary});
  const feedbackDOMMs=Number(await page.locator("[data-trade-state]").getAttribute("data-feedback-ms"));
  if(!ordinary){
   await expect.poll(()=>lost).toBe(true);await expect.poll(async()=>(await f.trade(id)).state).toBe("listed");
   await navigate(page,"Home");await navigate(page,"Trades");await openSavedTrade(page,id);
   // The independent listing observation wins over the missing command reply.
   await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","listed");
   await expect(page.getByRole("progressbar",{name:"Trade action in progress"})).toHaveCount(0);
   await expect(page.getByRole("button",{name:"Close offer",exact:true})).toBeVisible();
   await uiCapture(page,"restore-publish","observed-publication");
   await page.reload();await unlockWallet(page);await openSavedTrade(page,id);
  }
  await expect.poll(()=>publishIDs.size).toBe(1);stop();await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","listed",{timeout:30000});
  expect(publishIDs.size).toBe(1);
  const maker=(await f.trade(id)).maker;
  if(!ordinary)await expect.poll(()=>page.evaluate(async({id,actor})=>{
   const open=indexedDB.open("arket.v3.mutinynet:arket-local-v1.market-operations"),db=await new Promise<IDBDatabase>((resolve,reject)=>{open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
   try{return await new Promise<number>((resolve,reject)=>{const count=db.transaction("commands").objectStore("commands").index("pendingAction").count(IDBKeyRange.bound(["pending",id,actor,"publish",""],["pending",id,actor,"publish","\uffff"]));count.onsuccess=()=>resolve(count.result);count.onerror=()=>reject(count.error);});}finally{db.close();}
  },{id,actor:maker})).toBe(0);
  const calls=f.serviceCalls.slice(before.service);
  expect(f.calls.submitArk-before.submit).toBe(1);
  expect(f.calls.finalizeArk-before.finalize).toBe(1);
  if(ordinary){
   const claim=calls.findIndex(c=>c.operation==="writer"&&c.action==="claim");
   const reserve=calls.findIndex(c=>c.operation==="execute"&&c.action==="funding");
   expect(claim).toBeGreaterThanOrEqual(0);expect(reserve).toBeGreaterThan(claim);
   expect(calls.filter(c=>c.operation==="execute").map(c=>c.action)).toEqual(["funding","publish"]);
   expect(calls.filter(c=>c.operation==="command"&&(c.action==="funding"||c.action==="publish"))).toHaveLength(0);
   expect(calls.slice(claim+1,reserve).filter(c=>c.operation==="trade")).toHaveLength(0);
  }
  console.info(JSON.stringify({fixture:"restored first publication",ordinary,samples:1,elapsedMs:Math.round(performance.now()-started),feedbackDOMMs,calls:Object.fromEntries([...new Set(calls.map(c=>c.operation+(c.action?":"+c.action:"")))].map(op=>[op,calls.filter(c=>c.operation+(c.action?":"+c.action:"")===op).length])),submits:f.calls.submitArk-before.submit,finalizes:f.calls.finalizeArk-before.finalize,timingScope:ordinary?"click delta; overlapping waits":"worker replaced during interrupted publication",timingsDelta:ordinary?Object.fromEntries(Object.entries((await view()).timings??{}).map(([key,value])=>[key,value-(before.timings?.[key as keyof NonNullable<WalletState["timings"]>]??0)])):undefined,live:false}));
  {
   const takerContext=await browser.newContext(),taker=await takerContext.newPage();
   try{
    await taker.goto(f.url);const phrase=await createWallet(taker);await taker.getByRole("button",{name:"Lock wallet",exact:true}).click();
    const cdp=await takerContext.newCDPSession(taker);await cdp.send("Storage.clearDataForOrigin",{origin:f.url,storageTypes:"all"});await cdp.detach();
    await taker.reload();await restoreWallet(taker,phrase,!ordinary);await navigate(taker,"Home");
    await taker.getByRole("button",{name:"Receive",exact:true}).click();const address=receiveArkAddress((await taker.locator("[data-receive-code]").textContent())!);await taker.keyboard.press("Escape");
    await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);await expect(taker.locator("[data-wallet-balance]")).toContainText("300,000");
    await navigate(taker,"Market");await taker.locator(`[data-offer-id="${id}"]`).click();
    const count=f.serviceCalls.length,started=performance.now();await takeOffer(taker);
    await expect.poll(async()=>details(await f.trade(id)).locks.length).toBe(2);
    if(!ordinary)await confirmTradeAction(page,/^Lock [\d,]+ sats$/);
    await expect(taker.getByRole("region",{name:"Chat",exact:true})).toBeVisible({timeout:30000});
    console.info(JSON.stringify({fixture:"restored first acceptance",ordinary:!ordinary,maker:ordinary?"buyer":"seller",elapsedMs:Math.round(performance.now()-started),feedbackDOMMs:Number(await taker.locator("[data-trade-state]").getAttribute("data-feedback-ms")),calls:f.serviceCalls.slice(count).map(c=>c.operation+(c.action?":"+c.action:"")),live:false}));
    await uiCapture(taker,"restore-publish",`accepted-${ordinary?"buyer":"seller"}-maker`);
   }finally{await takerContext.close();}
  }
 }finally{await context.close();await f.close();await Promise.all(relays.map(r=>r.close()));}
});

test('session replacement during the funding reservation recovers without another payment',async({browser})=>{
 test.setTimeout(90000);const f=await boardingFixture({extraServiceRelays:['ws://127.0.0.1:1']}),context=await browser.newContext(),page=await context.newPage();
 let release!:()=>void,entered!:()=>void,claimed=false,held=false;const blocked=new Promise<void>(r=>release=r),waiting=new Promise<void>(r=>entered=r);
 try{
  await page.goto(f.url);await createWallet(page);await navigate(page,'Home');await page.getByRole('button',{name:'Receive',exact:true}).click();const address=receiveArkAddress((await page.locator('[data-receive-code]').textContent())!);await page.keyboard.press('Escape');
  await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');
  await navigate(page,'Market');await page.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();await prepareOfferReview(page);await confirmOffer(page);
  const logins=f.serviceCalls.filter(c=>c.operation==='authenticate').length;
  f.serviceHook(async(request,phase)=>{
   if(request.operation==='writer'&&JSON.parse(request.payload).command.action==='claim'&&phase==='reply')claimed=true;
   if(request.operation==='execute'&&JSON.parse(request.payload).preparation?.command.action==='funding'&&phase==='request'&&claimed&&!held){held=true;entered();await blocked;}
  });
  await confirmTradeAction(page,'Lock 5,000 sats and publish offer');await waiting;
  expect(f.calls.submitArk).toBe(0);expect(await f.expireSessions()).toBeGreaterThan(0);f.disconnectServiceRelay();
  // Both phases carry their own writer authority. Losing a browsing session
  // cannot hold up the deposit. A subsequent authenticated read must renew it.
  release();
  await expect(page.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed',{timeout:30000});
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
  expect(f.serviceCalls.filter(c=>c.operation==='execute'&&c.action==='publish')).toHaveLength(1);
  await navigate(page,'Trades');
  await expect.poll(()=>f.serviceCalls.filter(c=>c.operation==='authenticate').length,{timeout:20000}).toBeGreaterThan(logins);
  await expect.poll(()=>page.getByRole('alert').allTextContents()).toEqual([]);
 }finally{release();await context.close();await f.close();}
});
