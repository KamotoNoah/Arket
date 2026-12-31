import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {deriveKeys} from "../src/wallet/keys";
import {details,verifyTradeConsent} from "../src/trade/model";
import {boardingFixture} from "./boarding-fixture";
import {createConnectedWallet,expectPublished,receiveArkAddress,restoreWallet,unlockWallet} from "./helpers";
import {confirmOffer,confirmTradeAction,navigate,openSavedTrade,prepareOfferReview} from "../../scripts/live-browser";

for(const recovery of ["restart","lost reply","fresh restore","lost registration","lost finalization","withdrawal"] as const)
test(`offer renewal transfers the deposit once and restores the full balance after ${recovery}`,async({browser})=>{
  test.setTimeout(120000);
  const indexedFees=recovery==="withdrawal"||recovery==="fresh restore";
  const f=await boardingFixture({verifyArkScripts:true,indexedFees});
  const open=()=>browser.newContext({viewport:{width:390,height:844},reducedMotion:"reduce"});
  let context=await open();
  let releaseClaim:(()=>void)|undefined;
  try{
    let page=await context.newPage();
    await page.goto(f.url);
    const phrase=await createConnectedWallet(page);
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
    await page.keyboard.press("Escape");
    await f.fundVirtual(ArkAddress.decode(address).pkScript,250000,1200);
    await expect(page.locator("[data-wallet-balance]")).toContainText("250,000");
    await navigate(page,"Market");
    await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
    const buyer=recovery==="lost registration";
    await prepareOfferReview(page,{role:buyer?"buyer":"seller"});
    await expect(page.getByRole("checkbox",{name:/Manual (funding|pairing)/i})).toHaveCount(0);
    await confirmOffer(page);
    let room=page.locator("[data-trade-state]");
    const before=f.calls.submitArk;
    if(recovery==="withdrawal"){
      await expect(room).toHaveAttribute("data-trade-state","draft");
      const id=await room.getAttribute("data-trade-id");
      // First the wallet observes a live lease on a different device. Then
      // the coordinator refuses a new claim. Neither may reach Ark.
      let busy=false;
      const release=f.serviceHook(async(request,phase)=>{
        if(phase!=="request"||request.operation!=="writer")return;
        const {command}=JSON.parse(request.payload);
        if(command.scope?.trade_id!==id)return;
        if(command.action==="claim"){
          await f.fulfillService(request,409,{code:busy?"writer_busy":"writer_stale",message:"private writer details"});
        }else if(command.action==="status"){
          await f.fulfillService(request,200,{device:"ab".repeat(32),fence:"1",active_operation:"",expires_at:new Date(Date.now()+120000).toISOString()});
        }else return;
        return false;
      });
      await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
      await expect(room.getByRole("alert")).toContainText("This device couldn’t take control of the offer.");
      busy=true;
      await confirmTradeAction(page,"Review publishing again");
      await expect(room.getByRole("alert")).toContainText("This device couldn’t take control of the trade.");
      await expect(room).not.toContainText(/private writer details|Arket could not complete this request/);
      expect(f.calls.submitArk).toBe(before);
      release();
      // Corrupt only the copy sent for one retry. The worker must reject
      // it locally, explain why, and leave the actual signed draft usable.
      await page.evaluate(()=>{
        const post=Worker.prototype.postMessage;
        Worker.prototype.postMessage=function(this:Worker,message,options?:Transferable[]|StructuredSerializeOptions){
          if(message?.command?.method==="tradeAction"&&message.command.action==="publish"){
            Worker.prototype.postMessage=post;
            message=structuredClone(message);
            const trade=message.command.trade;
            trade.details=JSON.stringify({...JSON.parse(trade.details),reserve:0});
          }
          return Reflect.apply(post,this,[message,options]);
        };
      });
      await confirmTradeAction(page,"Review publishing again");
      await expect(room.getByRole("alert")).toContainText("The signed escrow reserve differs.");
      expect(f.calls.submitArk).toBe(before);
      await confirmTradeAction(page,"Review publishing again");
    }else await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
    const id=await expectPublished(page,f),first=await f.trade(id),original=details(first);
    verifyTradeConsent(first,original);
    expect(f.calls.submitArk).toBe(before+1);
    expect(original.directFunding?.autoPairSellerMaxSats).toBeUndefined();
    if(recovery==="fresh restore"){
      await navigate(page,"Home");
      await expect(page.locator("[data-wallet-balance]")).toContainText("245,000",{timeout:15000});
    }
    await f.expireOffer(id);
    await page.reload();
    await unlockWallet(page,false);
    await openSavedTrade(page,id);
    const claims:string[]=[];
    if(recovery==="withdrawal"){
      const renewing=new Promise<void>(resolve=>{releaseClaim=resolve;});
      f.serviceHook(async(request,phase)=>{
        if(phase!=="request"||request.operation!=="command")return;
        const signed=JSON.parse(request.payload);
        if(signed.command.action!=="standing")return;
        claims.push(signed.recovery.generation);
        // Keep the first claim in flight until the maker confirms renewal.
        if(claims.length===1)await renewing;
      });
      await page.getByRole("button",{name:"Withdraw now",exact:true}).click();
      // The coordinator must finish the return before the UI can reflect it.
      await expect.poll(async()=>(await f.trade(id)).state,{timeout:20000}).toBe("withdrawn");
      await expect(room).toHaveAttribute("data-trade-state","withdrawn");
      await expect.poll(()=>claims).toEqual([original.generation]);
    }
    const attempts=f.calls.submitArk,finalized=f.calls.finalizeArk;
    const interrupt=recovery==="lost reply"||recovery==="fresh restore";
    if(recovery==="lost registration")f.loseArkSubmitReply();
    if(recovery==="lost finalization")f.loseArkFinalizeReply();
    let dropped=false;
    const stop=f.serviceHook(async(request,phase)=>{
      if(!interrupt||phase!=="reply"||!["command","receipt"].includes(request.operation))return;
      const {command}=JSON.parse(request.payload);
      if(command?.action==="draft"&&JSON.parse(command.payload).renewFrom===original.generation){
        dropped=true;
        return false;
      }
    });
    await page.getByRole("button",{name:"Renew offer",exact:true}).click();
    if(recovery==="withdrawal"){
      await page.getByRole("button",{name:"Lock 5,000 sats and renew",exact:true}).click();
      releaseClaim?.();
    }
    if(recovery==="lost registration"||recovery==="lost finalization"){
      // The progress message precedes the Ark call. The rollover heading
      // appears only after the wallet learns that the reply was lost.
      const lostRegistration=recovery==="lost registration";
      await expect.poll(()=>lostRegistration?f.calls.submitArk:f.calls.finalizeArk,
        {timeout:20000,message:`Wait for the renewal’s ${lostRegistration?"submission":"finalization"} at Ark`})
        .toBe((lostRegistration?attempts:finalized)+1);
      await expect(page.getByRole("heading",{name:"Renewing offer…"})).toBeVisible();
      expect(details(await f.trade(id)).rollover?.operation).toBeTruthy();
      expect(f.calls.submitArk).toBe(attempts+1);
      expect(f.calls.finalizeArk).toBe(finalized+(lostRegistration?0:1));
      await f.monitorEscrow();
    }
    await expect.poll(async()=>{
      const current=await f.trade(id);
      return current.state==="listed"&&details(current).generation!==original.generation;
    },{timeout:20000}).toBe(true);
    const next=await f.trade(id),renewed=details(next);
    verifyTradeConsent(next,renewed);
    expect(renewed.maker.bitcoinAddress).toBe(original.maker.bitcoinAddress);
    if(indexedFees){
      expect(original.feeIndex).toBe(0);
      expect(renewed.feeIndex).toBe(1);
      expect(renewed.feeAddress).not.toBe(original.feeAddress);
    }
    expect(renewed.expiryReturn).toBeUndefined();
    expect(renewed.rollover).toBeUndefined();
    expect(renewed.locks).toHaveLength(1);
    expect(renewed.locks[0]).toMatchObject({role:"maker_bond",value:5000,vout:0});
    expect(renewed.locks[0].txid).not.toBe(original.locks[0].txid);
    expect(renewed.locks[0].script).not.toBe(original.locks[0].script);
    expect(renewed.directFunding?.autoPairSellerMaxSats).toBeUndefined();
    if(buyer)expect(renewed.directFunding?.autoPairBuyer).toBe(true);
    expect(f.calls.submitArk).toBe(attempts+1);
    expect(f.calls.finalizeArk).toBe(finalized+1);
    if(interrupt)await expect.poll(()=>dropped).toBe(true);
    else await expect(page.getByRole("button",{name:"Pause offer",exact:true})).toBeVisible();
    if(recovery==="fresh restore"){
      await context.close();
      stop();
      const owner=deriveKeys(phrase);
      try{
        for(const generation of [original.generation,renewed.generation])
          await f.expireWriter(owner.coordinationPublicKey,{trade_id:id,generation});
      }finally{owner.coordination.fill(0);owner.recovery.fill(0);owner.lifecycles.fill(0);}
      context=await open();
      page=await context.newPage();
      room=page.locator("[data-trade-state]");
      await page.goto(f.url);
      await restoreWallet(page,phrase);
      await navigate(page,"Trades");
      // Unlock can finish before the restored account has loaded its offers.
      await expect(page.locator("[data-application]")).toHaveAttribute("data-owned-trades-ready","true",{timeout:30000});
      const saved=page.locator(`[data-owned-offer="${id}"]`);
      await expect(saved).toContainText("5,000 sats locked");
      await saved.getByRole("button",{name:"Pause offer",exact:true}).click();
      await saved.getByRole("button",{name:"Resume offer",exact:true}).click();
      await expect(saved.getByRole("button",{name:"Pause offer",exact:true})).toBeVisible();
      expect(details(await f.trade(id)).locks).toEqual(renewed.locks);
      await navigate(page,"Home");
      await expect(page.locator("[data-wallet-balance]")).toContainText("245,000",{timeout:15000});
    }else if(recovery==="withdrawal"){
      expect(claims).toEqual([original.generation]);
      stop();
    }else{
      await page.reload();
      stop();
      await unlockWallet(page,false);
    }
    await expect(page.locator("[data-application]")).toHaveAttribute("data-owned-trades-ready","true");
    await openSavedTrade(page,id);
    await expect(room).toHaveAttribute("data-trade-state","listed");
    await confirmTradeAction(page,"Close offer");
    await expect(room).toHaveAttribute("data-trade-state","withdrawn",{timeout:20000});
    if(recovery==="withdrawal")await expect.poll(()=>claims).toEqual([original.generation,renewed.generation]);
    expect(f.calls.submitArk).toBe(attempts+2);
    expect(f.calls.finalizeArk).toBe(finalized+2);
    await navigate(page,"Home");
    await expect(page.locator("[data-wallet-balance]")).toContainText("250,000");
  }finally{releaseClaim?.();await context.close();await f.close();}
});
