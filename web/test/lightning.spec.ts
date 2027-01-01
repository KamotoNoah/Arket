import {
  chooseReceiveFormat,confirmFundedTake,reviewFundedTake,takeOffer,openSavedTrade,confirmOffer,
  prepareOfferReview,openSettingsSection,confirmTradeAction,navigate,
} from "../../scripts/live-browser";
import {
  receiveArkAddress,openBitcoinRecovery,createWallet as createTestWallet,unlockWallet,restoreWallet,
  configureRecovery,waitForExitCoverage,setupParticipants,
} from "./helpers";
import {ArkAddress,BIP21,OnchainWallet,SingleKey,ArkadeContractHandler} from "@arkade-os/sdk";
import {test,expect,type Page} from "@playwright/test";
import jsQR from "jsqr";
import {mkdir} from "node:fs/promises";
import {boardingFixture} from "./boarding-fixture";
import {lightningNetwork as fixture} from "./lightning-network";
import {fixtureInvoice,acceptedReceiveRecord} from "./lightning-fixture";
import {lightningInvoice} from "../src/wallet/invoice";
import {encodeLnurl} from "@arkade-os/lnurl-client/arkade";
import {arkOnly} from "../src/wallet/ark";
import {deriveKeys} from "../src/wallet/keys";
import {recoveryHeads} from "../src/wallet/recovery";
import {uiCapture,uiReflow} from "./ui-review";
const viewport=process.env.ARKET_UI_PHONE?{width:390,height:844}:{width:1440,height:900};
async function capture(page:Page,state:string){
 const folder=process.env.ARKET_UI_LIGHTNING;if(!folder)return;
 if(!state.endsWith("-click"))await page.evaluate(async()=>{
  await Promise.all(document.getAnimations().filter(animation=>Number.isFinite(animation.effect?.getComputedTiming().endTime))
   .map(animation=>animation.finished.catch(()=>{})));
 });
 await mkdir(folder,{recursive:true});await page.screenshot({path:`${folder}/${state}-${viewport.width}.png`});
}
const testPhrases=new WeakMap<Page,string>();
async function createWallet(page:Page){
 const phrase=await createTestWallet(page);testPhrases.set(page,phrase);return phrase;
}
async function savedInvoice(f:Awaited<ReturnType<typeof fixture>>,page:Page,amount="1000"){
 const {record,invoice}=await acceptedReceiveRecord(testPhrases.get(page)!,f.url+"/ark",f.solver,Number(amount));
 await page.evaluate(async record=>{
   const name=(await indexedDB.databases()).find(db=>db.name?.startsWith("arket-swaps:"))?.name;
   if(!name)throw Error("Fixture wallet has no SDK repository");
   await new Promise<void>((resolve,reject)=>{
     const req=indexedDB.open(name);req.onerror=()=>reject(req.error);
     req.onsuccess=()=>{
       const db=req.result,tx=db.transaction("swapRecords","readwrite");
       tx.objectStore("swapRecords").add({...record,reservationPending:0});
       tx.oncomplete=()=>{db.close();resolve();};tx.onabort=()=>{db.close();reject(tx.error);};
     };
   });
 },record);
 await page.reload();await unlockWallet(page);await openReceiveReceipt(page,(Number(amount)-100).toLocaleString("en-US"));
 return invoice;
}

async function openReceive(page:Page){
 await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
 await chooseReceiveFormat(page,"Lightning");
}
async function openReceiveReceipt(page:Page, amount="900"){
 await navigate(page,"Activity");
 await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
 const receipt=page.locator("[data-wallet-activity-id]").filter({hasText:`Lightning receive · ${amount} sats`});
 await receipt.getByRole("button",{name:/^View Lightning (details|receipt)$/}).click();
}

async function invoice(page:Page,amount="1000"){
 if(!await page.getByLabel("Lightning amount in sats",{exact:true}).isVisible())await page.getByText("Set an amount",{exact:true}).click();
 await page.getByLabel("Lightning amount in sats",{exact:true}).fill(amount);
 await page.getByRole("button",{name:/^(Create Lightning invoice|Create another invoice)$/}).click();
 await expect(page.getByRole("img",{name:"Receive invoice QR code"})).toBeVisible({timeout:20000});
 await capture(page,"invoice");
 return (await page.locator("[data-receive-panel] [data-receive-code]").textContent())!;
}

for(const width of [1440,390])test(`Arket restore keeps drafts while backups restore and coordinator admission retries: ${width}`,async({browser})=>{
 test.setTimeout(90000);
 const f=await fixture(),original=await browser.newContext(),fresh=await browser.newContext({viewport:{width,height:width===1440?900:844}});
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 try{
  await f.routes(original);await f.routes(fresh);
  const page=await original.newPage();await page.goto(f.url);const phrase=await createWallet(page);
  await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
  await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);await page.keyboard.press("Escape");
  await navigate(page,"Market");await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page);await confirmOffer(page);
  await page.keyboard.press("Escape");await configureRecovery(page,[f.a.url,f.b.url]);
  expect(f.a.records.size).toBeGreaterThan(0);expect(f.b.records.size).toBeGreaterThan(0);
  await original.close();
  let archiveReads=0,unavailable=true;
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="writer"&&unavailable&&JSON.parse(request.payload).command.action==="archive"){archiveReads++;await f.fulfillService(request,503,{code:"unavailable",message:"Fixture coordinator archive unavailable"});return false;}});
  f.b.beforeRead=async()=>{await gate;};f.b.disconnectOnRead=width===390;
  const restored=await fresh.newPage();await restored.goto(f.url);await restoreWallet(restored,phrase);await navigate(restored,"Home");
  await expect.poll(()=>archiveReads).toBe(1);
  await expect(restored.locator("[data-wallet-total]")).toContainText("42,000");
  await expect(restored.locator(".wallet-security-line")).toHaveCount(0);
  await uiCapture(restored,"account-restore","recovering-home",true);
  await restored.getByRole("button",{name:"Send",exact:true}).click();
  const sending=restored.getByRole("dialog",{name:"Send Bitcoin",exact:true});
  await expect(restored.getByLabel("Recipient",{exact:true})).toBeVisible();
  await restored.getByLabel("Recipient",{exact:true}).fill(address);
  await restored.getByLabel("Amount in sats",{exact:true}).fill("1000");
  await restored.getByRole("button",{name:"Review payment",exact:true}).click();
  await expect(restored.getByRole("button",{name:"Send 1000 sats",exact:true})).toBeDisabled();
  await restored.getByRole("button",{name:"Edit payment",exact:true}).click();
  if(width===390){
   await expect(sending).toContainText("Account recovery needs attention");
   await expect(sending.locator(".pending-icon")).toHaveCount(0);
  }else{
   await expect(sending).toContainText("Getting your wallet ready…");
   await restored.emulateMedia({reducedMotion:"reduce"});
   expect(await sending.locator(".pending-icon").evaluate(element=>parseFloat(getComputedStyle(element).animationDuration))).toBeLessThanOrEqual(.001);
  }
  await uiCapture(restored,"account-restore","send-waits-for-reservations",true);
  expect(f.calls.submitArk+f.calls.register).toBe(0);
  if(width===1440){
   release();f.b.beforeRead=undefined;
   await expect(restored.getByLabel("Recipient",{exact:true})).toBeVisible();
   await expect(sending).toContainText("Account recovery needs attention");
   await restored.getByRole("button",{name:"Review payment",exact:true}).click();
  await expect(restored.getByRole("button",{name:"Send 1000 sats",exact:true})).toBeDisabled();
  await restored.getByRole("button",{name:"Edit payment",exact:true}).click();
   await restored.getByLabel("Recipient",{exact:true}).fill(address);
   await restored.getByLabel("Amount in sats",{exact:true}).fill("1000");
  }
  await restored.keyboard.press("Escape");
  await openReceive(restored);await restored.getByText("Set an amount",{exact:true}).click();await restored.getByLabel("Lightning amount in sats",{exact:true}).fill("2300");
  if(width===390)await expect(restored.getByRole("dialog").getByRole("button",{name:"Retry account recovery",exact:true})).toBeVisible({timeout:15000});
  else await expect(restored.getByRole("dialog")).toContainText("Account recovery needs attention");
  await expect(restored.getByText("Opening Lightning receiving…",{exact:true})).toHaveCount(0);
  expect(f.quotes()).toBe(0);
  await uiCapture(restored,"account-restore","recovering-lightning",true);
  release();f.b.beforeRead=undefined;f.b.disconnectOnRead=false;
  unavailable=false;await restored.getByRole("dialog").getByRole("button",{name:"Retry account recovery",exact:true}).click();
  await expect(restored.getByRole("button",{name:"Create Lightning invoice",exact:true})).toBeEnabled({timeout:15000});
  await expect(restored.getByLabel("Lightning amount in sats",{exact:true})).toHaveValue("2300");
  await restored.getByRole("button",{name:"Create Lightning invoice",exact:true}).click();
  await expect(restored.getByRole("img",{name:"Receive invoice QR code"})).toBeVisible({timeout:20000});
  await uiCapture(restored,"account-restore","lightning-ready",true);
  await restored.keyboard.press("Escape");
  await expect(restored.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
  await restored.getByRole("button",{name:"Send",exact:true}).click();
  if(width===1440){
   await expect(restored.getByLabel("Recipient",{exact:true})).toHaveValue(address);
   await expect(restored.getByLabel("Amount in sats",{exact:true})).toHaveValue("1000");
  }else{
   await restored.getByLabel("Recipient",{exact:true}).fill(address);
   await restored.getByLabel("Amount in sats",{exact:true}).fill("1000");
  }
  await restored.getByRole("button",{name:"Review payment",exact:true}).click();
  await expect(restored.getByRole("heading",{name:"Confirm your payment",exact:true})).toBeVisible();
  await uiCapture(restored,"account-restore","send-review-after-recovery",true);
  await restored.keyboard.press("Escape");
  await uiCapture(restored,"account-restore","restored-home",true);
  expect(archiveReads).toBe(1);expect(f.calls.register+f.calls.submitArk+f.calls.finalizeArk).toBe(0);
 }finally{release();f.b.beforeRead=undefined;await original.close();await fresh.close();await f.close();}
});
async function ready(page:Page){
 await expect(page.getByText("Your Lightning payment is ready to spend",{exact:true})).toBeVisible({timeout:25000});

 const observedAt=performance.now();
 await capture(page,"received");
 return observedAt;
}

