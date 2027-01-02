import {loginFixtureAdmin} from "./amber-fixture";
import {observeWallet,walletState} from "../../scripts/live-lightning";
import {
  chooseReceiveFormat,reviewFundedTake,confirmFundedTake,takeOffer,navigate,openSavedTrade,
  prepareOfferReview,confirmOffer,confirmTradeAction,reviewRuling,
} from "../../scripts/live-browser";
import {setupParticipants,expectOfferState,expectPublished,receiveArkAddress,submitStatementWithoutChat,createWallet,connectWallet,restoreWallet,unlockWallet,observeMarketMessages} from "./helpers";
import {test,expect,type Page,type BrowserContext} from "@playwright/test";
import {ArkAddress,OnchainWallet,SingleKey} from "@arkade-os/sdk";
import {arkOnly} from "../src/wallet/ark";
import {withdrawalScript} from "../src/wallet/destination";
import {hex} from "../src/protocol";
import {boardingFixture} from "./boarding-fixture";
import {details,tradeCommandSlot,type TradeCommand} from "../src/trade/model";
import {APP_STORAGE} from "../src/deployment";
import type {components} from "../src/api.gen";
import {financialPSBT} from "../src/wallet/psbt";
import {deriveKeys} from "../src/wallet/keys";
import {decodeRecovery} from "../src/wallet/recovery";
import {sameRecoveryValue,type SavedRecord} from "../src/wallet/recovery-store";
import {uiCapture} from "./ui-review";

