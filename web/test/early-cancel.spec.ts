import {receiveArkAddress,createWallet,restoreWallet,connectWallet,unlockWallet,createConnectedWallet,setupParticipants} from "./helpers";
import {
  reviewFundedTake,confirmFundedTake,navigate,confirmOffer,prepareOfferReview,confirmTradeAction,
  openSavedTrade,
} from "../../scripts/live-browser";
import {test,expect,type Page} from "@playwright/test";
import {waitForTradeAccess} from "../../scripts/live-trade";
import {ArkAddress} from "@arkade-os/sdk";
import {hex} from "../src/protocol";
import type {components} from "../src/api.gen";
import {boardingFixture} from "./boarding-fixture";
import {details,checkpointTrade,verifyTradeConsent} from "../src/trade/model";
import {deriveKeys} from "../src/wallet/keys";
import {uiCapture,uiReflow} from "./ui-review";

async function publishDraft(page:Page,{manualPairing=false}={}){
 const id=await page.locator('[data-trade-state="draft"]').getAttribute("data-trade-id");
 if(!id)throw new Error("Missing draft trade ID");
 await confirmTradeAction(page,"Lock 5,000 sats and publish offer",{manualPairing});
 // The dialog closes before funding and publication finish. Follow this draft
 // through both steps, even when another trade is still refunding.
 const room=page.locator(`[data-trade-id="${id}"][data-trade-state]`);
 await expect(room).toHaveAttribute("data-trade-state","listed",{timeout:30000});
 return {id,room};
}

function raceStandingClosure(f:Awaited<ReturnType<typeof boardingFixture>>,id:string,actor:string){
 // Keep the previous window open across reloads until the wallet has signed
 // the next deposit. Let the coordinator close it before admitting that deposit.
 let releaseStatus!:(allow:boolean)=>void,releaseFunding!:(allow:boolean)=>void;
 const fundingRequested=new Promise<boolean>(resolve=>{releaseStatus=resolve;});
 const closureReceived=new Promise<boolean>(resolve=>{releaseFunding=resolve;});
 const stop=f.serviceHook(async(request,phase)=>{
  if(phase==="request"&&request.operation==="trade"){
   const read=JSON.parse(request.payload);
   if(read.id===id&&read.standing_actor===actor&&read.standing_window)return fundingRequested;
  }
  if(phase==="request"&&request.operation==="execute"){
   const command=JSON.parse(request.payload).preparation?.command;
   if(command?.action==="funding"&&command.trade_id!==id){
    releaseStatus(true);
    return closureReceived;
   }
  }
  if(phase==="delivered"&&request.operation==="command"){
   const command=JSON.parse(request.payload).command;
   if(command?.action==="standing"&&command.trade_id===id&&command.actor===actor)releaseFunding(true);
  }
 });
 // The publication assertion bounds the wait. Drop any blocked traffic on failure.
 return ()=>{stop();releaseStatus(false);releaseFunding(false);};
}

