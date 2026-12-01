import {confirmFundedTake,reviewFundedTake,takeOffer} from "./helpers";
import {confirmOffer,prepareOfferReview,openSettingsSection} from "./helpers";
import {confirmTradeAction} from "./helpers";
import {ArkAddress,OnchainWallet,SingleKey,VHTLCV2ContractHandler,RestIndexerProvider} from "@arkade-os/sdk";
import {test,expect,type BrowserContext,type Page} from "@playwright/test";
import {mkdir, mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync} from "node:child_process";
import {finalizeEvent,type Event} from "nostr-tools/pure";
import {encrypt,decrypt,getConversationKey} from "nostr-tools/nip44";
import {boardingFixture} from "./boarding-fixture";
import {lightningSolver,fixtureInvoice} from "./lightning-fixture";
import {lightningInvoice} from "../src/wallet/invoice";
import {arkOnly} from "../src/wallet/ark";
import {relayFixture} from "./relay-fixture";
import {createWallet,unlockWallet,navigate,restoreWallet,configureRecovery,waitForExitCoverage} from "./helpers";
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
// This suite exercises the registry SDK even when the application build selects Satora.
let registryRoot = process.env.ARKET_TEST_REGISTRY_WEB_ROOT;
let temporaryRegistryRoot: string | undefined;
test.beforeAll(async () => {
  if (registryRoot) return;
  test.setTimeout(120_000);
  temporaryRegistryRoot = await mkdtemp(join(tmpdir(), "arket-registry-web-"));
  execFileSync(process.execPath, [
    fileURLToPath(new URL("../../node_modules/vite/bin/vite.js", import.meta.url)),
    "build", "--config", "web/vite.config.ts", "--outDir", temporaryRegistryRoot,
  ], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: {...process.env, VITE_ARKET_LIGHTNING_PROVIDER: "registry"},
  });
  registryRoot = temporaryRegistryRoot;
});
test.afterAll(async () => {
  if (temporaryRegistryRoot) await rm(temporaryRegistryRoot, {recursive: true, force: true});
});

async function fixture(){
  const a=await relayFixture(),b=await relayFixture(),solverRelay=await relayFixture(),operator=await boardingFixture({webRoot:registryRoot,recoveryRelays:[a.url,b.url]});
  const solver=await lightningSolver(operator.info.signerPubkey.slice(2),Number(operator.info.unilateralExitDelay));
  let quotes=0,registryReads=0;let refusal:Record<string,unknown>|undefined;const errors:string[]=[];
  const traffic:Record<string,{requests:number;requestBytes:number;responseBytes:number;httpMs:number}>={};
  const measured=new Set<Promise<void>>();
  solverRelay.changes.on("event",(event:Event)=>{void (async()=>{
    if(event.kind!==24859 || event.pubkey===solver.pubkey || !event.tags.some(t=>t[0]==="p"&&t[1]===solver.pubkey))return;
    const conversation=getConversationKey(solver.secretKey,event.pubkey),payload=JSON.parse(decrypt(event.content,conversation));
    if(payload.type!=="rfq_request")return;
    quotes++;const quote=refusal?{v:1,type:"rfq_refusal",rfq_id:payload.rfq_id,...refusal}:await solver.transport.requestQuote(payload);
    solverRelay.publish(finalizeEvent({kind:24859,created_at:Math.floor(Date.now()/1000),tags:[["p",event.pubkey]],content:encrypt(JSON.stringify(quote),conversation)},solver.secretKey));
  })().catch(()=>{errors.push("fixture RFQ failed");});});
  return {...operator,a,b,solver,solverRelay,errors,refuse:(value?:Record<string,unknown>)=>{refusal=value;},quotes:()=>quotes,registryReads:()=>registryReads,
    async metrics(){await Promise.allSettled([...measured]);return {traffic,quotes,registryReads};},
    async routes(context:BrowserContext){
      context.on("requestfinished",request=>{
        const url=new URL(request.url());
        const subsystem=url.pathname.startsWith("/api/")?"coordinator":url.pathname.includes("/bitcoin")?"bitcoin":
          url.hostname==="arkade-os.github.io"?"solver registry":url.pathname.includes("/v1/")?"SDK provider":undefined;
        if(!subsystem)return;
        const read=request.sizes().then(sizes=>{
          const value=traffic[subsystem]??={requests:0,requestBytes:0,responseBytes:0,httpMs:0},timing=request.timing();
          value.requests++;value.requestBytes+=sizes.requestBodySize+sizes.requestHeadersSize;
          value.responseBytes+=sizes.responseBodySize+sizes.responseHeadersSize;
          if(timing.responseEnd>=0)value.httpMs+=timing.responseEnd;
        }).catch(()=>{}).finally(()=>measured.delete(read));measured.add(read);
      });
      await context.route("https://arkade-os.github.io/solver-registry/mutinynet.json",route=>{registryReads++;return route.fulfill({headers:{"access-control-allow-origin":"*"},json:{version:0,network:"mutinynet",generated_at:Math.floor(Date.now()/1000),commit:"01".repeat(20),
        markets:[{solver:"fixture-ln",base_asset:{id:"btc",name:"Bitcoin",ticker:"BTC",decimals:8},quote_asset:{id:"btc",name:"Bitcoin",ticker:"BTC",decimals:8},
          quote_corridor:"lightning",fee_bps:100,min_base_amount:"330",max_base_amount:"100000",min_quote_amount:"1000",max_quote_amount:"100000",
          discovery_pubkey:solver.pubkey,transports:{nostr:{relays:[solverRelay.url]}}}]}});});
      // Full audits use the normal pinned Bitcoin reader. These synthetic roots
      // exist only in this loopback fixture, never on an external network.
      await context.route("https://mempool.mutinynet.arkade.sh/api/**",async route=>{
        const response=await fetch(operator.url+"/bitcoin"+new URL(route.request().url()).pathname,
          {method:route.request().method(),body:route.request().postData()??undefined});
        await route.fulfill({status:response.status,contentType:response.headers.get("content-type")??"text/plain",body:await response.text()});
      });
    },
    async pay(invoice:string,amount?:number){
      const facts=lightningInvoice(invoice),quote=solver.quotes.get(facts.paymentHash);if(!quote)throw new Error("unknown fixture invoice");
      return operator.fundVirtual(quote.script,amount??quote.amount);
    },
    async close(){solver.secretKey.fill(0);await operator.close();await a.close();await b.close();await solverRelay.close();},
  };
}

