import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {routeExecutor} from "./executor-fixture";
import {interruptApproval,receiveArkAddress,createWallet,unlockWallet,connectWallet,restoreWallet,createConnectedWallet,expectPublished} from "./helpers";
import {navigate,confirmOffer,prepareOfferReview,confirmTradeAction,openDisclosure,openSavedTrade} from "../../scripts/live-browser";
import {uiCapture,uiReflow} from "./ui-review";
import {deriveKeys} from "../src/wallet/keys";
import {ESCROW_RESERVE} from "../src/trade/payment-timing";

test("a seller with only the deposit can publish and choose manual funding in Advanced",async({page})=>{
 const f=await boardingFixture();
 try{
  await page.goto(f.url);await createConnectedWallet(page);
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
  await page.keyboard.press("Escape");
  await f.fundVirtual(ArkAddress.decode(address).pkScript,5000);
  await expect(page.locator("[data-wallet-balance]")).toContainText("5,000");
  await navigate(page,"Market");
  await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page,{role:"seller"});await confirmOffer(page);
  await page.getByRole("button",{name:"Lock 5,000 sats and publish offer",exact:true}).click();
  const dialog=page.getByRole("dialog");
  await expect(dialog.getByRole("button",{name:"Lock 5,000 sats to escrow",exact:true})).toBeEnabled();
  await expect(dialog).not.toContainText("Top up");
  const explanation=dialog.getByText(/Your sale funds stay spendable/);
  await expect(explanation).toBeHidden();
  await openDisclosure(page,"Advanced");
  await expect(explanation).toBeVisible();
  await expect(explanation).toContainText("fund the sale manually within 3h of a match");
  const manual=dialog.getByRole("checkbox",{name:"Manual funding",exact:true});
  await expect(manual).not.toBeChecked();
  await manual.check();
  await expect(manual).toBeChecked();
  await expect(explanation).toBeHidden();
  await expect(dialog).toContainText("Fund the sale manually");
  await dialog.getByRole("button",{name:"Lock 5,000 sats to escrow",exact:true}).click();
  const id=await expectPublished(page,f);
  expect(JSON.parse((await f.trade(id)).details!).offlinePairing).toBeUndefined();
 }finally{await f.close();}
});

