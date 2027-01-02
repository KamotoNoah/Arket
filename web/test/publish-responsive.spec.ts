import {expectOfferState,expectPublished,restoreWallet,spendRestoredBalance,receiveArkAddress,createWallet,connectWallet,unlockWallet} from "./helpers";
import {
  reviewFundedTake,confirmFundedTake,takeOffer,navigate,prepareOfferReview,confirmOffer,
  confirmTradeAction,openSavedTrade,selectManualPairing,
} from "../../scripts/live-browser";
import {test,expect,type Page} from '@playwright/test';
import {ArkAddress} from '@arkade-os/sdk';
import {boardingFixture} from './boarding-fixture';
import {relayFixture} from './relay-fixture';
import {uiCapture} from "./ui-review";
import {details} from '../src/trade/model';
import {observeWallet,walletState} from '../../scripts/live-lightning';

async function clickAt(page:Page,click:()=>Promise<void>){
 await page.evaluate(()=>document.addEventListener('click',()=>Object.assign(window,{approvalAt:Date.now()}),{once:true,capture:true}));
 await click();
 return page.evaluate(()=>(window as any).approvalAt as number);
}
async function approve(page:Page,name:string|RegExp,{manualPairing=false}={}){
 await page.getByRole('button',{name,exact:typeof name==='string'}).click();
 const dialog=page.getByRole('dialog');await expect(dialog).toBeVisible();
 if(manualPairing)await selectManualPairing(page);
 return clickAt(page,()=>dialog.getByRole('button',{name:/^(Lock [\d,]+ sats to escrow|Confirm and secure trade)$/}).click());
}
async function recording(page:Page){await page.evaluate(()=>(window as any).arketDiagnostics.stop());await page.evaluate(()=>(window as any).arketDiagnostics.start({seconds:180}));}
async function report(page:Page){const r=await page.evaluate(()=>(window as any).arketDiagnostics.stop());return {spans:r.workers.flatMap((w:any)=>w.spans??[]),timings:r.workers.map((w:any)=>w.timings)};}