for(const direction of ["receive","send"] as const)
test(`SDK Lightning ${direction} keeps an unknown attempt visible and continues only its saved work`,async({browser})=>{
 test.setTimeout(90000);
 const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 const bill=fixtureInvoice("34".repeat(32),1000);
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);
  if(direction==="receive"){
   await openReceive(page);
   const invoiceText=await savedInvoice(f,page);
   f.hideArkPending(true);f.loseArkSubmitReply();await f.pay(invoiceText);
  }else{
   await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
   await f.fundVirtual(ArkAddress.decode(receiveArkAddress((await page.locator("[data-receive-code]").textContent())!)).pkScript,42000);
   await page.keyboard.press("Escape");
   await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
   await page.getByRole("button",{name:"Send",exact:true}).click();
   await page.getByLabel("Recipient",{exact:true}).fill(bill);
   await page.getByRole("button",{name:"Review Lightning payment",exact:true}).click();
   f.hideArkPending(true);f.loseArkSubmitReply();
   await page.getByRole("button",{name:"Pay 1100 sats",exact:true}).click();
  }
  await expect.poll(()=>f.calls.submitArk).toBe(1);
  await expect(page.getByText(direction==="receive"?"The provider has not confirmed this payment yet. Its funds stay reserved. Other available funds can still be spent.":
   "Your payment record is saved. Check whether it completed before sending a replacement.",{exact:true})).toBeVisible();
  if(direction==="send"){
   await expect(page.locator("[data-wallet-balance]")).toHaveText(/^0\s*sats$/);
   await expect(page.getByText("Your wallet is empty. Receive Bitcoin to fund it.",{exact:true})).toHaveCount(0);
  }
  await capture(page,`${direction}-unknown`);
  await page.keyboard.press("Escape");await navigate(page,"Activity");
  await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
  const receipt=page.locator("[data-wallet-activity-id]").filter({hasText:direction==="receive"?"Lightning receive · 900 sats":"Lightning send · 1,000 sats"});
  await expect(receipt).toHaveCount(1);
  await capture(page,`${direction}-unknown-activity`);
  await receipt.getByRole("button",{name:"View Lightning details",exact:true}).click();
  await capture(page,`${direction}-activity-open-click`);
  await expect(page.getByRole("dialog",{name:"Lightning details",exact:true})).toBeVisible();
  await capture(page,`${direction}-activity-details`);
  await page.keyboard.press("Escape");
  await expect(receipt).toHaveAttribute("data-status","submitted");
  await page.reload();await unlockWallet(page);await navigate(page,"Home");
  if(direction==="receive")await openReceiveReceipt(page);
  else await page.getByRole("button",{name:"View Lightning payment",exact:true}).click();
  const resume=page.getByRole("button",{name:direction==="receive"?"Continue saved invoice":"Continue saved Lightning payment",exact:true});
  await expect(resume).toBeVisible();
  await capture(page,`${direction}-unknown-reopened`);
  await expect(resume).toBeInViewport();
  if(process.env.ARKET_UI_LIGHTNING)await uiReflow(page,"lightning",`${direction}-unknown`);
  const quotes=f.quotes();
  await resume.click();
  await expect(resume).toBeEnabled();
  await capture(page,`${direction}-unknown-retained`);
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(0);expect(f.quotes()).toBe(quotes);
  f.hideArkPending(false);await resume.click();
  await expect.poll(()=>f.calls.finalizeArk).toBe(1);
  if(direction==="receive")await expect(page.getByText("Your Lightning payment is ready to spend",{exact:true})).toBeVisible({timeout:25000});
  else await expect(page.getByRole("region",{name:"Lightning payment",exact:true}).getByText("Waiting for Lightning payment confirmation",{exact:true})).toBeVisible();
  await capture(page,`${direction}-exact-continuation`);
  expect(f.calls.submitArk).toBe(1);expect(f.quotes()).toBe(quotes);
  console.info(JSON.stringify({fixture:"unknown Lightning exact continuation",direction,submissions:f.calls.submitArk,
   finalizations:f.calls.finalizeArk,pendingLookups:f.calls.pendingArk,quotes:f.quotes(),reload:true,liveNetwork:false}));
 }finally{await context.close();await f.close();}
});

test("LNURL receive credits the bound Ark wallet without backup or writer services",async({browser})=>{
 test.setTimeout(90000);const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 f.a.rejectWrites=true;f.b.rejectWrites=true;
 let writers=0;const errors:string[]=[];
 f.serviceHook(async(request,phase)=>{if(phase==="request"&&(request.operation==="writer"||request.operation==="execute")){writers++;return false;}});
 try{
  const page=await context.newPage();page.on("pageerror",e=>errors.push(e.name));await page.goto(f.url);await createWallet(page);await openReceive(page);
  await capture(page,"receive-open");
  const bill=await invoice(page);
  const quote=page.locator("[data-receive-panel] .value-list");
  await expect(quote.locator("dd")).toHaveText(["1,000 sats","900 sats","100 sats"]);
  await page.getByRole("button",{name:"About Lightning receiving fee",exact:true}).click();
  await expect(page.getByRole("tooltip")).toContainText("included in the sender's payment");
  await uiCapture(page,"lightning","receiving-fee-help",true);await page.keyboard.press("Escape");
  const started=performance.now();await f.pay(bill);
  await expect(page.getByText("Lightning invoice paid",{exact:true})).toBeVisible({timeout:20000});
  await expect(page.getByText("Check your wallet balance for the Ark funds.",{exact:true})).toBeVisible();
  const observedAt=performance.now();
  console.info(JSON.stringify({fixture:"Lightning receive observed",elapsedMs:observedAt-started,...await f.metrics(),
    calls:f.calls,liveNetwork:false,timing:"synthetic funding to browser-asserted verified receipt; includes automation observation delay, excludes capture, not paint"}));
  expect(f.calls.unexpected).toEqual([]);
  expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);expect(writers).toBe(0);expect(errors).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-wallet-balance]")).toContainText("900");
 }finally{await context.close();await f.close();}
});

for(const saved of ["invoice","quote"] as const)
test(`an unpaid Lightning ${saved} does not block independent Bitcoin conversion`,async({browser})=>{
 test.setTimeout(90000);
 const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  if(saved==="invoice"){
   await openReceive(page);await invoice(page);await page.keyboard.press("Escape");
  }else{
   await page.getByRole("button",{name:"Receive",exact:true}).click();
   await f.fundVirtual(ArkAddress.decode(receiveArkAddress((await page.locator("[data-receive-code]").textContent())!)).pkScript,10000);
   await page.keyboard.press("Escape");await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
   await page.getByRole("button",{name:"Send",exact:true}).click();
   await page.getByLabel("Recipient",{exact:true}).fill(fixtureInvoice("73".repeat(32),1000));
   await page.getByRole("button",{name:"Review Lightning payment",exact:true}).click();
   await expect(page.getByRole("button",{name:"Pay 1100 sats",exact:true})).toBeVisible();
   await page.keyboard.press("Escape");
  }
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  await chooseReceiveFormat(page,"Bitcoin");
  await expect(page.locator("[data-receive-code]")).toHaveText(/^bitcoin:tb1p/);
  const address=(await page.locator("[data-receive-code]").textContent())!.split("?")[0];
  await f.deposit(address,42000);
  await expect.poll(()=>f.calls.finalize,{timeout:30000}).toBe(1);
  await expect(page.locator("[data-wallet-total]")).toHaveText(saved==="invoice"?/42,000\s*sats/:/52,000\s*sats/);
  expect(f.calls.register).toBe(1);expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);
  expect(f.quotes()).toBe(saved==="quote"?1:0);
  await capture(page,`independent-conversion-${saved}`);
  await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"Send",exact:true}).click();
  await page.getByLabel("Recipient",{exact:true}).fill(address);
  const withdrawal=page.getByRole("region",{name:"Bitcoin withdrawal",exact:true});
  await withdrawal.getByLabel("Recipient amount in sats").fill("20000");
  await withdrawal.getByRole("button",{name:"Review Bitcoin withdrawal",exact:true}).click();
  await expect(withdrawal.getByLabel("Bitcoin withdrawal review")).toBeVisible();
  await withdrawal.getByRole("button",{name:/Send .* sats to Bitcoin/}).click();
  await expect.poll(()=>f.calls.finalize,{timeout:30000}).toBe(2);
  await expect(withdrawal.getByText("Bitcoin withdrawal confirmed",{exact:true})).toBeVisible({timeout:30000});
  expect(f.calls.register).toBe(2);expect(f.calls.submitArk).toBe(0);expect(f.quotes()).toBe(saved==="quote"?1:0);
  await capture(page,`independent-withdrawal-${saved}`);
 }finally{await context.close();await f.close();}
});

test("background SDK Lightning backup catches up after an outage and restores in a fresh profile",async({browser})=>{
 test.setTimeout(120000);
 const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 const restoredContext=await browser.newContext({viewport});await f.routes(restoredContext);
 let keys:ReturnType<typeof deriveKeys>|undefined;
 try{
  f.a.rejectWrites=true;f.b.rejectWrites=true;
  const page=await context.newPage();await page.goto(f.url);
  const phrase=await createWallet(page);keys=deriveKeys(phrase);
  await openReceive(page);const bill=await savedInvoice(f,page);
  await expect.poll(()=>f.a.writes.length).toBeGreaterThan(0);
  await f.pay(bill);await ready(page);
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
  await page.reload();await unlockWallet(page);await navigate(page,"Home");
  f.a.rejectWrites=false;f.b.rejectWrites=false;
  const backedUp=()=>{
    try{
      return [...recoveryHeads(keys!.recovery,f.a.records.values()).values()]
        .some(({record})=>record.entity.startsWith("rfq:")&&record.payload.state==="settled"&&
          (record.payload.attempts as {transaction:{signedArkTx?:string}}[]|undefined)?.some(attempt=>!!attempt.transaction.signedArkTx));
    }catch{return false;}
  };
  await expect.poll(backedUp,{timeout:30000}).toBe(true);
  await context.close(); // Discard the original SDK storage and signer entirely.
  const restored=await restoredContext.newPage();await restored.goto(f.url);
  await restoreWallet(restored,phrase,true);
  // Load the provider's raw transfer before the optional SDK metadata arrives.
  // Restoring that metadata must replace its presentation, not duplicate income.
  await navigate(restored,"Activity");
  await restored.getByRole("tab",{name:"Wallet payments",exact:true}).click();
  const rawTransfer=restored.locator("[data-wallet-activity-id]").filter({hasText:"Ark transfer · 900 sats"});
  await expect(rawTransfer).toHaveCount(1);
  await capture(restored,"restore-raw-history");
  await configureRecovery(restored,[f.a.url,f.b.url]);
  await navigate(restored,"Activity");
  await restored.getByRole("tab",{name:"Wallet payments",exact:true}).click();
  const receipt=restored.locator("[data-wallet-activity-id]").filter({hasText:"Lightning receive · 900 sats"});
  await expect(receipt).toHaveCount(1);
  await expect(receipt).toHaveAttribute("data-status","completed");
  await capture(restored,"restore-grouped-history");
  await expect(rawTransfer).toHaveCount(0);
  if(process.env.ARKET_UI_LIGHTNING)await uiReflow(restored,"activity","restored-lightning-receipt");
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
 }finally{
  keys?.recovery.fill(0);keys?.coordination.fill(0);keys?.lifecycles.fill(0);
  await restoredContext.close();await context.close();await f.close();
 }
});