async function openReceive(page:Page){
 await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
 await page.getByRole("tab",{name:"Lightning",exact:true}).click();
}
async function openReceiveReceipt(page:Page, amount="900"){
 await navigate(page,"Activity");
 await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
 const receipt=page.locator("[data-wallet-activity-id]").filter({hasText:`Lightning receive · ${amount} sats`});
 await receipt.getByRole("button",{name:/^View Lightning (details|receipt)$/}).click();
}

async function invoice(page:Page,amount="1000"){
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
  const address=(await page.locator("[data-receive-code]").textContent())!;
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
  await openReceive(restored);await restored.getByLabel("Lightning amount in sats",{exact:true}).fill("2300");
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
 await expect(page.getByRole("button",{name:"Send",exact:true,includeHidden:true})).toBeEnabled({timeout:15000});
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
   const invoiceText=await invoice(page);
   f.hideArkPending(true);f.loseArkSubmitReply();await f.pay(invoiceText);
  }else{
   await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
   await f.fundVirtual(ArkAddress.decode((await page.locator("[data-receive-code]").textContent())!).pkScript,42000);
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
  if(direction==="send"&&!process.env.ARKET_UI_LIGHTNING_BEFORE){
   await expect(page.locator("[data-wallet-balance]")).toHaveText("0 sats");
   await expect(page.getByText("Your wallet is empty. Receive test Bitcoin to get started.",{exact:true})).toHaveCount(0);
  }
  await capture(page,`${direction}-unknown`);
  await page.keyboard.press("Escape");await navigate(page,"Activity");
  await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
  const receipt=page.locator("[data-wallet-activity-id]").filter({hasText:direction==="receive"?"Lightning receive · 900 sats":"Lightning send · 1,000 sats"});
  await expect(receipt).toHaveCount(1);
  await capture(page,`${direction}-unknown-activity`);
  await receipt.getByRole("button",{name:process.env.ARKET_UI_LIGHTNING_BEFORE?"Continue saved operation in wallet":"View Lightning details",exact:true}).click();
  await capture(page,`${direction}-activity-open-click`);
  if(process.env.ARKET_UI_LIGHTNING_BEFORE)return;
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

test("SDK Lightning receive works without backup or writer services",async({browser})=>{
 test.setTimeout(90000);const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 f.a.rejectWrites=true;f.b.rejectWrites=true;
 let writers=0;const errors:string[]=[];
 f.serviceHook(async(request,phase)=>{if(phase==="request"&&(request.operation==="writer"||request.operation==="execute")){writers++;return false;}});
 try{
  const page=await context.newPage();page.on("pageerror",e=>errors.push(e.name));await page.goto(f.url);await createWallet(page);await openReceive(page);
  await capture(page,"receive-open");if(process.env.ARKET_UI_LIGHTNING_BEFORE)return;
  const bill=await invoice(page);
  await page.getByRole("button",{name:"About Lightning receiving fee",exact:true}).click();
  await expect(page.getByRole("tooltip")).toContainText("included in the sender's payment");
  await uiCapture(page,"lightning","receiving-fee-help",true);await page.keyboard.press("Escape");
  const started=performance.now();await f.pay(bill);const observedAt=await ready(page);
  console.info(JSON.stringify({fixture:"Lightning receive observed",elapsedMs:observedAt-started,...await f.metrics(),
    calls:f.calls,liveNetwork:false,timing:"synthetic funding to browser-asserted verified receipt; includes automation observation delay, excludes capture, not paint"}));
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);expect(writers).toBe(0);expect(errors).toEqual([]);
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
   await f.fundVirtual(ArkAddress.decode((await page.locator("[data-receive-code]").textContent())!).pkScript,10000);
   await page.keyboard.press("Escape");await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
   await page.getByRole("button",{name:"Send",exact:true}).click();
   await page.getByLabel("Recipient",{exact:true}).fill(fixtureInvoice("73".repeat(32),1000));
   await page.getByRole("button",{name:"Review Lightning payment",exact:true}).click();
   await expect(page.getByRole("button",{name:"Pay 1100 sats",exact:true})).toBeVisible();
   await page.keyboard.press("Escape");
  }
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  await page.getByRole("tab",{name:"Bitcoin",exact:true}).click();
  await expect(page.locator("[data-receive-code]")).toHaveText(/^bitcoin:tb1p/);
  const address=(await page.locator("[data-receive-code]").textContent())!.split("?")[0];
  await f.deposit(address,42000);
  await expect.poll(()=>f.calls.finalize,{timeout:30000}).toBe(1);
  await expect(page.locator("[data-wallet-total]")).toHaveText(saved==="invoice"?/42,000\s*sats/:/52,000\s*sats/);
  expect(f.calls.register).toBe(1);expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);
  expect(f.quotes()).toBe(1);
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
  expect(f.calls.register).toBe(2);expect(f.calls.submitArk).toBe(0);expect(f.quotes()).toBe(1);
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
  await openReceive(page);const bill=await invoice(page);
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
  let page=await context.newPage();await page.goto(f.url);await createWallet(page);await openReceive(page);const bill=await invoice(page);
  await page.reload();await unlockWallet(page);await navigate(page,"Home");
  await page.evaluate(()=>{Object.defineProperty(document,"visibilityState",{configurable:true,value:"hidden"});document.dispatchEvent(new Event("visibilitychange"));});
  await f.pay(bill);
  await expect(page.locator("[data-wallet-balance]")).toContainText("900",{timeout:30000});
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
  await page.evaluate(()=>{Object.defineProperty(document,"visibilityState",{configurable:true,value:"visible"});document.dispatchEvent(new Event("visibilitychange"));window.dispatchEvent(new Event("focus"));});
  await openReceiveReceipt(page);
  await expect(page.getByText("Your Lightning payment is ready to spend",{exact:true})).toBeVisible();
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
  const bill=await invoice(page);await f.pay(bill);await ready(page);await page.keyboard.press("Escape");
  await openReceive(page);const second=await invoice(page,"2000");await f.pay(second);await ready(page);await page.keyboard.press("Escape");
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
  if(process.env.ARKET_UI_LIGHTNING_BEFORE)return;
  const receipt=page.locator("[data-wallet-activity-id]").filter({hasText:"Lightning receive · 900 sats"});
  await receipt.getByRole("button",{name:"View Lightning receipt",exact:true}).click();
  await expect(page.getByRole("dialog",{name:"Lightning receipt",exact:true})).toBeVisible();
  await expect(page.getByText("Your Lightning payment is ready to spend",{exact:true})).toBeVisible();
  await expect(page.getByRole("dialog").locator(".value-list")).toContainText("900 sats");
  await capture(page,"activity-receive-receipt");
  await page.keyboard.press("Escape");
  await expect(receipt.getByRole("button",{name:"View Lightning receipt",exact:true})).toBeFocused();
  await history();await receipt.getByRole("button",{name:"View Lightning receipt",exact:true}).click();
  await expect(page.getByRole("dialog").locator(".value-list")).toContainText("900 sats");
  await page.keyboard.press("Escape");await history();
  const other=page.locator("[data-wallet-activity-id]").filter({hasText:"Lightning receive · 1,900 sats"});
  await other.getByRole("button",{name:"View Lightning receipt",exact:true}).click();
  await expect(page.getByRole("dialog").locator(".value-list")).toContainText("1,900 sats");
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
  await expect(page.getByRole("dialog").locator(".value-list")).toContainText("1,900 sats");
  await page.evaluate(()=>(window as typeof window&{releaseLightningDetails:()=>void}).releaseLightningDetails());
  await expect.poll(()=>page.evaluate(()=>(window as typeof window&{detailsReturned:boolean}).detailsReturned)).toBe(true);
  await expect(page.getByRole("dialog").locator(".value-list")).toContainText("1,900 sats");
  await capture(page,"activity-latest-selection");
  await page.keyboard.press("Escape");
  await holdDetails();
  await opening.click();
  await expect.poll(()=>page.evaluate(()=>(window as typeof window&{detailsEntered:boolean}).detailsEntered)).toBe(true);
  await receipt.getByRole("button",{name:"Close Lightning details",exact:true}).click();
  await opening.click();
  await expect(page.getByRole("dialog").locator(".value-list")).toContainText("900 sats");
  await page.evaluate(()=>(window as typeof window&{releaseLightningDetails:()=>void}).releaseLightningDetails());
  await expect.poll(()=>page.evaluate(()=>(window as typeof window&{detailsReturned:boolean}).detailsReturned)).toBe(true);
  await expect(page.getByRole("dialog").locator(".value-list")).toContainText("900 sats");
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
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await openReceive(page);const bill=await invoice(page);
  if(boundary==="submit")f.loseArkSubmitReply();else f.loseArkFinalizeReply();
  await f.pay(bill);await expect.poll(()=>f.calls.submitArk).toBe(1);
  if(boundary==="finalize")await waiting;
  await capture(page,`lost-${boundary}`);
  await page.reload();release();await unlockWallet(page);await openReceiveReceipt(page);
  await expect(page.getByText("Your Lightning payment is ready to spend",{exact:true})).toBeVisible({timeout:25000});
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
 }finally{release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();}
});