for(const role of ['buyer','seller'] as const)test(`matched timing and confirmed stages: ${role} maker`,async({browser})=>{
 test.setTimeout(120000);
 const relays=await Promise.all([relayFixture(),relayFixture(),relayFixture()]);relays[2].rejectWrites=true;
 const f=await boardingFixture({recoveryRelays:relays.map(r=>r.url)}),contexts=await Promise.all([browser.newContext(),browser.newContext()]);
 await Promise.all(contexts.map(observeWallet));
 const pages=await Promise.all(contexts.map(c=>c.newPage()));let phase='setup';
 const trace:{phase:string;at:number;operation:string;action?:string;event:string}[]=[];
 f.serviceHook(async(request,event)=>{if(event==='request'||event==='reply'){const payload=JSON.parse(request.payload);trace.push({phase,at:Date.now(),operation:request.operation,action:payload.command?.action??payload.authorization?.command?.action,event});}});
 try{
  for(const page of pages){await page.goto(f.url+'/?diagnostics=1');await createWallet(page);await navigate(page,'Home');await connectWallet(page);
   await page.getByRole('button',{name:'Receive',exact:true}).click();const address=receiveArkAddress((await page.locator('[data-receive-code]').textContent())!);await page.keyboard.press('Escape');
   await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');await page.locator('.splash-layer').waitFor({state:'hidden'});await navigate(page,'Market');}
  const [maker,taker]=pages;
  await maker.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();
  phase='review';
  await prepareOfferReview(maker,{role});
  const preparation=()=>trace.filter(t=>t.phase==='review'&&t.event==='request'&&
    ['challenge','authorize','command','writer','execute'].includes(t.operation)).map(t=>t.action??t.operation);
  await expect.poll(preparation).toEqual(['challenge']);
  await confirmOffer(maker);
  await expect(maker.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','draft');
  expect(preparation()).toEqual(['challenge','authorize','draft']);
  const draft=await report(maker);
  expect(draft.timings.reduce((n:number,t:any)=>n+(t.tradeMemberAllocations??0),0)).toBe(1);
  await recording(maker);phase='publish';const publishedAt=await approve(maker,'Lock 5,000 sats and publish offer',{manualPairing:role==='seller'});
  const room=maker.locator('[data-trade-state]');
  await expect(room).toHaveAttribute('data-trade-state','listed',{timeout:30000});
  const publishMs=Number(await room.getAttribute("data-publish-to-listed-ms")),publish=await report(maker),id=(await maker.locator('[data-trade-id]').getAttribute('data-trade-id'))!;
  const publication=f.serviceCalls.filter(c=>c.trade===id&&(c.action==="funding"||c.action==="publish"));
  expect(publication.map(c=>[c.operation,c.action])).toEqual([["execute","funding"],["execute","publish"]]);
  expect(publishMs).toBeGreaterThan(0);
  expect(publishMs).toBeLessThanOrEqual(Date.now()-publishedAt+1);
  await taker.locator(`[data-offer-id="${id}"]`).click();
  await reviewFundedTake(taker);
  await recording(maker);await recording(taker);phase='accept';const acceptedAt=await clickAt(taker,()=>confirmFundedTake(taker));
  // Measure from the taker's approval, including for a seller maker who
  // has yet to approve the sale. Never attribute that wait to chat.
  const [contributionMs,chatReadyMs]=await Promise.all([
   expect.poll(async()=>details(await f.trade(id)).locks.length,{timeout:30000}).toBe(2).then(()=>Date.now()-acceptedAt),
   expect(taker.getByRole('region',{name:'Chat',exact:true})).toBeVisible({timeout:30000}).then(()=>Date.now()-acceptedAt),
  ]);
  const accept=await report(taker),makerAccept=await report(maker);
  expect(accept.timings.reduce((n:number,t:any)=>n+(t.tradeMemberAllocations??0),0)).toBeLessThanOrEqual(1);
  let lockedAt:number|undefined;
  if(role==='seller'){phase='secure trade';lockedAt=await approve(maker,/^Lock [\d,]+ sats$/);}
  const buyer=role==='buyer'?maker:taker,seller=role==='seller'?maker:taker;
  const paid=buyer.getByRole('button',{name:/^I've sent /});
  await expect(paid).toBeEnabled({timeout:30000});
  if(role==="buyer")await expect(buyer.getByRole("button",{name:"Copy payment amount"})).toBeVisible({timeout:30000});
  const readyAt=Date.now(),paymentReadyMs=readyAt-acceptedAt,lockToPaymentMs=lockedAt===undefined?undefined:readyAt-lockedAt;
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("funded");
  expect(details(await f.trade(id)).locks).toHaveLength(2);
  // Measure the first visible command feedback separately from funding.
  // A pending action never stands in for a confirmed match or usable escrow.
  const feedback=async(page:Page)=>Number(await page.locator("[data-trade-state]").getAttribute("data-feedback-ms"));
  const acceptFeedbackMs=await feedback(taker),lockFeedbackMs=role==="seller"?await feedback(maker):undefined;
  const matchRequests=trace.filter(t=>(t.phase==='accept'||t.phase==='secure trade')&&t.event==='request').length;
  phase='payment and release';
  await paid.click();
  const sentAt=await clickAt(buyer,()=>buyer.getByRole('button',{name:'Confirm payment sent',exact:true}).click());
  const reviewAt=await clickAt(seller,()=>seller.getByRole('button',{name:'Release Bitcoin',exact:true}).click());
  const sentToReleaseReviewMs=reviewAt-sentAt;
  const release=seller.getByRole('dialog').getByRole('button',{name:'Confirm payment and release'});
  const releaseAt=await clickAt(seller,()=>release.click());
  await expect.poll(async()=>Number((await walletState(buyer))?.availableSats),{timeout:30000}).toBeGreaterThan(300000);
  const releaseToBuyerBalanceMs=Date.now()-releaseAt;
  expect([f.calls.submitArk,f.calls.inlineArk,f.calls.finalizeArk]).toEqual(role==="buyer"?[3,1,2]:[4,0,4]);
  console.info(JSON.stringify({fixture:'publish responsiveness',role,acceptFeedbackMs,lockFeedbackMs,paymentReadyMs,lockToPaymentMs,sentToReleaseReviewMs,matchRequests,releaseToBuyerBalanceMs,publishMs,contributionMs,chatReadyMs,publishedAt,acceptedAt,trace:trace.filter(t=>t.phase!=='setup'),publish,accept,makerAccept,submits:f.calls.submitArk,finalizes:f.calls.finalizeArk,live:false}));
 }finally{await Promise.all(contexts.map(c=>c.close()));await f.close();await Promise.all(relays.map(r=>r.close()));}
});

function holdRequest(){
 let signal!:()=>void,release!:()=>void;
 const entered=new Promise<void>(resolve=>{signal=resolve;});
 const blocked=new Promise<void>(resolve=>{release=resolve;});
 return {entered,release,hold(){signal();return blocked;}};
}

test('buyer maker keeps trade terms in place while funds are secured',async({browser})=>{
 test.setTimeout(90000);
 const confirming=holdRequest();
 let taking=false;
 const f=await boardingFixture({beforeArkFinalize:async()=>{if(taking)await confirming.hold();}});
 const contexts=await Promise.all([browser.newContext({viewport:{width:1280,height:720}}),browser.newContext()]);
 const [maker,taker]=await Promise.all(contexts.map(c=>c.newPage()));
 const pairing=holdRequest(),payout=holdRequest(),openingChat=holdRequest(),writer=holdRequest(),fallback=holdRequest();
 let takerActor="",takerSession:string|undefined;
 let funding:ReturnType<typeof f.holdArkSubmit>|undefined;
 try{
  for(const page of [maker,taker]){
   await page.goto(f.url);await createWallet(page);await connectWallet(page);
   await page.getByRole('button',{name:'Receive',exact:true}).click();
   const address=receiveArkAddress((await page.locator('[data-receive-code]').textContent())!);await page.keyboard.press('Escape');
   await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);
   await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');
   await navigate(page,'Market');
  }
  await maker.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();
  await prepareOfferReview(maker,{role:'buyer'});await confirmOffer(maker);
  await confirmTradeAction(maker,'Lock 5,000 sats and publish offer',{manualPairing:true});
  const actions=maker.locator('[data-trade-state]');
  const id=await expectPublished(maker,f);
  f.serviceHook(async(request,phase)=>{
   if(phase==='request'&&request.operation==='take'){
    takerActor=JSON.parse(request.payload).signed?.command?.actor??takerActor;
    takerSession=request.session;
   }
   // Only the authenticated live match can supply the taker's winning
   // receipt while status and participant reads are both held back.
   if(phase==='reply'&&takerSession&&request.session===takerSession&&
     (request.operation==='take'&&JSON.parse(request.payload).phase==='status'||
      request.operation==='trade'&&JSON.parse(request.payload).id===id))await fallback.hold();
   if(phase==='reply'&&request.operation==='writer'&&takerActor){
    const {command}=JSON.parse(request.payload);
    if(command.action==='reconcile'&&command.scope?.actor===takerActor)await writer.hold();
   }
   if(phase!=='request')return;
   if(request.operation==='chat')await openingChat.hold();
   if(request.operation!=='command')return;
   const {action}=JSON.parse(request.payload).command;
   if(action==='pair_bond')await pairing.hold();
   if(action==='payout')await payout.hold();
  });
  await taker.locator(`[data-offer-id="${id}"]`).click();
  await reviewFundedTake(taker);
  funding=f.holdArkSubmit();await confirmFundedTake(taker);
  await funding.entered;await expect(actions).toHaveAttribute('data-trade-state','listed');
  expect((await f.trade(id)).taker).toBeUndefined();
  const chat=maker.getByRole('region',{name:'Chat',exact:true});
  const paid=maker.getByRole('button',{name:/^I've sent /});
  await expect(chat).toHaveCount(0);
  taking=true;
  funding.release();
  await test.step("Wait for the taker’s finalization",()=>confirming.entered,{timeout:15000});
  await expect(taker.locator('#trade-next-action')).toHaveText('Confirming your lock…');
  await expect(taker.locator('[data-trade-id]').getByRole('progressbar')).toHaveAttribute('aria-valuetext','Step 3 of 3');
  await expect(taker.getByRole('region',{name:'Chat',exact:true})).toHaveCount(0);
  confirming.release();
  await test.step("Wait for the taker’s writer reconciliation",()=>writer.entered,{timeout:15000});
  const sellerChat=taker.getByRole('region',{name:'Chat',exact:true});
  expect(takerSession).toBeTruthy();
  await expect(sellerChat).toBeVisible();
  const sellerComposer=sellerChat.getByLabel('Message',{exact:true});
  const sellerSend=sellerChat.getByRole("button",{name:"Send",exact:true});
  await sellerComposer.fill("My payment details");
  await expect(sellerSend).toBeDisabled();
  fallback.release();writer.release();
  await test.step("Wait for the signed pairing",()=>pairing.entered,{timeout:15000});
  await expect(chat).toBeVisible();
  await expect(paid).toHaveCount(0);
  await expect(chat).toContainText("Wait until escrow is ready before paying.");
  await uiCapture(maker,'buyer-maker-secure','pairing',true);
  openingChat.release();
  await expect(maker.getByLabel('Message',{exact:true})).toBeEnabled();
  await expect(sellerSend).toBeEnabled();
  await expect(sellerChat.getByRole('status')).toHaveCount(0);
  const terms=maker.getByRole('region',{name:'Trade amounts and platform fees'});
  await expect(terms).toContainText('100,000');
  pairing.release();
  await test.step("Wait for the buyer’s payout approval",()=>payout.entered,{timeout:15000});
  await expect(paid).toHaveCount(0);
  await expect(sellerComposer).toHaveValue("My payment details");
  await expect(maker.locator('#trade-next-action')).toHaveText('Securing your trade…');
  // Release the pointer at the same screen position after the payment action
  // replaces the progress panel. The tap must still reach Send exactly once.
  await maker.setViewportSize({width:390,height:844});
  const message="Let’s confirm the payment details here.";
  await chat.getByLabel("Message",{exact:true}).fill(message);
  const send=chat.getByRole("button",{name:"Send",exact:true});
  await expect(send).toBeEnabled();
  await send.hover();
  await maker.mouse.down();
  payout.release();
  await expect(actions).toHaveAttribute('data-trade-state','funded');
  await expect(paid).toBeEnabled();
  await maker.mouse.up();
  await expect(taker.locator(".chat-message > p")).toHaveText([message]);
  await expect(sellerComposer).toHaveValue("My payment details");
  await maker.emulateMedia({reducedMotion:'reduce'});
  expect(await maker.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await uiCapture(maker,'buyer-maker-secure','funded',true);
  const composer=chat.getByLabel("Message",{exact:true});
  await composer.fill("Keeping this draft while disconnected.");
  const position=await composer.boundingBox();
  await maker.context().setOffline(true);
  await expect(maker.locator(".trade-offline")).toBeVisible();
  await expect(paid).toBeDisabled();
  expect(await composer.boundingBox()).toEqual(position);
  await maker.context().setOffline(false);
  await expect(paid).toBeEnabled();
  await expect(composer).toHaveValue("Keeping this draft while disconnected.");
  expect(await composer.boundingBox()).toEqual(position);
  expect(f.calls.submitArk).toBe(3);expect(f.calls.finalizeArk).toBe(3);
 }finally{
  funding?.release();confirming.release();fallback.release();writer.release();pairing.release();payout.release();openingChat.release();
  await Promise.all(contexts.map(c=>c.close()));await f.close();
 }
});


for(const mode of ['navigation','lost acceptance','offer paused','offer closed after refusal','withdrawal and lost refund reply'] as const)test(`approved contribution continues through ${mode} without a replacement`,async({browser})=>{
 test.setTimeout(120000);
 const role=mode==='navigation'||mode==='withdrawal and lost refund reply'?'buyer':'seller';
 const finalize=holdRequest(),reply=holdRequest(),outputs=holdRequest(),bond=holdRequest();
 const laggingIndex=mode==='lost acceptance';
 let confirming="",awaitingReply=false,proofReads=0,checkingBond="";
 const f=await boardingFixture({beforeVtxoRead:async points=>{
   if(checkingBond&&points.includes(checkingBond))await bond.hold();
   if(!confirming)return;
   const exact=points.some(p=>p.startsWith(confirming+":"));
   if(exact)proofReads++;
   const stale=laggingIndex&&exact&&proofReads===1;
   // Hold balance sync too. The exact-output read must be able to start
   // before either that sync or the coordinator reply has finished.
   await outputs.hold();
   if(stale)return "empty";
 }});
 const contexts=await Promise.all([browser.newContext(),browser.newContext({viewport:{width:390,height:844}})]),pages=await Promise.all(contexts.map(c=>c.newPage()));
 let held:ReturnType<typeof f.holdArkSubmit>|undefined;const matchIDs=new Set<string>();
 let droppedReceipt=false,takerSession:string|undefined;
 let releaseReply!:()=>void,releaseStarted!:()=>void;
 const holdRelease=new Promise<void>(resolve=>{releaseReply=resolve;}),releaseEntered=new Promise<void>(resolve=>{releaseStarted=resolve;});
 let takerPhrase="",makerAddress="",takerScript="";
 try{
  for(const page of pages){await page.goto(f.url);const phrase=await createWallet(page);if(page===pages[1])takerPhrase=phrase;await navigate(page,'Home');await connectWallet(page);
   await page.getByRole('button',{name:'Receive',exact:true}).click();const address=receiveArkAddress((await page.locator('[data-receive-code]').textContent())!);
   const script=ArkAddress.decode(address).pkScript;
   if(page===pages[0])makerAddress=address;else takerScript=Buffer.from(script).toString("hex");
   await page.keyboard.press('Escape');await f.fundVirtual(script,300000);await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');await page.locator('.splash-layer').waitFor({state:'hidden'});await navigate(page,'Market');}
  const [maker,taker]=pages;await maker.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();await prepareOfferReview(maker,{role});await confirmOffer(maker);
  const stopPublish=mode==='navigation'||laggingIndex?f.serviceHook(async(request,phase)=>{
   const execution=request.operation==="execute"&&JSON.parse(request.payload).authorization.command;
   if(execution?.phase==="finalize"){
    if(phase==="request"){confirming=execution.operation_id;await finalize.hold();}
    if(phase==="reply"){awaitingReply=true;await reply.hold();}
   }
  }):undefined;
  try{
   // The withdrawal race requires independent deposits. A joint dispatch
   // claims the listing before Ark can receive either contribution.
   const manualPairing=mode==='lost acceptance'||mode==='offer paused'||mode==='withdrawal and lost refund reply';
   await confirmTradeAction(maker,'Lock 5,000 sats and publish offer',{manualPairing});
   if(stopPublish){
    await expect.poll(()=>!!confirming).toBe(true);
    await expect(maker.locator("#trade-next-action")).toHaveText("Confirming your deposit…");
    await expect(maker.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','draft');
    const panel=await maker.locator('[data-trade-state]').elementHandle();
    finalize.release();
    await expect.poll(()=>({awaitingReply,proofReads}),{timeout:15000}).toEqual({awaitingReply:true,proofReads:1});
    // The coordinator verified the exact output while the wallet's own
    // read and the finalize reply are both held. No extra round trip.
    const id=(await maker.locator('[data-trade-id]').getAttribute('data-trade-id'))!;
    expect((await f.trade(id)).state).toBe("listed");
    reply.release();outputs.release();
    await expect.poll(()=>proofReads).toBe(laggingIndex?2:1);
    await expect(maker.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed');
    expect(await panel.evaluate(el=>el.isConnected)).toBe(true);
    expect(f.serviceCalls.filter(c=>c.operation==="command"&&c.action==="publish")).toHaveLength(0);
   }
  }finally{
   confirming="";finalize.release();reply.release();outputs.release();stopPublish?.();
  }
  await expect(maker.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed',{timeout:30000});const id=(await maker.locator('[data-trade-id]').getAttribute('data-trade-id'))!;
  await expect(maker.locator('.trade-personas .trade-taker-waiting')).toHaveText('Waiting for a taker');
  let grantedWithTake=false;
  f.serviceHook(async(request,phase)=>{
   const data=JSON.parse(request.payload);
   if(mode==='navigation'&&request.operation==='writer'&&phase==='reply'&&data.command?.action==='release'&&data.command.scope?.trade_id===id){
    releaseStarted();await holdRelease;return false;
   }
   if(mode==='offer closed after refusal'&&phase==='request'&&request.operation==='take'&&data.phase==='prepare'&&data.signed?.command?.trade_id===id){
    grantedWithTake=!!data.grant&&data.grant.public_key===data.signed.command.actor;
    await f.fulfillService(request,409,{code:'take_admission',message:'The listing or standing pass is no longer available.'});
    return false;
   }
   const take=request.operation==='take'&&data.signed?.command?.trade_id===id;
   if(take&&phase==='request'){matchIDs.add(data.signed.command.command_id);takerSession=request.session;}
   // Lose the first winning reply on any of the taker's three paths.
   if(mode==='lost acceptance'&&!droppedReceipt&&phase==='reply'&&
      (take&&data.phase==='status'||request.operation==='changes'&&takerSession&&request.session===takerSession||
       request.operation==='trade'&&data.id===id&&data.match_receipts?.some((key:string)=>matchIDs.has(key)))&&
      (await f.trade(id)).state==='matched'&&!droppedReceipt){
    droppedReceipt=true;return false;
   }
  });
  await taker.locator(`[data-offer-id="${id}"]`).click();
  expect(f.serviceCalls.filter(c=>c.operation==='command'&&c.action==='match')).toHaveLength(0);
  await reviewFundedTake(taker);
  if(mode==='offer closed after refusal'){
   // Both reads must start before either finishes. Checking the wallet
   // balance cannot authorize the persona or bypass the maker bond.
   const [lock]=details(await f.trade(id)).locks;
   checkingBond=lock.txid+":"+lock.vout;
   const coins=f.holdVtxoReadAfter(0,takerScript),start=f.serviceCalls.length;
   try{
    await confirmFundedTake(taker);
    await test.step("Read the maker bond and taker funds together",async()=>{
     await Promise.all([bond.entered,coins.entered]);
    },{timeout:15000});
    expect(f.serviceCalls.slice(start).filter(c=>c.operation==="authorize"||c.operation==="take")).toEqual([]);
    expect(f.calls.submitArk).toBe(1);
   }finally{checkingBond="";bond.release();coins.release();}
   const room=taker.locator('[data-trade-panel]');
   await expect(room.getByText(/No funds were sent/)).toBeVisible();
   expect(grantedWithTake).toBe(true);
   expect(f.serviceCalls.slice(start).filter(c=>c.operation==="authorize")).toHaveLength(0);
   expect(f.calls.submitArk).toBe(1);
   await confirmTradeAction(maker,'Close offer');
   await expectOfferState(maker,f,id,'withdrawn');
   await expect(room.getByText(/This offer is no longer available/)).toBeVisible();
   await expect(room.getByText(/No funds were sent|couldn’t be accepted|\bkeys\b/i).filter({visible:true})).toHaveCount(0);
   await expect(room.getByRole('button',{name:/Check progress|accept offer/i})).toHaveCount(0);
   await expect(taker.locator('[data-wallet-balance]')).toContainText('300,000');
   expect(f.calls.submitArk).toBe(2);
   return;
  }
  if(mode==='withdrawal and lost refund reply'){
   // Hold only the seller's sale and deposit. The buyer can withdraw the
   // listing and recover its own bond before the contribution arrives.
   held=f.holdArkSubmit(105000);
   await confirmFundedTake(taker);
   await held.entered;
   await confirmTradeAction(maker,'Close offer');
   await expectOfferState(maker,f,id,'withdrawn');
   await expect(maker.locator('[data-wallet-balance]')).toContainText('300,000');
   const withdrawn=await f.trade(id);
   expect(withdrawn.taker).toBeFalsy();
   const restoreDelivery=f.serviceHook(async(request,phase)=>{
    if(request.operation!=='take'||phase!=='reply')return;
    const data=JSON.parse(request.payload);
    if(data.phase==='return'&&data.signed.command.trade_id===id){
     droppedReceipt=true;
     return false;
    }
   });
   held.release();
   await expect.poll(()=>droppedReceipt,{timeout:30000}).toBe(true);
   await expect(taker.getByText(/Returning your 105,000 sats/).first()).toBeVisible();
   expect(f.calls.finalizeArk).toBe(3);
   await taker.reload();
   restoreDelivery();
   await unlockWallet(taker);
   await navigate(taker,'Home');
   await expect.poll(()=>f.calls.finalizeArk,{timeout:30000}).toBe(4);
   await expect(taker.locator('[data-wallet-balance]')).toContainText('300,000');
   await navigate(taker,'Market');
   await expect(taker.locator(`[data-offer-id="${id}"]`)).toHaveCount(0);
   await expect(taker.getByText(/exact keys|payout destination|couldn’t be accepted/i)).toHaveCount(0);
   expect((await f.trade(id)).revision).toBe(withdrawn.revision);
   expect(new Set(f.serviceCalls.filter(c=>c.trade===id&&c.takePhase).map(c=>c.command)).size).toBe(1);
   expect(f.calls.submitArk).toBe(4);
   return;
  }
  if(mode!=='lost acceptance')held=f.holdArkSubmit();await confirmFundedTake(taker);
  if(mode==='offer paused'){
   await held!.entered;
   await navigate(maker,'Trades');
   await maker.getByRole('button',{name:'Back to your trades',exact:true}).click();
   await maker.getByRole('button',{name:'Pause offer',exact:true}).click();
   await expect.poll(async()=>(await f.trade(id)).state).toBe('paused');
   held!.release();
   await expect.poll(()=>f.calls.finalizeArk,{timeout:30000}).toBe(3);
   await expect(taker.locator('[data-wallet-balance]')).toContainText('300,000',{timeout:30000});
   expect(f.calls.submitArk).toBe(3);
   expect(f.serviceCalls.some(c=>c.takePhase==='return'&&c.trade===id)).toBe(true);
   const paused=await f.trade(id);
   expect(paused.taker).toBeFalsy();
   // Resume the same listing without resetting the refunded taker's wallet.
   await maker.getByRole('button',{name:'Resume offer',exact:true}).click();
   await expect.poll(async()=>(await f.trade(id)).state).toBe('listed');
   await navigate(taker,'Market');
   await taker.locator(`[data-offer-id="${id}"]`).click();
   await reviewFundedTake(taker);
   expect(f.calls.submitArk).toBe(3);
   await confirmFundedTake(taker);
   await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe('matched');
   const matched=details(await f.trade(id));
   expect(matched.generation).toBe(details(paused).generation);
   expect(matched.locks.map(lock=>lock.value)).toEqual([5000,5000]);
   expect(new Set(f.serviceCalls.filter(c=>c.takePhase==='prepare'&&c.trade===id).map(c=>c.command)).size).toBe(2);
   await expect(taker.locator('[data-wallet-balance]')).toContainText('295,000',{timeout:30000});
   expect(f.calls.submitArk).toBe(4);
   expect(f.calls.finalizeArk).toBe(4);
   return;
  }
  if(held){
   await held.entered;await expect(taker.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed');
   expect(f.serviceCalls.some(c=>c.trade===id&&c.takePhase==='status')).toBe(false);
   await expect(taker.locator('#trade-next-action')).toContainText('Securing your trade…');await expect(taker.getByRole('region',{name:'Chat',exact:true})).toHaveCount(0);
   await uiCapture(taker,'publish-responsive','securing-before-match',true);
   await navigate(taker,'Home');
   const progress=taker.getByRole('button',{name:'View progress',exact:true});
   await expect(taker.getByRole('status').filter({has:progress})).toContainText('Securing your trade…');
   await expect(taker.locator('.nav-count')).toHaveCount(0);
   await progress.click();
   await expect(taker.locator('[data-trade-state]')).toHaveAttribute('data-trade-id',id);
   await expect(taker.locator('#trade-next-action')).toHaveText('Securing your trade…');
   await expect(taker.getByRole('region',{name:'Chat',exact:true})).toHaveCount(0);
   await navigate(taker,'Home');held.release();
   await expect.poll(async()=>details(await f.trade(id)).locks.length,{timeout:30000}).toBe(2);
   await expect(taker.getByRole('main',{name:'Home',exact:true})).toBeVisible();
   await expect(progress).toHaveCount(0);
   await openSavedTrade(taker,id);
  }else{
   await expect.poll(async()=>(await f.trade(id)).state,{timeout:10000}).toBe('matched');
   await expect.poll(()=>droppedReceipt).toBe(true);await taker.reload();await unlockWallet(taker);await openSavedTrade(taker,id);
  }
  expect(f.serviceCalls.filter(c=>c.trade===id&&c.operation==='command'&&c.action==='match')).toHaveLength(0);
  if(held){
   await test.step("Reconcile the winning taker’s idle lease",()=>releaseEntered,{timeout:15000});
   await expect(taker.locator('[data-trade-state]')).not.toHaveAttribute('data-trade-state','listed');
   releaseReply();
  }
  if(role==='seller'){
   expect(details(await f.trade(id)).makerBondPaired).toBeFalsy();
   expect(details(await f.trade(id)).locks.map(l=>l.value)).toEqual([5000,5000]);
   await confirmTradeAction(maker,/^Lock [\d,]+ sats$/);
  }
  await expect(taker.getByRole('region',{name:'Chat',exact:true})).toBeVisible({timeout:30000});expect(matchIDs.size).toBe(1);
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe('funded');
  const before={submit:f.calls.submitArk,finalize:f.calls.finalizeArk};
  expect([before.submit,f.calls.inlineArk,before.finalize]).toEqual(role==="buyer"?[2,1,1]:[3,0,3]);
  await taker.reload();await unlockWallet(taker);await openSavedTrade(taker,id);await expect(taker.getByRole('region',{name:'Chat',exact:true})).toBeVisible({timeout:30000});
  expect(f.calls.submitArk).toBe(before.submit);expect(f.calls.finalizeArk).toBe(before.finalize);
  if(mode==='lost acceptance'){
   await taker.getByRole('button',{name:/^I've sent /}).click();
   await taker.getByRole('button',{name:'Confirm payment sent',exact:true}).click();
   await confirmTradeAction(maker,'Release Bitcoin');
   await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe('completed');
   await contexts[1].close();
   const fresh=await browser.newContext();
   contexts.push(fresh);
   const restored=await fresh.newPage();
   await restored.goto(f.url);
   await restoreWallet(restored,takerPhrase);
   await navigate(restored,'Home');
   await expect(restored.locator('[data-wallet-balance]')).toContainText('399,000',{timeout:30000});
   expect(f.calls.submitArk).toBe(before.submit+1);
   expect(f.calls.finalizeArk).toBe(before.finalize+1);
   await spendRestoredBalance(restored,f,makerAddress,399000);
  }
  console.info(JSON.stringify({fixture:'approved continuation',mode,role,takeCommands:matchIDs.size,submits:before.submit,finalizes:before.finalize,reloadDuplicateEffects:0}));
 }finally{releaseReply();held?.release();await Promise.all(contexts.map(c=>c.close()));await f.close();}
});

test('shared progress scenes retain keyboard navigation, reduced motion and local continuation',async({page})=>{
 const lab=new URL(process.env.ARKET_TEST_LAB_URL!).origin;
 await page.emulateMedia({reducedMotion:'reduce'});await page.setViewportSize({width:390,height:844});
 await page.goto(`${lab}/?frame=1&surface=room&state=funding-pending&viewer=seller&maker=buyer`);
 await expect(page.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','matched');await expect(page.getByRole('region',{name:'Chat',exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'Cancel trade',exact:true})).toBeDisabled();
 await page.getByRole('button',{name:'Back to your trades',exact:true}).focus();await expect(page.getByRole('button',{name:'Back to your trades',exact:true})).toBeFocused();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await uiCapture(page,'publish-responsive','held-phone',true);
 await page.goto(`${lab}/?frame=1&surface=room&state=matched&scenario=failed&viewer=buyer&maker=seller`);
 await expect(page.getByText('Your offer was accepted. Continue the saved contribution when the wallet reconnects.')).toBeVisible();
 await expect(page.getByRole('button',{name:/accept offer$/})).toHaveCount(0);await expect(page.getByRole('progressbar',{name:'Trade action in progress'})).toHaveCount(0);
});

async function fundedDraft(page:Page,f:Awaited<ReturnType<typeof boardingFixture>>,seller:boolean){
 await page.goto(f.url);await createWallet(page);await connectWallet(page);
 await page.getByRole('button',{name:'Receive',exact:true}).click();
 const address=receiveArkAddress((await page.locator('[data-receive-code]').textContent())!);
 await page.keyboard.press('Escape');
 await f.fundVirtual(ArkAddress.decode(address).pkScript,seller?180056:18056);
 await expect(page.locator('[data-wallet-balance]')).toContainText(seller?'180,056':'18,056');
 await navigate(page,'Market');
 await page.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();
 await prepareOfferReview(page,{role:seller?'seller':'buyer'});await confirmOffer(page);
 const room=page.locator('[data-trade-state]');
 return {room,id:(await room.getAttribute('data-trade-id'))!};
}

for(const oneShot of [false,true])test(`approved publication finishes with the wallet closed during deposit finalization (one-shot: ${oneShot})`,async({page,context})=>{
 // Includes initial funding, 15 s for handoff and two 30 s checks for
 // independent publication and wallet reconciliation after reopening.
 test.setTimeout(105000);
 await observeWallet(context);
 const finalize=holdRequest();
 let txid='';
 const f=await boardingFixture({oneShot,beforeArkFinalize:()=>finalize.hold(),afterArkFinalize:id=>{txid=id;}});
 try{
  const {id}=await fundedDraft(page,f,true);
  await confirmTradeAction(page,'Lock 5,000 sats and publish offer');
  await test.step('coordinator received the signed finalization',()=>finalize.entered,{timeout:15000});
  await page.close();
  expect((await f.trade(id)).state).toBe('draft');
  finalize.release();
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe('listed');
  expect(txid).toBeTruthy();
  expect(details(await f.trade(id)).locks).toMatchObject([{role:'maker_bond',value:5000,txid}]);
  const reopened=await context.newPage();
  await reopened.goto(f.url);await unlockWallet(reopened);await openSavedTrade(reopened,id);
  await expect(reopened.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed');
  await navigate(reopened,'Home');
  await expect(reopened.locator('[data-wallet-balance]')).toContainText('175,056');
  await expect.poll(async()=>(await walletState(reopened))?.financialRecovery?.unresolved,{timeout:30000}).toBe(0);
  expect([f.calls.submitArk,f.calls.inlineArk,f.calls.finalizeArk]).toEqual(oneShot?[1,1,0]:[1,0,1]);
 }finally{finalize.release();await f.close();}
});

for(const recover of ['immediately','after a later confirmation','after reload'] as const) test(`A lost deposit reply recovers ${recover} with one submission`,async({browser})=>{
 test.setTimeout(90000);
 const f=await boardingFixture(),context=await browser.newContext();
 await observeWallet(context);
 let staleReplies=0,expectedFinalizes=1;
 await context.exposeBinding("unobservedDeposit",()=>{if(f.calls.finalizeArk>=expectedFinalizes)staleReplies++;});
 await context.addInitScript(()=>{
  const NativeWorker=Worker;
  window.Worker=class extends NativeWorker{constructor(...args:ConstructorParameters<typeof Worker>){
   super(...args);this.addEventListener("message",({data})=>{
    if(data.error?.includes("must observe the exact saved contribution before cancellation or refund"))
     void (window as unknown as {unobservedDeposit:()=>Promise<void>}).unobservedDeposit();
   });
  }};
 });
 const page=await context.newPage();
 try{
  const seller=recover==='after reload';
  const {room,id}=await fundedDraft(page,f,seller);
  f.hideArkPending(recover!=='immediately');f.loseArkSubmitReply();
  const held=seller?f.holdArkSubmit():undefined;
  try{
   await confirmTradeAction(page,'Lock 5,000 sats and publish offer',{manualPairing:seller});
   if(held){
    await held.entered;
    await page.getByRole('button',{name:'Lock wallet',exact:true}).click();
    await expect(page.getByRole('button',{name:'Unlock wallet',exact:true})).toBeVisible();
   }
  }finally{held?.release();}
  if(seller){
   await page.reload();await unlockWallet(page);await openSavedTrade(page,id);
  }
  const check=page.getByRole('button',{name:'Check progress',exact:true});
  let availableAt:number|undefined;
  if(recover!=='immediately'){
   await expect(check).toBeEnabled({timeout:20000});
   if(recover==='after reload'){
    const before=f.calls.pendingArk;
    await check.click();
    await expect.poll(()=>f.calls.pendingArk).toBeGreaterThan(before);
    await expect(page.getByRole('status').filter({hasText:'Waiting for wallet confirmation…',has:check})).toBeVisible();
   }
   expect((await f.trade(id)).state).toBe('draft');
   expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(0);
   availableAt=Date.now();f.hideArkPending(false);
   // The existing retry continues when the provider exposes the pending transaction.
  }
  await expect(room).toHaveAttribute('data-trade-state','listed',{timeout:20000});
  await expect(check).toHaveCount(0);
  if(availableAt)console.info(JSON.stringify({fixture:"deposit recovery",recover,availableToListedMs:Date.now()-availableAt,staleReplies}));
  expect(staleReplies).toBe(0);
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
  if(recover==='after reload'){
   await page.reload();await unlockWallet(page);await navigate(page,'Home');
   await expect.poll(async()=>(await walletState(page))?.ordinaryCheckNeeded,'Restored SDK wallet has no ordinary payment pending').toBe(false);
   await expect(page.getByRole('button',{name:'Send',exact:true})).toBeEnabled();
   await expect(page.locator('[data-wallet-balance]')).toContainText('175,056');
   await expect(page.getByRole('button',{name:'Check pending payments',exact:true})).toHaveCount(0);
   expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
   const peer=await browser.newContext();
   try{
    const taker=await peer.newPage();await taker.goto(f.url);await createWallet(taker);await connectWallet(taker);
    await taker.getByRole('button',{name:'Receive',exact:true}).click();
    const address=receiveArkAddress((await taker.locator('[data-receive-code]').textContent())!);
    await taker.keyboard.press('Escape');await f.fundVirtual(ArkAddress.decode(address).pkScript,500000);
    await expect(taker.locator('[data-wallet-balance]')).toContainText('500,000');await navigate(taker,'Market');
    await taker.locator(`[data-offer-id="${id}"]`).click();
    await takeOffer(taker);
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("matched");
    const liveTrade=page.getByRole('region',{name:'Trade in progress',exact:true}).locator(`[data-activity-trade="${id}"]`);
    await expect(liveTrade).toBeVisible();
    await liveTrade.click();
    await expect(room).toHaveAttribute('data-trade-id',id);
    // The seller's combined review must continue on the first confirmation.
    expectedFinalizes=3;
    const principal=f.holdArkSubmit(105000);
    let pendingReads:number;
    try{
     await confirmTradeAction(page,'Lock 100,000 sats');
     await principal.entered;
     pendingReads=f.calls.pendingArk;
     f.hideArkPending(true);f.loseArkSubmitReply();
    }finally{principal.release();}
    await expect.poll(()=>f.calls.pendingArk,{timeout:20000}).toBeGreaterThan(pendingReads);
    await expect(taker.getByRole('button',{name:/^I've sent /})).toHaveCount(0);
    expect(f.calls.submitArk).toBe(3);expect(f.calls.finalizeArk).toBe(2);
    expect(details(await f.trade(id)).locks.map(lock=>lock.role).sort()).toEqual(["maker_bond","taker_bond"]);
    f.hideArkPending(false);
    await expect(taker.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','funded',{timeout:30000});
    expect(staleReplies).toBe(0);
    expect(f.calls.submitArk).toBe(3);expect(f.calls.finalizeArk).toBe(3);
   }finally{await peer.close();}
  }
 }finally{await context.close();await f.close();}
});

test('near-expiry seller lease and unselected buyer background sync survive lost payout reply without stranding funds',async({browser})=>{
 test.setTimeout(90000);
 const f=await boardingFixture(),contexts=await Promise.all([browser.newContext(),browser.newContext()]);
 const [maker,taker]=await Promise.all(contexts.map(c=>c.newPage()));
 try{
  for(const page of [maker,taker]){
   await page.goto(f.url);await createWallet(page);await connectWallet(page);
   await page.getByRole('button',{name:'Receive',exact:true}).click();
   const address=receiveArkAddress((await page.locator('[data-receive-code]').textContent())!);await page.keyboard.press('Escape');
   await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);
   await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');
   await navigate(page,'Market');
  }
  await maker.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();
  await prepareOfferReview(maker,{role:'seller'});await confirmOffer(maker);
  await confirmTradeAction(maker,'Lock 5,000 sats and publish offer',{manualPairing:true});
  const id=await expectPublished(maker,f);

  await taker.locator(`[data-offer-id="${id}"]`).click();
  await takeOffer(taker);
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("matched");

  // Move the buyer-taker to another draft offer and then to Home so the first
  // trade is unselected (not mounted in TradeRoom).
  await navigate(taker,'Market');
  await taker.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();
  await prepareOfferReview(taker,{role:'buyer'});await confirmOffer(taker);
  await navigate(taker,'Home');

  // Reopen so the combined approval reads the scoped lease.
  await maker.reload();await unlockWallet(maker);await openSavedTrade(maker,id);
  const room=maker.locator(`[data-trade-id="${id}"][data-trade-state]`);

  // Simulate a near-expiry writer lease (< 5s left) when the seller-maker locks
  // principal, plus a dropped reply on the buyer-taker's background payout.
  const seller=(await f.trade(id)).maker;
  let nearExpiryServed=false,renewedLease=false,droppedPayoutReply=false;
  const walletDispatches:string[]=[];
  const payoutIDs=new Set<string>();
  f.serviceHook(async(request,phase)=>{
   if(phase==='request'&&request.operation==='execute')walletDispatches.push('execute');
   if(request.operation==='writer'&&phase==='request'){
    const cmd=JSON.parse(request.payload).command;
    if(cmd.scope?.trade_id!==id||cmd.scope.actor!==seller)return;
    if(cmd.action==='claim'&&nearExpiryServed)renewedLease=true;
    if(cmd.action==='status'&&!nearExpiryServed){
     nearExpiryServed=true;
     await f.fulfillService(request,200,{fence:'1',device:cmd.device,expires_at:new Date(Date.now()+4000).toISOString(),active_operation:''});
     return false;
    }
   }
   if(request.operation==='command'){
    const cmd=JSON.parse(request.payload).command;
    if(phase==='request'&&cmd.action==='complete'&&cmd.actor===seller&&cmd.trade_id===id)walletDispatches.push('complete');
    if(cmd.action==='payout'&&cmd.trade_id===id){
     if(phase==='request')payoutIDs.add(cmd.command_id);
     if(phase==='reply'&&!droppedPayoutReply){droppedPayoutReply=true;return false;}
    }
   }
  });

  await confirmTradeAction(maker,'Lock 100,000 sats');
  await expect.poll(()=>nearExpiryServed).toBe(true);
  await expect.poll(()=>renewedLease).toBe(true);
  await expect(maker.getByRole('alert')).toHaveCount(0);

  await expect(maker.getByRole('region',{name:'Chat',exact:true})).toBeVisible({timeout:30000});
  await expect(room).toHaveAttribute('data-locked-outputs','2',{timeout:30000});

  // Even while taker is on Home with another trade selected, background sync
  // authorizes payout; after reload/reconnect it replays the exact command ID.
  await expect.poll(()=>droppedPayoutReply,{timeout:20000}).toBe(true);
  await expect(room).toHaveAttribute('data-trade-state','funded',{timeout:30000});
  const message='SEPA details sent while buyer is on Home.';
  await maker.getByLabel('Message',{exact:true}).fill(message);
  await maker.getByRole('button',{name:'Send',exact:true}).click();
  await taker.reload();await unlockWallet(taker);
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe('funded');
  await openSavedTrade(taker,id);
  await expect(taker.locator('.chat-message > p').filter({hasText:message})).toBeVisible({timeout:20000});
  expect(payoutIDs.size).toBe(1);
  expect(walletDispatches).toEqual([]);
  expect(f.calls.submitArk).toBe(3);
  expect(f.calls.finalizeArk).toBe(3);
  await navigate(maker,'Home');
  await expect(maker.locator('[data-wallet-balance]')).toContainText('195,000');
  await expect(taker.locator('[data-wallet-balance]')).toContainText('295,000');
 }finally{
  await Promise.all(contexts.map(c=>c.close()));await f.close();
 }
});