test("SDK Lightning reload receives on Home without opening Receive",async({browser})=>{
 test.setTimeout(90000);const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 try{
  let page=await context.newPage();await page.goto(f.url);await createWallet(page);await openReceive(page);const bill=await savedInvoice(f,page);
  await page.reload();await unlockWallet(page);await navigate(page,"Home");
  await page.evaluate(()=>{Object.defineProperty(document,"visibilityState",{configurable:true,value:"hidden"});document.dispatchEvent(new Event("visibilitychange"));});
  await f.pay(bill);
  await expect(page.locator("[data-wallet-balance]")).toContainText("900",{timeout:30000});
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
  await page.evaluate(()=>{Object.defineProperty(document,"visibilityState",{configurable:true,value:"visible"});document.dispatchEvent(new Event("visibilitychange"));window.dispatchEvent(new Event("focus"));});
  await openReceiveReceipt(page);
  await expect(page.getByText("Your Lightning payment is ready to spend",{exact:true})).toBeVisible();
  await expect(page.locator(".payment-result .splash-amount")).toHaveText("+900 sats");
 }finally{await context.close();await f.close();}
});

test("completed SDK Lightning history survives reopening without restoring terminal swaps at startup",async({browser})=>{
 test.setTimeout(90000);const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 await context.addInitScript(()=>{
  const scope=window as typeof window&{holdLightningDetails?:boolean;detailsEntered?:boolean;detailsReturned?:boolean;releaseLightningDetails?:()=>void};
  const Native=Worker;
  window.Worker=class extends Native{
   override postMessage(message:{id?:string;command?:{method?:string}},options?:Transferable[]|StructuredSerializeOptions){
    const dispatch=()=>Array.isArray(options)?super.postMessage(message,options):super.postMessage(message,options);
    if(message.command?.method!=="lightningDetails"||!scope.holdLightningDetails){dispatch();return;}
    scope.holdLightningDetails=false;scope.detailsEntered=true;scope.detailsReturned=false;
    const received=(event:MessageEvent)=>{if(event.data.id===message.id){scope.detailsReturned=true;this.removeEventListener("message",received);}};
    this.addEventListener("message",received);
    void new Promise<void>(resolve=>{scope.releaseLightningDetails=resolve;}).then(dispatch);
   }
  };
 });
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await openReceive(page);
  const bill=await savedInvoice(f,page);await f.pay(bill);await ready(page);await page.keyboard.press("Escape");
  await openReceive(page);const second=await savedInvoice(f,page,"2000");await f.pay(second);await ready(page);await page.keyboard.press("Escape");
  const history=async()=>{
    await navigate(page,"Activity");await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    const row=page.locator("[data-wallet-activity-id]").filter({hasText:"Lightning receive · 900 sats"});
    await expect(row).toHaveCount(1);await expect(row).toHaveAttribute("data-status","completed");
    await expect(row).toContainText("Quoted fee: 100 sats");
    await expect(row.locator(".payment-reference")).toHaveAttribute("title",/^[0-9a-f]{64}$/);
    await expect(page.locator("[data-wallet-activity-id]").filter({hasText:"Ark transfer · 900 sats"})).toHaveCount(0);
    await capture(page,"completed-history");
  };
  await history();await page.reload();await unlockWallet(page);await history();
  const receipt=page.locator("[data-wallet-activity-id]").filter({hasText:"Lightning receive · 900 sats"});
  await receipt.getByRole("button",{name:"View Lightning receipt",exact:true}).click();
  await expect(page.getByRole("dialog",{name:"Lightning receipt",exact:true})).toBeVisible();
  await expect(page.getByText("Your Lightning payment is ready to spend",{exact:true})).toBeVisible();
  const netAmount=page.getByRole("dialog",{name:"Lightning receipt",exact:true}).locator(".payment-result .splash-amount");
  await expect(netAmount).toHaveText("+900 sats");
  await expect(page.getByRole("dialog").locator(".value-list dd")).toHaveText(["1,000 sats","100 sats"]);
  await capture(page,"activity-receive-receipt");
  await page.keyboard.press("Escape");
  await expect(receipt.getByRole("button",{name:"View Lightning receipt",exact:true})).toBeFocused();
  await history();await receipt.getByRole("button",{name:"View Lightning receipt",exact:true}).click();
  await expect(netAmount).toHaveText("+900 sats");
  await page.keyboard.press("Escape");await history();
  const other=page.locator("[data-wallet-activity-id]").filter({hasText:"Lightning receive · 1,900 sats"});
  await other.getByRole("button",{name:"View Lightning receipt",exact:true}).click();
  await expect(netAmount).toHaveText("+1,900 sats");
  await capture(page,"activity-other-receipt");
  if(process.env.ARKET_UI_LIGHTNING)await uiReflow(page,"lightning","activity-receipt");
  await page.keyboard.press("Escape");await history();
  const holdDetails=()=>page.evaluate(()=>{
    const scope=window as typeof window&{holdLightningDetails:boolean;detailsEntered:boolean;detailsReturned:boolean};
    scope.holdLightningDetails=true;scope.detailsEntered=false;scope.detailsReturned=false;
  });
  await holdDetails();
  const opening=receipt.getByRole("button",{name:"View Lightning receipt",exact:true});
  await opening.click();
  await expect.poll(()=>page.evaluate(()=>(window as typeof window&{detailsEntered:boolean}).detailsEntered)).toBe(true);
  await capture(page,"activity-details-pending-click");
  const latest=other.getByRole("button",{name:"View Lightning receipt",exact:true});
  await expect(latest).toBeEnabled();await latest.click();
  await expect(netAmount).toHaveText("+1,900 sats");
  await page.evaluate(()=>(window as typeof window&{releaseLightningDetails:()=>void}).releaseLightningDetails());
  await expect.poll(()=>page.evaluate(()=>(window as typeof window&{detailsReturned:boolean}).detailsReturned)).toBe(true);
  await expect(netAmount).toHaveText("+1,900 sats");
  await capture(page,"activity-latest-selection");
  await page.keyboard.press("Escape");
  await holdDetails();
  await opening.click();
  await expect.poll(()=>page.evaluate(()=>(window as typeof window&{detailsEntered:boolean}).detailsEntered)).toBe(true);
  await receipt.getByRole("button",{name:"Close Lightning details",exact:true}).click();
  await opening.click();
  await expect(netAmount).toHaveText("+900 sats");
  await page.evaluate(()=>(window as typeof window&{releaseLightningDetails:()=>void}).releaseLightningDetails());
  await expect.poll(()=>page.evaluate(()=>(window as typeof window&{detailsReturned:boolean}).detailsReturned)).toBe(true);
  await expect(netAmount).toHaveText("+900 sats");
  await page.keyboard.press("Escape");
  await holdDetails();
  await opening.click();
  await expect.poll(()=>page.evaluate(()=>(window as typeof window&{detailsEntered:boolean}).detailsEntered)).toBe(true);
  await navigate(page,"Market");
  await page.evaluate(()=>(window as typeof window&{releaseLightningDetails:()=>void}).releaseLightningDetails());
  await expect.poll(()=>page.evaluate(()=>(window as typeof window&{detailsReturned:boolean}).detailsReturned)).toBe(true);
  await expect(page.getByRole("main",{name:"Market",exact:true})).toBeVisible();
  await history();await expect(opening).toBeEnabled();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);
 }finally{await context.close();await f.close();}
});

for(const boundary of ["submit","finalize"] as const)
test(`SDK Lightning exact ${boundary} recovery after reload`,async({browser})=>{
 test.setTimeout(90000);const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 let release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
 if(boundary==="finalize")await context.route("**/v1/tx/finalize",async route=>{
  const response=await route.fetch();entered();await held;
  await route.fulfill({response}).catch(()=>{});
 });
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await openReceive(page);const bill=await savedInvoice(f,page);
  if(boundary==="submit")f.loseArkSubmitReply();else f.loseArkFinalizeReply();
  await f.pay(bill);await expect.poll(()=>f.calls.errors).toContain(`fixture lost Ark ${boundary} reply`);
  if(boundary==="finalize")await waiting;
  await capture(page,`lost-${boundary}`);
  await page.reload();release();await unlockWallet(page);await openReceiveReceipt(page);
  await expect(page.getByText("Your Lightning payment is ready to spend",{exact:true})).toBeVisible({timeout:25000});
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
 }finally{release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();}
});

test("a compatible Lightning address pays exactly the reviewed Ark destination, without a swap",async({browser})=>{
 const f=await fixture(),context=await browser.newContext({viewport});
 try{
  await f.routes(context);
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const own=ArkAddress.decode(receiveArkAddress((await page.locator("[data-receive-code]").textContent())!));
  await f.fundVirtual(own.pkScript,42000);await page.keyboard.press("Escape");
  await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
  const key=await SingleKey.fromRandomBytes().xOnlyPublicKey();
  const recipient=new ArkAddress(own.serverPubKey,key,own.hrp),address=recipient.encode();
  const bad=new ArkAddress(key,own.serverPubKey,own.hrp).encode();
  const host="https://example.org",name="alice@example.org";
  const callbacks:string[]=[];
  let destination=bad,amount=1000;
  await context.route(host+"/**",route=>{
    const url=new URL(route.request().url());
    const json=(value:unknown)=>route.fulfill({json:value,headers:{"access-control-allow-origin":"*"}});
    if(url.pathname==="/.well-known/lnurlp/alice")return json({tag:"payRequest",callback:host+"/pay",minSendable:330000,maxSendable:10000000,
      metadata:"[]",paymentOptions:[{type:"lightning",id:"lightning"},{type:"arkade",id:"arkade"}]});
    if(url.pathname!=="/pay")return route.abort();
    callbacks.push(url.search);
    return json({paymentOption:"arkade",paymentDestination:destination,expiresAt:Math.floor(Date.now()/1000)+3600,
      paymentURI:BIP21.create({ark:destination,amount:amount/1e8})});
  });
  await page.getByRole("button",{name:"Send",exact:true}).click();
  const send=page.getByRole("dialog",{name:"Send Bitcoin",exact:true});
  const recipientField=send.getByLabel("Recipient",{exact:true});
  await recipientField.fill("lightning:"+name);
  await send.getByRole("button",{name:"Check Lightning address"}).click();
  await expect(send.getByRole("button",{name:"Review Lightning payment"})).toBeVisible();
  await expect(send.getByRole("button",{name:"Instant Ark",exact:true})).toHaveCount(0);
  await recipientField.fill(name);
  await send.getByRole("button",{name:"Check Lightning address"}).click();
  await send.getByRole("button",{name:"Lightning",exact:true}).click();
  await expect(send.getByRole("button",{name:"Review Lightning payment"})).toBeVisible();
  await send.getByRole("button",{name:"Instant Ark",exact:true}).click();
  await send.getByLabel("Amount in sats",{exact:true}).fill("1000");
  const review=send.getByRole("button",{name:"Review Ark payment"});
  for([destination,amount] of [[bad,1000],[address,1500]] as const){
    await review.click();
    await expect(send.getByRole("alert")).toContainText("Ark address or amount");
    await expect(send.getByRole("button",{name:"Send 1000 sats"})).toHaveCount(0);
  }
  amount=1000;
  await review.click();
  await expect(send.getByText(name,{exact:true})).toBeVisible();
  await expect(send.getByText(address,{exact:true})).toBeVisible();
  await expect(send.getByText("0 sats",{exact:true})).toBeVisible();
  await send.getByRole("button",{name:"Edit payment"}).click();
  await expect(send.getByLabel("Amount in sats",{exact:true})).toHaveValue("1000");
  await review.click();
  const pay=send.getByRole("button",{name:"Send 1000 sats",exact:true});
  await expect(pay).toBeEnabled();
  expect(f.calls.submitArk).toBe(0);
  destination=bad; // A fresh callback would now point elsewhere.
  await pay.click();
  await expect(send.getByRole("heading",{name:"Bitcoin sent",exact:true})).toBeVisible();
  await expect(send.getByText(address,{exact:true})).toBeVisible();
  expect(callbacks).toEqual(Array(4).fill("?amount=1000000&paymentOption=arkade"));
  expect(f.quotes()).toBe(0);expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
  expect(f.coins.some(c=>c.script===Buffer.from(recipient.pkScript).toString("hex")&&c.amount==="1000")).toBe(true);
 }finally{await context.close();await f.close();}
});

