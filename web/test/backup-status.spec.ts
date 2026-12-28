import {receiveArkAddress,createWallet,connectWallet,unlockWallet,restoreWallet} from "./helpers";
import {takeOffer,navigate,prepareOfferReview,confirmOffer,confirmTradeAction,openSavedTrade} from "../../scripts/live-browser";
import {test,expect,type Page} from '@playwright/test';
import {ArkAddress} from '@arkade-os/sdk';
import {boardingFixture} from './boarding-fixture';
import {relayFixture} from './relay-fixture';
import {details} from '../src/trade/model';
import {uiCapture} from './ui-review';
import {observeWallet,walletState} from '../../scripts/live-lightning';
import {deriveKeys} from '../src/wallet/keys';
import {decodeRecovery,type RecoveryBundle} from '../src/wallet/recovery';

test('a publish keeps the backup cloud between batches until its deposit finishes',async({browser})=>{
 test.setTimeout(90000);
 const relays=await Promise.all([relayFixture(),relayFixture(),relayFixture()]);
 const f=await boardingFixture({recoveryRelays:relays.map(r=>r.url)}),context=await browser.newContext();
 await observeWallet(context);const page=await context.newPage();
 const funding=f.holdArkSubmit();
 let releaseCopies!:()=>void;
 const copies=new Promise<void>(resolve=>{releaseCopies=resolve;});
 try{
  await page.goto(f.url+"/?diagnostics=1");const phrase=await createWallet(page);await connectWallet(page);
  await page.getByRole('button',{name:'Receive',exact:true}).click();
  const address=receiveArkAddress((await page.locator('[data-receive-code]').textContent())!);await page.keyboard.press('Escape');
  await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);
  await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');
  await navigate(page,'Market');await page.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();
  await prepareOfferReview(page,{role:'buyer'});await confirmOffer(page);
  // The membership batch can finish while the draft is still being saved.
  // Measure the publish from one common, fully replicated draft.
  await expect(page.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','draft');
  await expect.poll(async()=>(await walletState(page)).backupSync?.phase).toBe('complete');
  const start=relays[0].writes.length;
  for(const relay of relays.slice(1))expect([...relay.writes].sort()).toEqual([...relays[0].writes].sort());
  const commands=new Map<string,RecoveryBundle>(),registered=new Map<string,string>();
  f.serviceHook(async(request,phase)=>{
   if(phase==='reply'&&request.operation==='execute'){
    const {recovery,preparation,completion}=JSON.parse(request.payload),signed=preparation??completion;
    if(signed)commands.set(signed.command.action,JSON.parse(signed.recovery.payload));
    registered.set(`financial:${recovery.operation_id}:${recovery.phase}`,JSON.parse(recovery.payload).event.id);
   }
  });
  relays[2].beforeMessage=async message=>{if(message[0]==='EVENT')await copies;};
  await confirmTradeAction(page,'Lock 5,000 sats and publish offer');await funding.entered;
  await page.getByRole('button',{name:'Syncing backups',exact:true}).click();
  const panel=page.getByRole('dialog',{name:'Backup sync details'});
  releaseCopies();
  await expect.poll(async()=>(await walletState(page)).backupSync?.phase).toBe('complete');
  expect((await walletState(page)).tradeProgress?.pending).toBe(true);
  await expect(panel.getByRole('heading')).toHaveText('Recovery backups');
  await expect(panel.getByText('All queued copies are saved.')).toBeVisible();
  await expect(page.locator('.backup-indicator > button')).toHaveAccessibleName('Recovery backups');
  expect(f.calls.finalizeArk).toBe(0);
  funding.release();
  await expect(page.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed');
  await expect(page.getByRole('button',{name:'Backups up to date',exact:true})).toBeVisible();
  await expect(panel).toBeVisible();
  const writes=relays.map(relay=>relay.writes.slice(start).sort());
  const distinct=writes.map(events=>new Set(events).size);
  expect(distinct[0]).toBeGreaterThan(1);
  expect(writes.map(events=>events.length)).toEqual(distinct);
  for(const events of writes.slice(1))expect(events).toEqual(writes[0]);
  expect([f.calls.submitArk,f.calls.finalizeArk]).toEqual([1,1]);
  const exported=await page.evaluate(async()=>await (window as any).arketDiagnostics.stop());
  const metrics=exported.workers.at(-1).report.rows as Record<string,{total:number}>;
  const checked=Object.keys(metrics).filter(key=>key.startsWith("recovery.verified.expected:"));
  expect(checked).toHaveLength(3);
  for(const key of checked)expect(metrics[key].total).toBe(metrics[key.replace(".expected:",".returned:")].total);
  const serialized=JSON.stringify(exported);
  expect(serialized).not.toContain(phrase);
  for(const relay of relays)expect(serialized).not.toContain(relay.url);
  expect(serialized).not.toContain(writes[0][0]);
  expect([...commands.keys()]).toEqual(["funding","publish"]);
  const keys=deriveKeys(phrase);
  try{for(const bundle of commands.values())expect(decodeRecovery(keys.recovery,bundle.event,bundle.parts).payload.phases).toEqual([]);}
  finally{keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
  const bytes=writes[0].reduce((sum,id)=>sum+Buffer.byteLength(JSON.stringify(relays[0].records.get(id))),0);
  console.info(JSON.stringify({fixture:'single publish',distinctBackupEventsPerRelay:distinct,backupEventBytesPerRelay:bytes,publishBackupBytes:Buffer.byteLength(JSON.stringify(commands.get("publish")!.event)),submits:f.calls.submitArk,finalizes:f.calls.finalizeArk}));

  // Restore from the platform alone, after the final offer notification.
  const id=(await page.locator('[data-trade-id]').getAttribute('data-trade-id'))!;
  const operation=details(await f.trade(id)).locks[0].txid;
  const entities=['submit','finalize'].map(phase=>`financial:${operation}:${phase}`);
  expect([...registered.keys()].sort()).toEqual([...entities].sort());
  await context.close();
  for(const relay of relays)relay.disconnectOnRead=true;
  const restored=await browser.newPage();
  try{
   await restored.goto(f.url);await restoreWallet(restored,phrase);
   await openSavedTrade(restored,id);
   await expect(restored.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed');
   const retained=await restored.evaluate(async entities=>{
    const name=(await indexedDB.databases()).find(db=>db.name?.startsWith('arket.v3.mutinynet:arket-local-v1.recovery:'))!.name!;
    const db=await new Promise<IDBDatabase>((resolve,reject)=>{const q=indexedDB.open(name);q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
    try{const store=db.transaction('records').objectStore('records');return await Promise.all(entities.map(entity=>new Promise<string|undefined>((resolve,reject)=>{
     const q=store.get(entity);q.onsuccess=()=>resolve(q.result?.event.id);q.onerror=()=>reject(q.error);
    })));}finally{db.close();}
   },entities);
   expect(retained).toEqual(entities.map(entity=>registered.get(entity)));
   expect([f.calls.submitArk,f.calls.finalizeArk]).toEqual([1,1]);
  }finally{await restored.close();}
 }finally{releaseCopies();funding.release();await context.close();await f.close();await Promise.all(relays.map(r=>r.close()));}
});

test('publish and accept traced through existing owners with one optional backup unavailable',async({browser})=>{
 test.setTimeout(120000);const relays=await Promise.all([relayFixture(),relayFixture(),relayFixture()]);relays[2].rejectWrites=true;
 const f=await boardingFixture({recoveryRelays:relays.map(r=>r.url),extraServiceRelays:['ws://127.0.0.1:1']}),contexts=await Promise.all([browser.newContext(),browser.newContext()]);
 for(const context of contexts)await context.addInitScript(()=>{
  const Native=Worker;window.Worker=class extends Native{constructor(...args:ConstructorParameters<typeof Worker>){super(...args);this.addEventListener('message',({data})=>{const status=data.state?.backupSync??data.result?.state?.backupSync;if(status)Object.assign(window,{backupState:status});});}};
 });
 const pages=await Promise.all(contexts.map(c=>c.newPage()));let phase='setup',epoch=Date.now();
 const trace:{phase:string;at:number;operation:string;action?:string;event:string}[]=[];
 f.serviceHook(async(request,event)=>{if(event==='request'||event==='reply'){const command=JSON.parse(request.payload).command??JSON.parse(request.payload).authorization?.command;trace.push({phase,at:Date.now()-epoch,operation:request.operation,action:command?.action,event});}});
 const snapshot=async(page:Page)=>page.evaluate(()=>(window as any).arketDiagnostics.stop());
 try{
  for(const page of pages){await page.goto(f.url+'/?diagnostics=1');await createWallet(page);await navigate(page,'Home');await connectWallet(page);
   await page.getByRole('button',{name:'Receive',exact:true}).click();const address=receiveArkAddress((await page.locator('[data-receive-code]').textContent())!);await page.keyboard.press('Escape');
   await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');await navigate(page,'Market');
  }
  const [maker,taker]=pages;await maker.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();await prepareOfferReview(maker,{role:'buyer'});await confirmOffer(maker);
  await snapshot(maker);await maker.evaluate(()=>(window as any).arketDiagnostics.start({seconds:180}));
  phase='publish';epoch=Date.now();const start=performance.now();await confirmTradeAction(maker,'Lock 5,000 sats and publish offer');
  await expect(maker.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed',{timeout:30000});const publishMs=performance.now()-start;
  const id=(await maker.locator('[data-trade-id]').getAttribute('data-trade-id'))!,publish=await snapshot(maker);
  await maker.evaluate(()=>(window as any).arketDiagnostics.start({seconds:180}));
  await snapshot(taker);await taker.evaluate(()=>(window as any).arketDiagnostics.start({seconds:180}));
  await taker.locator(`[data-offer-id="${id}"]`).click();
  phase='accept';const acceptAt=Date.now(),acceptStart=performance.now();await takeOffer(taker);
  await expect(taker.getByRole('region',{name:'Chat',exact:true})).toBeVisible({timeout:30000});const acceptMs=performance.now()-acceptStart,accept=await snapshot(taker),makerAccept=await snapshot(maker);
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe('funded');
  expect(details(await f.trade(id)).locks).toHaveLength(2);
  const compact=(report:any)=>({spans:report.workers.flatMap((w:any)=>w.spans??[]),timings:report.workers.map((w:any)=>w.timings),storage:report.workers.map((w:any)=>Object.fromEntries(Object.entries(w.report?.rows??{}).filter(([k])=>k.startsWith('idb.'))))});
  console.info(JSON.stringify({fixture:'publish/accept required-path spans',publishMs:Math.round(publishMs),acceptMs:Math.round(acceptMs),epoch,acceptAt,trace,publish:compact(publish),accept:compact(accept),makerAccept:compact(makerAccept),submits:f.calls.submitArk,finalizes:f.calls.finalizeArk,live:false}));
  await expect(maker.getByRole('button',{name:/Backup sync pending|Syncing backups/})).toBeVisible();
  const before={service:f.serviceCalls.length,submit:f.calls.submitArk,finalize:f.calls.finalizeArk,reads:relays.map(r=>r.reads.length)};
  await maker.getByRole('button',{name:/Backup sync pending|Syncing backups/}).click();await expect(maker.getByRole('dialog',{name:'Backup sync details'})).toBeVisible();
  await uiCapture(maker,'backup-status','details');await maker.keyboard.press('Escape');
  expect(f.calls.submitArk).toBe(before.submit);expect(f.calls.finalizeArk).toBe(before.finalize);
  // Opening is presentation only; background work may independently continue.
  console.info(JSON.stringify({fixture:'backup details presentation',extraServiceCalls:f.serviceCalls.slice(before.service).filter(c=>c.operation==='writer'&&c.action==='archive').length,extraFinancialEffects:f.calls.submitArk-before.submit}));
  const retained=()=>maker.evaluate(async()=>{
   const name=(await indexedDB.databases()).find(db=>db.name?.startsWith('arket.v3.mutinynet:arket-local-v1.recovery:'))!.name!,open=indexedDB.open(name),db=await new Promise<IDBDatabase>((resolve,reject)=>{open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
   try{return await new Promise<{id:string;entity:string}|undefined>((resolve,reject)=>{const q=db.transaction('records').objectStore('records').index('outbox').getAll(IDBKeyRange.only([1,1]),4);q.onsuccess=()=>{const row=q.result.find((r:any)=>r.replicated?.length===2);resolve(row?{id:row.event.id,entity:row.entity}:undefined);};q.onerror=()=>reject(q.error);});}finally{db.close();}
  });
  await expect.poll(retained).toBeTruthy();const saved=(await retained())!,healthy=relays.slice(0,2).map(r=>r.writes.filter(id=>id===saved.id).length),effects={submit:f.calls.submitArk,finalize:f.calls.finalizeArk};
  await maker.reload();await unlockWallet(maker);await openSavedTrade(maker,id);
  await expect(maker.getByRole('button',{name:/Backup sync pending|Syncing backups/})).toBeVisible();
  expect(f.calls.submitArk).toBe(effects.submit);expect(f.calls.finalizeArk).toBe(effects.finalize);
  relays[2].rejectWrites=false;await maker.getByRole('button',{name:/Backup sync pending|Syncing backups/}).click();
  await maker.getByRole('dialog',{name:'Backup sync details'}).getByRole('button',{name:'Retry pending copies'}).click();
  await expect.poll(()=>relays[2].records.has(saved.id),{timeout:15000}).toBe(true);
  expect(relays.slice(0,2).map(r=>r.writes.filter(id=>id===saved.id).length)).toEqual(healthy);
  expect(f.calls.submitArk).toBe(effects.submit);expect(f.calls.finalizeArk).toBe(effects.finalize);
  console.info(JSON.stringify({fixture:'partial backups survive browser reload',healthyRecordRepeatWrites:0,additionalSubmissions:0,additionalFinalizations:0}));
 }finally{await Promise.all(contexts.map(c=>c.close()));await f.close();await Promise.all(relays.map(r=>r.close()));}
});

test('quiet indicator keeps focus and details across completion, supports keyboard and reduced motion',async({page})=>{
 const lab=new URL(process.env.ARKET_TEST_LAB_URL!).origin;
 await page.addInitScript(()=>{
  const io={workers:0,opens:0};Object.assign(window,{labIO:io});const Native=Worker;window.Worker=class extends Native{constructor(...args:ConstructorParameters<typeof Worker>){io.workers++;super(...args);}};
  const open=indexedDB.open.bind(indexedDB);indexedDB.open=(...args:Parameters<typeof open>)=>{io.opens++;return open(...args);};
 });
 await page.emulateMedia({reducedMotion:'reduce'});await page.goto(`${lab}/?frame=1&surface=backups&scenario=loading`);
 const icon=page.getByRole('button',{name:'Syncing backups',exact:true});await expect(icon).toBeVisible();
 await icon.focus();await page.keyboard.press('Enter');const panel=page.getByRole('dialog',{name:'Backup sync details'});await expect(panel).toBeVisible();
 expect(await icon.locator('svg').evaluate(el=>getComputedStyle(el).animationName)).toBe('none');
 await panel.getByRole('button',{name:'Retry pending copies'}).focus();await page.keyboard.press('Escape');await expect(icon).toBeFocused();await page.keyboard.press('Enter');
 await page.getByRole('button',{name:'Complete sample copying'}).evaluate((button:HTMLButtonElement)=>button.click());await expect(panel).toBeVisible();
 await page.waitForTimeout(1900);await expect(page.getByRole('button',{name:'Backups up to date',exact:true})).toBeVisible();
 await page.keyboard.press('Escape');await expect(panel).not.toBeVisible();
 await page.getByRole('button',{name:'Sample lock control'}).focus();await expect(page.locator('.backup-indicator')).toHaveAttribute('data-visible','false');
 await page.setViewportSize({width:390,height:844});await page.goto(`${lab}/?frame=1&surface=backups&scenario=failed`);
 await page.getByRole('button',{name:'Backup sync pending',exact:true}).click();await expect(page.getByRole('dialog',{name:'Backup sync details'})).toBeVisible();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await uiCapture(page,'backup-status','pending-phone',true);
 await page.setViewportSize({width:320,height:740});
 await expect(panel.getByText("Tor relay · aaaaaa…")).toBeVisible();
 expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
 await panel.getByText("Service addresses",{exact:true}).click();
 await expect(panel.getByText(/\.onion\/relay/)).toBeVisible();
 expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
 expect(await page.evaluate(()=>(window as any).labIO)).toEqual({workers:0,opens:0});
 for(const scenario of ['empty','unknown','stale']){await page.goto(`${lab}/?frame=1&surface=backups&scenario=${scenario}`);await expect(page.locator('.backup-indicator')).toHaveAttribute('data-visible','false');}
});

test("ordinary payments and trades work when every backup relay refuses writes", async ({ browser }) => {
  test.setTimeout(300000);
  const a = await relayFixture(), b = await relayFixture();
  const network = await boardingFixture({ recoveryRelays: [a.url, b.url] });
  a.rejectWrites = b.rejectWrites = true;
  a.disconnect(); b.disconnect();
  const makerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const takerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  try {
    const maker = await makerContext.newPage(), taker = await takerContext.newPage();
    for (const page of [maker, taker]) page.on("pageerror", error => errors.push(error.name));
    for (const page of [maker, taker]) {
      await page.goto(network.url);
      await createWallet(page);
      await connectWallet(page);
      await page.getByRole("button", { name: "Receive", exact: true }).click();
      const address = receiveArkAddress((await page.locator("[data-receive-panel] [data-receive-code]").textContent())!);
      await page.keyboard.press("Escape");
      await network.fundVirtual(ArkAddress.decode(address).pkScript, 400000, 1200);
      await expect(page.locator("[data-wallet-balance]")).toContainText("400,000", { timeout: 30000 });
    }
    await navigate(maker, "Market");
    await maker.locator("header.page-title").getByRole("button", { name: "Create offer", exact: true }).click();
    await prepareOfferReview(maker, { role: "seller" });
    await confirmOffer(maker);
    const room = maker.locator("[data-trade-id]");
    await expect(room).toHaveAttribute("data-trade-state", "draft");
    const id = (await room.getAttribute("data-trade-id"))!;
    await maker.getByRole("button", { name: /^Lock 5,000 sats (and|&) publish offer$/ }).click();
    await maker.getByRole("dialog").getByRole("button", { name: /^Lock [\d,]+ sats to escrow$/ }).click();
    await expect(room).toHaveAttribute("data-trade-state", "listed", { timeout: 30000 });
    await navigate(taker, "Market");
    await taker.locator(`[data-offer-id="${id}"]`).click();
    await confirmTradeAction(taker, /^Lock [\d,]+ sats (and|&) (accept offer|take trade)$/);
    await expect(room).toHaveAttribute("data-locked-outputs", "2", { timeout: 30000 });
    await confirmTradeAction(maker, "Lock 100,000 sats");
    await expect(maker.getByRole("region", { name: "Chat", exact: true })).toBeVisible({ timeout: 30000 });
    await expect(taker.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","funded",{timeout:30000});
    await taker.getByRole("button", { name: /^I've sent / }).click();
    await taker.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
    await expect(room).toHaveAttribute("data-trade-state", "payment_sent", { timeout: 30000 });
    await confirmTradeAction(maker, "Release Bitcoin");
    await expect(room).toHaveAttribute("data-trade-state", "completed", { timeout: 60000 });
    // The same unlocked session also makes an ordinary Ark payment.
    await navigate(maker, "Home");
    await navigate(taker, "Home");
    await taker.getByRole("button", { name: "Receive", exact: true }).click();
    const takerAddress = receiveArkAddress((await taker.locator("[data-receive-panel] [data-receive-code]").textContent())!);
    await taker.keyboard.press("Escape");
    await maker.getByRole("button", { name: "Send", exact: false }).click();
    await maker.getByLabel("Recipient").fill(takerAddress);
    await maker.getByLabel("Amount in sats").fill("1000");
    await maker.getByRole("button", { name: "Review payment", exact: true }).click();
    await maker.getByRole("button", { name: "Send 1000 sats", exact: true }).click();
    await expect(maker.getByRole("heading", { name: "Bitcoin sent", exact: true })).toBeVisible({ timeout: 30000 });
    // Both relays rejected every write for the whole session; nothing was
    // stored on them, and neither payments nor trades waited on backup acknowledgements.
    expect(a.records.size + b.records.size).toBe(0);
    expect(a.writes.length + b.writes.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  } finally {
    await makerContext.close(); await takerContext.close(); await network.close(); await a.close(); await b.close();
  }
});
