import {expect,test} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {details} from "../src/trade/model";
import {boardingFixture} from "./boarding-fixture";
import {
  receiveArkAddress,spendRestoredBalance,restoreWallet,unlockWallet,createConnectedWallet,
  setupParticipants,setAutomaticSaleFunding,
} from "./helpers";
import {confirmFundedTake,confirmOffer,confirmTradeAction,navigate,openSavedTrade,prepareOfferReview,reviewFundedTake} from "../../scripts/live-browser";

for(const makerRole of ["buyer","seller"] as const)
for(const mode of makerRole==="seller"?["pair","prefunded","lost-pairing-reply","timeout","offline-before-submit","offline-before-finalize"] as const:["pair","timeout"] as const)
test(`funded take with offline ${makerRole}-maker ${mode.startsWith("offline-")?mode:mode==="prefunded"?"automatically uses its prefunded sale":mode==="timeout"?"returns after cutoff":mode==="lost-pairing-reply"?"pairs after a lost reply and reload":"pairs on return"}`,async({browser})=>{
  test.setTimeout(mode.startsWith("offline-")?180000:120000);
  const timeout=mode==="timeout";
  const interrupted=mode.startsWith("offline-");
  const f=await boardingFixture({verifyArkScripts:true,...(timeout?{clockOffset:-11000}:interrupted?{clockOffset:-10765}:{})});
  const makerContext=await browser.newContext({viewport:{width:390,height:844}});
  const takerContext=await browser.newContext({viewport:{width:390,height:844},reducedMotion:makerRole==="buyer"?"reduce":"no-preference"});
  let resumeMatch:()=>void=()=>{};
  let funding:ReturnType<typeof f.holdArkSubmit>|undefined;
  try{
    const maker=await makerContext.newPage(),taker=await takerContext.newPage();
    let takerPhrase="", makerAddress="";
    await setupParticipants([maker,taker],async page=>{
      await page.goto(f.url);
      const phrase=await createConnectedWallet(page);
      if(page===taker)takerPhrase=phrase;
      await page.getByRole("button",{name:"Receive",exact:true}).click();
      const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
      if(page===maker)makerAddress=address;
      await page.keyboard.press("Escape");
      await f.fundVirtual(ArkAddress.decode(address).pkScript,300000,1200);
      await expect(page.locator("[data-wallet-balance]")).toContainText("300,000",{timeout:30000});
      if(page===maker&&mode==="prefunded")await setAutomaticSaleFunding(page,true);
      await navigate(page,"Market");
    });
    await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
    await prepareOfferReview(maker,{role:makerRole});
    const review=maker.getByRole("dialog",{name:"Create an offer"});
    await expect(review.getByRole("checkbox",{name:/Set aside|Fund sales automatically/i})).toHaveCount(0);
    await expect(review.getByText("Reserved for automatic funding")).toHaveCount(mode==="prefunded"?1:0);
    await confirmOffer(maker);
    await confirmTradeAction(maker,"Lock 5,000 sats and publish offer");
    const room=maker.locator("[data-trade-state]");
    await expect(room).toHaveAttribute("data-trade-id",/\S/);
    const id=(await room.getAttribute("data-trade-id"))!;
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("listed");
    await expect(room).toHaveAttribute("data-trade-state","listed");
    const listed=details(await f.trade(id));
    expect(listed.directFunding).toBeDefined();
    expect(listed.directFunding?.autoPairSellerMaxSats).toBe(mode==="prefunded"?"100000":undefined);
    if(mode==="prefunded"){
      expect(listed.locks).toHaveLength(1);
      const sale=f.coins.find(c=>c.outpoint.txid===listed.locks[0].txid&&c.outpoint.vout===1);
      expect(Number(sale?.amount)).toBe(100000);
      expect(sale?.isSpent).toBeFalsy();
      // A preference change cannot revoke the signed terms of this offer.
      await setAutomaticSaleFunding(maker,false);
    }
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
    let checkingMatch:()=>void;
    const matchRequested=new Promise<void>(resolve=>{checkingMatch=resolve;});
    const writerActions:string[]=[];
    const unhook=timeout?undefined:f.serviceHook(async(request,phase)=>{
      if(phase==="request"&&request.operation==="take"){
        const take=JSON.parse(request.payload);
        if(take.phase==="prepare"){
          coin.isSpent=true;
          const command=take.claim?.command;
          if(command?.scope?.trade_id===id)writerActions.push(`prepare:${command.action}:${command.expected_fence}`);
        }
        if(take.phase==="status"){checkingMatch();await held;}
      }
      if(phase==="request"&&request.operation==="writer"){
        const {command}=JSON.parse(request.payload);
        if(command.scope?.trade_id===id)writerActions.push(command.action);
      }
    });
    const note="Use reference Willow on the transfer.";
    const queueNote=makerRole==="buyer"&&mode==="pair";
    if(!timeout)funding=f.holdArkSubmit();
    if(queueNote){
      await reviewFundedTake(taker);
      const review=taker.getByRole("dialog");
      await review.getByRole("checkbox",{name:"Send payment instructions when escrow is ready"}).check();
      await review.getByRole("textbox",{name:"Private payment instructions"}).fill(note);
      await confirmFundedTake(taker);
    }else await confirmTradeAction(taker,`Lock ${amount} sats and accept offer`);
    if(funding){
      const status=taker.locator("#trade-next-action");
      // Only the wallet's own submission should animate. Keep the match
      // pending independently so the handoff can be checked without a race.
      await test.step("Wait for the taker's funding submission",()=>funding!.entered,{timeout:15000});
      await expect(status).toHaveText("Securing your trade…");
      await expect(status).toHaveCSS("animation-name","none");
      const animation=await taker.locator(".trade-working").evaluate(bar=>getComputedStyle(bar,"::after").animationName);
      expect(animation).toBe(makerRole==="buyer"?"none":"trade-working");
      funding.release();
      await test.step("Wait for the funded take status request",()=>matchRequested,{timeout:15000});
      await expect(status).toHaveText("Funds locked. Confirming the match…");
      await expect(taker.locator(".trade-working")).toHaveCount(0);
      await expect(taker.getByRole("region",{name:"Chat",exact:true})).toHaveCount(0);
      expect(writerActions[0]).toBe("prepare:claim:0");
      expect(writerActions).not.toContain("claim");
      resumeMatch();unhook?.();
    }
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("matched");
    const matched=await f.trade(id),terms=details(matched);
    expect(matched.fiat_minor).toBe("10000");
    expect(terms.fundingDeadline).toBe(terms.matchedAt!+terms.directFunding!.fundingWindow);
    expect(terms.locks.map(lock=>lock.role)).toEqual(["maker_bond","taker_bond"]);
    expect(terms.locks.map(lock=>lock.value)).toEqual([5000,makerRole==="buyer"?105000:5000]);
    expect(terms.pairingConsent).toBeUndefined();
    expect(terms.paymentReadyAt).toBeUndefined();
    if(makerRole==="seller")await expect(taker.getByRole("button",{name:/^I've sent /})).toHaveCount(0);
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
    const chat=taker.getByRole("region",{name:"Chat",exact:true});
    const composer=chat.getByRole("textbox",{name:"Message",exact:true});
    const send=chat.getByRole("button",{name:"Send",exact:true});
    const sellerHint=chat.getByText("The seller can reply once the payment window opens.",{exact:true});
    if(makerRole==="seller"){
      await expect(sellerHint).toBeVisible();
      await expect(composer).toBeEnabled();
      await composer.fill("I’m here.");
      await expect(send).toBeEnabled();
    }else{
      await expect(chat.getByRole("status")).toHaveText(["Chat opens when the payment window starts."]);
      await expect(sellerHint).toHaveCount(0);
      await expect(composer).toHaveCount(0);
      await expect(send).toHaveCount(0);
    }
    await expect(taker.locator("#trade-next-action")).toHaveCount(0);
    await expect(taker.locator("[data-trade-state]").getByRole("progressbar")).toHaveCount(0);
    expect(!!listed.directFunding?.autoPairBuyer).toBe(makerRole==="buyer");
    const submits=f.calls.submitArk;
    if(queueNote){
      await taker.getByRole("button",{name:"Lock wallet",exact:true}).click();
      await expect(taker.getByLabel("Wallet password",{exact:true})).toBeVisible();
    }
    await unlockWallet(maker);
    if(makerRole==="buyer"||mode==="prefunded"){
      await navigate(maker,"Home");
    }else{
      await openSavedTrade(maker,id);
      expect(details(await f.trade(id)).pairingConsent).toBeUndefined();
      expect(f.calls.submitArk).toBe(submits);
      await maker.getByRole("button",{name:"Lock 100,000 sats",exact:true}).click();
      const secure=maker.getByRole("dialog",{name:"Secure trade?",exact:true});
      await expect(secure).toContainText("existing 5,000-sat deposit");
      await expect(secure).toContainText("100,000 sats from your wallet");
      if(interrupted){
        // Interrupt the coordinator at the provider boundary. No wallet
        // dispatch should be needed after the signed command commits.
        const phase=mode==="offline-before-submit"?"submit":"finalize";
        const blocked=f.interruptNextArkRequest(phase);
        await secure.getByRole("button",{name:"Confirm and secure trade",exact:true}).click();
        try{
          await test.step(`Reach the approved Ark ${phase}`,()=>blocked,{timeout:15000});
        }catch(cause){
          // Inspect only after failure. Polling the trade during admission
          // changes the race this interruption is meant to exercise.
          const sent=f.serviceCalls.some(c=>c.operation==="command"&&c.trade===id&&c.action==="pair_bond");
          const admitted=sent&&await test.step("Check pairing admission",async()=>!!details(await f.trade(id)).pairingConsent,
            {timeout:2000}).catch(()=>undefined);
          const last=!sent?"no signed pairing received":admitted===undefined?"admission unavailable":
            !admitted?"pairing received but not committed":f.calls.submitArk===submits?"committed before Ark submit":"Ark submit received";
          throw new Error(`Ark ${phase} did not arrive. Last observation — ${last}.`,{cause});
        }
        await makerContext.close();
        const admitted=details(await f.trade(id));
        expect(admitted.outcome).toBe("pairing");
        expect(admitted.pairingConsent).toBeDefined();
        expect(admitted.released).toBeDefined();
        await f.pauseService();
        const finalizedBeforeRestart=f.calls.finalizeArk;
        let laterCompletions=0;
        const stopCounting=f.serviceHook(async(request,phase)=>{
          if(phase==="request"&&request.operation==="command"&&f.calls.finalizeArk>finalizedBeforeRestart){
            const {command}=JSON.parse(request.payload);
            if(command.trade_id===id&&command.action==="complete")laterCompletions++;
          }
        });
        if(mode==="offline-before-finalize")f.loseArkFinalizeReply();
        await f.resumeService();
        await expect.poll(async()=>{
          const current=details(await f.trade(id));
          return {paired:!!current.makerBondPaired,outcome:current.outcome,
            deadlinePassed:Date.now()>=current.fundingDeadline!*1000,
            submissions:f.calls.submitArk-submits,finalizations:f.calls.finalizeArk};
        },{timeout:85000}).toMatchObject({paired:true,submissions:1});
        stopCounting();
        // The fixture indexes the exact output even when the final reply is lost.
        expect(laterCompletions).toBe(0);
        expect(f.calls.finalizeArk).toBe(finalizedBeforeRestart+1);
        expect(f.calls.submitArk).toBe(submits+1);
        const secured=details(await f.trade(id));
        expect(secured.locks.map(lock=>lock.value)).toEqual([105000,5000]);
        expect(secured.locks[0].txid).toBe(JSON.parse(admitted.pairingConsent!.command.payload).operation);
        expect(secured.earlyCancellation).toBeUndefined();
        await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("funded");
        await expect(taker.getByRole("button",{name:/^I've sent /})).toBeEnabled({timeout:30000});
        await expect(taker.getByRole("button",{name:"Recover locked funds",exact:true})).toHaveCount(0);
        await expect(taker.locator("[data-wallet-balance]")).toContainText("295,000");
        return;
      }
      const takeCheckError=maker.getByText("Financial trade changed the observed take output.",{exact:true});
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
    if(makerRole==="buyer"){
      expect(f.serviceCalls.filter(call=>call.trade===id&&call.action==="chat")).toHaveLength(0);
      await taker.reload();
      await unlockWallet(taker);
      await expect.poll(()=>f.serviceCalls.filter(call=>call.trade===id&&call.action==="chat"&&call.operation==="command").length,{timeout:30000}).toBe(1);
      await openSavedTrade(taker,id);
      await expect(chat.getByText(note,{exact:true})).toBeVisible();
      await expect(composer).toBeEnabled({timeout:30000});
      await composer.fill("I’m here.");
      await expect(send).toBeEnabled();
    }
    expect((await f.trade(id)).fiat_minor).toBe(matched.fiat_minor);
    if(mode==="lost-pairing-reply"){
      await openSavedTrade(maker,id);
      await expect(room).toHaveAttribute("data-trade-state","funded");
      await expect(maker.locator("#trade-next-action")).toHaveText("Waiting for the buyer to report payment.");
      await expect(room.getByRole("button",{name:/^Lock |^Release Bitcoin$/})).toHaveCount(0);
      await expect(taker.getByRole("button",{name:/^I've sent /})).toBeEnabled({timeout:30000});
      await expect(maker.locator("[data-wallet-balance]")).toContainText("195,000",{timeout:30000});
      await expect(taker.locator("[data-wallet-balance]")).toContainText("295,000");
      expect(f.calls.finalizeArk).toBe(submits+1);
    }
    if(mode==="prefunded"){
      expect(f.coins.find(c=>c.outpoint.txid===bond.txid&&c.outpoint.vout===1)?.isSpent).toBe(true);
      expect(details(await f.trade(id)).locks.map(l=>l.value).sort((a,b)=>a-b)).toEqual([5000,105000]);
    }
    expect(f.calls.submitArk).toBe(submits+1);
  }finally{
    funding?.release();
    resumeMatch();
    await makerContext.close();
    await takerContext.close();
    await f.close();
  }
});