test("a unified request keeps the Lightning quote bound to its selected LNURL",async({browser})=>{
 const f=await fixture(),context=await browser.newContext({viewport});
 try{
  await f.routes(context);
  const host="https://example.org",metadata='[["text/plain","Test recipient"]]';
  const target=encodeLnurl(host+"/receiver");
  await context.route(host+"/**",route=>{
    const url=new URL(route.request().url());
    const json=(value:unknown)=>route.fulfill({json:value,headers:{"access-control-allow-origin":"*"}});
    if(url.pathname==="/receiver")return json({tag:"payRequest",callback:host+"/invoice",minSendable:330000,maxSendable:10000000,metadata,
      paymentOptions:[{type:"lightning",id:"lightning"},{type:"arkade",id:"arkade"}]});
    if(url.pathname==="/invoice"&&url.searchParams.get("amount")==="1000000")
      return json({pr:fixtureInvoice("c1".repeat(32),1000,undefined,undefined,metadata),routes:[]});
    return route.abort();
  });
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
  await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"Send",exact:true}).click();
  const send=page.getByRole("dialog",{name:"Send Bitcoin",exact:true}),recipient=send.getByLabel("Recipient",{exact:true});
  await recipient.fill(`bitcoin:?ark=${address}&lightning=${target}`);
  await send.getByRole("button",{name:"Lightning",exact:true}).click();
  await send.getByRole("button",{name:"Check Lightning address"}).click();
  await send.getByLabel("Amount in sats",{exact:true}).fill("1000");
  await send.getByRole("button",{name:"Review Lightning payment"}).click();
  await expect.poll(()=>f.quotes()).toBe(1);
  const pay=send.getByRole("button",{name:"Pay 1100 sats",exact:true});
  await expect(pay).toBeEnabled();
  await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"Send",exact:true}).click();
  await expect(pay).toBeEnabled();
  expect(f.quotes()).toBe(1);
  await recipient.fill(`bitcoin:?ark=${address}&lightning=${encodeLnurl(host+"/other")}`);
  await send.getByRole("button",{name:"Lightning",exact:true}).click();
  await expect(pay).toHaveCount(0);
  await expect(send.getByRole("button",{name:"Check Lightning address"})).toBeVisible();
  expect(f.calls.submitArk).toBe(0);
 }finally{await context.close();await f.close();}
});

for(const [repair,title] of [
 [false,"default receive code waits for Lightning, reuses the receiver and carries the selected invoice amount"],
 [true,"Receive repairs a changed binding only on demand and rechecks a missing registration after reload"],
] as const)test(title,async({browser})=>{
 const f=await boardingFixture(),context=await browser.newContext({viewport});
 const host="https://lnurl.mutinynet.arkade.sh";
 const expectedInvoice=fixtureInvoice("ab".repeat(32),1000);
 let boundAddress="",callbackAmount="",lookups=0,capabilities=0,claims=0,bindings=0;
 let registration:{arkadeAddress:string;boardingAddress:string;claimPublicKey:string}|undefined;
 let releaseBinding!:()=>void;
 const heldBinding=new Promise<void>(resolve=>{releaseBinding=resolve;});
 try{
  await context.grantPermissions(["clipboard-read","clipboard-write"]);
  await context.route(host+"/**",async route=>{
    const request=route.request(),url=new URL(request.url());
    const json=(value:unknown)=>route.fulfill({json:value,headers:{"access-control-allow-origin":"*"}});
    if(request.method()==="OPTIONS")return route.fulfill({status:204,headers:{"access-control-allow-origin":"*","access-control-allow-headers":"authorization,content-type","access-control-allow-methods":"GET,POST"}});
    if(url.pathname==="/lnurl/address"){
      if(request.method()==="GET"){
        lookups++;
        return json(registration?[{...registration,domain:url.hostname,handle:"fixture",status:"active",
          sessionLnurl:"fixture",nameless:true,lightningAddress:null}]:[]);
      }
      claims++;
      return json({handle:"fixture",sessionLnurl:"fixture"});
    }
    if(url.pathname==="/lnurl/domain"){
      capabilities++;
      return json({allocationModes:["session"],requireApiKey:false});
    }
    if(url.pathname==="/lnurl/address/fixture/arkade"){
      bindings++;
      const {arkadeAddress,boardingAddress,claimPublicKey}=request.postDataJSON();
      boundAddress=arkadeAddress;
      await heldBinding;
      registration={arkadeAddress,boardingAddress,claimPublicKey};
      return json({});
    }
    if(url.pathname.startsWith("/lnurl/"))return json({tag:"payRequest",callback:host+"/callback",minSendable:330000,maxSendable:100000000,metadata:"[]"});
    if(url.pathname==="/callback"){
      callbackAmount=url.searchParams.get("amount")??"";
      return json({pr:expectedInvoice,routes:[]});
    }
    return route.abort();
  });
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);
  await navigate(page,"Home");
  const receive=page.getByRole("button",{name:"Receive",exact:true});
  const panel=page.locator("[data-receive-panel]");
  const codeText=panel.locator("[data-receive-code]");
  const copy=page.getByRole("button",{name:"Copy payment request",exact:true});
  const copied=page.getByRole("button",{name:"Payment request copied",exact:true});
  expect(lookups).toBe(0);
  // Even after claiming a receiver it cannot be paid until the wallet is bound.
  for(let opening=0;opening<2;opening++){
    if(opening)await page.keyboard.press("Escape");
    await receive.click();
    await expect.poll(()=>boundAddress).toMatch(/^tark1/);
    await expect(page.getByText("Choose another QR format",{exact:true})).toBeVisible();
    await expect(panel.locator("svg.payment-qr")).toHaveCount(0);
    await expect(codeText).toHaveCount(0);
    await expect(copy).toHaveCount(0);
  }
  releaseBinding();
  await expect(panel.getByRole("img",{name:"Receive payment request QR code"})).toBeVisible();
  const first=(await codeText.textContent())!;
  const initial=new URL(first);
  expect(initial.pathname).toMatch(/^tb1/);
  expect(initial.searchParams.get("ark")).toBe(boundAddress);
  expect(initial.searchParams.get("lightning")).toMatch(/^lnurl1/i);
  await expect(panel.getByText("Scan or share to receive bitcoin onchain, via Lightning or via Arkade.",{exact:true})).toBeVisible();
  if(repair){
    // A changed binding is never repaired in the background. Opening Receive
    // must still let the SDK rebind it before returning the unified QR.
    registration!.arkadeAddress="stale";
    await page.reload();
    await unlockWallet(page,false);
    await navigate(page,"Home");
    await expect.poll(()=>lookups).toBe(2);
    expect(bindings).toBe(1);
    await receive.click();
    await expect(codeText).toHaveText(first);
    expect({lookups,capabilities,claims,bindings}).toEqual({lookups:2,capabilities:1,claims:1,bindings:2});
    expect(registration!.arkadeAddress).toBe(initial.searchParams.get("ark"));

    // Another device can register between an empty precheck and opening Receive.
    const restored=registration;
    registration=undefined;
    await page.reload();
    await unlockWallet(page,false);
    await navigate(page,"Home");
    await expect.poll(()=>lookups).toBe(3);
    registration=restored;
    await receive.click();
    await expect(codeText).toHaveText(first);
    expect({lookups,capabilities,claims,bindings}).toEqual({lookups:4,capabilities:1,claims:1,bindings:2});
    return;
  }
  await uiCapture(page,"lightning","unified-ready",true);
  // Scan the actual pixels, including the fox, with the wallet's own reader.
  for(const width of [320,390]){
    await page.setViewportSize({width,height:844});
    const png=await panel.locator(".receive-plate").screenshot();
    const pixels=await page.evaluate(async encoded=>{
      const image=new Image();
      image.src="data:image/png;base64,"+encoded;
      await image.decode();
      const canvas=document.createElement("canvas");
      canvas.width=image.width;canvas.height=image.height;
      const ctx=canvas.getContext("2d")!;
      ctx.drawImage(image,0,0);
      // Keep Playwright's binary transport instead of serializing each channel as a number.
      return {width:image.width,height:image.height,data:ctx.getImageData(0,0,image.width,image.height).data};
    },png.toString("base64"));
    expect(jsQR(pixels.data,pixels.width,pixels.height)?.data).toBe(first);
  }
  await page.setViewportSize(viewport);
  await copy.click();
  await expect(copied).toBeVisible();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(first);
  await page.evaluate(()=>Object.defineProperty(navigator.clipboard,"writeText",{value:()=>Promise.reject(new Error("fixture unavailable"))}));
  await copied.click();
  await expect(page.getByRole("region",{name:"Receiving details"}).getByRole("alert")).toContainText("Could not copy");
  await expect(copy).toBeVisible();
  await page.keyboard.press("Escape");
  await receive.click();
  await expect(codeText).toHaveText(first);
  await page.getByText("Set an amount",{exact:true}).click();
  await page.getByLabel("Amount in sats (optional)").fill("1234");
  const manual=new URL((await page.locator("[data-receive-code]").textContent())!);
  expect(manual.searchParams.get("amount")).toBe("0.00001234");
  expect(manual.searchParams.has("lightning")).toBe(false);
  await page.getByLabel("Amount in sats (optional)").fill("");
  await chooseReceiveFormat(page,"Lightning");
  await expect(codeText).toHaveText(initial.searchParams.get("lightning")!);
  expect(lookups).toBe(1);
  expect(callbackAmount).toBe("");
  const bill=await invoice(page);
  expect(bill).toBe(expectedInvoice);
  await expect(panel).toContainText("Lightning fee unknown");
  await chooseReceiveFormat(page,"Unified");
  await expect(panel).toContainText("Lightning fee unknown");
  const code=new URL((await page.locator("[data-receive-code]").textContent())!);
  expect(code.protocol).toBe("bitcoin:");
  expect(code.searchParams.get("amount")).toBe("0.00001000");
  expect(code.searchParams.get("lightning")).toBe(bill);
  expect(code.searchParams.get("ark")).toMatch(/^tark1/);
  expect(code.searchParams.get("ark")).toBe(boundAddress);
  expect(callbackAmount).toBe("1000000");
  // The fixed invoice uses the already verified receiver and a fresh callback.
  expect({lookups,capabilities,claims,bindings}).toEqual({lookups:1,capabilities:1,claims:1,bindings:1});

  // After a real reload the unlocked wallet can check an existing registration
  // before Receive opens. Neither the old invoice nor the amount is reusable.
  await page.reload();
  await unlockWallet(page,false);
  await navigate(page,"Home");
  await expect.poll(()=>lookups).toBe(2);
  await receive.click();
  await expect(codeText).toHaveText(first);
  expect({lookups,capabilities,claims,bindings}).toEqual({lookups:2,capabilities:1,claims:1,bindings:1});
 }finally{releaseBinding();await context.close();await f.close();}
});