for(const maker of ["buyer","seller"] as const)test(`offer availability keeps the exact bond through reload, restore and paused withdrawal: ${maker}`,async({browser})=>{
 test.setTimeout(180000);
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:maker==="buyer"?1440:390,height:900},reducedMotion:"reduce"}),page=await context.newPage();
 const otherContext=await browser.newContext(),other=await otherContext.newPage();
 async function fund(wallet:typeof page,extraOutputs=0){
  await wallet.goto(f.url);
  const phrase=await createWallet(wallet);
  await connectWallet(wallet);await navigate(wallet,"Home");
  await wallet.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await wallet.locator("[data-receive-code]").textContent())!);
  await wallet.keyboard.press("Escape");
  await f.fundVirtual(ArkAddress.decode(address).pkScript,250000,extraOutputs);
  await expect(wallet.locator("[data-wallet-balance]")).toContainText("250,000");
  return phrase;
 }
 try{
  const phrase=await fund(page,1200);
  await navigate(page,"Market");await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(page,{role:maker});
  await confirmOffer(page);
  await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
  const room=page.locator("[data-trade-state]"),id=await expectPublished(page,f);
  const before=await f.trade(id),locked=JSON.parse(before.details!).locks;
  if(maker==="seller")expect(JSON.parse(before.details!).offlinePairing).toEqual({limitSats:"110000",joint:true});
  await fund(other);await navigate(other,"Market");await expect(other.locator(`[data-offer-id="${id}"]`)).toBeVisible();
  await other.locator(`[data-offer-id="${id}"]`).click();
  const accept=other.getByRole("button",{name:`Lock ${maker==="buyer"?"105,000":"5,000"} sats and accept offer`,exact:true});
  await expect(accept).toBeEnabled();
  // Leave the seller's full contribution open for review as the offer goes
  // private. No confirmation from this review can reach the wallet.
  if(maker==="buyer"){
   await accept.click();
   await expect(other.getByRole("dialog").getByRole("button",{name:"Lock 105,000 sats to escrow"})).toBeEnabled();
  }
  const effects={submit:f.calls.submitArk,finalize:f.calls.finalizeArk,register:f.calls.register},calls:string[]=[];
  const stop=f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="command"){const action=JSON.parse(request.payload).command.action;if(["pause","resume"].includes(action))calls.push(action);}});
  const held=f.holdVtxoReadAfter(0);
  await navigate(page,"Settings");await openDisclosure(page,"Payment recovery details");
  await page.getByRole("button",{name:"Renew expiring Ark funds",exact:true}).click();await held.entered;
  await navigate(page,"Trades");
  await page.getByRole("button",{name:"Back to your trades",exact:true}).click();
  const own=page.locator(`[data-owned-offer="${id}"]`);
  const coordinatorReads=f.calls.coordinatorVtxos;
  const started=performance.now();
  try{
   await page.getByRole("button",{name:"Pause offer",exact:true}).focus();await page.keyboard.press("Enter");
   await expect(own).toContainText("Paused · Hidden from the market");
   await expect(own.getByRole("button",{name:"Resume offer",exact:true})).toBeFocused();
  }
  finally{held.release();}
  console.info(JSON.stringify({fixture:"pause with SDK read held",maker,elapsedMs:performance.now()-started,extraArkSubmissions:f.calls.submitArk-effects.submit,extraBatchRegistrations:f.calls.register-effects.register,extraCoordinatorVtxoReads:f.calls.coordinatorVtxos-coordinatorReads}));
  expect(f.calls.coordinatorVtxos).toBe(coordinatorReads);
  expect({submit:f.calls.submitArk,finalize:f.calls.finalizeArk,register:f.calls.register}).toEqual(effects);expect(calls).toEqual(["pause"]);
  if(maker==="buyer"){
   await expect(other.getByText("This offer is no longer available.",{exact:true})).toBeVisible();
   await expect(other.getByRole("dialog")).toHaveCount(0);
   expect(f.serviceCalls.some(call=>call.trade===id&&call.takePhase==="prepare")).toBe(false);
  }
  await expect(other.getByRole("button",{name:/^Lock [\d,]+ sats and accept offer$/})).toHaveCount(0);
  await expect(other.getByRole("button",{name:/^Receive [\d,]+ sats$/})).toHaveCount(0);
  await expect(own).toContainText("5,000 sats locked");
  await own.getByRole("button",{name:"Open offer",exact:true}).click();
  await page.getByRole("button",{name:"Back to your trades",exact:true}).click();

  await expect(own).toContainText("Paused · Hidden from the market");
  await uiCapture(page,"offer-availability",`${maker}-paused`,true);await uiReflow(page,"offer-availability",`${maker}-management`);
  await page.reload();await unlockWallet(page,false);await navigate(page,"Trades");
  await expect(own).toContainText("Paused · Hidden from the market");
  if(maker==="buyer"){
   await own.getByRole("button",{name:"Open offer",exact:true}).click();
   await page.reload();
   await expect(room).toHaveAttribute("data-trade-id",id);
   await expect(room).toHaveAttribute("data-trade-state","paused");
   await expect(page.getByLabel("Wallet password",{exact:true})).toBeHidden();
   await page.getByRole("button",{name:"Lock wallet",exact:true}).first().click();
   await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
   await unlockWallet(page,false);
   await expect(room).toHaveAttribute("data-trade-id",id);
   await page.getByRole("button",{name:"Back to your trades",exact:true}).click();
  }
  let dropResumedReply=false;
  const resumeBodies:string[]=[],resumeRequests:string[]=[],resumes=f.serviceHook(async(request,phase)=>{
   if(!["command","receipt"].includes(request.operation))return;
   const signed=JSON.parse(request.payload);if(signed.command?.action!=="resume")return;
   if(phase==="request"&&request.operation==="command"){resumeBodies.push(request.payload);resumeRequests.push(request.id);}
   if(phase==="reply"&&dropResumedReply)return false;
  });
  f.vtxoOutage(true);
  try{
   await own.getByRole("button",{name:"Resume offer",exact:true}).click();
   await expect(own).toContainText("This offer could not be resumed.");
   expect((await f.trade(id)).state).toBe("paused");
  }finally{f.vtxoOutage(false);}
  dropResumedReply=true;
  await own.getByRole("button",{name:"Resume offer",exact:true}).click();
  await expect.poll(async()=>(await f.trade(id)).state).toBe("listed");
  await page.reload();dropResumedReply=false;
  await unlockWallet(page,false);await navigate(page,"Trades");
  await expect(own.locator(".offer-state")).toContainText("Listed");
  await expect(own.getByRole("button",{name:"Pause offer",exact:true})).toHaveCount(0);
  await own.getByRole("button",{name:"Check saved result",exact:true}).click();
  await expect(own.getByRole("button",{name:"Pause offer",exact:true})).toBeVisible();resumes();
  expect(new Set(resumeBodies).size).toBe(1);expect(new Set(resumeRequests).size).toBe(2);
  if(maker==="buyer"){
   await expect(accept).toBeEnabled({timeout:15000});
   await expect(other.getByRole("dialog")).toHaveCount(0);
  }
  await navigate(other,"Market");await expect(other.locator(`[data-offer-id="${id}"]`)).toBeVisible();
  let drop=true;
  const retried:string[]=[],lose=f.serviceHook(async(request,phase)=>{
   if(!["command","receipt"].includes(request.operation))return;
   const signed=JSON.parse(request.payload);
   if(signed.command?.action!=="pause")return;
   if(phase==="request")retried.push(JSON.stringify(signed));
   if(phase==="reply"&&drop)return false;
  });
  await own.getByRole("button",{name:"Pause offer",exact:true}).click();
  await expect.poll(async()=>(await f.trade(id)).state).toBe("paused");
  await page.reload();drop=false;
  await unlockWallet(page,false);await navigate(page,"Trades");
  await expect(own).toContainText("Paused · Hidden from the market");
  await own.getByRole("button",{name:"Check saved result",exact:true}).click();
  await expect(own.getByRole("button",{name:"Resume offer",exact:true})).toBeVisible();
  expect(retried.length).toBeGreaterThanOrEqual(2);expect(new Set(retried).size).toBe(1);
  lose();stop();
  // Release the sole writer before restoring the same account on fresh storage.
  await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
  const owner=deriveKeys(phrase);
  try{await f.expireWriter(owner.coordinationPublicKey,{trade_id:id,generation:JSON.parse(before.details!).generation});}
  finally{owner.coordination.fill(0);owner.recovery.fill(0);owner.lifecycles.fill(0);}
  const restoredContext=await browser.newContext(),restored=await restoredContext.newPage();
  try{
   await restored.goto(f.url);await restoreWallet(restored,phrase);await navigate(restored,"Trades");
   const saved=restored.locator(`[data-owned-offer="${id}"]`);await expect(saved).toContainText("Paused · Hidden from the market",{timeout:30000});
   expect(JSON.parse((await f.trade(id)).details!).locks).toEqual(locked);
   await saved.getByRole("button",{name:"Close offer",exact:true}).click();await expect(restored.getByRole("dialog")).toContainText("5,000");
   await restored.getByRole("dialog").getByRole("button",{name:"Close offer",exact:true}).click();
   try{await expect(restored.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","withdrawn",{timeout:30000});}
   catch(error){console.info(JSON.stringify({fixture:"paused withdrawal",alerts:await restored.getByRole("alert").allTextContents(),actions:f.serviceCalls.slice(-10).map(row=>({operation:row.operation,action:row.action}))}));throw error;}
   await expect(restored.locator(".receipt")).toContainText(/Deposit returned\s*5,000 sats/);await expect(restored.locator(".receipt")).toContainText(/Fee\s*0 sats/);
   expect((await f.trade(id)).state).toBe("withdrawn");await uiCapture(restored,"offer-availability",`${maker}-withdrawn`,true);
  }finally{await restoredContext.close();}
 }finally{await context.close();await otherContext.close();await f.close();}
});

