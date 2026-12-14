import {expectStanding} from "./standing-helpers";
import {observeWallet} from "../../scripts/live-lightning";
import {openSavedTrade,receiveArkAddress, takeOffer} from "./helpers";
import { test, expect, type Page } from "@playwright/test";
import {deriveKeys,tradeIdentity} from "../src/wallet/keys";
import { ArkAddress } from "@arkade-os/sdk";
import { boardingFixture } from "./boarding-fixture";
import { confirmOffer,prepareOfferReview, confirmTradeAction } from "../../scripts/live-browser";
import { createConnectedWallet, setupParticipants, navigate, unlockWallet } from "./helpers";

// The remaining reputation adversity, through the real browser → worker →
// Go coordinator stack: a crash between the coordinator's issuance and the
// local encrypted commit, a reload/unlock interrupting a pending claim, and
// two accounts in one browser while one claim stays pending. Exact signed
// bytes are preserved, accounts stay isolated, a second issuance is
// impossible, and ordinary payments never wait on reputation.

type StandingCall = { account: number; path: string; status?: number; commandId?: string; payload?: string; actor?: string; signature?: string };

const vaultRows = (page: Page, prefix: string) => page.evaluate(async prefix => {
  const names: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open("arket.v3.mutinynet:arket-local-v1.vault", 1);
    req.onsuccess = () => {
      const db = req.result;
      const cursor = db.transaction("vault").objectStore("vault").openCursor(IDBKeyRange.bound(prefix, prefix + "\uffff"));
      cursor.onsuccess = () => {
        if (cursor.result) { names.push(String(cursor.result.key)); cursor.result.continue(); }
        else { db.close(); resolve(); }
      };
      cursor.onerror = () => { db.close(); reject(cursor.error); };
    };
    req.onerror = () => reject(req.error);
  });
  return names;
}, prefix);

const putVaultRow = (page: Page, key: string, value: number[]) => page.evaluate(async ([key, value]: [string, number[]]) => {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open("arket.v3.mutinynet:arket-local-v1.vault", 1);
    req.onsuccess = () => {
      const db = req.result, tx = db.transaction("vault", "readwrite");
      tx.objectStore("vault").put(Uint8Array.from(value), key);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
    };
    req.onerror = () => reject(req.error);
  });
}, [key, value] as [string, number[]]);

const readVaultRow = (page: Page, key: string) => page.evaluate(async key => {
  return await new Promise<number[] | undefined>((resolve, reject) => {
    const req = indexedDB.open("arket.v3.mutinynet:arket-local-v1.vault", 1);
    req.onsuccess = () => {
      const db = req.result, get = db.transaction("vault").objectStore("vault").get(key);
      get.onsuccess = () => { const value = get.result as Uint8Array | undefined; db.close(); resolve(value ? Array.from(value) : undefined); };
      get.onerror = () => { db.close(); reject(get.error); };
    };
    req.onerror = () => reject(req.error);
  });
}, key);

const accountKeys=new WeakMap<Page,ReturnType<typeof deriveKeys>>();
const owns=(page:Page,command:{actor:string;trade_id:string})=>{const keys=accountKeys.get(page);return !!keys&&tradeIdentity(keys,command.trade_id).actor===command.actor;};
function standingMonitor(f:Awaited<ReturnType<typeof boardingFixture>>,page:Page,account:number){
 const calls:StandingCall[]=[],byID=new Map<string,StandingCall>();
 f.serviceHook(async(request,phase)=>{
  if(!["command","receipt"].includes(request.operation))return;
  const command=JSON.parse(request.payload).command;if(command?.action!=="standing"||!owns(page,command))return;
  let call=byID.get(request.id);
  if(phase==="request"&&!call){call={account,path:request.operation,commandId:command.command_id,payload:command.payload,actor:command.actor};byID.set(request.id,call);calls.push(call);}
  if(phase==="delivered"&&call){const result=await f.commandResult(command);call.status=200;call.signature=result.standing?.signature;}
 });return calls;
}

async function openFunded(page: Page, f: Awaited<ReturnType<typeof boardingFixture>>) {
  await observeWallet(page.context());
  await page.goto(f.url);
  const keys=deriveKeys(await createConnectedWallet(page));accountKeys.set(page,keys);page.context().once("close",()=>{keys.coordination.fill(0);keys.recovery.fill(0);keys.lifecycles.fill(0);});
  await page.getByRole("button", { name: "Receive", exact: true }).click();
  const address = receiveArkAddress((await page.locator("[data-receive-panel] [data-receive-code]").textContent())!);
  await f.fundVirtual(ArkAddress.decode(address).pkScript, 400000, 1200);
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-wallet-balance]")).toContainText("400,000");
  await navigate(page, "Market");
  await expectStanding(page,0);
  await expect(page.locator("header.page-title:visible")).not.toContainText(/reputation/i);
}