test("a failed Lightning lookup leaves local receive routes available and can be retried in Unified",async({browser})=>{
 const f=await fixture(),context=await browser.newContext({viewport});
 let lookups=0,failLookup!:()=>void;
 const heldLookup=new Promise<void>(resolve=>{failLookup=resolve;});
 try{
  await f.routes(context);
  await context.route("https://lnurl.mutinynet.arkade.sh/lnurl/address",async route=>{
    if(route.request().method()!=="GET" || ++lookups!==1)return route.fallback();
    await heldLookup;
    return route.fulfill({status:503,headers:{"access-control-allow-origin":"*"},json:{}});
  });
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);
  await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
  await expect.poll(()=>lookups).toBe(1);
  const panel=page.locator("[data-receive-panel]");
  const codeText=panel.locator("[data-receive-code]");
  await chooseReceiveFormat(page,"Ark");
  await expect(codeText).toHaveText(/^tark1/);
  const ark=(await codeText.textContent())!;
  await chooseReceiveFormat(page,"Bitcoin");
  await expect(codeText).toHaveText(/^bitcoin:tb1/);
  const bitcoin=(await codeText.textContent())!;
  await expect(page.getByText("Opening Bitcoin receiving…",{exact:true})).toHaveCount(0);
  await chooseReceiveFormat(page,"Unified");
  await expect(codeText).toHaveCount(0);
  failLookup();
  await expect(panel.getByText("Scan or share to receive bitcoin onchain or via Arkade.",{exact:true})).toBeVisible();
  const local=new URL((await codeText.textContent())!);
  expect(local.protocol+local.pathname).toBe(bitcoin);
  expect(local.searchParams.get("ark")).toBe(ark);
  expect(local.searchParams.has("lightning")).toBe(false);
  const retry=page.getByRole("button",{name:"Retry Lightning",exact:true});
  await retry.click();
  await expect(codeText).toHaveText(/lightning=lnurl1/i);
  await expect(retry).toHaveCount(0);
  expect(lookups).toBe(2);

  // A new unlock must confirm the binding again, even for the same wallet.
  await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
  await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
  await unlockWallet(page,false);
  await navigate(page,"Home");
  // This provider always returns an empty list. Confirm it before a new claim.
  await expect.poll(()=>lookups).toBe(3);
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  await expect(codeText).toHaveText(/lightning=lnurl1/i);
  expect(lookups).toBe(4);
 }finally{failLookup();await context.close();await f.close();}
});

test("SDK Lightning underfunding withholds the preimage until the full quote is funded",async({browser})=>{
 test.setTimeout(90000);const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await openReceive(page);const bill=await savedInvoice(f,page);
  const receipt=page.getByRole("dialog",{name:"Lightning details",exact:true});
  await expect(receipt.getByText("Waiting for Lightning payment",{exact:true})).toBeVisible();
  const partial=await f.pay(bill,500);
  // Reach the SDK's refusal before topping up. An unrelated indexer read can
  // finish while the swap manager still sees the original unpaid invoice.
  await expect(receipt.getByText("Waiting for confirmation of your Lightning funds",{exact:true})).toBeVisible({timeout:25000});
  expect(f.calls.submitArk).toBe(0);
  expect(f.calls.finalizeArk).toBe(0);
  expect(f.coins.find(coin=>coin.outpoint.txid===partial)?.isSpent).toBe(false);

  const topUp=await f.pay(bill,400);
  await ready(page);
  expect(f.calls.submitArk).toBe(1);
  expect(f.calls.finalizeArk).toBe(1);
  const inputs=[partial,topUp].map(txid=>f.coins.find(coin=>coin.outpoint.txid===txid));
  expect(inputs.map(coin=>coin?.isSpent)).toEqual([true,true]);
  expect(inputs[0]?.arkTxid).toMatch(/^[0-9a-f]{64}$/);
  expect(inputs[1]?.arkTxid).toBe(inputs[0]?.arkTxid);
 }finally{await context.close();await f.close();}
});

test("background SDK claim excludes a simultaneous trade approval and then releases the wallet",async({browser})=>{
 test.setTimeout(90000);
 const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 let release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
 await context.route("**/v1/tx/finalize",async route=>{entered();await held;await route.fallback();});
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await openReceive(page);
  await chooseReceiveFormat(page,"Ark");
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
  await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
  await chooseReceiveFormat(page,"Lightning");
  const bill=await savedInvoice(f,page);await f.pay(bill);await waiting;
  await expect(page.getByText("Waiting for your Ark funds.",{exact:true})).toBeVisible();
  await expect(page.locator(".payment-result")).toContainText("Lightning invoice paid");
  await expect(page.locator(".payment-result")).not.toContainText("+");
  await expect(page.getByRole("img",{name:"Receive invoice QR code"})).toHaveCount(0);
  await capture(page,"claim-processing");
  await page.keyboard.press("Escape");await navigate(page,"Activity");
  await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
  const pendingReceipt=page.locator("[data-wallet-activity-id]").filter({hasText:"Lightning receive · 900 sats"});
  await pendingReceipt.getByRole("button",{name:"View Lightning details",exact:true}).click();
  await expect(page.getByRole("dialog",{name:"Lightning details",exact:true})).toContainText("Waiting for your Ark funds.");
  await expect(page.getByRole("button",{name:"Continue saved invoice",exact:true})).toHaveCount(0);
  await capture(page,"claim-active-details");
  await page.keyboard.press("Escape");await navigate(page,"Market");
  await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page,{role:"buyer"});
  await confirmOffer(page);
  await expect(page.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","draft");
  await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","draft");
  await capture(page,"trade-waits-for-claim");
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(0);
  release();await expect.poll(()=>f.calls.finalizeArk).toBe(1);
  await expect(page.locator("[data-wallet-balance]")).toContainText("42,900");
  await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
  await expect(page.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","listed",{timeout:30000});
  expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);
 }finally{release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();}
});

test("a funded take waits for a held SDK claim before matching",async({browser})=>{
 test.setTimeout(90000);
 const f=await fixture(),makerContext=await browser.newContext({viewport}),context=await browser.newContext({viewport});
 await f.routes(makerContext);await f.routes(context);
 let release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
 try{
  const maker=await makerContext.newPage(),page=await context.newPage();
  for(const p of [maker,page]){
   await p.goto(f.url);await createWallet(p);await navigate(p,"Home");await p.getByRole("button",{name:"Receive",exact:true}).click();
   const address=receiveArkAddress((await p.locator("[data-receive-code]").textContent())!);
   await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);await p.keyboard.press("Escape");
   await expect(p.locator("[data-wallet-balance]")).toContainText("42,000");
  }
  await navigate(maker,"Market");await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(maker,{role:"seller"});
  await confirmOffer(maker);await confirmTradeAction(maker,"Lock 5,000 sats and publish offer");
  const room=maker.locator("[data-trade-id]");await expect(room).toHaveAttribute("data-trade-state","listed");const id=await room.getAttribute("data-trade-id");
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="command"&&JSON.parse(request.payload).command.action==="pair_bond"){const current=await f.trade(id!);expect(JSON.parse(current.details!).locks.some((lock:{role:string})=>lock.role==="taker_bond")).toBe(true);}});
  await context.route("**/v1/tx/finalize",async route=>{entered();await held;await route.fallback();});
  await openReceive(page);const bill=await savedInvoice(f,page);await f.pay(bill);await waiting;
  await page.keyboard.press("Escape");await navigate(page,"Market");
  await page.locator(`[data-offer-id="${id}"]`).click();
  await reviewFundedTake(page);
  await confirmFundedTake(page);
  const blocked=page.getByRole("status").filter({hasText:"A wallet operation is finishing. No new payment has started; retry once it completes."});
  await expect(blocked).toBeVisible();
  expect((await f.trade(id!)).state).toBe("listed");
  expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(1);
  release();await expect.poll(()=>f.calls.finalizeArk).toBe(2);
  await expect(page.locator("[data-wallet-balance]")).toContainText("42,900");
  await confirmTradeAction(page,"Lock 5,000 sats and accept offer");
  await expect(room).toHaveAttribute("data-trade-state","matched");
  expect(f.calls.submitArk).toBe(3);expect(f.calls.finalizeArk).toBe(3);
 }finally{release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await makerContext.close();await f.close();}
});

