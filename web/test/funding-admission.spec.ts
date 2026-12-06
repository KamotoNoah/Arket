import {writeFile,rm} from "node:fs/promises";
import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {walletState,observeWallet} from "../../scripts/live-lightning";
import {boardingFixture} from "./boarding-fixture";
import {receiveArkAddress, reviewFundedTake,confirmFundedTake,confirmOffer,confirmTradeAction,connectWallet,createWallet,navigate,prepareOfferReview,unlockWallet,workerFaultScript} from "./helpers";

test("paused listing refuses a prepared take and failed cleanup survives reload",async({browser})=>{
  test.setTimeout(180000);
  const f=await boardingFixture({verifyArkScripts:true});
  const makerContext=await browser.newContext(),takerContext=await browser.newContext();
  const fault=new URL("../dist/worker-funding-refusal.js",import.meta.url);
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
    let takerInput="";
    for(const page of [maker,taker]){
      await page.goto(f.url);await createWallet(page);await connectWallet(page);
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
    await confirmTradeAction(maker,"Lock 5,000 sats and publish offer");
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
    await expect.poll(async()=>(await walletState(taker)).financialRecovery?.pending?.kind).toBe("trade");
    expect(f.calls.submitArk).toBe(before);
    await taker.reload();await unlockWallet(taker);await navigate(taker,"Market");
    await expect.poll(async()=>(await walletState(taker)).availableSats,{timeout:30000}).toBe("302500");
    expect(admitted.size).toBe(1);
    expect((await f.trade(id)).taker).toBeUndefined();
    expect(f.calls.submitArk).toBe(before);
    await row.getByRole("button",{name:"Resume offer",exact:true}).click();
    await expect.poll(async()=>(await f.trade(id)).state).toBe("listed");
    await row.getByRole("button",{name:"Open offer",exact:true}).click();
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
  }finally{
    release();await makerContext.close();await takerContext.close();await f.close();await rm(fault,{force:true});
  }
});