test("short funded listing stays private and returns its bond through lost publish and withdrawal replies",async({browser})=>{
 test.setTimeout(120000);
 let lock:{txid:string;vout:number}|undefined;
 const f=await boardingFixture({afterArkFinalize(txid){
   if(txid!==lock?.txid)return;
   const coin=f.coins.find(v=>v.outpoint.txid===txid&&v.outpoint.vout===lock!.vout)!;
   coin.expiresAt=String(Math.floor(Date.now()/1000)+3600);
 }}),context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();
 try{
  await page.goto(f.url);await createWallet(page);await connectWallet(page);
  f.info.fees.intentFee.offchainInput="100.0";
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);await page.keyboard.press("Escape");
  f.quietHints(true);
  await f.fundVirtual(ArkAddress.decode(address).pkScript,250000);
  f.coins[0].expiresAt=String(Math.floor(Date.now()/1000)+ESCROW_RESERVE+7*86400+10800+1320*60);
  f.quietHints(false);f.hint();
  await expect(page.locator("[data-wallet-balance]")).toContainText("250,000");
  await navigate(page,"Market");await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page,{role:"buyer",method:"Cash deposit at a bank",contractDescription:"Bring the reference number."});
  const wizard=page.getByRole("dialog");
  await wizard.getByRole("button",{name:"Back",exact:true}).click();
  await wizard.getByText("Change timing",{exact:true}).click();
  await wizard.getByRole("slider",{name:"Cash deposit at a bank"}).press("End");
  await wizard.getByRole("button",{name:"Continue",exact:true}).click();
  await confirmOffer(page);
  const room=page.locator("[data-trade-state]"),original=(await room.getAttribute("data-trade-id"))!;
  const before=await f.trade(original);
  await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
  await expect(page.getByText("List for 21 hours instead? You can keep the full chat time.")).toBeVisible();
  expect(f.calls.submitArk).toBe(0);
  await uiCapture(page,"publish-timing","shorter-listing");
  await page.getByRole("button",{name:"Edit timing",exact:true}).click();
  const editor=page.getByRole("dialog");
  await editor.getByRole("button",{name:"Review changes",exact:true}).click();
  await expect(editor.locator(".offer-review-timing").filter({hasText:"24h"})).toBeVisible();
  await expect(editor).toContainText("168h");
  await page.keyboard.press("Escape");
  expect(JSON.parse((await f.trade(original)).details!).discardedAt).toBeFalsy();
  await page.getByRole("button",{name:"Review 21-hour listing"}).click();
  const dialog=page.getByRole("dialog");
  await expect(dialog).toContainText("Bring the reference number.");
  await uiCapture(page,"publish-timing","timing-review");
  const reviewTime=Date.now();
  await page.clock.setFixedTime(new Date(reviewTime+16*60_000));
  await dialog.getByRole("button",{name:"Save revised draft"}).click();
  await expect(dialog).toContainText("exchange rate expired");
  expect(JSON.parse((await f.trade(original)).details!).discardedAt).toBeFalsy();
  expect(f.calls.submitArk).toBe(0);
  await page.clock.setFixedTime(new Date());
  await dialog.getByRole("button",{name:"Update rate",exact:true}).click();
  const refuseDiscard=f.serviceHook(async(request,phase)=>{
    if(phase==="request"&&request.operation==="command"&&JSON.parse(request.payload).command.action==="discard"){
      await f.fulfillService(request,503,{code:"unavailable",message:"private discard details"});
      return false;
    }
  });
  await dialog.getByRole("button",{name:"Save revised draft"}).click();
  await expect(dialog).toContainText("The trade service is temporarily unavailable.");
  await expect(dialog).not.toContainText("private discard details");
  expect(JSON.parse((await f.trade(original)).details!).discardedAt).toBeFalsy();
  expect(f.calls.submitArk).toBe(0);
  refuseDiscard();
  await dialog.getByRole("button",{name:"Save revised draft"}).click();
  await expect(dialog).toHaveCount(0);
  await expect(room).not.toHaveAttribute("data-trade-id",original);
  const id=(await room.getAttribute("data-trade-id"))!;
  const revised=await f.trade(id),revisedTerms=JSON.parse(revised.details!);
  expect(JSON.parse((await f.trade(original)).details!).discardedAt).toBeTruthy();
  expect(revisedTerms.publicDuration).toBe(21*3600);
  expect(revised.trade_window).toBe(before.trade_window);
  expect(revised.maximum_fiat_minor).toBe(before.maximum_fiat_minor);
  expect(revisedTerms.contractDescription).toBe("Bring the reference number.");
  expect(f.calls.submitArk).toBe(0);
  const stop=f.serviceHook(async(request,phase)=>{
    if(request.operation!=="execute")return;
    const execution=JSON.parse(request.payload);
    if(execution.authorization.command.phase!=="finalize")return;
    const command=execution.completion?.command;
    if(command?.action!=="publish")return;
    if(phase==="reply")return false;
    if(phase==="request")lock=JSON.parse(command.payload).locks[0];
  });
  await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
  await expect.poll(async()=>(await f.trade(id)).state).toBe("paused");
  const record=JSON.parse((await f.trade(id)).details!);
  expect(record.publicUntil).toBeUndefined();expect(record.locks).toHaveLength(1);expect(f.calls.submitArk).toBe(1);
  expect(f.calls.register).toBe(0);f.bitcoinOutage(false);
  await page.reload();stop();await unlockWallet(page,false);
  await openSavedTrade(page,id);
  await expect(room).toHaveAttribute("data-trade-state","paused");
  await expect(page.getByText(/Offer wasn't published/)).toBeVisible();
  await expect(page.getByRole("button",{name:"Resume offer"})).toHaveCount(0);
  // A hidden room can otherwise win the reload race and mask a missing
  // background return. Keep the room unloaded until the wallet finishes it.
  let releaseRoom!:()=>void;
  const heldRoom=new Promise<void>(resolve=>{releaseRoom=resolve;});
  await page.route("**/assets/TradeRoom-*.js",async route=>{await heldRoom;await route.continue();});
  let oneWithdrawal:()=>void;
  try{
    oneWithdrawal=await interruptApproval(f,id,page,"withdraw",()=>confirmTradeAction(page,"Close offer"));
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("withdrawn");
  }finally{releaseRoom();}
  await openSavedTrade(page,id,true);
  await expect(room).toHaveAttribute("data-trade-state","withdrawn");
  oneWithdrawal();
  await expect(page.locator(".receipt")).toContainText(/Deposit returned\s*5,000 sats/);
  await navigate(page,"Home");
  await expect(page.locator("[data-wallet-balance]")).toContainText("250,000");
  expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);
 }finally{await context.close();await f.close();}
});

