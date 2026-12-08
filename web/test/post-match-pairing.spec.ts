import {expect,test} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {details} from "../src/trade/model";
import {boardingFixture} from "./boarding-fixture";
import {receiveArkAddress, spendRestoredBalance, confirmOffer,confirmTradeAction,connectWallet,createWallet,navigate,openSavedTrade,prepareOfferReview,restoreWallet,unlockWallet} from "./helpers";

for(const makerRole of ["buyer","seller"] as const)
for(const mode of makerRole==="seller"?["pair","lost-pairing-reply","timeout","offline-before-submit","offline-before-finalize"] as const:["pair","timeout"] as const)
test(`funded take with offline ${makerRole}-maker ${mode.startsWith("offline-")?mode:mode==="timeout"?"returns after cutoff":mode==="lost-pairing-reply"?"pairs after a lost reply and reload":"pairs on return"}`,async({browser})=>{
  test.setTimeout(mode.startsWith("offline-")?180000:120000);
  const timeout=mode==="timeout";
  const interrupted=mode.startsWith("offline-");
  const f=await boardingFixture({verifyArkScripts:true,...(timeout?{clockOffset:-11000}:interrupted?{clockOffset:-10765}:{})});
  const makerContext=await browser.newContext({viewport:{width:390,height:844}});
  const takerContext=await browser.newContext({viewport:{width:390,height:844},reducedMotion:makerRole==="buyer"?"reduce":"no-preference"});
  let resumeMatch:()=>void=()=>{};
  try{
    const maker=await makerContext.newPage(),taker=await takerContext.newPage();
    let takerPhrase="", makerAddress="";
    for(const page of [maker,taker]){
      await page.goto(f.url);
      const phrase=await createWallet(page);
      if(page===taker)takerPhrase=phrase;
      await connectWallet(page);
      await page.getByRole("button",{name:"Receive",exact:true}).click();
      const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
      if(page===maker)makerAddress=address;
      await page.keyboard.press("Escape");
      await f.fundVirtual(ArkAddress.decode(address).pkScript,300000,1200);
      await expect(page.locator("[data-wallet-balance]")).toContainText("300,000",{timeout:30000});
      await navigate(page,"Market");
    }
    await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
    await prepareOfferReview(maker,{role:makerRole});
    await confirmOffer(maker);
    await confirmTradeAction(maker,"Lock 5,000 sats and publish offer");
    const room=maker.locator("[data-trade-state]");
    await expect(room).toHaveAttribute("data-trade-state","listed");
    const id=(await room.getAttribute("data-trade-id"))!;
    const listed=details(await f.trade(id));
    expect(listed.directFunding).toBeDefined();
    await maker.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await expect(maker.getByLabel("Wallet password",{exact:true})).toBeVisible();

    const offer=taker.locator(`[data-offer-id="${id}"]`);
    await offer.click();
    const amount=makerRole==="buyer"?"105,000":"5,000";
    const bond=listed.locks.find(lock=>lock.role==="maker_bond")!;
    const coin=f.coins.find(c=>c.outpoint.txid===bond.txid&&c.outpoint.vout===bond.vout)!;
    const held=new Promise<void>(resolve=>{
      resumeMatch=()=>{coin.isSpent=false;resolve();};
    });
    const writerActions:string[]=[];
    const unhook=timeout?undefined:f.serviceHook(async(request,phase)=>{
      if(phase==="request"&&request.operation==="take"&&JSON.parse(request.payload).phase==="prepare")coin.isSpent=true;
      if(phase==="request"&&request.operation==="writer"){
        const {command}=JSON.parse(request.payload);
        if(command.scope?.trade_id===id)writerActions.push(command.action);
      }
      if(phase==="request"&&request.operation==="take"&&JSON.parse(request.payload).phase==="status")await Promise.race([held,new Promise<void>(resolve=>setTimeout(resolve,8000))]);
    });
    await confirmTradeAction(taker,`Lock ${amount} sats and accept offer`);
    if(!timeout){
      const status=taker.locator("#trade-next-action");
      await expect(status).toContainText("Funds locked");
      await expect(status).toContainText("Confirming the match…");
      await expect(status).not.toContainText("Offer accepted");
      const animation=await status.locator(".trade-status-transition").evaluate(node=>getComputedStyle(node).animationName);
      expect(animation).toBe(makerRole==="buyer"?"none":"trade-status-arrive");
      expect(writerActions[0]).toBe("claim");
      resumeMatch();unhook?.();
    }
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("matched");
    const matched=await f.trade(id),terms=details(matched);
    expect(matched.fiat_minor).toBe("10000");
    expect(terms.fundingDeadline).toBe(terms.matchedAt!+terms.directFunding!.fundingWindow);
    expect(terms.locks.map(lock=>lock.role)).toEqual(makerRole==="buyer"?["maker_bond","taker_bond","principal"]:["maker_bond","taker_bond"]);
    expect(terms.pairingConsent).toBeUndefined();
    expect(terms.paymentReadyAt).toBeUndefined();
    if(makerRole==="seller")await expect(taker.getByRole("button",{name:/^I've sent /})).toBeDisabled();
    await expect(taker.getByRole("region",{name:"Chat",exact:true})).toBeVisible();
    if(timeout){
      const submits=f.calls.submitArk,finalizations=f.calls.finalizeArk;
      if(makerRole==="seller")f.loseArkFinalizeReply();
      await taker.getByRole("button",{name:"Recover locked funds",exact:true}).click();
      const review=taker.getByRole("dialog",{name:"Recover your locked funds?",exact:true});
      await expect(review).toContainText(`${amount} sats`);
      await review.getByRole("button",{name:"Return my funds",exact:true}).click();
      await expect.poll(async()=>details(await f.trade(id)).earlyCancellation?.returns[matched.taker!]?.observed,{timeout:45000}).toBeTruthy();
      const closed=details(await f.trade(id));
      expect(closed.earlyCancellation?.makerTimeout).toBe(true);
      expect(closed.earlyCancellation?.penalty?.at).toBe(listed.latestMatchAt!+listed.directFunding!.fundingWindow);
      expect(f.calls.submitArk).toBe(submits+1);
      const bond=listed.locks[0];
      expect(f.coins.find(coin=>coin.outpoint.txid===bond.txid&&coin.outpoint.vout===bond.vout)?.isSpent).toBe(false);
      await taker.reload();
      await unlockWallet(taker);
      await navigate(taker,"Home");
      await expect(taker.locator("[data-wallet-balance]")).toContainText("300,000",{timeout:30000});
      expect(f.calls.submitArk).toBe(submits+1);
      expect(f.calls.finalizeArk).toBe(finalizations+1);
      if(makerRole==="seller"){
        await takerContext.close();
        const fresh=await browser.newContext();
        try{
          const restored=await fresh.newPage();
          await restored.goto(f.url);
          await restoreWallet(restored,takerPhrase);
          await navigate(restored,"Home");
          await expect(restored.locator("[data-wallet-balance]")).toContainText("300,000",{timeout:30000});
          expect(f.calls.submitArk).toBe(submits+1);
          expect(f.calls.finalizeArk).toBe(finalizations+1);
          await spendRestoredBalance(restored,f,makerAddress,300000);
        }finally{await fresh.close();}
      }
      return;
    }
    if(makerRole==="seller")await expect(taker.getByRole("region",{name:"Chat",exact:true})).toContainText("Do not send any payment yet");
    else await expect(taker.getByText("Do not send any payment yet",{exact:false})).toHaveCount(0);
    await expect(taker.getByRole("progressbar",{name:"Trade action in progress"})).toHaveCount(0);
    expect(!!listed.directFunding?.autoPairBuyer).toBe(makerRole==="buyer");
    const submits=f.calls.submitArk;
    await unlockWallet(maker);
    if(makerRole==="buyer"){
      await navigate(maker,"Home");
    }else{
      await openSavedTrade(maker,id);
      expect(details(await f.trade(id)).pairingConsent).toBeUndefined();
      expect(f.calls.submitArk).toBe(submits);
      await maker.getByRole("button",{name:"Lock 100,000 sats",exact:true}).click();
      const secure=maker.getByRole("dialog",{name:"Secure trade?",exact:true});
      await expect(secure).toContainText("existing 5,000-sat deposit");
      await expect(secure).toContainText("100,000 sats for the sale");
      if(interrupted){
        let blocked=false;
        const phaseToBlock=mode==="offline-before-submit"?"submit":"finalize";
        const stop=f.serviceHook(async(request,phase)=>{
          if(phase==="request"&&request.operation==="execute"&&JSON.parse(request.payload).authorization.command.phase===phaseToBlock){
            blocked=true;return false;
          }
        });
        await secure.getByRole("button",{name:"Confirm and secure trade",exact:true}).click();
        await expect.poll(()=>blocked,{timeout:15000}).toBe(true);
        await makerContext.close();
        stop();
        await f.pauseService();
        if(mode==="offline-before-finalize")f.loseArkFinalizeReply();
        await f.resumeService();
        await expect.poll(async()=>details(await f.trade(id)).makerBondPaired,{timeout:85000}).toBe(true);
        expect(f.calls.submitArk).toBe(submits+1);
        await taker.getByRole("button",{name:"Review funding closure",exact:true}).click();
        await taker.getByRole("dialog").getByRole("button",{name:"Confirm funding closure",exact:true}).click();
        await expect.poll(async()=>details(await f.trade(id)).earlyCancellation?.returns[matched.taker!]?.observed,{timeout:30000}).toMatch(/^[0-9a-f]{64}$/);
        expect(details(await f.trade(id)).earlyCancellation?.sellerDefault).toBe(true);
        return;
      }
      const takeCheckError=maker.getByText("Financial trade changed the observed take outputs.",{exact:true});
      const unexpectedError=mode==="pair"
        ? takeCheckError.waitFor({state:"visible",timeout:30000}).then(()=>true,()=>false)
        : undefined;
      let lost=false;
      const stop=mode==="lost-pairing-reply"?f.serviceHook(async(request,phase)=>{
        if(phase==="reply"&&request.operation==="command"&&JSON.parse(request.payload).command?.action==="pair_bond"){
          lost=true;
          return false;
        }
      }):undefined;
      await secure.getByRole("button",{name:"Confirm and secure trade",exact:true}).click();
      if(stop){
        await expect.poll(()=>lost).toBe(true);
        await maker.reload();
        stop();
        await unlockWallet(maker);
        await navigate(maker,"Home");
      }
      if(unexpectedError)await Promise.race([
        expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("funded"),
        unexpectedError.then(visible=>expect(visible).toBe(false)),
      ]);
    }
    await expect.poll(async()=>details(await f.trade(id)).makerBondPaired,{timeout:30000}).toBe(true);
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("funded");
    expect((await f.trade(id)).fiat_minor).toBe(matched.fiat_minor);
    expect(f.calls.submitArk).toBe(submits+(makerRole==="seller"?2:1));
  }finally{
    resumeMatch();
    await makerContext.close();
    await takerContext.close();
    await f.close();
  }
});
