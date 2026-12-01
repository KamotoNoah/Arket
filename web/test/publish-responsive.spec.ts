import {reviewFundedTake,confirmFundedTake,takeOffer} from "./helpers";
import {test,expect,type Page} from '@playwright/test';
import {ArkAddress} from '@arkade-os/sdk';
import {boardingFixture} from './boarding-fixture';
import {relayFixture} from './relay-fixture';
import {createWallet,navigate,prepareOfferReview,confirmOffer,connectWallet,confirmTradeAction,unlockWallet,openSavedTrade} from './helpers';
import {uiCapture} from "./ui-review";
import {details} from '../src/trade/model';
import {observeWallet,walletState} from '../../scripts/live-lightning';

async function lockApprovedTake(taker:Page){
 await taker.evaluate(()=>document.addEventListener('click',()=>Object.assign(window,{approvalAt:Date.now()}),{once:true,capture:true}));
 await confirmFundedTake(taker);
 return taker.evaluate(()=>(window as any).approvalAt as number);
}
async function approve(page:Page,name:string|RegExp){
 await page.getByRole('button',{name,exact:typeof name==='string'}).click();
 const dialog=page.getByRole('dialog');await expect(dialog).toBeVisible();
 await page.evaluate(()=>{
  document.addEventListener('click',()=>Object.assign(window,{approvalAt:Date.now()}),{once:true,capture:true});
 });
 await dialog.getByRole('button',{name:/^(Lock [\d,]+ sats to escrow|Confirm and secure trade)$/}).click();
 return page.evaluate(()=>(window as any).approvalAt as number);
}
async function recording(page:Page){await page.evaluate(()=>(window as any).arketDiagnostics.stop());await page.evaluate(()=>(window as any).arketDiagnostics.start({seconds:180}));}
async function report(page:Page){const r=await page.evaluate(()=>(window as any).arketDiagnostics.stop());return {spans:r.workers.flatMap((w:any)=>w.spans??[]),timings:r.workers.map((w:any)=>w.timings)};}