for(const [days,batchDays] of [[7,7],[30,30],[10,30]] as const)test(`seven-day cash deposit chat with a ${days}-day deposit and ${batchDays}-day renewal`,async({browser})=>{
 // Wallet setup and offer review can consume most of the default 30s.
 // Keep the listing deadline below independent of that setup.
 test.setTimeout(60000);
 const f=await boardingFixture({fundingLifetime:batchDays*86400}),context=await browser.newContext(),page=await context.newPage();
 f.setNextBatchExpiry(batchDays*86400);
 try{
  await page.goto(f.url);await createConnectedWallet(page);
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
  await page.keyboard.press("Escape");
  f.quietHints(true);
  await f.fundVirtual(ArkAddress.decode(address).pkScript,250000);
  f.coins[0].expiresAt=String(Math.floor(Date.now()/1000)+days*86400);
  f.quietHints(false);f.hint();
  await expect(page.locator("[data-wallet-balance]")).toContainText("250,000");
  await navigate(page,"Market");
  await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page,{role:"buyer",method:"Cash deposit at a bank"});
  const dialog=page.getByRole("dialog");
  await dialog.getByRole("button",{name:"Back",exact:true}).click();
  await dialog.getByText("Change timing",{exact:true}).click();
  await dialog.getByRole("slider",{name:"Cash deposit at a bank"}).press("End");
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await expect(dialog).toContainText("168h");
  await expect(dialog).not.toContainText("requires a free renewal");
  await confirmOffer(page);
  await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
  if(batchDays===7){
    await expect(page.getByRole("button",{name:"Review shorter payment window"})).toBeVisible();
    expect(f.calls.submitArk).toBe(0);
  }else{
    await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","listed",{timeout:15000});
    expect(f.calls.submitArk).toBe(1);
    expect(f.calls.register).toBe(days===batchDays?0:1);
  }
 }finally{await context.close();await f.close();}
});