type VerificationWindow=typeof window&{syncChecks:number;outcomeAt:number;verifiedAt:number};
for(const scope of ["claim","withdrawal","Bitcoin exit","claim with another trade selected","claim after locking"] as const)test(`trade funding verification wakes promptly after a long competing SDK ${scope}`,async({browser})=>{
 const competing=scope.startsWith("claim")?"claim":scope;
 // The intentional provider hold is in addition to setup and settlement.
 const replaced=scope!==competing;
 const heldMs=replaced?1000:competing==="withdrawal"?11000:competing==="Bitcoin exit"?1000:20000;
 test.setTimeout(120000+heldMs);
 const f=await fixture(),makerContext=await browser.newContext({viewport}),context=await browser.newContext({viewport});
 await f.routes(makerContext);await f.routes(context);
 await context.addInitScript(competing=>{
  const app=window as VerificationWindow,Native=Worker;
  app.syncChecks=app.outcomeAt=app.verifiedAt=0;
  window.Worker=class extends Native{
   private exitRequest?:string;
   constructor(url:string|URL,options?:WorkerOptions){
    super(url,options);
    this.addEventListener("message",({data})=>{
     const state=data.state??data.result?.state;
     const finished=competing==="claim"?state?.lightning?.phase==="ready":
      competing==="withdrawal"?["broadcast","confirmed"].includes(state?.withdrawal?.phase):
      this.exitRequest&&data.id===this.exitRequest&&data.error;
     if(finished)app.outcomeAt||=performance.now();
     if(state?.tradeProgress?.intent==="secure"&&state.tradeProgress.pending)app.verifiedAt||=performance.now();
    });
   }
   override postMessage(message:any,options?:Transferable[]|StructuredSerializeOptions){
    if(message.command?.method==="tradeAction"&&message.command.action==="sync")app.syncChecks++;
    if(message.command?.method==="bitcoinRecovery"&&message.command.action==="execute")this.exitRequest=message.id;
    Reflect.apply(Native.prototype.postMessage,this,[message,options]);
   }
  };
 },competing);
 let exitPoint="";
 let release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
 try{
  const maker=await makerContext.newPage(),page=await context.newPage();
  await setupParticipants([maker,page],async p=>{
   await p.goto(f.url);await createWallet(p);
   if(p===page&&competing==="Bitcoin exit"){
    await configureRecovery(p,[f.a.url,f.b.url]);await openSettingsSection(p,"advanced");await p.getByRole("button",{name:"Enable exit access",exact:true}).click();
    await navigate(p,"Home");await p.getByRole("button",{name:"Receive",exact:true}).click();
    const own=receiveArkAddress((await p.locator("[data-receive-code]").textContent())!);
    const txid=await f.fundVirtual(ArkAddress.decode(own).pkScript,42000);
    await p.keyboard.press("Escape");await waitForExitCoverage(p,1);
    const coin=f.coins.find(c=>c.outpoint.txid===txid)!;
    exitPoint=`${coin.outpoint.txid}:0`;coin.isUnrolled=true;f.hint();
   }
   await navigate(p,"Home");await p.getByRole("button",{name:"Receive",exact:true}).click();
   const address=receiveArkAddress((await p.locator("[data-receive-code]").textContent())!),amount=p===maker?250000:42000;
   await f.fundVirtual(ArkAddress.decode(address).pkScript,amount);await p.keyboard.press("Escape");
   await expect(p.locator("[data-wallet-balance]")).toContainText(amount.toLocaleString("en-US"));await navigate(p,"Market");
  });
  await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(maker,{role:"seller"});
  await confirmOffer(maker);await confirmTradeAction(maker,"Lock 5,000 sats and publish offer",{manualPairing:true});
  const room=maker.locator("[data-trade-id]");
  await expect(room).toHaveAttribute("data-trade-state","listed",{timeout:30000});
  const id=await room.getAttribute("data-trade-id");
  await page.locator(`[data-offer-id="${id}"]`).click();await takeOffer(page);
  await expect(room).toHaveAttribute("data-locked-outputs","2",{timeout:30000});
  if(competing==="claim"){
   await context.route("**/v1/tx/finalize",async route=>{entered();await held;await route.fallback();});
   await navigate(page,"Home");await openReceive(page);const bill=await savedInvoice(f,page);await f.pay(bill);
  }else if(competing==="Bitcoin exit"){
   await navigate(page,"Settings");const recovery=await openBitcoinRecovery(page);
   await recovery.getByRole("button",{name:"Review unilateral exit",exact:true}).click();
   await recovery.getByLabel("Saved Bitcoin output").selectOption(exitPoint);
   await recovery.getByRole("button",{name:"Continue",exact:true}).click();
   await recovery.getByRole("button",{name:"Start unilateral exit",exact:true}).click();
   const approval=recovery.getByRole("button",{name:"Approve and continue",exact:true});
   await expect(approval).toBeVisible();
   let intercepted=false;
   await context.route(`**/bitcoin/api/tx/${exitPoint.split(":")[0]}/status`,async route=>{if(intercepted){await route.fallback();return;}intercepted=true;entered();await held;await route.fulfill({status:503,json:{error:"fixture unavailable"}});});
   await approval.click();
  }else{
   await context.route("**/v1/batch/tree/submitNonces",async route=>{entered();await held;await route.fallback();});
   // Releasing nonces is still mid-settlement. A slow later provider phase
   // cannot be mistaken for a delayed wake after SDK completion.
   await context.route("**/v1/batch/tree/submitSignatures",async route=>{await new Promise(resolve=>setTimeout(resolve,4000));await route.fallback();});
   await navigate(page,"Home");await page.getByRole("button",{name:"Send",exact:true}).click();
   await page.getByLabel("Recipient",{exact:true}).fill((await OnchainWallet.create(SingleKey.fromRandomBytes(),"mutinynet",arkOnly)).address);
   const withdrawal=page.getByRole("region",{name:"Bitcoin withdrawal",exact:true});
   await withdrawal.getByLabel("Recipient amount in sats").fill("20000");
   await withdrawal.getByRole("button",{name:"Review Bitcoin withdrawal",exact:true}).click();
   await withdrawal.getByRole("button",{name:/Send .* sats to Bitcoin/}).click();
  }
  await waiting;await openSavedTrade(page,id!);
  await confirmTradeAction(maker,"Lock 100,000 sats");
  await expect.poll(async()=>JSON.parse((await f.trade(id!)).details!).makerBondPaired,{timeout:30000}).toBe(true);
  await expect(room).toHaveAttribute("data-locked-outputs","2");
  await expect(page.getByRole("button",{name:/^I've sent /})).toHaveCount(0);
  expect((await f.trade(id!)).state).toBe("matched");
  const checks=await page.evaluate(()=>(window as typeof window&{syncChecks:number}).syncChecks);
  await uiCapture(page,`trade/${competing}-interference`,"verification-deferred",true);
  // Claim/withdrawal waits outlast several old network retries. The Bitcoin
  // read fails during preflight, so its command returns an error before execution.
  await new Promise(resolve=>setTimeout(resolve,heldMs));
  await expect(page.getByRole("button",{name:/^I've sent /})).toHaveCount(0);
  expect(await page.evaluate(()=>(window as typeof window&{syncChecks:number}).syncChecks)-checks).toBeLessThanOrEqual(1);
  if(scope==="claim with another trade selected"){
   await navigate(page,"Market");
   await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
   await prepareOfferReview(page);await confirmOffer(page);
   const selection=page.locator("[data-trade-id]");await expect(selection).toHaveAttribute("data-trade-state","draft");
   const selected=await selection.getAttribute("data-trade-id");expect(selected).not.toBe(id);
   release();await expect.poll(()=>f.calls.finalizeArk).toBe(4);
   await expect(selection).toHaveAttribute("data-trade-id",selected!);await expect(selection).toHaveAttribute("data-trade-state","draft");
   await expect(page.getByRole("region",{name:"Chat",exact:true})).toHaveCount(0);
   expect(f.calls.submitArk).toBe(4);await uiCapture(page,"trade/claim-interference","late-wake-keeps-selection",true);return;
  }
  if(scope==="claim after locking"){
   await page.getByRole("button",{name:"Lock wallet",exact:true}).first().click();
   await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
   const afterLock=await page.evaluate(()=>(window as typeof window&{syncChecks:number}).syncChecks);
   release();await new Promise(resolve=>setTimeout(resolve,500));
   await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
   await expect(page.locator("[data-trade-id]")).toHaveCount(0);
   expect(await page.evaluate(()=>(window as typeof window&{syncChecks:number}).syncChecks)).toBe(afterLock);
   expect(f.calls.submitArk).toBe(4);return;
  }
  // Measure wake-up in the browser. Releasing the held request still leaves
  // provider work, and the final button also requires a signed payout receipt.
  expect(await page.evaluate(()=>(window as VerificationWindow).verifiedAt)).toBe(0);
  const started=performance.now();release();
  await page.waitForFunction(()=>{
   const app=window as VerificationWindow;
   return app.outcomeAt&&app.verifiedAt;
  },undefined,{timeout:30000});
  const wakeMs=await page.evaluate(()=>{
   const app=window as VerificationWindow;
   // A claim can release the SDK before its final state reaches the UI.
   return Math.max(0,app.verifiedAt-app.outcomeAt);
  });
  expect(wakeMs).toBeLessThan(3000);
  await expect(page.getByRole("button",{name:/^I've sent /})).toBeEnabled({timeout:30000});
  await expect(maker.getByRole("region",{name:"Chat",exact:true})).toBeVisible();
  expect(f.calls.submitArk).toBe(competing==="claim"?4:3);expect(f.calls.finalizeArk).toBe(competing==="claim"?4:3);
  expect(f.calls.register).toBe(competing==="withdrawal"?1:0);expect(f.calls.finalize).toBe(competing==="withdrawal"?1:0);
  expect(f.calls.bitcoinBroadcast).toBe(0);
  console.info(JSON.stringify({fixture:"deferred trade verification",competing,heldMs,wakeMs,observedAfterReleaseMs:performance.now()-started,live:false}));
  await uiCapture(page,`trade/${competing}-interference`,"verification-resumed");
 }finally{release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await makerContext.close();await f.close();}
});

for(const boundary of ["normal","submit","finalize","held finalize","late finalize","dropped finalize","accept storage"] as const)
test(`SDK Lightning send ${boundary}: no backup/writer prerequisites or repeated funding`,async({browser})=>{
 test.setTimeout(90000);
 let release!:()=>void,entered!:()=>void,requests=0;
 const held=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
 const f=await fixture(boundary==="late finalize"?async()=>{requests++;entered();await held;}:undefined);
 const context=await browser.newContext({viewport});await f.routes(context);
 f.a.rejectWrites=true;f.b.rejectWrites=true;let writers=0;
 f.serviceHook(async(request,phase)=>{if(phase==="request"&&(request.operation==="writer"||request.operation==="execute")){writers++;return false;}});
 if(boundary==="held finalize")await context.route("**/v1/tx/finalize",async route=>{entered();await held;await route.fallback();});
 if(boundary==="dropped finalize")await context.route("**/v1/tx/finalize",async route=>{requests++;entered();await route.abort("aborted");});
 try{
  const page=await context.newPage(),preimage=crypto.getRandomValues(new Uint8Array(32));
  const {sha256}=await import("@noble/hashes/sha2.js"),hash=Buffer.from(sha256(preimage)).toString("hex"),bill=fixtureInvoice(hash,1000);
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
  await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);await page.keyboard.press("Escape");
  await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled({timeout:15000});await page.getByRole("button",{name:"Send",exact:true}).click();
  await page.getByLabel("Recipient",{exact:true}).fill(bill);
  await page.getByRole("button",{name:"Review Lightning payment",exact:true}).click();
  await expect(page.getByRole("button",{name:"Pay 1100 sats",exact:true})).toBeEnabled({timeout:20000});await capture(page,"send-review");
  await page.getByRole("button",{name:"About Lightning quoted fee",exact:true}).click();
  await expect(page.getByRole("tooltip")).toContainText("If the quote changes, you must approve it again.");
  await uiCapture(page,"lightning","quoted-fee-help",true);await page.keyboard.press("Escape");
  if(boundary==="accept storage"){
    await page.workers().find(w=>w.url().includes("worker"))!.evaluate(()=>{
      const scope=self as typeof self&{restoreSwapStorage?:()=>void},add=IDBObjectStore.prototype.add;
      scope.restoreSwapStorage=()=>{IDBObjectStore.prototype.add=add;};
      IDBObjectStore.prototype.add=function(...args:Parameters<typeof add>){
        const request=add.apply(this,args);
        if(this.name==="swapRecords")this.transaction.abort();
        return request;
      };
    });
    await page.getByRole("button",{name:"Pay 1100 sats",exact:true}).click();
    await expect(page.locator("dialog[open]").getByText("Payment was not submitted",{exact:true})).toBeVisible();
    await expect(page.getByLabel("Recipient",{exact:true})).toHaveValue(bill);
    expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);
    await page.workers().find(w=>w.url().includes("worker"))!.evaluate(()=>{(self as typeof self&{restoreSwapStorage:()=>void}).restoreSwapStorage();});
  }
  if(boundary==="submit")f.loseArkSubmitReply();if(boundary==="finalize")f.loseArkFinalizeReply();
  const fundingStarted=performance.now();
  const finalizeReply=boundary==="normal"?context.waitForEvent("response",{predicate:response=>new URL(response.url()).pathname.endsWith("/v1/tx/finalize")&&response.ok()})
    .then(async response=>{await response.finished();return performance.now()-fundingStarted;}):Promise.resolve(undefined);
  const feedback=page.evaluate(()=>{
   const scope=window as typeof window&{fundingFeedbackMs?:number},started=performance.now();
   const observer=new MutationObserver(()=>{
    if([...document.querySelectorAll("dialog[open] [role=status]")].some(node=>node.textContent==="Sending your approved Lightning payment")){
     scope.fundingFeedbackMs=performance.now()-started;observer.disconnect();
    }
   });observer.observe(document.body,{subtree:true,childList:true,characterData:true});
  });await feedback;
  await page.getByRole("button",{name:"Pay 1100 sats",exact:true}).click();await expect.poll(()=>f.calls.submitArk).toBe(1);
  if(boundary==="held finalize"){
    await waiting;await page.keyboard.press("Escape");await navigate(page,"Activity");
    await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    const row=page.locator("[data-wallet-activity-id]").filter({hasText:"Lightning send · 1,000 sats"});
    await row.getByRole("button",{name:"View Lightning details",exact:true}).click();
    await expect(page.getByRole("dialog",{name:"Lightning details",exact:true})).toContainText("Sending your approved Lightning payment");
    await capture(page,"funding-active-details");
    expect(f.calls.finalizeArk).toBe(0);
    release();
  }
  if(boundary==="submit"||boundary==="finalize"){
    // Submission alone does not prove the provider applied the effect whose reply we lost.
    await expect.poll(()=>f.calls.errors).toContain(`fixture lost Ark ${boundary} reply`);
    await page.reload();await unlockWallet(page);await navigate(page,"Home");
  }
  if(boundary==="late finalize"||boundary==="dropped finalize"){
    await waiting;await page.reload();await unlockWallet(page);await navigate(page,"Home");
    await page.getByRole("button",{name:"View Lightning payment",exact:true}).click();
    const resume=page.getByRole("button",{name:"Continue saved Lightning payment",exact:true});
    await expect(resume).toBeEnabled();const quotes=f.quotes();
    const checked=context.waitForEvent("response",{predicate:response=>{
      const url=new URL(response.url());
      return response.ok()&&url.pathname.endsWith("/v1/indexer/vtxos")&&url.searchParams.has("outpoints");
    }});
    await Promise.all([checked,resume.click()]);await expect(resume).toBeEnabled();
    await expect(page.locator("[data-wallet-balance]")).toHaveText(/^0\s*sats$/);
    await expect(page.getByRole("button",{name:"Pay 1100 sats",exact:true})).toHaveCount(0);
    expect(requests).toBe(1);expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(0);
    expect(f.quotes()).toBe(quotes);expect(writers).toBe(0);
    if(boundary==="dropped finalize"){preimage.fill(0);return;}
    release();
  }
  await expect.poll(()=>f.calls.finalizeArk).toBe(1);
  const fundingMs=performance.now()-fundingStarted,providerFinalizeReplyMs=await finalizeReply;
  const quote=f.solver.quotes.get(hash)!;
  await f.claimVirtual(ArkadeContractHandler.createScript(quote.params!),SingleKey.fromPrivateKey(f.solver.secretKey),preimage,quote.amount);
  if(boundary==="submit"||boundary==="finalize")await page.getByRole("button",{name:"View Lightning payment",exact:true}).click();
  await expect(page.locator("dialog[open]").getByText("Lightning payment complete",{exact:true})).toBeVisible({timeout:20000});await capture(page,"send-complete");
  const feedbackMs=await page.evaluate(()=>(window as typeof window&{fundingFeedbackMs?:number}).fundingFeedbackMs);
  if(boundary==="normal"){
    await page.keyboard.press("Escape");await page.reload();await unlockWallet(page);
    await navigate(page,"Activity");await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    const receipt=page.locator("[data-wallet-activity-id]").filter({hasText:"Lightning send · 1,000 sats"});
    await receipt.getByRole("button",{name:"View Lightning receipt",exact:true}).click();
    await expect(page.getByRole("dialog",{name:"Lightning receipt",exact:true})).toBeVisible();
    await expect(page.getByRole("region",{name:"Lightning payment",exact:true})).toContainText("Lightning payment complete");
    await capture(page,"activity-send-receipt");
  }
  if(boundary==="normal")console.info(JSON.stringify({fixture:"Lightning send",fundingMs,providerFinalizeReplyMs,
    feedbackMs,...await f.metrics(),
    calls:f.calls,liveNetwork:false,timing:"DOM feedback from armed observer; fundingMs includes assertion polling; providerFinalizeReplyMs uses the actual HTTP completion; solver completion supplied explicitly by fixture, not live Lightning latency"}));
  expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);expect(writers).toBe(0);
  preimage.fill(0);
 }finally{release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();}
});

for(const kind of ["receive","send"] as const)
for(const recovery of ["backup","conflict","terminal conflict"] as const)
test(`SDK Lightning ${kind} ${recovery} details explain missing recovery without offering a replacement`,async({browser})=>{
 test.setTimeout(90000);
 const restoredRecovery=recovery==="backup"?"backup":"conflict",terminal=recovery==="terminal conflict";
 const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);
  if(kind==="receive"){
   await openReceive(page);await savedInvoice(f,page);
   await page.getByRole("dialog").getByRole("button",{name:"Close Lightning details",exact:true}).click();
  }else{
   await navigate(page,"Home");
   await page.getByRole("button",{name:"Receive",exact:true}).click();
   await f.fundVirtual(ArkAddress.decode(receiveArkAddress((await page.locator("[data-receive-code]").textContent())!)).pkScript,42000);
   await page.keyboard.press("Escape");await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
   await page.getByRole("button",{name:"Send",exact:true}).click();
   await page.getByLabel("Recipient",{exact:true}).fill(fixtureInvoice("87".repeat(32),1000));
   await page.getByRole("button",{name:"Review Lightning payment",exact:true}).click();
   await expect(page.getByRole("button",{name:"Pay 1100 sats",exact:true})).toBeVisible();
   await page.workers().find(w=>w.url().includes("worker"))!.evaluate(()=>{
    const put=IDBObjectStore.prototype.put,scope=self as typeof self&{restoreSwapStorage:()=>void};
    scope.restoreSwapStorage=()=>{IDBObjectStore.prototype.put=put;};
    IDBObjectStore.prototype.put=function(...args:Parameters<typeof put>){
     if(this.name==="swapRecords" && args[0]?.attempts?.length)throw new DOMException("Fixture stops before disclosure","QuotaExceededError");
     return put.apply(this,args);
    };
   });
   await page.getByRole("button",{name:"Pay 1100 sats",exact:true}).click();
   await expect(page.locator("dialog[open]").getByText("Payment was not submitted",{exact:true})).toBeVisible();
   await page.workers().find(w=>w.url().includes("worker"))!.evaluate(()=>{(self as typeof self&{restoreSwapStorage:()=>void}).restoreSwapStorage();});
   await page.keyboard.press("Escape");
  }
  await page.getByRole("button",{name:"Lock wallet",exact:true}).first().click();
  // Model an incomplete/conflicting restored SDK snapshot on this disposable
  // device. The normal repository/manager and actual product UI own its handling.
  await page.evaluate(async ({recovery,terminal})=>{
   const name=(await indexedDB.databases()).find(db=>db.name?.startsWith("arket-swaps:mutinynet:arket-local-v1:"))!.name!;
   await new Promise<void>((resolve,reject)=>{
    const open=indexedDB.open(name);open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
     const db=open.result,tx=db.transaction("swapRecords","readwrite"),store=tx.objectStore("swapRecords"),read=store.getAll();
     read.onsuccess=()=>{for(const record of read.result)store.put({...record,recovery,reservationPending:1,...(terminal?{state:"settled"}:{})});};
     tx.oncomplete=()=>{db.close();resolve();};tx.onerror=()=>{db.close();reject(tx.error);};
    };
   });
  },{recovery:restoredRecovery,terminal});
  await unlockWallet(page);await navigate(page,"Activity");await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
  const receipt=page.locator("[data-wallet-activity-id]").filter({hasText:`Lightning ${kind} ·`});
  await receipt.getByRole("button",{name:/^View Lightning (details|receipt)$/}).click();
  const dialog=page.getByRole("dialog",{name:/^Lightning (details|receipt)$/});
  await capture(page,`${kind}-${recovery.replace(" ","-")}-opened`);
  await expect(dialog).toContainText(recovery==="backup"?"original device or a newer wallet backup":/records (conflict|do not agree)/);
  await expect(dialog.getByRole("button",{name:/^(Pay \d|Continue saved)/})).toHaveCount(0);
  await expect(dialog.getByRole("button",{name:"Recovery settings",exact:true})).toBeVisible();
  await capture(page,`${kind}-${recovery}-details`);
  if(process.env.ARKET_UI_LIGHTNING)await uiReflow(page,"lightning",`${kind}-${recovery}`);
  await dialog.getByRole("button",{name:"Recovery settings",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Backup & recovery",exact:true})).toBeVisible();
  expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);expect(f.quotes()).toBe(kind==="receive"?0:1);
 }finally{await context.close();await f.close();}
});

test("SDK timed refund waits for Bitcoin maturity and observed credit",async({browser})=>{
 test.setTimeout(90000);const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 try{
  const page=await context.newPage(),bill=fixtureInvoice("12".repeat(32),1000);
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  await f.fundVirtual(ArkAddress.decode(receiveArkAddress((await page.locator("[data-receive-code]").textContent())!)).pkScript,42000);
  await page.keyboard.press("Escape");await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
  await page.getByRole("button",{name:"Send",exact:true}).click();await page.getByLabel("Recipient",{exact:true}).fill(`lightning:${bill}`);
  await page.getByRole("button",{name:"Review Lightning payment",exact:true}).click();
  await page.getByRole("button",{name:"Pay 1100 sats",exact:true}).click();await expect.poll(()=>f.calls.finalizeArk).toBe(1);
  const quote=f.solver.quotes.get("12".repeat(32))!,refundAt=Number(ArkadeContractHandler.createScript(quote.params!).args.refundLocktime);
  // Fixture-only clock affects the normal worker's existing SDK manager.
  // Bitcoin maturity remains independently supplied by the fixture provider.
  const worker=page.workers().find(w=>w.url().includes("worker"))!;
  f.maturity(refundAt);
  await worker.evaluate(at=>{const now=Date.now;Date.now=()=>Math.max(now(),(at+1)*1000);},refundAt);
  const before=f.calls.vtxos;f.hint();await expect.poll(()=>f.calls.vtxos).toBeGreaterThan(before);
  expect(f.calls.submitArk).toBe(1);
  f.maturity(refundAt+1);f.hint();await expect(page.getByText("Your refund is ready to spend",{exact:true}).first()).toBeVisible({timeout:25000});
  const receipt=page.getByRole("dialog",{name:"Send Bitcoin",exact:true});
  await expect(receipt.getByRole("status")).toHaveText("Your refund is ready to spend");
  await expect(receipt.getByText("1,100 sats returned to your wallet.",{exact:true})).toBeVisible();
  await expect(receipt.getByRole("button",{name:"Done",exact:true})).toBeEnabled();
  await expect(receipt.getByRole("button",{name:/^Pay \d+ sats$/})).toHaveCount(0);
  await expect(receipt.getByRole("button",{name:"Review Lightning payment",exact:true})).toHaveCount(0);
  expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);await capture(page,"refunded");
 }finally{await context.close();await f.close();}
});

test("a paid invoice replaces only its own combined receive QR",async({browser})=>{
 test.setTimeout(90000);
 const f=await fixture(),context=await browser.newContext({viewport:{width:390,height:844}});await f.routes(context);
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);
  await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
  await page.getByText("Set an amount",{exact:true}).click();
  await page.getByLabel("Amount in sats (optional)").fill("1000");
  await page.getByRole("button",{name:"Include Lightning invoice"}).click();
  const request=page.locator("[data-receive-panel] [data-receive-code]");
  await expect(request).toHaveText(/lightning=ln(bc|tb|bcrt)/i,{timeout:20000});
  const code=new URL((await request.textContent())!);
  expect(code.searchParams.get("amount")).toBe("0.00001000");
  await expect(page.locator(".receive-instruction")).toContainText("Via Lightning you receive 900 sats after a 100-sat fee.");
  await uiCapture(page,"lightning","unified-quote");
  const bill=code.searchParams.get("lightning")!;
  await f.pay(bill);
  const result=page.locator(".payment-result");
  await expect(result).toContainText("Lightning invoice paid",{timeout:20000});
  await expect(result).not.toContainText("+");
  await expect(result.locator(".splash-amount")).toHaveText("1,000 sats");
  await expect(page.locator("[data-receive-panel] .value-list")).toContainText("900 sats");
  await expect(request).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Copy payment request"})).toHaveCount(0);
  await page.getByRole("button",{name:"Done",exact:true}).click();
  await expect(page.locator("[data-wallet-balance]")).toContainText("900");
 }finally{await context.close();await f.close();}
});

test("Receive reopens with a clean draft while the original invoice remains payable",async({browser})=>{
 test.setTimeout(90000);
 const f=await fixture(),context=await browser.newContext({viewport:{width:390,height:844}});await f.routes(context);
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await openReceive(page);
  const original=await invoice(page);
  await page.keyboard.press("Escape");
  await openReceive(page);
  await expect(page.getByLabel("Lightning amount in sats")).toHaveValue("");
  await expect(page.getByRole("button",{name:"Copy invoice"})).toHaveCount(0);
  const fresh=await invoice(page,"2000");expect(fresh).not.toBe(original);
  await f.pay(original);await expect(page.locator("[data-wallet-balance]")).toContainText("900");
  await expect(page.locator("[data-receive-code]")).toHaveText(fresh);
  await page.keyboard.press("Escape");await navigate(page,"Activity");
  await page.getByRole("tab",{name:"Wallet payments"}).click();
  await expect(page.locator("[data-wallet-activity-id]").filter({hasText:"Ark transfer · 900 sats"})).toHaveCount(1);
  expect(f.quotes()).toBe(0);expect(f.calls.submitArk).toBe(0);
 }finally{await context.close();await f.close();}
});