for(const [makerRole,canceller,width,approvalRace,swept]of [["seller","taker",390,false],["seller","maker",1440,false],["buyer","taker",390,false],["seller","maker",1440,true],["buyer","taker",390,false,true]] as const)
test(`early cancellation ${makerRole} maker, ${canceller} cancels, independent returns and reload${swept?", swept peer":""}${approvalRace?", buyer approval race":""}`,async({browser})=>{
 test.setTimeout(180000);
 const f=await boardingFixture(),makerContext=await browser.newContext({viewport:{width,height:900},reducedMotion:"reduce"}),takerContext=await browser.newContext({viewport:{width,height:900},reducedMotion:"reduce"});
 const maker=await makerContext.newPage(),taker=await takerContext.newPage(),errors:string[]=[];
 const phrases=new Map<typeof maker,string>();let restoredContext:Awaited<ReturnType<typeof browser.newContext>>|undefined;
 let stopStandingRace:(()=>void)|undefined;
 for(const page of [maker,taker])page.on("pageerror",error=>errors.push(error.message));
 const unlock=async(page:typeof maker)=>{const field=page.getByLabel("Wallet password",{exact:true}),open=page.locator("[data-application].is-unlocked");await field.or(open).first().waitFor();if(!await open.isVisible()){await field.fill("fixture-only-password");await page.getByRole("button",{name:"Unlock wallet",exact:true}).click();}await navigate(page,"Trades");};
 try{
  await setupParticipants([maker,taker],async page=>{
   await page.goto(f.url);phrases.set(page,await createConnectedWallet(page));
   await page.getByRole("button",{name:"Receive",exact:true}).click();
   const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);await page.keyboard.press("Escape");
   await f.fundVirtual(ArkAddress.decode(address).pkScript,300000,1200);await expect(page.locator("[data-wallet-balance]")).toContainText("300,000");
   await navigate(page,"Market");
  });
  await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(maker,{role:makerRole});await confirmOffer(maker);
  const {id}=await publishDraft(maker,{manualPairing:true});
  await taker.locator(`[data-offer-id="${id}"]`).click();
  await reviewFundedTake(taker);
  if(canceller==="taker")await maker.getByRole("button",{name:"Lock wallet",exact:true}).click();
  await confirmFundedTake(taker);
  const cancelPage=canceller==="maker"?maker:taker;let peerPage=canceller==="maker"?taker:maker;
  await expect(cancelPage.getByRole("button",{name:"Cancel trade",exact:true})).toBeEnabled({timeout:30000});
  let restorePayoutDelivery:(()=>void)|undefined;
  const pendingMessage="Payment details for an unconfirmed match";
  if(approvalRace){
   let reached=false;
   restorePayoutDelivery=f.serviceHook(async(request,phase)=>{
    if(request.operation!=="command"||phase!=="request")return;
    const command=JSON.parse(request.payload).command;
    if(command?.action==="payout"){reached=true;return false;}
   });
   await confirmTradeAction(maker,"Lock 100,000 sats");
   // The buyer still has to observe the paired deposit and prepare its approval.
   await expect.poll(()=>reached,{timeout:30000,message:"Buyer attempted the payout before cancellation"}).toBe(true);
   const paired=details(await f.trade(id));
   expect(paired.makerBondPaired).toBe(true);
   expect(paired.payout).toBeUndefined();
   const chat=maker.getByRole("region",{name:"Chat",exact:true});
   await chat.getByLabel("Message",{exact:true}).fill(pendingMessage);
   const saved=f.waitCommand("chat");
   await chat.getByRole("button",{name:"Send",exact:true}).click();
   await test.step("Save the seller’s pending message",()=>saved,{timeout:15000});
   await expect(chat.getByRole("img",{name:"Pending",exact:true})).toBeVisible();
   await expect(taker.getByText(pendingMessage,{exact:true})).toHaveCount(0);
   // Interrupt the in-flight command. The durable recipient approval must
   // remain reserved, then be retired only by the observed independent return.
   await taker.reload();await unlock(taker);
   await openSavedTrade(taker,id);
   await expect(taker.getByRole("log",{name:"Trade messages"})).toBeEmpty();
  }
  const before=await f.trade(id),actor=canceller==="maker"?before.maker:before.taker!;
  const peerActor=canceller==="maker"?before.taker!:before.maker;
  const automatic=canceller==="maker";
  if(automatic){
   expect(JSON.parse(details(before).takerConsent!.command.payload).returnIfCancelled).toBe(true);
   await peerPage.getByRole("button",{name:"Lock wallet",exact:true}).click();
   await expect(peerPage.getByLabel("Wallet password",{exact:true})).toBeVisible();
  }
  expect(details(before).paymentReadyAt).toBeUndefined();
  const adversity=makerRole==="seller"&&canceller==="taker";
  if(adversity)stopStandingRace=raceStandingClosure(f,id,actor);
  let drop=false,refuse=adversity;
  const commands:string[]=[];
  const finalizations=new Map<string,components["schemas"]["WriterExecution"]>();
  const stop=f.serviceHook(async(request,phase)=>{
   if(phase==="request"&&request.operation==="execute"){
    const execution=JSON.parse(request.payload),writer=execution.authorization.command;
    if(writer.scope?.trade_id===id&&writer.phase==="finalize")finalizations.set(writer.operation_id,execution);
   }
   if(!["command","receipt"].includes(request.operation))return;const signed=JSON.parse(request.payload);
   if(signed.command?.action!=="cancel_early")return;
   if(phase==="request")commands.push(JSON.stringify(signed));
   if(phase==="request"&&request.operation==="command"&&refuse)f.vtxoOutage(true);
   if(phase==="reply"&&refuse){refuse=false;f.vtxoOutage(false);return;}
   if(phase==="reply"&&drop)return false;
  });
  await cancelPage.getByRole("button",{name:"Cancel trade",exact:true}).click();
  const review=cancelPage.getByRole("dialog",{name:"Cancel and forfeit your deposit?",exact:true});
  const cancelRole=actor===before.maker?before.maker_role:before.maker_role==="buyer"?"seller":"buyer";
  await expect(review.getByRole("figure",{name:"Signing overview"})).toContainText(`To ${cancelRole==="buyer"?"seller":"buyer"}`);await expect(review).toContainText("2,500 sats");
  await uiCapture(cancelPage,`early-cancel/${makerRole}-${canceller}`,"review",true);await uiReflow(cancelPage,`early-cancel/${makerRole}-${canceller}`,"review");
  await review.getByRole("button",{name:"Cancel and pay 5,000 sats",exact:true}).click();
  if(adversity){
   await expect(cancelPage.getByRole("alert")).toContainText("exact Ark funding is not currently available");
   expect((await f.trade(id)).state).toBe("matched");
   drop=true;await cancelPage.getByRole("button",{name:"Review cancellation again",exact:true}).click();
   await review.getByRole("button",{name:"Cancel and pay 5,000 sats",exact:true}).click();
  }
  await expect.poll(async()=>details(await f.trade(id)).earlyCancellation?.consent.command.actor,{timeout:30000}).toBe(actor);
  restorePayoutDelivery?.();
  if(drop){await cancelPage.reload();drop=false;await unlock(cancelPage);await openSavedTrade(cancelPage,id);}
  await expect.poll(async()=>details(await f.trade(id)).earlyCancellation?.returns[actor]?.observed,{timeout:45000}).toBeTruthy();
  const afterPenalty=await f.trade(id);let submitted=f.calls.submitArk;
  verifyTradeConsent(checkpointTrade(afterPenalty));expect(details(afterPenalty).locks).toEqual(details(before).locks);
  if(automatic){
   const receipt=details(afterPenalty).earlyCancellation!.returns[peerActor];
   expect(receipt.automatic).toBe(true);
   expect(receipt.consent.signature).toBe(details(before).takerConsent!.signature);
   const changed=structuredClone(details(afterPenalty));
   delete changed.earlyCancellation!.returns[peerActor].automatic;
   expect(()=>verifyTradeConsent({...afterPenalty,details:JSON.stringify(changed)})).toThrow(/early return consent/);
   changed.earlyCancellation!.returns[peerActor].automatic=true;
   changed.earlyCancellation!.returns[peerActor].payout=changed.earlyCancellation!.returns[actor].payout;
   expect(()=>verifyTradeConsent({...afterPenalty,details:JSON.stringify(changed)})).toThrow(/early return differs/);
   await expect.poll(async()=>(await f.trade(id)).state,{timeout:45000}).toBe("refunded");
   await expect(peerPage.getByLabel("Wallet password",{exact:true})).toBeVisible();
   submitted=f.calls.submitArk;
  }else expect(details(afterPenalty).earlyCancellation?.returns[peerActor]).toBeUndefined();
  await uiCapture(cancelPage,`early-cancel/${makerRole}-${canceller}`,"penalty-confirmed",true);
  await cancelPage.reload();await unlock(cancelPage);

  await expect(cancelPage.locator(`[data-activity-trade="${id}"]`)).toHaveCount(0);
  await navigate(cancelPage,"Activity");
  await cancelPage.getByRole("tab",{name:"Trade history",exact:true}).click();
  await expect(cancelPage.locator(`[data-activity-trade="${id}"]`)).toContainText("Cancelled");
  await cancelPage.locator(`[data-activity-trade="${id}"]`).click();
  if(automatic){
   await expect(cancelPage.getByText("Both returns are confirmed. Only the cancelling trader paid a penalty.")).toBeVisible();
   await expect(cancelPage.getByText("You paid a 5,000-sat penalty.")).toBeVisible();
  }else await expect(cancelPage.getByText("Your cancellation payment is confirmed.",{exact:false})).toBeVisible();
  await expect(cancelPage.getByRole("progressbar",{name:"Trade action in progress"})).toHaveCount(0);
  await expect(cancelPage.getByText("Returning locked funds",{exact:true})).toHaveCount(0);
  if(adversity){
   // The offline peer still owes its own return. This account must already
   // be able to publish and withdraw another offer with the normal owner.
   await navigate(cancelPage,"Market");
   await expect(cancelPage.getByRole("complementary",{name:"Trade room"})).toBeHidden();
   await cancelPage.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
   await prepareOfferReview(cancelPage,{role:"buyer"});await confirmOffer(cancelPage);
   const next=await publishDraft(cancelPage);
   stopStandingRace?.();
   expect(next.id).not.toBe(id);
   // The stale reservation was refused before Ark submission. Only the fresh
   // admission for the same reviewed draft may submit a deposit.
   const attempts=f.serviceCalls.filter(c=>c.trade===next.id&&c.operation==="execute"&&c.action==="funding");
   expect(new Set(attempts.map(c=>c.command)).size).toBe(2);
   expect(f.calls.submitArk).toBe(submitted+1);
   await confirmTradeAction(cancelPage,"Close offer");
   // Closing the review only authorizes the return. Wait for the coordinator
   // to observe this offer's own settlement before checking the rendered state.
   await expect.poll(async()=>(await f.trade(next.id)).state,{timeout:30000}).toBe("withdrawn");
   await expect(next.room).toHaveAttribute("data-trade-state","withdrawn");
   expect(details(await f.trade(id)).earlyCancellation?.returns[peerActor]).toBeUndefined();
   expect(f.calls.submitArk).toBe(submitted+2);submitted=f.calls.submitArk;
  }
  if(canceller==="taker"&&makerRole==="buyer"){
   const owner=deriveKeys(phrases.get(maker)!);
   try{await f.expireWriter(owner.coordinationPublicKey,{trade_id:id,generation:details(before).generation});}
   finally{owner.coordination.fill(0);owner.recovery.fill(0);owner.lifecycles.fill(0);}
   restoredContext=await browser.newContext({viewport:{width,height:900},reducedMotion:"reduce"});peerPage=await restoredContext.newPage();
   peerPage.on("pageerror",error=>errors.push(error.message));
   await peerPage.goto(f.url);await restoreWallet(peerPage,phrases.get(maker)!);
   // Phrase restore unlocks the shell before its private index is ready.
   // A hidden selected room can already exist while the list is withheld.
   await waitForTradeAccess(peerPage);
  }else await unlock(peerPage);
  const collect=peerPage.getByRole("button",{name:/^Return my [\d,]+ sats$/});
  await waitForTradeAccess(peerPage);
  await openSavedTrade(peerPage,id,automatic);
  if(approvalRace)await expect(peerPage.getByText(pendingMessage,{exact:true})).toHaveCount(0);
  if(automatic)await expect(collect).toHaveCount(0);
  else await expect(collect).toBeEnabled();
  expect(f.calls.submitArk).toBe(submitted);
  const registrations=f.calls.register;
  if(swept){
   const lock=details(before).locks.find(l=>l.role==="maker_bond")!;
   const coin=f.coins.find(v=>v.outpoint.txid===lock.txid&&v.outpoint.vout===lock.vout)!;
   coin.isSwept=true;coin.expiresAt=String(Math.floor(Date.now()/1000)-1);
  }
  if(!automatic){
   await collect.click();await peerPage.getByRole("dialog").getByRole("button",{name:"Return my funds",exact:true}).click();
  }
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:45000}).toBe("refunded");
  const final=await f.trade(id);verifyTradeConsent(checkpointTrade(final));expect(Object.values(details(final).earlyCancellation!.returns).every(leg=>!!leg.observed)).toBe(true);
  const finalTerms=details(final),peer=peerActor===final.maker?finalTerms.maker:finalTerms.taker!;
  for(const [owner,leg]of Object.entries(finalTerms.earlyCancellation!.returns)){
   const execution=finalizations.get(leg.observed!);
   if(leg.batch){expect(execution).toBeUndefined();continue;}
   if(automatic&&owner===peerActor){
    expect(execution).toBeUndefined();
    expect(leg.preparation?.checkpoints).toHaveLength(1);
    expect(leg.observed).toBe(leg.preparation?.response.arkTxid);
    continue;
   }
   expect(execution?.preparation?.command).toMatchObject({actor:owner,trade_id:id,action:"prepared"});
   expect(execution?.completion?.command).toMatchObject({actor:owner,trade_id:id,action:"complete"});
   expect(JSON.parse(execution!.completion!.command.payload)).toEqual({generation:finalTerms.generation,operation:leg.observed});
   expect(JSON.parse(execution!.payload).finalCheckpointTxs).toEqual(leg.preparation!.checkpoints);
  }
  expect(finalizations.size).toBe(swept||automatic?1:2);
  const returns=new Set(Object.values(finalTerms.earlyCancellation!.returns).map(leg=>leg.observed));
  const received=f.coins.filter(coin=>returns.has(coin.outpoint.txid)&&coin.script===hex(ArkAddress.decode(peer.address).pkScript))
    .reduce((total,coin)=>total+BigInt(coin.amount),0n);
  expect(received).toBeGreaterThan(0n);
  await expect(peerPage.getByText("Returned to you",{exact:true}).locator("..")).toContainText(`${received.toLocaleString("en-US")} sats`);
  await uiCapture(peerPage,`early-cancel/${makerRole}-${canceller}`,"receipt",true);await uiReflow(peerPage,`early-cancel/${makerRole}-${canceller}`,"receipt");
  expect(f.calls.submitArk).toBe(submitted+(swept||automatic?0:1));
  if(swept){
   expect(details(final).earlyCancellation!.returns[peerActor].batch).toBe(true);
   expect(f.calls.register).toBe(registrations+1);
  }
  await navigate(cancelPage,"Home");await expect(cancelPage.locator("[data-wallet-balance]")).toContainText("295,000");
  await navigate(peerPage,"Home");await expect(peerPage.locator("[data-wallet-balance]")).toContainText("302,500");
  expect(new Set(commands).size).toBe(1);if(makerRole==="seller"&&canceller==="taker")expect(commands.length).toBeGreaterThanOrEqual(2);expect(errors).toEqual([]);stop();
 }catch(error){
  const pages:[string,typeof maker][]=[["maker",maker],["taker",taker],...(restoredContext?.pages().map((page,i)=>[`restored-${i}`,page] as [string,typeof maker])??[])];
  for(const [name,page]of pages){
   const index=await page.locator("[data-application]").evaluateAll(nodes=>nodes.map(node=>({
    page:node.getAttribute("data-diagnostic-page"),ready:node.getAttribute("data-owned-trades-ready"),
    roomVisible:!!node.querySelector("[data-trade-state]")?.getClientRects().length,
   })));
   const diagnostic={page:name,index,alerts:await page.getByRole("alert").allTextContents(),feedback:await page.locator(".feedback").allTextContents(),states:await page.locator("[data-trade-state]").evaluateAll(nodes=>nodes.map(node=>node.getAttribute("data-trade-state"))),sdk:{submit:f.calls.submitArk,finalize:f.calls.finalizeArk},commands:f.serviceCalls.filter(call=>call.operation==="command").map(call=>call.action).slice(-20)};
   console.log(JSON.stringify(diagnostic));await test.info().attach(name,{body:JSON.stringify(diagnostic),contentType:"application/json"});
   await uiCapture(page,`early-cancel/${makerRole}-${canceller}`,`failed-${name}`,true);
  }
  throw error;
 }finally{stopStandingRace?.();await restoredContext?.close();await makerContext.close();await takerContext.close();await f.close();}
});