test("SDK Lightning underfunding withholds the preimage until the full quote is funded",async({browser})=>{
 test.setTimeout(90000);const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await openReceive(page);const bill=await invoice(page);
  await f.pay(bill,500);await expect(page.getByText("Waiting for Lightning payment",{exact:true})).toBeVisible();
  const reads=f.calls.vtxos;f.hint();await expect.poll(()=>f.calls.vtxos).toBeGreaterThan(reads);expect(f.calls.submitArk).toBe(0);
  await f.pay(bill,400);await ready(page);expect(f.calls.submitArk).toBe(1);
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
  await page.getByRole("tab",{name:"Ark",exact:true}).click();
  const address=(await page.locator("[data-receive-code]").textContent())!;
  await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
  await page.getByRole("tab",{name:"Lightning",exact:true}).click();
  const bill=await invoice(page);await f.pay(bill);await waiting;
  await expect(page.getByText("Payment received. Waiting for your Ark funds.",{exact:true})).toBeVisible();
  await expect(page.getByRole("img",{name:"Receive invoice QR code"})).toHaveCount(0);
  await capture(page,"claim-processing");
  await page.keyboard.press("Escape");await navigate(page,"Activity");
  await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
  const pendingReceipt=page.locator("[data-wallet-activity-id]").filter({hasText:"Lightning receive · 900 sats"});
  await pendingReceipt.getByRole("button",{name:"View Lightning details",exact:true}).click();
  await expect(page.getByRole("dialog",{name:"Lightning details",exact:true})).toContainText("Payment received. Waiting for your Ark funds.");
  await expect(page.getByRole("button",{name:"Continue saved invoice",exact:true})).toHaveCount(0);
  await capture(page,"claim-active-details");
  await page.keyboard.press("Escape");await navigate(page,"Market");
  await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page,{role:"buyer"});
  await confirmOffer(page);
  await expect(page.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","draft");
  await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
  await expect(page.getByRole("status").filter({hasText:"A wallet operation is finishing. No new payment has started; retry once it completes."})).toBeVisible();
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
   const address=(await p.locator("[data-receive-code]").textContent())!;
   await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);await p.keyboard.press("Escape");
   await expect(p.locator("[data-wallet-balance]")).toContainText("42,000");
  }
  await navigate(maker,"Market");await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(maker,{role:"seller"});
  await confirmOffer(maker);await confirmTradeAction(maker,"Lock 5,000 sats and publish offer");
  const room=maker.locator("[data-trade-id]");await expect(room).toHaveAttribute("data-trade-state","listed");const id=await room.getAttribute("data-trade-id");
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="command"&&JSON.parse(request.payload).command.action==="pair_bond"){const current=await f.trade(id!);expect(JSON.parse(current.details!).locks.some((lock:{role:string})=>lock.role==="taker_bond")).toBe(true);}});
  await context.route("**/v1/tx/finalize",async route=>{entered();await held;await route.fallback();});
  await openReceive(page);const bill=await invoice(page);await f.pay(bill);await waiting;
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