test("a Wise offer renews an executor-managed deposit and publishes once",async({browser})=>{
 test.setTimeout(60000);
 const f=await boardingFixture({executor:true}),context=await browser.newContext();
 try{
  const executor=await routeExecutor(context,f.url+"/executor",f.info.signerPubkey);
  const page=await context.newPage();
  await page.goto(f.url);await createConnectedWallet(page);
  await expect.poll(()=>executor.attempts.length).toBeGreaterThan(0);
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const code=page.locator("[data-receive-code]").first();
  await expect(code).toContainText(executor.attempts.at(-1)!.address);
  const address=receiveArkAddress((await code.textContent())!);
  await page.keyboard.press("Escape");
  f.quietHints(true);
  const id=await f.fundVirtual(ArkAddress.decode(address).pkScript,250000);
  f.coins.find(c=>c.outpoint.txid===id)!.expiresAt=String(Math.floor(Date.now()/1000)+84*3600);
  f.setNextBatchExpiry(7*86400);f.quietHints(false);f.hint();
  await expect(page.locator("[data-wallet-balance]")).toContainText("250,000");
  await navigate(page,"Market");
  await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page,{role:"buyer",method:"Wise"});
  await confirmOffer(page);await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","listed",{timeout:20000});
  expect(f.calls.register).toBe(1);
  expect(f.calls.submitArk).toBe(1);
  expect(f.calls.finalizeArk).toBe(1);
 }finally{await context.close();await f.close();}
});