test("the buyer can observe a complete seller pairing with the seller offline",async({browser})=>{
 test.setTimeout(180000);
 // Leave a short real window to pair before the signed funding deadline.
 let beforeFinalize:(()=>void)|undefined;
 const f=await boardingFixture({clockOffset:60-3*3600,verifyArkScripts:true,beforeArkFinalize:async()=>beforeFinalize?.()});
 const makerContext=await browser.newContext(),buyerContext=await browser.newContext({viewport:{width:390,height:844}});
 const maker=await makerContext.newPage(),buyer=await buyerContext.newPage();
 let resumeBuyer!:()=>void;
 const sellerOffline=new Promise<void>(resolve=>{resumeBuyer=resolve;});
 try{
  for(const page of [maker,buyer]){
   await page.goto(f.url);await createWallet(page);await connectWallet(page);
   await page.getByRole("button",{name:"Receive",exact:true}).click();
   const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
   await page.keyboard.press("Escape");
   await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);
   await expect(page.locator("[data-wallet-balance]")).toContainText("300,000");
   await navigate(page,"Market");
  }
  await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(maker,{role:"seller"});await confirmOffer(maker);
  const {id}=await publishDraft(maker,{manualPairing:true});
  await buyer.locator(`[data-offer-id="${id}"]`).click();
  await reviewFundedTake(buyer);
  await confirmFundedTake(buyer);
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("matched");
  // Pairing can be submitted only after the coordinator checks the inputs.
  // Lose its index at finalization so the buyer must independently observe
  // the new output after the seller has gone offline.
  const beforePairing=f.calls.finalizeArk;
  const {taker}=await f.trade(id);
  beforeFinalize=()=>{beforeFinalize=undefined;f.coordinatorVtxoOutage(true);};
  const completions:{actor:string;operation:string}[]=[];
  const start=f.serviceCalls.length;
  const stop=f.serviceHook(async(request,phase)=>{
   if(phase!=="request"||request.operation!=="command")return;
   const {command}=JSON.parse(request.payload);
   if(command.action!=="complete"||command.trade_id!==id)return;
   completions.push({actor:command.actor,operation:JSON.parse(command.payload).operation});
   if(command.actor===taker)return sellerOffline;
   return false;
  });
  await confirmTradeAction(maker,/^Lock [\d,]+ sats$/);
  await expect.poll(()=>f.calls.finalizeArk,{timeout:30000}).toBe(beforePairing+1);
  const pairing=details(await f.trade(id));
  expect(pairing.outcome).toBe("pairing");
  const pairedOutput=JSON.parse(pairing.pairingConsent!.command.payload).operation;
  expect(pairedOutput).toMatch(/^[0-9a-f]{64}$/);
  await expect.poll(()=>f.coins.some(coin=>coin.outpoint.txid===pairedOutput&&coin.outpoint.vout===0)).toBe(true);
  await maker.goto("about:blank");
  await expect.poll(()=>completions.length,{timeout:15000}).toBeGreaterThan(0);
  expect(completions.every(c=>c.actor===taker&&c.operation===pairedOutput)).toBe(true);
  expect(f.serviceCalls.slice(start).filter(c=>c.operation==="execute")).toEqual([]);
  stop();
  f.coordinatorVtxoOutage(false);
  resumeBuyer();
  await expect(buyer.getByRole("button",{name:"Check progress",exact:true})).toHaveCount(0);
  await expect.poll(async()=>details(await f.trade(id)).makerBondPaired,{timeout:30000}).toBe(true);
  expect(f.calls.finalizeArk).toBe(beforePairing+1);
  const matched=await f.trade(id),inputs=details(matched).locks;
  expect(inputs.map(lock=>lock.role)).toEqual(["maker_bond","taker_bond"]);
  expect(inputs.map(lock=>lock.value)).toEqual([105000,5000]);
  expect(inputs[0].txid).toBe(pairedOutput);
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("funded");
  const secured=await f.trade(id);
  verifyTradeConsent(checkpointTrade(secured));
  expect(details(secured).earlyCancellation).toBeUndefined();
  for(const lock of inputs)
   expect(f.coins.find(coin=>coin.outpoint.txid===lock.txid&&coin.outpoint.vout===lock.vout)).toMatchObject({amount:String(lock.value),script:lock.script,isSpent:false});
  await buyer.reload();await unlockWallet(buyer);await openSavedTrade(buyer,id);
  await expect(buyer.getByRole("button",{name:/^I've sent /})).toBeEnabled();
  expect(f.calls.finalizeArk).toBe(beforePairing+1);
 }finally{resumeBuyer();await makerContext.close();await buyerContext.close();await f.close();}
});