test("a completed receipt does not hide a new invoice after reopening",async({browser})=>{
 test.setTimeout(90000);
 const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await openReceive(page);
  const original=await invoice(page);await f.pay(original);await expect(page.getByText("Lightning invoice paid",{exact:true})).toBeVisible({timeout:20000});await page.keyboard.press("Escape");
  await page.reload();await unlockWallet(page);await openReceive(page);
  const next=await invoice(page,"2000");expect(next).not.toBe(original);
  await expect(page.getByText("Waiting for Lightning payment",{exact:true})).toBeVisible();
  expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);
  await capture(page,"new-invoice-after-completion");
 }finally{await context.close();await f.close();}
});


test("maintained Lightning runner observes both SDK outcomes without backup or writer gates",async({browser})=>{
 test.setTimeout(90000);
 const {observeWallet,runWalletJourney,walletState}=await import("../../scripts/live-lightning");
 const f=await fixture(),contexts=await Promise.all([browser.newContext(),browser.newContext()]);
 f.a.rejectWrites=true;f.b.rejectWrites=true;
 let writers=0;
 try{
  for(const c of contexts){await observeWallet(c);await f.routes(c);}
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&["writer","execute"].includes(request.operation)){writers++;return false;}});
  const [receiver,payer]=await Promise.all(contexts.map(c=>c.newPage()));
  for(const p of [receiver,payer]){await p.goto(f.url);await createWallet(p);await navigate(p,"Home");}
  await payer.getByRole("button",{name:"Receive",exact:true}).click();
  await f.fundVirtual(ArkAddress.decode(receiveArkAddress((await payer.locator("[data-receive-code]").textContent())!)).pkScript,42000);
  await payer.keyboard.press("Escape");await expect(payer.locator("[data-wallet-balance]")).toContainText("42,000");
  const rows:Record<string,unknown>[]=[];
  async function settleFixturePayment(){
    await expect.poll(async()=>!!(await walletState(payer)).lightningSend?.funding,{timeout:30000}).toBe(true);
    const bill=(await walletState(receiver)).lightning!.invoice!,hash=lightningInvoice(bill).paymentHash,outgoing=f.solver.quotes.get(hash)!;
    const contract=ArkadeContractHandler.createScript(outgoing.params!);
    const script=Buffer.from(contract.pkScript).toString("hex");
    // The wallet can report funding while its Ark transfer is still finalizing.
    await expect.poll(()=>f.coins.filter(coin=>coin.script===script&&!coin.isSpent)
      .reduce((sum,coin)=>sum+Number(coin.amount),0),{timeout:30000}).toBe(outgoing.amount);
    await f.pay(bill);
    const preimage=Buffer.from(f.invoices.get(hash)!.preimage,"hex");
    try{await f.claimVirtual(contract,SingleKey.fromPrivateKey(f.solver.secretKey),preimage,outgoing.amount);}
    finally{preimage.fill(0);}
  }
  await Promise.all([
    runWalletJourney(receiver,payer,{rail:"lightning",amount:1000},row=>rows.push(row)),
    settleFixturePayment(),
  ]);
  expect(writers).toBe(0);expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);expect(f.quotes()).toBe(1);
  expect(rows.at(-1)?.clickToFeedbackMs).toEqual(expect.any(Number));
  await runWalletJourney(receiver,payer,{rail:"lightning",amount:1000,resume:true},()=>{});
  expect(f.calls.submitArk).toBe(2);expect(f.quotes()).toBe(1);
  console.info(JSON.stringify({fixture:"maintained Lightning runner",results:rows,writers,calls:f.calls,live:false}));
 }finally{await Promise.allSettled(contexts.map(c=>c.close()));await f.close();}
});