async function runTrade(maker: Page, taker: Page, beforeRelease?:()=>Promise<void>) {
  await navigate(maker, "Market");
  await maker.locator("header.page-title").getByRole("button", { name: "Create offer", exact: true }).click();
  await prepareOfferReview(maker, { role: "seller" });
  await confirmOffer(maker);
  const room = maker.locator("[data-trade-id]");
  await expect(room).toHaveAttribute("data-trade-state", "draft");
  const id = (await room.getAttribute("data-trade-id"))!;
  await maker.getByRole("button", { name: "Lock 5,000 sats and publish offer", exact: true }).click();
  await maker.getByRole("dialog").getByRole("button", { name: /^Lock [\d,]+ sats to escrow$/, exact: true }).click();
  await expect(room).toHaveAttribute("data-trade-state", "listed", { timeout: 30000 });
  await taker.locator(`[data-offer-id="${id}"]`).click();
  await takeOffer(taker);
  await expect(taker.locator("[data-trade-id]")).toHaveAttribute("data-trade-state", /^(matched|funded)$/, {timeout:30000});
  await expect(room).toHaveAttribute("data-locked-outputs", "2", { timeout: 30000 });
  await confirmTradeAction(maker,"Lock 100,000 sats");
  await expect(maker.getByRole("region", { name: "Chat", exact: true })).toBeVisible({ timeout: 30000 });
  await expect(taker.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","funded",{timeout:30000});
  await taker.getByRole("button", { name: /^I've sent / }).click();
    await taker.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
  await expect(maker.locator("[data-trade-id]")).toHaveAttribute("data-trade-state", "payment_sent");
  await beforeRelease?.();
  await confirmTradeAction(maker, "Release Bitcoin");
  await expect(maker.locator("[data-trade-id]")).toHaveAttribute("data-trade-state", "completed", { timeout: 30000 });
  return id;
}

// Arm the current encrypted window record on the active worker. An aborted
// transaction leaves the previous state intact, as an interrupted device would.
async function interruptWindowWrite(page:Page, once:boolean){
  const worker=page.workers().find(w=>w.url().includes("worker"))!;
  await worker.evaluate(once=>{
    const original=IDBObjectStore.prototype.put;
    const scope=self as typeof self&{interruptedStandingWrites:number};
    scope.interruptedStandingWrites=0;
    IDBObjectStore.prototype.put=function(value:unknown,key?:IDBValidKey){
      const request=original.call(this,value,key);
      if(this.name==="vault"&&String(key).startsWith("secret:standing:window:")){
        scope.interruptedStandingWrites++;
        if(once)IDBObjectStore.prototype.put=original;
        this.transaction.abort();
      }
      return request;
    };
  },once);
  return ()=>worker.evaluate(()=>(self as typeof self&{interruptedStandingWrites:number}).interruptedStandingWrites);
}

function holdClosure(f:Awaited<ReturnType<typeof boardingFixture>>,page:Page,afterIssue?:()=>Promise<void>){
  let preparing:Promise<void>|undefined,ready=false;
  const stop=f.serviceHook(async(request,phase)=>{
    if(phase!=="reply")return;
    const payload=JSON.parse(request.payload);
    if(request.operation==="trade"&&preparing&&payload.standing_window&&owns(page,{actor:payload.standing_actor,trade_id:payload.id}))return false;
    if(!["command","receipt"].includes(request.operation)||payload.command?.action!=="standing"||!owns(page,payload.command))return;
    // Every matching reply and the reload must wait for the same interruption.
    preparing??=Promise.resolve().then(afterIssue);
    await preparing;
    ready=true;
    if(!afterIssue)return false;
  });
  return {issued:()=>ready,stop};
}

for(const scenario of ["before the receipt write","after the receipt write","same session before pending write","same session after receipt write"] as const)
test(`standing: recovery state ${scenario} restores the one issuance without a second command`,async({browser})=>{
  test.setTimeout(150000);
  const f=await boardingFixture(),a=await browser.newContext(),b=await browser.newContext();
  try{
    const maker=await a.newPage(),taker=await b.newPage();
    await setupParticipants([maker,taker],page=>openFunded(page,f));
    const calls=standingMonitor(f,maker,0),sameSession=scenario.startsWith("same session");
    let hits:(()=>Promise<number>)|undefined;
    const arm=async()=>{hits=await interruptWindowWrite(maker,sameSession);};
    const beforePending=scenario==="same session before pending write";
    const hold=beforePending?undefined:holdClosure(f,maker,scenario==="before the receipt write"?undefined:arm);
    await runTrade(maker,taker,beforePending?arm:undefined);
    if(hold)await expect.poll(hold.issued,{timeout:30000}).toBe(true);
    if(hits)await expect.poll(hits,{timeout:30000}).toBeGreaterThan(0);
    if(!sameSession){await maker.reload();await unlockWallet(maker);}
    hold?.stop();await navigate(maker,"Market");
    await expectStanding(maker,1,60000);
    expect(new Set(calls.map(row=>row.commandId)).size).toBe(1);
    expect(new Set(calls.map(row=>row.payload)).size).toBe(1);
    expect(await vaultRows(maker,"secret:standing:window:")).toHaveLength(1);
  }finally{await a.close();await b.close();await f.close();}
});

for(const expired of [false,true])test(expired
  ?"publishing stops when the reviewed draft expires during background recovery"
  :"publishing recovers a restored spent reputation pass with one deposit approval",async({browser})=>{
  test.setTimeout(210000);
  const f=await boardingFixture(),a=await browser.newContext(),b=await browser.newContext();
  try{
    const maker=await a.newPage(),taker=await b.newPage();
    await setupParticipants([maker,taker],page=>openFunded(page,f));
    await runTrade(maker,taker);
    await navigate(maker,"Market");await expectStanding(maker,1);
    const [key]=await vaultRows(maker,"secret:standing:window:");
    const savedPass=await readVaultRow(maker,key);
    expect(savedPass).toBeDefined();
    const room=maker.locator("[data-trade-id]");
    async function draft(role:"buyer"|"seller"){
      await navigate(maker,"Market");
      await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
      await prepareOfferReview(maker,role==="buyer"?{role,method:"PayPal"}:{role});await confirmOffer(maker);
      await expect(room).toHaveAttribute("data-trade-state","draft");
    }
    await draft("seller");
    await confirmTradeAction(maker,"Lock 5,000 sats and publish offer");
    await expect(room).toHaveAttribute("data-trade-state","listed",{timeout:30000});
    await draft("buyer");
    await putVaultRow(maker,key,savedPass!);
    const id=(await room.getAttribute("data-trade-id"))!;
    const submissions=f.calls.submitArk;
    if(expired){
      // Advance this fixture draft's expiry on its authoritative read after
      // the original reservation was refused. Other trade reads stay real.
      f.serviceHook(async(request,phase)=>{
        if(phase!=="request"||request.operation!=="trade")return;
        const payload=JSON.parse(request.payload);
        if(payload.id!==id||payload.standing_window||!f.serviceCalls.some(c=>c.trade===id&&c.action==="funding"))return;
        const trade=await f.trade(id);
        await f.fulfillService(request,200,{...trade,revision:String(BigInt(trade.revision)+1n),details:JSON.stringify({...JSON.parse(trade.details!),draftExpiresAt:1})});
        return false;
      });
    }
    await confirmTradeAction(maker,/^Lock [\d,]+ sats and publish offer$/);
    if(expired){
      await expect(maker.getByText("This draft has expired. Create a new offer.")).toBeVisible({timeout:30000});
      expect((await f.trade(id)).state).toBe("draft");
      expect(f.calls.submitArk).toBe(submissions);
      expect(f.serviceCalls.filter(c=>c.trade===id&&c.action==="funding"&&c.operation==="command")).toHaveLength(1);
      return;
    }
    await expect(room).toHaveAttribute("data-trade-state","listed",{timeout:30000});
    expect(f.calls.submitArk).toBe(submissions+1);
    // Simulate a client from before definitive refusals retired both records.
    // Reload must reconcile that historical row without resending its command.
    const refusedCommands=(restorePending=false)=>maker.evaluate(async({id,restorePending})=>{
      const db=await new Promise<IDBDatabase>((resolve,reject)=>{
        const req=indexedDB.open("arket.v3.mutinynet:arket-local-v1.market-operations");
        req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
      });
      try{
        return await new Promise<number>((resolve,reject)=>{
          const tx=db.transaction("commands",restorePending?"readwrite":"readonly"),cursor=tx.objectStore("commands").openCursor();
          let found=0;
          cursor.onsuccess=()=>{
            const row=cursor.result;if(!row)return;
            const saved=row.value;
            if(saved.signed.command.trade_id===id&&saved.signed.command.action==="funding"&&saved.status==="rejected"){
              found++;if(restorePending)row.update({...saved,status:"pending"});
            }
            row.continue();
          };
          tx.oncomplete=()=>resolve(found);tx.onabort=()=>reject(tx.error);
        });
      }finally{db.close();}
    },{id,restorePending});
    expect(await refusedCommands(true)).toBe(1);
    const fundingCalls=()=>f.serviceCalls.filter(c=>c.action==="funding"&&c.operation==="command").length;
    const beforeReopen=fundingCalls();
    await maker.reload();await unlockWallet(maker);await openSavedTrade(maker,id);
    await expect(room).toHaveAttribute("data-trade-state","listed");
    await expect.poll(()=>refusedCommands(),{timeout:30000}).toBe(1);
    await expect(maker.getByText(/recheck your reputation|reputation recovered/i)).toHaveCount(0);
    await expect(maker.getByRole("button",{name:"Review deposit",exact:true})).toHaveCount(0);
    expect(fundingCalls()).toBe(beforeReopen);
    expect(f.calls.submitArk).toBe(submissions+1);
  }finally{await a.close();await b.close();await f.close();}
});

test("standing: reload and unlock during a pending claim keep the exact request and ordinary payments independent",async({browser})=>{
  test.setTimeout(180000);
  const f=await boardingFixture(),a=await browser.newContext(),b=await browser.newContext();
  try{
    const maker=await a.newPage(),taker=await b.newPage();
    await setupParticipants([maker,taker],page=>openFunded(page,f));
    const calls=standingMonitor(f,maker,0),hold=holdClosure(f,maker);
    await runTrade(maker,taker);await expect.poll(hold.issued,{timeout:30000}).toBe(true);
    await navigate(taker,"Home");await taker.getByRole("button",{name:"Receive",exact:true}).click();
    const address=receiveArkAddress((await taker.locator("[data-receive-code]").textContent())!);
    await navigate(maker,"Home");
    const before=f.calls.finalizeArk;
    await maker.getByRole("button",{name:"Send",exact:true}).click();
    await maker.getByLabel("Recipient",{exact:true}).fill(address);
    await maker.getByLabel("Amount in sats",{exact:true}).fill("1000");
    await maker.getByRole("button",{name:"Review payment",exact:true}).click();
    await maker.getByRole("button",{name:"Send 1000 sats",exact:true}).click();
    await expect.poll(()=>f.calls.finalizeArk).toBe(before+1);
    await maker.reload();await unlockWallet(maker);hold.stop();await navigate(maker,"Market");
    await expectStanding(maker,1,60000);
    expect(new Set(calls.map(row=>row.commandId)).size).toBe(1);
    expect(f.calls.finalizeArk).toBe(before+1);
  }finally{await a.close();await b.close();await f.close();}
});

test("standing: a pending claim stays isolated across browser contexts and foreign stored rows",async({browser})=>{
  test.setTimeout(180000);
  const f=await boardingFixture(),contexts=await Promise.all([0,1,2].map(()=>browser.newContext()));
  try{
    const [a,b,c]=await Promise.all(contexts.map(ctx=>ctx.newPage()));
    await setupParticipants([a,b,c],page=>openFunded(page,f));
    const calls=standingMonitor(f,a,0),hold=holdClosure(f,a);
    await runTrade(a,b);await expect.poll(hold.issued,{timeout:30000}).toBe(true);
    const [own]=await vaultRows(a,"secret:standing:window:");
    const value=await readVaultRow(a,own!);expect(value).toBeTruthy();
    const foreign="secret:standing:window:"+accountKeys.get(c)!.accountID;
    expect(own).not.toBe(foreign);await putVaultRow(a,foreign,value!);
    await runTrade(b,c);await navigate(b,"Market");
    await expectStanding(b,2,60000);
    await a.reload();await unlockWallet(a);hold.stop();await navigate(a,"Market");
    await expectStanding(a,1,60000);
    expect(new Set(calls.map(row=>row.commandId)).size).toBe(1);
    expect(await readVaultRow(a,foreign)).toEqual(value);
  }finally{await Promise.all(contexts.map(ctx=>ctx.close()));await f.close();}
});