function payoutCommands(page:Page,commands:TradeCommand[]){
 return page.evaluate(async({name,slots})=>{
  const open=indexedDB.open(name),db=await new Promise<IDBDatabase>((resolve,reject)=>{open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
  try{
   const store=db.transaction("commands").objectStore("commands");
   return await Promise.all(slots.map(slot=>new Promise<{id:string;status:string;receipt?:string;revision?:string}>((resolve,reject)=>{
    const read=store.get(slot);
    read.onsuccess=()=>{
     const row=read.result;
     resolve({id:row?.signed.command.command_id,status:row?.status,receipt:row?.receipt?.command_id,revision:row?.receipt?.trade.revision});
    };
    read.onerror=()=>reject(read.error);
   })));
  }finally{db.close();}
 },{name:APP_STORAGE+".market-operations",slots:commands.map(tradeCommandSlot)});
}

async function recipientRecovered(page:Page,phrase:string,operation:string){
 const keys=deriveKeys(phrase);
 try{
  await expect.poll(()=>page.evaluate(async({account,operation})=>{
   const name=`arket.v3.mutinynet:arket-local-v1.recovery:${account}`;
   if(!(await indexedDB.databases()).some(db=>db.name===name))return [];
   const req=indexedDB.open(name),db=await new Promise<IDBDatabase>((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
   try{
    if(!db.objectStoreNames.contains("records"))return [];
    const store=db.transaction("records").objectStore("records");
    return await Promise.all(["submit","finalize","observed"].map(stage=>new Promise<string>((resolve,reject)=>{const q=store.get(`financial:${operation}:${stage}`);q.onsuccess=()=>resolve(q.result?.entity??"");q.onerror=()=>reject(q.error);})));
   }finally{db.close();}
  },{account:keys.accountID,operation}),{timeout:30000}).toEqual([`financial:${operation}:submit`,`financial:${operation}:finalize`,`financial:${operation}:observed`]);
  const saved=await page.evaluate(async({account,operation})=>{
   const open=indexedDB.open(`arket.v3.mutinynet:arket-local-v1.recovery:${account}`),db=await new Promise<IDBDatabase>((resolve,reject)=>{open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
   try{return await new Promise<SavedRecord>((resolve,reject)=>{const read=db.transaction("records").objectStore("records").get(`financial:${operation}:finalize`);read.onsuccess=()=>resolve(read.result);read.onerror=()=>reject(read.error);});}finally{db.close();}
  },{account:keys.accountID,operation});
  return {event:saved.event.id,payload:decodeRecovery(keys.recovery,saved.event,saved.parts).payload};
 }finally{keys.coordination.fill(0);keys.recovery.fill(0);keys.lifecycles.fill(0);}
}

// Real browser/SDK/SQL/command owners. Closing a page removes its worker;
// retaining a context models reopening, a new context models fresh storage.
for(const makerRole of ["buyer","seller"] as const)for(const outcome of ["release","refund"] as const)
test(`alternating closed peers: ${makerRole} maker ${outcome}, exact recipient fresh restore`,async({browser})=>{
 // Both the reopened wallet and a clean restore must independently retain
 // all three financial records. Leave each its existing 30 s check.
 test.setTimeout(180000+2*30000);
 let holdFinalize:(()=>Promise<void>)|undefined,resumeFinalize:(()=>void)|undefined;
 const f=await boardingFixture({extraServiceRelays:["ws://127.0.0.1:1"],beforeArkFinalize:async()=>{await holdFinalize?.();}});
 const contexts=[await browser.newContext(),await browser.newContext()];
 const pages=new Map<BrowserContext,Page>(),phrases=new Map<BrowserContext,string>(),errors:string[]=[];
 let fresh:BrowserContext|undefined,stop=()=>{};
 const track=(page:Page)=>{page.on("pageerror",error=>errors.push(error.message));return page;};
 const close=async(context:BrowserContext)=>{await pages.get(context)!.close();pages.delete(context);};
 const unlock=async(context:BrowserContext)=>{
  const page=track(await context.newPage());pages.set(context,page);await page.goto(f.url);await unlockWallet(page);return page;
 };
 const reopen=async(context:BrowserContext,id:string)=>{
  const page=await unlock(context);await openSavedTrade(page,id);return page;
 };
 const parkedChange=makerRole==="buyer"&&outcome==="release";
 const walletOnly=makerRole==="seller"&&outcome==="release";
 try{
  await setupParticipants(await Promise.all(contexts.map(context=>context.newPage())),async page=>{
   const context=page.context(),board=walletOnly&&context===contexts[1];
   const value=board?5000:parkedChange&&context===contexts[0]?5277:300000;
   pages.set(context,track(page));await page.goto(f.url);phrases.set(context,await createWallet(page));await connectWallet(page);
   await page.getByRole("button",{name:"Receive",exact:true}).click();
   const code=page.locator("[data-receive-code]");
   if(board){
    await chooseReceiveFormat(page,"Bitcoin");
    await expect(code).toHaveText(/^bitcoin:tb1p/);
    await f.deposit((await code.textContent())!.split("?")[0],value);
    await expect.poll(()=>f.calls.finalize,{timeout:30000}).toBe(1);
   }else await f.fundVirtual(ArkAddress.decode(receiveArkAddress((await code.textContent())!)).pkScript,value);
   await page.keyboard.press("Escape");
   await expect(page.locator("[data-wallet-balance]")).toContainText(value.toLocaleString("en-US"));await navigate(page,"Market");
  });
  const [makerContext,takerContext]=contexts,buyerContext=makerRole==="buyer"?makerContext:takerContext,sellerContext=makerRole==="seller"?makerContext:takerContext;
  let maker=pages.get(makerContext)!,taker=pages.get(takerContext)!;
  await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  const contractDescription=makerRole==="buyer"&&outcome==="release"
    ?"Use the agreed account.\nLeave the payment reference blank.":undefined;
  await prepareOfferReview(maker,{role:makerRole,contractDescription});
  if(contractDescription)await expect(maker.getByRole("dialog").locator(".contract-description-text")).toHaveText(contractDescription);
  await confirmOffer(maker);await confirmTradeAction(maker,"Lock 5,000 sats and publish offer",{manualPairing:true});
  const id=await expectPublished(maker,f);
  const published=details(await f.trade(id)).locks[0];
  if(parkedChange)expect(f.coins.some(coin=>coin.outpoint.txid===published.txid&&coin.amount==="277"&&coin.script.startsWith("6a20"))).toBe(true);
  await taker.locator(`[data-offer-id="${id}"]`).click();
  await reviewFundedTake(taker);
  if(contractDescription){
   const dialog=taker.getByRole("dialog");
   const accept=dialog.getByRole("checkbox",{name:"I’ve read and accept the maker’s instructions."});
   const lock=dialog.getByRole("button",{name:/^Lock [\d,]+ sats to escrow$/});
   await expect(dialog.locator(".contract-description-text")).toHaveText(contractDescription);
   await expect(accept).not.toBeChecked();
   await expect(lock).toBeDisabled();
   await accept.focus();await taker.keyboard.press("Space");
   await expect(lock).toBeEnabled();
  }
  const beforePairing={submit:f.calls.submitArk,finalize:f.calls.finalizeArk};
  await close(makerContext);
  await confirmFundedTake(taker);
  // Approval returns while funding is still running. Close the remaining
  // peer only once its contribution is visible to the coordinator.
  await expect.poll(async()=>details(await f.trade(id)).locks.length,{timeout:30000}).toBe(2);
  expect(details(await f.trade(id)).makerBondPaired).toBeFalsy();
  if(contractDescription)await expect(taker.locator(".contract-description-text")).toHaveText(contractDescription);
  await uiCapture(taker,`async-trades/${makerRole}-${outcome}`,"maker-offline",true);
  await close(takerContext);
  maker=await reopen(makerContext,id);
  if(makerRole==="seller")await confirmTradeAction(maker,/^Lock [\d,]+ sats$/);
  await expect.poll(async()=>details(await f.trade(id)).makerBondPaired,{timeout:30000}).toBe(true);
  if(parkedChange){
   const paired=details(await f.trade(id)).locks.find(lock=>lock.role==="maker_bond")!;
   expect(paired.txid).not.toBe(published.txid);expect(paired.value).toBe(published.value);
   expect(f.coins.find(coin=>coin.outpoint.txid===published.txid&&coin.outpoint.vout===published.vout)?.isSpent).toBe(true);
   expect({submit:f.calls.submitArk,finalize:f.calls.finalizeArk}).toEqual({submit:beforePairing.submit+2,finalize:beforePairing.finalize+2});
  }
  if(makerRole==="seller"){
   expect(details(await f.trade(id)).locks.map(lock=>lock.value)).toEqual([105000,5000]);
   await close(makerContext);
   taker=await reopen(takerContext,id);
  }
  let buyer=pages.get(buyerContext)!;
  await expect(buyer.getByRole("region",{name:"Chat",exact:true})).toBeVisible({timeout:30000});
  // Chat and payment reporting also catch up without a simultaneous peer.
  const interruptChat=makerRole==="buyer"&&outcome==="refund";
  if(interruptChat)stop=f.serviceHook(async(request,phase)=>{
   if(phase==="request"&&request.operation==="command"&&JSON.parse(request.payload).command.action==="chat")return false;
  });
  await buyer.getByLabel("Message",{exact:true}).fill("Already agreed.\nThe peer can read this after reopening.");
  await buyer.getByRole("button",{name:"Send",exact:true}).click();
  await buyer.getByRole("button",{name:/^I've sent /}).click();
  await buyer.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
  await expect.poll(async()=>(await f.trade(id)).state).toBe("payment_sent");
  // Payment can reach the service while a message is still local. Exercise
  // sender recovery explicitly and confirm delivery before switching peers.
  const status=()=>buyer.locator(".chat-message.is-own").filter({hasText:"Already agreed."}).getByRole("img");
  if(interruptChat){
   await expect(status()).toHaveAccessibleName("Pending");
   await close(buyerContext);
   stop();
   buyer=await reopen(buyerContext,id);
  }
  await expect(status()).toHaveAccessibleName("Sent");
  await close(buyerContext);
  let seller:Page;
  if(parkedChange){
   seller=track(await sellerContext.newPage());pages.set(sellerContext,seller);
   await seller.goto(f.url);await unlockWallet(seller);
   await seller.getByRole("button",{name:"Trade updates, unread",exact:true}).click();
   const updates=seller.getByRole("dialog",{name:"Trade updates"});
   await expect(updates.getByRole("button",{name:/New message in your trade/})).toBeVisible();
   await updates.getByRole("button",{name:/The buyer reported payment/}).click();
   await expect(seller.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","payment_sent");
  }else seller=await reopen(sellerContext,id);
  await expect(seller.locator(".chat-message > p").filter({hasText:"Already agreed."})).toHaveText("Already agreed.\nThe peer can read this after reopening.");
  if(outcome==="refund"){
   // A stale review cannot release a payment or refund it after the
   // counterparty has changed the agreement.
   const paid=details(await f.trade(id)),{submitArk,finalizeArk}=f.calls;
   buyer=await reopen(buyerContext,id);
   const requester=makerRole==="buyer"?buyer:seller;
   const release=seller.getByRole("button",{name:"Release Bitcoin",exact:true});
   const agreement="Agree to cancel and return funds";
   const staleReview=async(name:string)=>{
    const review=seller.getByRole("dialog");
    await expect(review).toContainText("This trade changed");
    await expect(review.getByRole("button",{name,exact:true})).toBeDisabled();
    await review.getByRole("button",{name:"Back to trade"}).click();
   };
   if(makerRole==="buyer")await release.click();
   await confirmTradeAction(requester,"Ask to cancel");
   if(makerRole==="buyer"){
    await staleReview("Confirm payment and release");
    await seller.getByRole("button",{name:agreement,exact:true}).click();
    await expect(seller.getByRole("button",{name:"Agree and return funds",exact:true})).toBeEnabled();
    await buyer.getByRole("button",{name:"Withdraw my request",exact:true}).click();
    await staleReview("Agree and return funds");
   }else{
    await buyer.getByRole("button",{name:"Decline and continue trade",exact:true}).click();
   }
   await expect(release).toBeEnabled();
   await expect(buyer.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","payment_sent");
   await expect(buyer.getByRole("button",{name:/^I've sent /})).toHaveCount(0);
   expect(details(await f.trade(id))).toMatchObject({locks:paid.locks,paymentReport:paid.paymentReport,deadline:paid.deadline});
   expect(f.calls).toMatchObject({submitArk,finalizeArk});
   // A fresh agreement still works with only one wallet online at a time.
   const peerContext=makerRole==="buyer"?sellerContext:buyerContext;
   await close(peerContext);
   await confirmTradeAction(requester,"Ask to cancel");
   await expect.poll(async()=>(await f.trade(id)).state).toBe("cancelling");
   if(makerRole==="buyer"){
    await close(buyerContext);seller=await reopen(sellerContext,id);
    await confirmTradeAction(seller,agreement);
   }else{
    await close(sellerContext);buyer=await reopen(buyerContext,id);
    await confirmTradeAction(buyer,agreement);
    await expect.poll(async()=>(await f.trade(id)).state).toBe("refunding");
    // The seller's worker can finish the return during unlock, before the
    // active trade list opens. Let it settle without opening the room.
    await close(buyerContext);seller=await unlock(sellerContext);
   }
  }else{
   // Interrupt the wallet after dispatch or drop the entire combined reply.
   // The buyer is already offline in both runs.
   const crash=makerRole==="buyer";
   let dropped=false,started=false;
   const attempts:components["schemas"]["WriterExecution"][]=[];
   stop=f.serviceHook(async(request,phase)=>{
    if(makerRole==="buyer"&&request.operation==="chat"&&phase==="request"){
     await f.fulfillService(request,503,{code:"unavailable",message:"Fixture conversation unavailable."});
     return false;
    }
    if(request.operation==="execute"){
     const execution=JSON.parse(request.payload),c=execution.authorization.command;
     if(c.phase!=="finalize"||c.scope?.trade_id!==id)return;
     if(phase==="request")attempts.push(execution);
     if(phase==="reply"){dropped=true;return false;}
    }
   });
   if(makerRole==="buyer"){
    await close(sellerContext);seller=await reopen(sellerContext,id);
    await expect(seller.getByText("Could not refresh the conversation. Retrying automatically.")).toBeVisible();
   }
   const before=f.calls.finalizeArk,submitted=f.calls.submitArk,firstCall=f.serviceCalls.length;
   const gate=new Promise<void>(resolve=>{resumeFinalize=resolve;});
   holdFinalize=()=>{started=true;return gate;};
   await confirmTradeAction(seller,"Release Bitcoin");
   await expect.poll(()=>started,{timeout:30000}).toBe(true);
   const pending=await f.trade(id),terms=details(pending);
   expect(pending.state).toBe("releasing");
   const sent=attempts[0],writer=sent.authorization.command,operation=writer.operation_id;
   const prep=sent.preparation!.command,complete=sent.completion!.command,commands=[prep,complete];
   expect(prep).toMatchObject({trade_id:id,actor:writer.scope!.actor,action:"prepared"});
   expect(complete).toMatchObject({trade_id:id,actor:prep.actor,action:"complete",expected_revision:pending.revision});
   expect(BigInt(prep.expected_revision)+1n).toBe(BigInt(pending.revision));
   expect(JSON.parse(complete.payload)).toEqual({generation:terms.generation,operation});
   expect(JSON.parse(prep.payload)).toEqual({generation:terms.generation,operation,preparation:terms.preparation});
   expect(terms.preparation!.checkpoints).toEqual(JSON.parse(sent.payload).finalCheckpointTxs);
   const committed=await payoutCommands(seller,commands);
   expect(committed.map(row=>row.id)).toEqual(commands.map(command=>command.command_id));
   expect(committed[1].status).toBe("pending");
   await expect(seller.locator("#trade-next-action")).toHaveText("Sending Bitcoin to the buyer…");
   await expect(seller.locator("[data-trade-id]").getByRole("progressbar")).toHaveAttribute("aria-valuetext","Step 2 of 2");
   await expect(seller.getByText("Bitcoin received.",{exact:true})).toHaveCount(0);
   expect(f.calls.finalizeArk).toBe(before);
   if(crash)await close(sellerContext);
   resumeFinalize!();
   await expect.poll(()=>dropped,{timeout:15000}).toBe(true);
   if(!crash)await close(sellerContext);
   expect(pages.size).toBe(0);
   await expect.poll(async()=>(await f.trade(id)).state,{timeout:15000}).toBe("completed");
   await f.pauseService();stop();await f.resumeService();
   const receipts=await Promise.all(commands.map(c=>f.commandResult(c)));
   expect(receipts.map(r=>r.command_id)).toEqual(commands.map(c=>c.command_id));
   expect(receipts.map(r=>r.trade.state)).toEqual(["releasing","completed"]);
   seller=await unlock(sellerContext);
   await openSavedTrade(seller,id,true);
   await expect.poll(()=>payoutCommands(seller,commands),{timeout:30000}).toEqual(
    receipts.map(r=>({id:r.command_id,status:"done",receipt:r.command_id,revision:r.trade.revision})));
   expect(new Set(attempts.map(attempt=>JSON.stringify([attempt.preparation,attempt.completion]))).size).toBe(1);
   expect(f.serviceCalls.slice(firstCall).filter(call=>call.operation==="command"&&["prepared","complete"].includes(call.action??""))).toEqual([]);
   expect(f.calls.finalizeArk).toBe(before+1);
   expect(f.calls.submitArk).toBe(submitted+1);
  }
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:45000}).toBe(outcome==="refund"?"refunded":"completed");
  if(outcome==="refund"&&makerRole==="seller"){
   await openSavedTrade(seller,id,true);
   await expect(seller.locator(".trade-actions .receipt")).toBeVisible();
  }
  const final=await f.trade(id),d=details(final),operation=financialPSBT(d.released!.signedArkTx).id;
  expect(d.preparation!.response.arkTxid).toBe(operation);
  await uiCapture(seller,`async-trades/${makerRole}-${outcome}`,"executor-completed",true);
  await close(sellerContext);
  const before={submit:f.calls.submitArk,finalize:f.calls.finalizeArk};
  // Reopening recovers in the worker before a historical receipt is selected.
  buyer=await unlock(buyerContext);
  await recipientRecovered(buyer,phrases.get(buyerContext)!,operation);await close(buyerContext);
  fresh=await browser.newContext();
  const recipient=track(await fresh.newPage());await recipient.goto(f.url);
  await restoreWallet(recipient,phrases.get(buyerContext)!);
  await recipientRecovered(recipient,phrases.get(buyerContext)!,operation);await openSavedTrade(recipient,id,true);
  await expect(recipient.locator(".trade-actions .receipt")).toBeVisible();
  if(outcome==="release")await expect(recipient.locator(".receipt h3")).toHaveText("Bitcoin received.");
  expect({submit:f.calls.submitArk,finalize:f.calls.finalizeArk}).toEqual(before);
  await expect(recipient.getByRole("button",{name:/Send to (Bitcoin|Lightning)/})).toHaveCount(0);
  if(walletOnly){
   const allocation=f.coins.find(coin=>coin.outpoint.txid===operation&&coin.outpoint.vout===0)!;
   expect(allocation.isSpent).toBe(false);
   await recipient.setViewportSize({width:390,height:844});
   await recipient.getByRole("button",{name:"Open wallet",exact:true}).click();
   await expect(recipient.locator("[data-wallet-balance]")).toContainText(Number(allocation.amount).toLocaleString("en-US"));
   const destination=(await OnchainWallet.create(SingleKey.fromRandomBytes(),"mutinynet",arkOnly)).address;
   await recipient.getByRole("button",{name:"Send",exact:true}).click();
   await recipient.getByLabel("Recipient",{exact:true}).fill(destination);
   const panel=recipient.getByRole("region",{name:"Bitcoin withdrawal",exact:true});
   await panel.getByLabel("Send all available Ark funds").check();
   f.info.fees.intentFee.offchainInput="100.0";
   await panel.getByRole("button",{name:"Review Bitcoin withdrawal",exact:true}).click();
   const review=panel.getByLabel("Bitcoin withdrawal review");
   await expect(review).toContainText(destination);
   await expect(review).toContainText("100 sats");
   expect(f.calls.register).toBe(1);
   await panel.getByRole("button",{name:/Send .* sats to Bitcoin/}).click();
   await expect(panel.getByText("Bitcoin withdrawal confirmed",{exact:true})).toBeVisible({timeout:30000});
   const proof=financialPSBT(f.registration!.proof);
   expect(proof.inputsLength).toBe(2);
   expect(hex(proof.getInput(1).txid!)).toBe(operation);
   expect(proof.getInput(1).index).toBe(0);
   expect(hex(proof.getOutput(0).script!)).toBe(withdrawalScript(destination));
   expect(proof.getOutput(0).amount).toBe(BigInt(allocation.amount)-100n);
   expect({register:f.calls.register,finalize:f.calls.finalize,abort:f.calls.abort}).toEqual({register:2,finalize:2,abort:0});
  }
  await uiCapture(recipient,`async-trades/${makerRole}-${outcome}`,"fresh-recipient",true);expect(errors).toEqual([]);
 }finally{resumeFinalize?.();stop();await fresh?.close();for(const context of contexts)await context.close();await f.close();}
});

for(const executor of ["seller","buyer"] as const)test(`Ark ruling progresses with its other recipient absent${executor==="buyer"?" outside recent history":""}`,async({browser})=>{
 // The history variant first publishes and withdraws ten additional offers.
 const priorOffers=executor==="buyer"?10:0;
 test.setTimeout(300000+priorOffers*30000);
 const f=await boardingFixture({clockOffset:45-3*3600}),contexts=[await browser.newContext(),await browser.newContext(),await browser.newContext()];
 const trace=await observeMarketMessages(contexts[1]);
 let fresh:BrowserContext|undefined;
 try{
  const [maker,taker,arbiter]=await Promise.all(contexts.map(context=>context.newPage()));
  let phrase="";
  await setupParticipants([maker,taker],async page=>{
   await page.goto(f.url);
   const created=await createWallet(page);
   if(page===(executor==="buyer"?maker:taker))phrase=created;
   await connectWallet(page);await page.getByRole("button",{name:"Receive",exact:true}).click();
   const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);await page.keyboard.press("Escape");await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);
   await expect(page.locator("[data-wallet-balance]")).toContainText("300,000");await navigate(page,"Market");
  });
  const newer:string[]=[];
  for(let i=0;i<priorOffers;i++){
   await navigate(maker,"Market");await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
   await prepareOfferReview(maker,{role:"seller"});await confirmOffer(maker);await confirmTradeAction(maker,"Lock 5,000 sats and publish offer");
   const offer=await expectPublished(maker,f);
   newer.push(offer);
   await confirmTradeAction(maker,"Close offer");
   await expectOfferState(maker,f,offer,"withdrawn");
  }
  await navigate(maker,"Market");await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(maker,{role:"seller"});await confirmOffer(maker);await confirmTradeAction(maker,"Lock 5,000 sats and publish offer",{manualPairing:true});
  const id=await expectPublished(maker,f);
  await taker.locator(`[data-offer-id="${id}"]`).click();await takeOffer(taker);
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000,message:"The coordinator admitted the funded take"}).toBe("matched");
  await confirmTradeAction(maker,/^Lock [\d,]+ sats$/);
  try{await expect(taker.getByRole("region",{name:"Chat",exact:true})).toBeVisible({timeout:30000});}
  catch(error){await test.info().attach("ruling-readiness",{body:JSON.stringify({state:(await f.trade(id)).state,calls:f.calls,trace:await trace(taker)}),contentType:"application/json"});throw error;}
  // Chat can open while the trade is still matched, before the disclosure exists.
  await expect(taker.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","funded",{timeout:30000});
  await confirmTradeAction(taker,"Open dispute");
  await expect.poll(async()=>(await f.trade(id)).state).toBe("disputed");
  await taker.getByLabel("Statement for the platform").fill("Please review the agreed payment and return each exact award.");
  await taker.getByRole("button",{name:"Send my statement",exact:true}).click();
  await expect(taker.getByRole("heading",{name:"Statement received",exact:true})).toBeVisible();
  await submitStatementWithoutChat(maker,"Please review the agreed payment before allocating the deposits.");
  await (executor==="seller"?taker:maker).close();
  await arbiter.goto(f.adminURL);await loginFixtureAdmin(arbiter,f.arbiterKey);
  await arbiter.getByLabel("Trade ID",{exact:true}).fill(id);await arbiter.getByRole("button",{name:"Review submissions",exact:true}).click();
  await reviewRuling(arbiter,{buyer:45,seller:50,arbiter:5},"either");await arbiter.getByRole("dialog").getByRole("button",{name:"Confirm ruling",exact:true}).click();
  await expect.poll(async()=>details(await f.trade(id)).ruling,{timeout:30000,message:"Coordinator recorded the ruling"}).toBeDefined();
  await expect(arbiter.getByRole("heading",{name:"Exact ruling saved.",exact:true})).toBeVisible();
  const executing=executor==="seller"?maker:taker;
  await expect(executing.getByRole("button",{name:"Approve dispute payment",exact:true})).toBeEnabled();await executing.getByRole("button",{name:"Approve dispute payment",exact:true}).click();await executing.getByRole("dialog").getByRole("button",{name:"Confirm dispute payment",exact:true}).click();
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("resolved");await executing.close();
  const final=await f.trade(id),operation=financialPSBT(details(final).released!.signedArkTx).id,before={submit:f.calls.submitArk,finalize:f.calls.finalizeArk};
  const keys=deriveKeys(phrase);
  try{if(newer.length){const recent=await f.recentTrades(newer,keys.coordinationPublicKey);expect(recent.trades.map(row=>row.id).sort()).toEqual(newer.sort());}}finally{keys.coordination.fill(0);keys.recovery.fill(0);keys.lifecycles.fill(0);}
  let fullReads=0,summaryReads=0,standingReads=0,effects=0;
  f.serviceHook(async(request,phase)=>{
   if(phase!=="request")return;
   const input=JSON.parse(request.payload);
   if(request.operation==="execute"||request.operation==="command"&&["payout","release","accept_ruling","cancel","refund","cancel_early","return_cancelled"].includes(input.command.action))effects++;
   if(request.operation==="trade"&&input.id===id){
    if(input.standing_actor)standingReads++;
    else if(input.summary)summaryReads++;
    else fullReads++;
   }
  });
  fresh=await browser.newContext();
  if(newer.length)await observeWallet(fresh);
  const recipient=await fresh.newPage();await recipient.goto(f.url);await restoreWallet(recipient,phrase);
  // Outside recent history, measure discovery separately from validating
  // and saving the payout. A missing full read cannot produce a receipt.
  const restored=Date.now();
  if(newer.length){
   // Unlock returns before the worker imports the whole account archive.
   await expect.poll(async()=>(await walletState(recipient))?.marketRecoveryRequired,
    {timeout:60000,message:"Restore the signed trade history"}).toBe(false);
   await expect.poll(()=>fullReads,{timeout:30000,message:"Discover the ruling outside recent history"}).toBe(1);
  }
  const discovered=Date.now();
  const retained=await recipientRecovered(recipient,phrase,operation),preparation=details(final).preparation!;
  expect(sameRecoveryValue(retained.payload.request,{arkTxid:operation,finalCheckpointTxs:preparation.checkpoints})&&sameRecoveryValue(retained.payload.response,preparation.response)).toBe(true);
  if(newer.length){
   console.info(JSON.stringify({fixture:"recipient recovery",discoveryMs:discovered-restored,receiptMs:Date.now()-discovered}));
   expect(fullReads,`recipient restore read counts ${JSON.stringify({fullReads,summaryReads,standingReads})}`).toBe(1);
   // An authenticated full reply can win the race against summary discovery.
   // The read-owner fixture forces summary discovery without pending work.
   expect(summaryReads).toBeLessThanOrEqual(1);
  }
  const summariesBeforeReopen=summaryReads;
  await recipient.reload();await unlockWallet(recipient);const reopened=await recipientRecovered(recipient,phrase,operation);expect(reopened.event).toBe(retained.event);
  if(newer.length){
   // The existing local receipt is available before history discovery on
   // reopen. Give the summary the same budget as the initial discovery.
   await expect.poll(()=>summaryReads,{timeout:30000,message:"Rediscover the settled trade from its summary"}).toBe(summariesBeforeReopen+1);
   expect(fullReads).toBe(1);
  }
  expect(effects).toBe(0);await openSavedTrade(recipient,id,true);
  await expect(recipient.locator(".trade-actions .receipt")).toContainText(executor==="buyer"?"55,000 sats":"49,500 sats");
  expect({submit:f.calls.submitArk,finalize:f.calls.finalizeArk}).toEqual(before);await uiCapture(recipient,"async-trades/ruling","fresh-recipient",true);
 }finally{await fresh?.close();for(const context of contexts)await context.close();await f.close();}
});