for(const width of [1440,390])test(`Lightning quote refusal retries the same invoice without a payment effect: ${width}`,async({browser})=>{
 test.setTimeout(60000);
 const f=await fixture(),receiver=await browser.newContext(),payer=await browser.newContext({viewport:{width,height:width===1440?900:844}});
 try{
  await f.routes(receiver);await f.routes(payer);
  const receiving=await receiver.newPage();await receiving.goto(f.url);await createWallet(receiving);await openReceive(receiving);
  const bill=await invoice(receiving,"30000");expect(lightningInvoice(bill).amountSats).toBe(30000);
  // ReceiveCode binds the QR and copy control to this same value; no re-encoding.
  const paying=await payer.newPage();await paying.goto(f.url);await createWallet(paying);await navigate(paying,"Home");
  await paying.getByRole("button",{name:"Receive",exact:true}).click();const address=receiveArkAddress((await paying.locator("[data-receive-code]").textContent())!);
  await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);await paying.keyboard.press("Escape");
  await paying.getByRole("button",{name:"Send",exact:true}).click();await paying.getByLabel("Recipient",{exact:true}).fill(bill);
  f.refuse({reason:"pricing_unavailable"});
  await paying.getByRole("button",{name:"Review Lightning payment",exact:true}).click();
  await expect(paying.getByText(/cannot price this payment/)).toBeVisible();
  await expect(paying.getByRole("button",{name:"Try again",exact:true})).toBeEnabled();
  await uiCapture(paying,"quote-restore","quote-refused",true);
  await paying.getByRole("button",{name:"Edit payment",exact:true}).click();await expect(paying.getByLabel("Recipient",{exact:true})).toBeFocused();
  await expect(paying.getByLabel("Recipient",{exact:true})).toHaveValue(bill);
  f.refuse();await paying.getByRole("button",{name:"Try again",exact:true}).click();
  await expect(paying.getByRole("button",{name:"Pay 30100 sats",exact:true})).toBeEnabled();
  await uiCapture(paying,"quote-restore","quote-reviewed",true);
  expect(f.quotes()).toBe(2);expect(f.calls.submitArk+f.calls.finalizeArk).toBe(0);
  await paying.getByLabel("Recipient",{exact:true}).fill(fixtureInvoice("45".repeat(32),30000,Math.floor(Date.now()/1000)-700));
  await paying.getByLabel("Recipient",{exact:true}).blur();await expect(paying.getByText(/This Lightning invoice has expired/)).toBeVisible();
  expect(f.quotes()).toBe(2);
 }finally{await receiver.close();await payer.close();await f.close();}
});