for(const scope of ["claim","withdrawal","Bitcoin exit","claim with another trade selected","claim after locking"] as const)test(`trade funding verification wakes promptly after a long competing SDK ${scope}`,async({browser})=>{
 const competing=scope.startsWith("claim")?"claim":scope;
 test.setTimeout(90000);
 const f=await fixture(),makerContext=await browser.newContext({viewport}),context=await browser.newContext({viewport});
 await f.routes(makerContext);await f.routes(context);
 await context.addInitScript(()=>{
  const app=window as typeof window&{syncChecks:number;syncDeferrals:number;withdrawalFinishedAt:number},Native=Worker;app.syncChecks=0;app.syncDeferrals=0;app.withdrawalFinishedAt=0;
  window.Worker=class extends Native{
   constructor(url:string|URL,options?:WorkerOptions){super(url,options);this.addEventListener("message",({data})=>{if(data.deferred)app.syncDeferrals++;if(["broadcast","confirmed"].includes(data.state?.withdrawal?.phase)&&!app.withdrawalFinishedAt)app.withdrawalFinishedAt=performance.now();});}
   override postMessage(message:any,options?:Transferable[]|StructuredSerializeOptions){if(message.command?.method==="tradeAction"&&message.command.action==="sync")app.syncChecks++;Reflect.apply(Native.prototype.postMessage,this,[message,options]);}
  };
 });
 let exitPoint="";
 let release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
 try{
  const maker=await makerContext.newPage(),page=await context.newPage();
  for(const p of [maker,page]){
   await p.goto(f.url);await createWallet(p);
   if(p===page&&competing==="Bitcoin exit"){
    await configureRecovery(p,[f.a.url,f.b.url]);await openSettingsSection(p,"recovery");await p.getByRole("button",{name:"Enable saved-operation access",exact:true}).click();
    await navigate(p,"Home");await p.getByRole("button",{name:"Receive",exact:true}).click();
    const own=(await p.locator("[data-receive-code]").textContent())!;await f.fundVirtual(ArkAddress.decode(own).pkScript,42000);
    await p.keyboard.press("Escape");await waitForExitCoverage(p,1);
    const coin=f.coins.at(-1)!;exitPoint=`${coin.outpoint.txid}:0`;coin.isUnrolled=true;f.hint();
   }
   await navigate(p,"Home");await p.getByRole("button",{name:"Receive",exact:true}).click();
   const address=(await p.locator("[data-receive-code]").textContent())!,amount=p===maker?250000:42000;
   await f.fundVirtual(ArkAddress.decode(address).pkScript,amount);await p.keyboard.press("Escape");
   await expect(p.locator("[data-wallet-balance]")).toContainText(amount.toLocaleString("en-US"));await navigate(p,"Market");
  }
  await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(maker,{role:"seller"});
  await confirmOffer(maker);await confirmTradeAction(maker,"Lock 5,000 sats and publish offer");
  const room=maker.locator("[data-trade-id]");await expect(room).toHaveAttribute("data-trade-state","listed");const id=await room.getAttribute("data-trade-id");
  await page.locator(`[data-offer-id="${id}"]`).click();await takeOffer(page);
  await expect(room).toHaveAttribute("data-locked-outputs","2");
  if(competing==="claim"){
   await context.route("**/v1/tx/finalize",async route=>{entered();await held;await route.fallback();});
   await navigate(page,"Home");await openReceive(page);const bill=await invoice(page);await f.pay(bill);
  }else if(competing==="Bitcoin exit"){
   await navigate(page,"Settings");const recovery=page.getByRole("region",{name:"Independent Bitcoin recovery"});
   await recovery.getByRole("button",{name:"Review Bitcoin recovery files",exact:true}).click();
   await recovery.getByLabel("Saved Bitcoin output").selectOption(exitPoint);await recovery.getByRole("checkbox").check();
   let intercepted=false;
   await context.route(`**/bitcoin/api/tx/${exitPoint.split(":")[0]}/status`,async route=>{if(intercepted){await route.fallback();return;}intercepted=true;entered();await held;await route.fulfill({status:503,json:{error:"fixture unavailable"}});});
   await recovery.getByRole("button",{name:"Execute saved Bitcoin exit",exact:true}).click();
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
  await waiting;await page.keyboard.press("Escape");await navigate(page,"Market");
  await confirmTradeAction(maker,"Lock 100,000 sats");await expect(room).toHaveAttribute("data-locked-outputs","3");
  await expect(page.getByRole("region",{name:"Chat",exact:true})).toHaveCount(0);
  await expect.poll(()=>page.evaluate(()=>(window as typeof window&{syncDeferrals:number}).syncDeferrals)).toBeGreaterThan(0);
  const checks=await page.evaluate(()=>(window as typeof window&{syncChecks:number}).syncChecks);
  await uiCapture(page,`trade/${competing}-interference`,"verification-deferred",true);
  // Claim/withdrawal waits outlast several old network retries. The Bitcoin
  // read stays below its provider timeout, then fails into an explicit pause.
  const replaced=scope!==competing;
  const heldMs=replaced?1000:competing==="withdrawal"?11000:competing==="Bitcoin exit"?1000:20000;
  await new Promise(resolve=>setTimeout(resolve,heldMs));
  await expect(page.getByRole("region",{name:"Chat",exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>(window as typeof window&{syncChecks:number}).syncChecks)-checks).toBeLessThanOrEqual(1);
  if(scope==="claim with another trade selected"){
   await page.getByRole("button",{name:"Back to offers",exact:true}).click();
   await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
   await prepareOfferReview(page);await confirmOffer(page);
   const selection=page.locator("[data-trade-id]");await expect(selection).toHaveAttribute("data-trade-state","draft");
   const selected=await selection.getAttribute("data-trade-id");expect(selected).not.toBe(id);
   release();await expect.poll(()=>f.calls.finalizeArk).toBe(5);
   await expect(selection).toHaveAttribute("data-trade-id",selected!);await expect(selection).toHaveAttribute("data-trade-state","draft");
   await expect(page.getByRole("region",{name:"Chat",exact:true})).toHaveCount(0);
   expect(f.calls.submitArk).toBe(5);await uiCapture(page,"trade/claim-interference","late-wake-keeps-selection",true);return;
  }
  if(scope==="claim after locking"){
   await page.getByRole("button",{name:"Lock wallet",exact:true}).first().click();
   await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
   const afterLock=await page.evaluate(()=>(window as typeof window&{syncChecks:number}).syncChecks);
   release();await new Promise(resolve=>setTimeout(resolve,500));
   await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
   await expect(page.locator("[data-trade-id]")).toHaveCount(0);
   expect(await page.evaluate(()=>(window as typeof window&{syncChecks:number}).syncChecks)).toBe(afterLock);
   expect(f.calls.submitArk).toBe(5);return;
  }
  const started=performance.now();release();
  if(competing==="withdrawal")await expect.poll(()=>page.evaluate(()=>(window as typeof window&{withdrawalFinishedAt:number}).withdrawalFinishedAt),{timeout:30000}).toBeGreaterThan(0);
  await expect(page.getByRole("region",{name:"Chat",exact:true})).toBeVisible({timeout:3000});
  await expect(maker.getByRole("region",{name:"Chat",exact:true})).toBeVisible();
  expect(f.calls.submitArk).toBe(competing==="claim"?5:4);expect(f.calls.finalizeArk).toBe(competing==="claim"?5:4);
  expect(f.calls.register).toBe(competing==="withdrawal"?1:0);expect(f.calls.finalize).toBe(competing==="withdrawal"?1:0);
  expect(f.calls.bitcoinBroadcast).toBe(0);
  const afterSDK=competing==="withdrawal"?await page.evaluate(()=>performance.now()-(window as typeof window&{withdrawalFinishedAt:number}).withdrawalFinishedAt):undefined;
  console.info(JSON.stringify({fixture:"deferred trade verification",competing,heldMs,observedAfterReleaseMs:performance.now()-started,...afterSDK===undefined?{}:{observedAfterSDKOutcomeMs:afterSDK},live:false}));
  await uiCapture(page,`trade/${competing}-interference`,"verification-resumed");
 }finally{release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await makerContext.close();await f.close();}
});

for(const boundary of ["normal","submit","finalize","held finalize","accept storage"] as const)
test(`SDK Lightning send ${boundary}: no backup/writer prerequisites or repeated funding`,async({browser})=>{
 test.setTimeout(90000);const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 f.a.rejectWrites=true;f.b.rejectWrites=true;let writers=0;
 f.serviceHook(async(request,phase)=>{if(phase==="request"&&(request.operation==="writer"||request.operation==="execute")){writers++;return false;}});
 let release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
 if(boundary==="held finalize")await context.route("**/v1/tx/finalize",async route=>{entered();await held;await route.fallback();});
 try{
  const page=await context.newPage(),preimage=crypto.getRandomValues(new Uint8Array(32));
  const {sha256}=await import("@noble/hashes/sha2.js"),hash=Buffer.from(sha256(preimage)).toString("hex"),bill=fixtureInvoice(hash,1000);
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=(await page.locator("[data-receive-code]").textContent())!;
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
      const scope=self as typeof self&{restoreSwapStorage?:()=>void},put=IDBObjectStore.prototype.put;
      scope.restoreSwapStorage=()=>{IDBObjectStore.prototype.put=put;};
      IDBObjectStore.prototype.put=function(...args:Parameters<typeof put>){if(this.name==="swapRecords")throw new DOMException("Fixture storage unavailable","QuotaExceededError");return put.apply(this,args);};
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
    await page.reload();await unlockWallet(page);await navigate(page,"Home");
  }
  await expect.poll(()=>f.calls.finalizeArk).toBe(1);
  const fundingMs=performance.now()-fundingStarted,providerFinalizeReplyMs=await finalizeReply;
  const quote=f.solver.quotes.get(hash)!;
  await f.claimVirtual(VHTLCV2ContractHandler.createScript(quote.params!),SingleKey.fromPrivateKey(f.solver.secretKey),preimage,quote.amount);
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
   await openReceive(page);await invoice(page);
  }else{
   await navigate(page,"Home");
   await page.getByRole("button",{name:"Receive",exact:true}).click();
   await f.fundVirtual(ArkAddress.decode((await page.locator("[data-receive-code]").textContent())!).pkScript,42000);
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
  }
  await page.keyboard.press("Escape");await page.getByRole("button",{name:"Lock wallet",exact:true}).first().click();
  // Model an incomplete/conflicting restored SDK snapshot on this disposable
  // device. The normal repository/manager and actual product UI own its handling.
  await page.evaluate(async ({recovery,terminal})=>{
   const name=(await indexedDB.databases()).find(db=>db.name?.startsWith("arket-swaps:mutinynet:"))!.name!;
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
  await expect(page.getByRole("heading",{name:"Settings",exact:true})).toBeVisible();
  expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);expect(f.quotes()).toBe(1);
 }finally{await context.close();await f.close();}
});

test("SDK timed refund waits for Bitcoin maturity and observed credit",async({browser})=>{
 test.setTimeout(90000);const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 try{
  const page=await context.newPage(),bill=fixtureInvoice("12".repeat(32),1000);
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  await f.fundVirtual(ArkAddress.decode((await page.locator("[data-receive-code]").textContent())!).pkScript,42000);
  await page.keyboard.press("Escape");await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
  await page.getByRole("button",{name:"Send",exact:true}).click();await page.getByLabel("Recipient",{exact:true}).fill(`lightning:${bill}`);
  await page.getByRole("button",{name:"Review Lightning payment",exact:true}).click();
  await page.getByRole("button",{name:"Pay 1100 sats",exact:true}).click();await expect.poll(()=>f.calls.finalizeArk).toBe(1);
  const quote=f.solver.quotes.get("12".repeat(32))!,refundAt=Number(quote.params!.refundLocktime);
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
  await f.pay(original);await expect.poll(()=>f.calls.finalizeArk).toBe(1);
  await expect(page.locator("[data-receive-code]")).toHaveText(fresh);
  await page.keyboard.press("Escape");await openReceiveReceipt(page);
  await expect(page.getByText("Your Lightning payment is ready to spend",{exact:true})).toBeVisible();
  expect(f.quotes()).toBe(2);expect(f.calls.submitArk).toBe(1);
 }finally{await context.close();await f.close();}
});

test("a completed receipt does not hide a new invoice after reopening",async({browser})=>{
 test.setTimeout(90000);
 const f=await fixture(),context=await browser.newContext({viewport});await f.routes(context);
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await openReceive(page);
  const original=await invoice(page);await f.pay(original);await ready(page);await page.keyboard.press("Escape");
  await page.reload();await unlockWallet(page);await openReceive(page);
  const next=await invoice(page,"2000");expect(next).not.toBe(original);
  await expect(page.getByText("Waiting for Lightning payment",{exact:true})).toBeVisible();
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
  await capture(page,"new-invoice-after-completion");
 }finally{await context.close();await f.close();}
});


