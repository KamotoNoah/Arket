import {writeFile,rm} from "node:fs/promises";
import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {walletState,observeWallet} from "../../scripts/live-lightning";
import {details} from "../src/trade/model";
import {deriveKeys} from "../src/wallet/keys";
import {boardingFixture} from "./boarding-fixture";
import {receiveArkAddress,connectWallet,createWallet,restoreWallet,unlockWallet,workerFaultScript} from "./helpers";
import {
  reviewFundedTake,confirmFundedTake,confirmOffer,confirmTradeAction,navigate,openSavedTrade,
  prepareOfferReview,
} from "../../scripts/live-browser";

for(const retry of ["resume","renew"] as const)
test(`paused listing refuses a prepared take and failed cleanup survives reload and ${retry}`,async({browser})=>{
  test.setTimeout(180000);
  const f=await boardingFixture({verifyArkScripts:true});
  const makerContext=await browser.newContext();
  let takerContext=await browser.newContext();
  const fault=f.webFile("worker-funding-refusal.js");
  let release=()=>{};
  try{
    await writeFile(fault,workerFaultScript(`
const put=IDBObjectStore.prototype.put;
IDBObjectStore.prototype.put=function(row,...key){
  if(this.name==="records"&&row?.entity?.endsWith(":admission-refused")){
    this.transaction.abort();
    self.postMessage({fundingCleanupFailed:true});
    throw new DOMException("fixture refused cleanup", "AbortError");
  }
  return put.call(this,row,...key);
};`));
    await observeWallet(takerContext);
    await takerContext.addInitScript(()=>{
      const Original=Worker;
      window.Worker=class extends Original{
        constructor(url:string|URL,options?:WorkerOptions){
          const inject=!sessionStorage.getItem("fixture-funding-reloaded");
          sessionStorage.setItem("fixture-funding-reloaded","1");
          const bootstrap=new URL("/worker-funding-refusal.js",location.origin);
          bootstrap.searchParams.set("entry",new URL(String(url),location.href).href);
          super(inject?bootstrap:url,options);
          this.addEventListener("message",({data})=>{
            if(data.fundingCleanupFailed)document.documentElement.dataset.fundingCleanupFailed="true";
          });
        }
      };
    });
    const maker=await makerContext.newPage(),taker=await takerContext.newPage();
    let takerInput="",takerPhrase="";
    for(const page of [maker,taker]){
      await page.goto(f.url);
      const phrase=await createWallet(page);
      if(page===taker)takerPhrase=phrase;
      await connectWallet(page);
      await page.getByRole("button",{name:"Receive",exact:true}).click();
      const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
      await page.keyboard.press("Escape");
      const input=await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);
      if(page===taker){
        takerInput=input;
        await f.fundVirtual(ArkAddress.decode(address).pkScript,2500);
      }
      await expect(page.locator("[data-wallet-balance]")).toContainText(page===maker?"300,000":"302,500");
      await navigate(page,"Market");
    }
    await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
    await prepareOfferReview(maker,{role:"seller"});await confirmOffer(maker);
    await confirmTradeAction(maker,"Lock 5,000 sats and publish offer",{manualPairing:true});
    const room=maker.locator("[data-trade-state]");
    await expect(room).toHaveAttribute("data-trade-state","listed");
    const id=(await room.getAttribute("data-trade-id"))!;
    const review=()=>taker.locator(`[data-offer-id="${id}"]`).click();
    await review();
    await reviewFundedTake(taker);
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const admitted=new Set<string>();
    f.serviceHook(async(request,phase)=>{
      if(request.operation!=="take"||phase!=="request")return;
      const payload=JSON.parse(request.payload);
      if(payload.phase!=="prepare"||payload.signed.command.trade_id!==id)return;
      admitted.add(payload.signed.command.command_id);
      await gate;
    });
    const before=f.calls.submitArk;
    await confirmFundedTake(taker);
    await expect.poll(()=>admitted.size).toBe(1);
    await navigate(maker,"Trades");
    const back=maker.getByRole("button",{name:"Back to your trades",exact:true});
    if(await back.isVisible())await back.click();

    const row=maker.locator(`[data-owned-offer="${id}"]`);
    await row.getByRole("button",{name:"Pause offer",exact:true}).click();
    await expect.poll(async()=>(await f.trade(id)).state).toBe("paused");
    release();
    await expect(taker.locator("html")).toHaveAttribute("data-funding-cleanup-failed","true");
    await expect.poll(async()=>(await walletState(taker)).financialRecovery?.pending?.tradeID).toBe(id);
    expect(f.calls.submitArk).toBe(before);
    await taker.reload();await unlockWallet(taker);await navigate(taker,"Market");
    await expect.poll(async()=>(await walletState(taker)).availableSats,{timeout:30000}).toBe("302500");
    expect(admitted.size).toBe(1);
    expect((await f.trade(id)).taker).toBeUndefined();
    expect(f.calls.submitArk).toBe(before);
    if(retry==="renew"){
      const original=details(await f.trade(id)).generation;
      await f.expireOffer(id);
      // Let the cached room finish a local sync before the coordinator
      // supplies the expired offer at the same revision.
      const stop=f.serviceHook(async(request,phase)=>{
        if(phase==="reply"&&request.operation==="snapshot")await new Promise(resolve=>setTimeout(resolve,350));
      });
      await maker.reload();await unlockWallet(maker,false);await openSavedTrade(maker,id);
      await maker.getByRole("button",{name:"Renew offer",exact:true}).click();
      stop();
      await expect.poll(async()=>{
        const trade=await f.trade(id);
        return trade.state==="listed"&&details(trade).generation!==original;
      }).toBe(true);
      await taker.reload();await unlockWallet(taker);await navigate(taker,"Market");
    }else{
      await row.getByRole("button",{name:"Resume offer",exact:true}).click();
      await expect.poll(async()=>(await f.trade(id)).state).toBe("listed");
      await row.getByRole("button",{name:"Open offer",exact:true}).click();
    }
    await review();await reviewFundedTake(taker);
    await confirmFundedTake(taker);
    try{await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("matched");}
    catch(error){
      const progress=(await walletState(taker)).tradeProgress;
      const alerts=await taker.getByRole("alert").allTextContents();
      throw new Error(`Retry remained listed. ${progress?.error??progress?.stage??""} ${alerts.join(" ")}. Exact admissions ${admitted.size}, Ark submissions ${f.calls.submitArk-before}.`,{cause:error});
    }
    expect(admitted.size).toBe(2);
    expect(f.coins.find(coin=>coin.outpoint.txid===takerInput&&coin.outpoint.vout===0)?.isSpent).toBe(true);
    if(retry==="renew"){
      // Restore with the original receiving contract and a new funding key.
      await expect(taker.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","matched");
      await takerContext.close();
      await confirmTradeAction(maker,"Lock 100,000 sats");
      await expect.poll(async()=>details(await f.trade(id)).makerBondPaired,{timeout:30000}).toBe(true);
      const owner=deriveKeys(takerPhrase);
      try{
        await f.expireWriter(owner.coordinationPublicKey,{trade_id:id,generation:details(await f.trade(id)).generation});
      }finally{owner.coordination.fill(0);owner.recovery.fill(0);owner.lifecycles.fill(0);}
      takerContext=await browser.newContext();
      const restored=await takerContext.newPage();
      await restored.goto(f.url);await restoreWallet(restored,takerPhrase);await openSavedTrade(restored,id);
      await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("funded");
      await restored.getByRole("button",{name:/^I've sent /}).click();
      await restored.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
      await expect(room).toHaveAttribute("data-trade-state","payment_sent");
      await restored.close();
      await confirmTradeAction(maker,"Release Bitcoin");
      await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("completed");
      expect(admitted.size).toBe(2);
    }
  }finally{
    release();await makerContext.close();await takerContext.close();await f.close();await rm(fault,{force:true});
  }
});