for(const role of ['buyer','seller'] as const)test(`matched timing and confirmed stages: ${role} maker`,async({browser})=>{
 test.setTimeout(120000);
 const relays=await Promise.all([relayFixture(),relayFixture(),relayFixture()]);relays[2].rejectWrites=true;
 const f=await boardingFixture({recoveryRelays:relays.map(r=>r.url)}),contexts=await Promise.all([browser.newContext(),browser.newContext()]);
 const pages=await Promise.all(contexts.map(c=>c.newPage()));let phase='setup';
 const trace:{phase:string;at:number;operation:string;action?:string;event:string}[]=[];
 f.serviceHook(async(request,event)=>{if(event==='request'||event==='reply'){const payload=JSON.parse(request.payload);trace.push({phase,at:Date.now(),operation:request.operation,action:payload.command?.action??payload.authorization?.command?.action,event});}});
 try{
  for(const page of pages){await page.goto(f.url+'/?diagnostics=1');await createWallet(page);await navigate(page,'Home');await connectWallet(page);
   await page.getByRole('button',{name:'Receive',exact:true}).click();const address=(await page.locator('[data-receive-code]').textContent())!;await page.keyboard.press('Escape');
   await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');await page.locator('.splash-layer').waitFor({state:'hidden'});await navigate(page,'Market');}
  const [maker,taker]=pages;await maker.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();await prepareOfferReview(maker,{role});await confirmOffer(maker);
  const draft=await report(maker);
  if(!process.env.ARKET_RESPONSIVE_BASELINE)expect(draft.timings.reduce((n:number,t:any)=>n+(t.tradeMemberAllocations??0),0)).toBe(1);
  await recording(maker);phase='publish';const publishedAt=await approve(maker,'Lock 5,000 sats and publish offer');
  await expect(maker.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed',{timeout:30000});const publishMs=Date.now()-publishedAt,publish=await report(maker),id=(await maker.locator('[data-trade-id]').getAttribute('data-trade-id'))!;
  await taker.locator(`[data-offer-id="${id}"]`).click();
  await reviewFundedTake(taker);
  await recording(maker);await recording(taker);phase='accept';const acceptedAt=await lockApprovedTake(taker);
  await expect.poll(async()=>details(await f.trade(id)).locks.length,{timeout:30000}).toBeGreaterThanOrEqual(2);
  const contributionMs=Date.now()-acceptedAt,accept=await report(taker),makerAccept=await report(maker);
  if(!process.env.ARKET_RESPONSIVE_BASELINE)expect(accept.timings.reduce((n:number,t:any)=>n+(t.tradeMemberAllocations??0),0)).toBe(1);
  let chatFrom=acceptedAt;
  if(role==='seller'){phase='secure trade';chatFrom=await approve(maker,'Secure trade');}
  await expect(taker.getByRole('region',{name:'Chat',exact:true})).toBeVisible({timeout:30000});
  const chatReadyMs=Date.now()-chatFrom;
  console.info(JSON.stringify({fixture:'publish responsiveness',role,baseline:!!process.env.ARKET_RESPONSIVE_BASELINE,publishMs,contributionMs,chatReadyMs,publishedAt,acceptedAt,chatFrom,trace:trace.filter(t=>t.phase!=='setup'),publish,accept,makerAccept,submits:f.calls.submitArk,finalizes:f.calls.finalizeArk,live:false}));
  expect(details(await f.trade(id)).locks).toHaveLength(3);
 }finally{await Promise.all(contexts.map(c=>c.close()));await f.close();await Promise.all(relays.map(r=>r.close()));}
});

test('buyer maker keeps trade terms in place while funds are secured',async({browser})=>{
 test.setTimeout(90000);
 const f=await boardingFixture(),contexts=await Promise.all([browser.newContext({viewport:{width:1280,height:720}}),browser.newContext()]);
 const [maker,taker]=await Promise.all(contexts.map(c=>c.newPage()));
 let releasePairing!:()=>void,releasePayout!:()=>void,releaseChat!:()=>void;
 const pairing=new Promise<void>(resolve=>{releasePairing=resolve;});
 const payout=new Promise<void>(resolve=>{releasePayout=resolve;});
 const openingChat=new Promise<void>(resolve=>{releaseChat=resolve;});
 let funding:ReturnType<typeof f.holdArkSubmit>|undefined;
 try{
  for(const page of [maker,taker]){
   await page.goto(f.url);await createWallet(page);await connectWallet(page);
   await page.getByRole('button',{name:'Receive',exact:true}).click();
   const address=(await page.locator('[data-receive-code]').textContent())!;await page.keyboard.press('Escape');
   await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);
   await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');
   await navigate(page,'Market');
  }
  await maker.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();
  await prepareOfferReview(maker,{role:'buyer'});await confirmOffer(maker);
  await confirmTradeAction(maker,'Lock 5,000 sats and publish offer');
  const actions=maker.locator('[data-trade-state]');
  await expect(actions).toHaveAttribute('data-trade-state','listed');
  const id=(await actions.getAttribute('data-trade-id'))!;
  f.serviceHook(async(request,phase)=>{
   if(phase!=='request')return;
   if(request.operation==='chat')await openingChat;
   if(request.operation!=='command')return;
   const {action}=JSON.parse(request.payload).command;
   if(action==='pair_bond')await pairing;
   if(action==='payout')await payout;
  });
  await taker.locator(`[data-offer-id="${id}"]`).click();
  await reviewFundedTake(taker);
  const from=f.serviceCalls.length;
  funding=f.holdArkSubmit();await lockApprovedTake(taker);
  await funding.entered;await expect(actions).toHaveAttribute('data-trade-state','listed');
  expect((await f.trade(id)).taker).toBeUndefined();
  expect(f.serviceCalls.slice(from).some(call=>call.action==='match')).toBe(false);
  const status=maker.locator('#trade-next-action');
  const chat=maker.getByRole('region',{name:'Chat',exact:true});
  const samples:{statusY:number;termsY:number}[]=[];
  const terms:string[]=[];
  async function sample(label:string){
   await expect(status).toBeVisible();await expect(chat).toHaveCount(0);
   terms.push(await maker.locator('.trade-terms').innerText());
   samples.push(await status.evaluate(node=>({
    statusY:Math.round(node.getBoundingClientRect().top+scrollY),
    termsY:Math.round(document.querySelector('.trade-terms')!.getBoundingClientRect().top+scrollY),
   })));
   await uiCapture(maker,'buyer-maker-secure',label,true);
  }
  const sawCommand=(action:string)=>expect.poll(()=>f.serviceCalls.slice(from).some(call=>call.action===action)).toBe(true);
  funding.release();
  await sawCommand('pair_bond');
  await sample('pairing');
  const meter=maker.locator('.trade-security-status .trade-working');
  await expect(meter).toBeVisible();
  const observe=await status.evaluateHandle(node=>{
   const bar=node.parentElement!.querySelector('.trade-working');
   const labels=new Set<string>();
   let interrupted=false;
   const read=()=>{
    labels.add(node.textContent??'');
    interrupted ||= !node.isConnected || node.parentElement!.querySelector('.trade-working')!==bar;
   };
   const observer=new MutationObserver(read);
   observer.observe(node.parentElement!,{subtree:true,childList:true,characterData:true});
   read();
   return ()=>{observer.disconnect();read();return {labels:[...labels],interrupted};};
  });
  funding=f.holdArkSubmit();
  releasePairing();
  await funding.entered;
  await sample('preparing-pairing-payout');
  funding.release();
  await sawCommand('payout');
  await sample('checking-payout');
  releasePayout();
  await expect(actions).toHaveAttribute('data-trade-state','funded');
  await expect.poll(()=>f.serviceCalls.slice(from).some(call=>call.operation==='chat')).toBe(true);
  const stage=maker.locator('.progress-rail [aria-current="step"]');
  terms.push(await maker.locator('.trade-terms').innerText());
  const beforeChat={step:(await stage.innerText()).replace(/^\d+\s*/,''),paid:await maker.getByRole('button',{name:/^I've sent /}).count(),hasMeter:await meter.isVisible()};
  const continuity=await observe.evaluate(finish=>finish());
  await observe.dispose();
  await maker.setViewportSize({width:390,height:844});
  await maker.emulateMedia({reducedMotion:'reduce'});
  const animation=await meter.count()?await meter.evaluate(node=>getComputedStyle(node,'::after').animationName):undefined;
  expect(await maker.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await uiCapture(maker,'buyer-maker-secure','opening-chat',true);
  const reads=f.serviceCalls.slice(from).filter(call=>call.operation==='trade').length;
  releaseChat();
  await expect(chat).toBeVisible({timeout:30000});
  await expect(stage).toHaveCount(0);
  await expect(maker.getByRole('button',{name:/^I've sent /})).toBeEnabled();
  await expect(taker.getByRole('region',{name:'Chat',exact:true})).toBeVisible({timeout:30000});
  expect(f.calls.submitArk).toBe(3);expect(f.calls.finalizeArk).toBe(3);
  const states=new Set(terms).size;
  console.info(JSON.stringify({fixture:'buyer maker securing',samples,termVersions:states,continuity,beforeChat,tradeReads:reads}));
  expect(new Set(samples.map(sample=>sample.termsY)).size).toBe(1);
  expect(new Set(samples.map(sample=>sample.statusY)).size).toBe(1);
  expect(states).toBe(1);
  expect(continuity).toEqual({labels:['Securing trade funds…'],interrupted:false});
  expect(beforeChat).toEqual({step:'Secure',paid:0,hasMeter:true});
  expect(animation).toBe('none');
 }finally{
  funding?.release();releasePairing();releasePayout();releaseChat();
  await Promise.all(contexts.map(c=>c.close()));await f.close();
 }
});


for(const mode of ['navigation','lost acceptance','offer paused'] as const)test(`approved contribution continues through ${mode} without a replacement`,async({browser})=>{
 test.setTimeout(120000);const role=mode==='navigation'?'buyer':'seller',f=await boardingFixture(),contexts=await Promise.all([browser.newContext(),browser.newContext({viewport:{width:390,height:844}})]),pages=await Promise.all(contexts.map(c=>c.newPage()));
 let held:ReturnType<typeof f.holdArkSubmit>|undefined;const matchIDs=new Set<string>();
 let releaseReply!:()=>void,releaseStarted!:()=>void;
 const holdRelease=new Promise<void>(resolve=>{releaseReply=resolve;}),releaseEntered=new Promise<void>(resolve=>{releaseStarted=resolve;});
 const readCounts=new Map<string,number>(),readsBefore=new Map<string,number>();
 const writerBeforeMatch:string[]=[];
 try{
  for(const page of pages){await page.goto(f.url);await createWallet(page);await navigate(page,'Home');await connectWallet(page);
   await page.getByRole('button',{name:'Receive',exact:true}).click();const address=(await page.locator('[data-receive-code]').textContent())!;await page.keyboard.press('Escape');await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');await page.locator('.splash-layer').waitFor({state:'hidden'});await navigate(page,'Market');}
  const [maker,taker]=pages;await maker.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();await prepareOfferReview(maker,{role});await confirmOffer(maker);
  let resumePublish:()=>void=()=>{};
  const publishHeld=new Promise<void>(resolve=>{resumePublish=resolve;});
  const stopPublish=mode==='navigation'?f.serviceHook(async(request,phase)=>{
   if(phase==='request'&&request.operation==='command'&&JSON.parse(request.payload).command?.action==='publish')
    await Promise.race([publishHeld,new Promise<void>(resolve=>setTimeout(resolve,8000))]);
  }):undefined;
  try{
   await confirmTradeAction(maker,'Lock 5,000 sats and publish offer');
   if(stopPublish){
    await expect(maker.locator('#trade-next-action')).toContainText('Offer deposit locked');
    await expect(maker.locator('#trade-next-action')).toContainText('Publishing the offer…');
    await expect(maker.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','draft');
   }
  }finally{resumePublish();stopPublish?.();}
  await expect(maker.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed',{timeout:30000});const id=(await maker.locator('[data-trade-id]').getAttribute('data-trade-id'))!;
  await expect(maker.locator('.trade-introduction > .trade-presence')).toHaveText('Waiting for a taker');
  f.serviceHook(async(request,phase)=>{
   const data=JSON.parse(request.payload);
   if(phase==='request'&&!matchIDs.size&&request.operation==='writer'&&data.command?.scope?.trade_id===id)writerBeforeMatch.push(data.command.action);
   if(mode==='navigation'&&request.operation==='writer'&&phase==='reply'&&data.command?.action==='release'&&data.command.scope?.trade_id===id){
    releaseStarted();await holdRelease;return false;
   }
   const step=request.operation==='take'&&data.phase==='observe'&&data.signed?.command?.trade_id===id?'observe':
    request.operation==='command'&&data.command?.action==='match'&&data.command.trade_id===id?'match':undefined;
   if(!step)return;
   if(phase==='request'&&!readsBefore.has(step))readsBefore.set(step,f.calls.coordinatorVtxos);
   if(phase==='reply'&&!readCounts.has(step))readCounts.set(step,f.calls.coordinatorVtxos-readsBefore.get(step)!);
   if(step==='match'){
    matchIDs.add(data.command.command_id);if(mode==='lost acceptance'&&phase==='reply')return false;
   }
  });
  await taker.locator(`[data-offer-id="${id}"]`).click();
  expect(f.serviceCalls.filter(c=>c.operation==='command'&&c.action==='match')).toHaveLength(0);
  await reviewFundedTake(taker);
  if(mode!=='lost acceptance')held=f.holdArkSubmit();await lockApprovedTake(taker);
  if(mode==='offer paused'){
   await held!.entered;
   await navigate(maker,'Trades');
   await maker.getByRole('button',{name:'Back to your trades',exact:true}).click();
   await maker.getByRole('group',{name:'Offer availability filter'}).getByRole('button',{name:'Open',exact:true}).click();
   await maker.getByRole('button',{name:'Pause offer',exact:true}).click();
   await expect.poll(async()=>(await f.trade(id)).state).toBe('paused');
   held!.release();
   await expect(taker.locator('[data-wallet-balance]')).toContainText('300,000',{timeout:30000});
   await expect.poll(()=>f.calls.finalizeArk).toBe(3);
   expect(f.calls.submitArk).toBe(3);
   expect(f.serviceCalls.some(c=>c.takePhase==='return'&&c.trade===id)).toBe(true);
   expect((await f.trade(id)).taker).toBeFalsy();
   return;
  }
  if(held){
   await held.entered;await expect(taker.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed');
   expect(matchIDs.size).toBe(0);
   await expect(taker.locator('#trade-next-action')).toContainText('Locking your Bitcoin and deposit');await expect(taker.getByRole('region',{name:'Chat',exact:true})).toHaveCount(0);
   await uiCapture(taker,'publish-responsive','securing-before-match',true);await navigate(taker,'Home');held.release();
   await expect.poll(async()=>details(await f.trade(id)).locks.length,{timeout:30000}).toBeGreaterThanOrEqual(2);
   await expect(taker.getByRole('main',{name:'Home',exact:true})).toBeVisible();await openSavedTrade(taker,id);
  }else{
   await expect.poll(async()=>(await f.trade(id)).state,{timeout:10000}).toBe('matched');
   await taker.reload();await unlockWallet(taker);await openSavedTrade(taker,id);
  }
  const firstMatch=f.serviceCalls.findIndex(c=>c.trade===id&&c.operation==='command'&&c.action==='match');
  expect(firstMatch).toBeGreaterThanOrEqual(0);
  const beforeMatch=f.serviceCalls.slice(0,firstMatch).filter(c=>c.trade===id&&c.action==='match');
  expect(beforeMatch.filter(c=>c.operation==='receipt')).toHaveLength(0);
  expect(beforeMatch.filter(c=>c.takePhase==='observe')).toHaveLength(0);
  expect(readCounts.has('observe')).toBe(false);
  expect(readCounts.get('match')).toBe(1);
  expect(writerBeforeMatch).toEqual(['status','claim','reconcile']);
  if(held){
   await releaseEntered;
   await expect(taker.locator('[data-trade-state]')).not.toHaveAttribute('data-trade-state','listed');
   releaseReply();
  }
  if(role==='seller'){
   expect(details(await f.trade(id)).locks.some(l=>l.role==='principal')).toBe(false);
   await confirmTradeAction(maker,'Secure trade');
  }
  await expect(taker.getByRole('region',{name:'Chat',exact:true})).toBeVisible({timeout:30000});expect(matchIDs.size).toBe(1);
  const before={submit:f.calls.submitArk,finalize:f.calls.finalizeArk};expect(before.submit).toBe(role==='buyer'?3:4);expect(before.finalize).toBe(before.submit);
  await taker.reload();await unlockWallet(taker);await openSavedTrade(taker,id);await expect(taker.getByRole('region',{name:'Chat',exact:true})).toBeVisible({timeout:30000});
  expect(f.calls.submitArk).toBe(before.submit);expect(f.calls.finalizeArk).toBe(before.finalize);
  console.info(JSON.stringify({fixture:'approved continuation',mode,role,matchCommands:matchIDs.size,submits:before.submit,finalizes:before.finalize,reloadDuplicateEffects:0,coordinatorReadsByPhase:Object.fromEntries(readCounts)}));
 }finally{releaseReply();held?.release();await Promise.all(contexts.map(c=>c.close()));await f.close();}
});

test('shared progress scenes retain keyboard navigation, reduced motion and local continuation',async({page})=>{
 await page.emulateMedia({reducedMotion:'reduce'});await page.setViewportSize({width:390,height:844});
 await page.goto('/__dev/trade-lab?frame=1&surface=room&state=funding-pending&viewer=seller&maker=buyer');
 await expect(page.locator('#trade-next-action')).toContainText('Offer accepted. Locking your Bitcoin and deposit');await expect(page.getByRole('region',{name:'Chat',exact:true})).toHaveCount(0);
 await page.getByRole('button',{name:'Back to your trades',exact:true}).focus();await expect(page.getByRole('button',{name:'Back to your trades',exact:true})).toBeFocused();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await uiCapture(page,'publish-responsive','held-phone',true);
 await page.goto('/__dev/trade-lab?frame=1&surface=room&state=matched&scenario=failed&viewer=buyer&maker=seller');
 await expect(page.getByText('Your offer was accepted. Continue the saved contribution when the wallet reconnects.')).toBeVisible();
 await expect(page.getByRole('button',{name:/accept offer$/})).toHaveCount(0);await expect(page.getByRole('progressbar',{name:'Trade action in progress'})).toHaveCount(0);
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
  await page.goto(f.url);await createWallet(page);await connectWallet(page);
  await page.getByRole('button',{name:'Receive',exact:true}).click();
  const address=(await page.locator('[data-receive-code]').textContent())!;
  await page.keyboard.press('Escape');
  const seller=recover==='after reload';
  await f.fundVirtual(ArkAddress.decode(address).pkScript,seller?180056:18056);
  await expect(page.locator('[data-wallet-balance]')).toContainText(seller?'180,056':'18,056');
  await navigate(page,'Market');
  await page.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();
  await prepareOfferReview(page,{role:seller?'seller':'buyer'});await confirmOffer(page);
  const room=page.locator('[data-trade-state]'),id=(await room.getAttribute('data-trade-id'))!;
  f.hideArkPending(recover!=='immediately');f.loseArkSubmitReply();
  const held=seller?f.holdArkSubmit():undefined;
  try{
   await confirmTradeAction(page,'Lock 5,000 sats and publish offer');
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
    await expect(page.getByRole('status').filter({hasText:'Waiting for payment confirmation. The funds for this payment are reserved.',has:check})).toBeVisible();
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
    const address=(await taker.locator('[data-receive-code]').textContent())!;
    await taker.keyboard.press('Escape');await f.fundVirtual(ArkAddress.decode(address).pkScript,500000);
    await expect(taker.locator('[data-wallet-balance]')).toContainText('500,000');await navigate(taker,'Market');
    await taker.locator(`[data-offer-id="${id}"]`).click();
    await openSavedTrade(page,id);await takeOffer(taker);
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("matched");
    const liveTrade=page.getByRole('region',{name:'Trade in progress',exact:true}).locator(`[data-activity-trade="${id}"]`);
    await expect(liveTrade).toBeVisible();
    await liveTrade.click();
    await expect(room).toHaveAttribute('data-trade-id',id);
    // The seller's combined review must continue on the first confirmation.
    expectedFinalizes=4;
    f.hideArkPending(true);f.loseArkSubmitReply();
    await confirmTradeAction(page,'Lock 100,000 sats');
    await expect(check).toBeEnabled({timeout:20000});
    expect(f.calls.submitArk).toBe(4);expect(f.calls.finalizeArk).toBe(3);
    expect(details(await f.trade(id)).locks.map(lock=>lock.role).sort()).toEqual(["maker_bond","taker_bond"]);
    f.hideArkPending(false);
    await expect(taker.getByRole('region',{name:'Chat',exact:true})).toBeVisible({timeout:30000});
    expect(staleReplies).toBe(0);
    expect(f.calls.submitArk).toBe(4);expect(f.calls.finalizeArk).toBe(4);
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
   const address=(await page.locator('[data-receive-code]').textContent())!;await page.keyboard.press('Escape');
   await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);
   await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');
   await navigate(page,'Market');
  }
  await maker.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();
  await prepareOfferReview(maker,{role:'seller'});await confirmOffer(maker);
  await confirmTradeAction(maker,'Lock 5,000 sats and publish offer');
  const room=maker.locator('[data-trade-state]');
  await expect(room).toHaveAttribute('data-trade-state','listed');
  const id=(await room.getAttribute('data-trade-id'))!;

  await taker.locator(`[data-offer-id="${id}"]`).click();
  await takeOffer(taker);
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("matched");

  // Move the buyer-taker to another draft offer and then to Home so the first
  // trade is unselected (not mounted in TradeRoom).
  await navigate(taker,'Market');
  await taker.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();
  await prepareOfferReview(taker,{role:'buyer'});await confirmOffer(taker);
  await navigate(taker,'Home');

  // Start without the preceding pairing's fresh local dispatch fence. This
  // exercise needs the next principal approval to read the scoped lease.
  await maker.reload();await unlockWallet(maker);await openSavedTrade(maker,id);

  // Simulate a near-expiry writer lease (< 5s left) when the seller-maker locks
  // principal, plus a dropped reply on the buyer-taker's background payout.
  let hookNearExpiry=false,nearExpiryServed=false,claimsAfterPairing=0,droppedPayoutReply=false;
  const payoutIDs=new Set<string>();
  f.serviceHook(async(request,phase)=>{
   if(request.operation==='writer'){
    const cmd=JSON.parse(request.payload).command;
    if(cmd.action==='claim'&&phase==='request'&&hookNearExpiry)claimsAfterPairing++;
    if(cmd.action==='status'&&phase==='request'&&hookNearExpiry&&!nearExpiryServed&&cmd.scope?.trade_id===id){
     nearExpiryServed=true;
     await f.fulfillService(request,200,{fence:'1',device:cmd.device,expires_at:new Date(Date.now()+4000).toISOString(),active_operation:''});
     return false;
    }
   }
   if(request.operation==='command'){
    const cmd=JSON.parse(request.payload).command;
    if(cmd.action==='payout'&&cmd.trade_id===id){
     if(phase==='request')payoutIDs.add(cmd.command_id);
     if(phase==='reply'&&!droppedPayoutReply){droppedPayoutReply=true;return false;}
    }
   }
  });

  hookNearExpiry=true;
  await confirmTradeAction(maker,'Lock 100,000 sats');
  await expect.poll(()=>nearExpiryServed).toBe(true);
  await expect.poll(()=>claimsAfterPairing).toBeGreaterThanOrEqual(1);
  await expect(maker.getByRole('alert')).toHaveCount(0);

  // Even before the buyer's payout completes (while buyer is offline / reply
  // dropped), the seller's chat opens immediately once all 3 locks are in place.
  await expect(maker.getByRole('region',{name:'Chat',exact:true})).toBeVisible({timeout:30000});
  await maker.getByLabel('Message',{exact:true}).fill('SEPA details sent while buyer is offline.');
  await maker.getByRole('button',{name:'Send',exact:true}).click();

  // Even while taker is on Home with another trade selected, background sync
  // authorizes payout; after reload/reconnect it replays the exact command ID.
  await expect.poll(()=>droppedPayoutReply,{timeout:20000}).toBe(true);
  await taker.reload();await unlockWallet(taker);
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe('funded');
  await openSavedTrade(taker,id);
  await expect(taker.locator('.chat-message > p').filter({hasText:'SEPA details sent while buyer is offline.'})).toBeVisible({timeout:20000});
  expect(payoutIDs.size).toBe(1);
  expect(f.calls.submitArk).toBe(4);
  expect(f.calls.finalizeArk).toBe(4);
  await navigate(maker,'Home');
  await expect(maker.locator('[data-wallet-balance]')).toContainText('195,000');
  await expect(taker.locator('[data-wallet-balance]')).toContainText('295,000');
 }finally{
  await Promise.all(contexts.map(c=>c.close()));await f.close();
 }
});