test("maintained Lightning runner observes both SDK outcomes without backup or writer gates",async({browser})=>{
 test.setTimeout(90000);
 const {observeWallet,runWalletJourney,walletState}=await import("../../scripts/live-lightning");
 const {readLockupFate}=await import("@arkade-os/swap/protocol");
 const f=await fixture(),contexts=await Promise.all([browser.newContext(),browser.newContext()]);
 f.a.rejectWrites=true;f.b.rejectWrites=true;
 let writers=0,receiveScript:Uint8Array|undefined,receiveAmount=0;
 const saveQuote=f.solver.quotes.set.bind(f.solver.quotes);
 f.solver.quotes.set=(hash,quote)=>{
  if(!quote.params){receiveScript=quote.script;receiveAmount=quote.amount;}
  return saveQuote(hash,quote);
 };
 try{
  for(const c of contexts){await observeWallet(c);await f.routes(c);}
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&["writer","execute"].includes(request.operation)){writers++;return false;}});
  const [receiver,payer]=await Promise.all(contexts.map(c=>c.newPage()));
  for(const p of [receiver,payer]){await p.goto(f.url);await createWallet(p);await navigate(p,"Home");}
  await payer.getByRole("button",{name:"Receive",exact:true}).click();
  await f.fundVirtual(ArkAddress.decode((await payer.locator("[data-receive-code]").textContent())!).pkScript,42000);
  await payer.keyboard.press("Escape");await expect(payer.locator("[data-wallet-balance]")).toContainText("42,000");
  const rows:Record<string,unknown>[]=[],journey=runWalletJourney(receiver,payer,{rail:"lightning",amount:1000},row=>rows.push(row));
  await expect.poll(async()=>!!(await walletState(payer)).lightningSend?.funding,{timeout:30000}).toBe(true);
  const bill=(await walletState(receiver)).lightning!.invoice!,hash=lightningInvoice(bill).paymentHash,outgoing=f.solver.quotes.get(hash)!;
  await f.fundVirtual(receiveScript!,receiveAmount);
  await expect.poll(async()=>(await walletState(receiver)).lightning?.phase,{timeout:30000}).toBe("ready");
  // The fixture solver learns P from the actual receiver claim witness, using
  // the public SDK verifier; it never reads the user's stored swap secrets.
  const fate=await readLockupFate(new RestIndexerProvider(f.bitcoinURL.slice(0,-4)),{swapPkScript:receiveScript!,paymentHash:hash,receiver:true});
  if(fate.fate!=="claimed")throw new Error("Receiver claim is not verified");
  try{await f.claimVirtual(VHTLCV2ContractHandler.createScript(outgoing.params!),SingleKey.fromPrivateKey(f.solver.secretKey),fate.preimage,outgoing.amount);}
  finally{fate.preimage.fill(0);}
  await journey;
  expect(writers).toBe(0);expect(f.calls.submitArk).toBe(3);expect(f.calls.finalizeArk).toBe(3);expect(f.quotes()).toBe(2);
  expect(rows.at(-1)?.clickToFeedbackMs).toEqual(expect.any(Number));
  await runWalletJourney(receiver,payer,{rail:"lightning",amount:1000,resume:true},()=>{});
  expect(f.calls.submitArk).toBe(3);expect(f.quotes()).toBe(2);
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
  await paying.getByRole("button",{name:"Receive",exact:true}).click();const address=(await paying.locator("[data-receive-code]").textContent())!;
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
  expect(f.quotes()).toBe(3);expect(f.calls.submitArk+f.calls.finalizeArk).toBe(0);
  await paying.getByLabel("Recipient",{exact:true}).fill(fixtureInvoice("45".repeat(32),30000,Math.floor(Date.now()/1000)-700));
  await paying.getByLabel("Recipient",{exact:true}).blur();await expect(paying.getByText(/This Lightning invoice has expired/)).toBeVisible();
  expect(f.quotes()).toBe(3);
 }finally{await receiver.close();await payer.close();await f.close();}
});
