import {
  receiveArkAddress,disconnectCoordinator,checkDeviceStatus,openBitcoinRecovery,interruptPublication,
  createWallet,configureRecovery,restoreWallet,unlockWallet,connectWallet,waitForExitCoverage,
} from "./helpers";
import {openDisclosure,openSettingsSection,navigate} from "../../scripts/live-browser";
import {observeWallet,walletState} from "../../scripts/live-lightning";
import {uiCapture} from "./ui-review";
import {test,expect as standardExpect,type Page} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {deriveKeys} from "../src/wallet/keys";

const viewport=process.env.ARKET_UI_PHONE?{width:390,height:844}:undefined;
// The coordinator-unavailable case exercises both real 20s status deadlines.
const expect=standardExpect.configure({timeout:45000});

for(const mode of ["coordinator unavailable","review navigation","phrase restore","pending Ark spend","SDK pending payment","SDK pending renewal","maturity","provider outage","lost broadcast reply","already spent","stale writer",
 "unpublished root","unpublished root restore","unpublished root backup","unpublished root reply"] as const)test(`independent saved Bitcoin exit: ${mode}`,async({browser})=>{
 test.setTimeout(120000);
 const f=await boardingFixture(),a=await relayFixture(),b=await relayFixture(),first=await browser.newContext({viewport});let other:Awaited<ReturnType<typeof browser.newContext>>|undefined;
 const routes=async(context:typeof first)=>{await context.route("https://**",route=>route.abort());await context.route("https://mempool.mutinynet.arkade.sh/api/**",async route=>{const response=await fetch(f.bitcoinURL+new URL(route.request().url()).pathname.replace(/^\/api/,""),{method:route.request().method(),body:route.request().postData()??undefined});await route.fulfill({status:response.status,body:await response.text(),contentType:response.headers.get("content-type")??"text/plain",headers:{"Access-Control-Allow-Origin":"*"}});});};
 try{
  await routes(first);
  if(mode==="review navigation")await observeWallet(first);
  if(mode==="review navigation"||mode==="maturity")await first.addInitScript((holdQuote:boolean)=>{
    const app=window as typeof window&{armReview:()=>void;reviewHeld:boolean;releaseReview:()=>void},Native=Worker;
    let armed=false,held:unknown,worker:Worker;
    app.armReview=()=>{armed=true;};app.releaseReview=()=>{worker.dispatchEvent(new MessageEvent("message",{data:held}));};
    window.Worker=class extends Native{constructor(url:string|URL,options?:WorkerOptions){super(url,options);
      this.addEventListener("message",event=>{
        const review=event.data.result?.state?.bitcoinRecovery;
        if(armed&&event.data.id&&review&&(!holdQuote||review.quote)){armed=false;worker=this;held=event.data;app.reviewHeld=true;event.stopImmediatePropagation();}
      },{capture:true});
    }};
  },mode==="maturity");
  let page=await first.newPage();await page.goto(f.url);const phrase=await createWallet(page);await configureRecovery(page,[a.url,b.url]);
  await navigate(page,"Settings");await openSettingsSection(page,"advanced");await page.getByRole("button",{name:"Enable exit access",exact:true}).click();await connectWallet(page);
  await navigate(page,"Home");
  // Opening Receive starts an independent Bitcoin deposit poll. Keep the
  // navigation test's request counter specific to reviewing the exit.
  let address:string;
  if(mode==="review navigation")address=(await walletState(page)).address!;
  else{
    await page.getByRole("button",{name:"Receive",exact:false}).click();
    address=receiveArkAddress((await page.locator("[data-receive-panel] [data-receive-code]").textContent())!);
  }
  const unpublished=mode.startsWith("unpublished root");
  await f.fundVirtual(ArkAddress.decode(address).pkScript,42000,0,unpublished);
  await waitForExitCoverage(page,1);
  const point=`${f.coins[0].outpoint.txid}:0`;
  if(unpublished)f.unpublishBitcoin(f.coins[0].outpoint.txid);
  if(mode==="SDK pending renewal"){
   f.loseRegisterReply(true);
   f.coins[0].expiresAt=String(Math.floor(Date.now()/1000)+120);f.hint();
   await expect.poll(()=>f.calls.register).toBe(1);
   await page.reload();await unlockWallet(page);await navigate(page,"Home");
   await expect(page.locator(".wallet-security-line")).toContainText("Waiting for the provider to confirm wallet maintenance. You can still spend unreserved funds.");
  }
  if(mode==="pending Ark spend"){
   // Interrupt a real publication after saving its exact inputs. The second
   // wallet must respect the reservation even with only one replica available.
   b.rejectWrites=true;
   await interruptPublication(page,f,a,phrase);
   await first.close();b.rejectWrites=false;
  }
  if(mode==="SDK pending payment"){
   b.rejectWrites=true;f.loseArkSubmitReply();
   await navigate(page,"Home");await page.getByRole("button",{name:"Send",exact:false}).click();await page.getByLabel("Recipient").fill(address);
   await page.getByLabel("Amount in sats").fill("10000");await page.getByRole("button",{name:"Review payment",exact:true}).click();
   await page.getByRole("button",{name:"Send 10000 sats",exact:true}).click();
   await expect(page.getByRole("status").filter({hasText:"Submission outcome is not confirmed"}).first()).toBeVisible();
   b.rejectWrites=false;
  }
  if(mode==="phrase restore"||mode==="unpublished root restore"||mode==="stale writer"||mode==="pending Ark spend"){
   const owner=deriveKeys(phrase);await f.expireWriter(owner.coordinationPublicKey);owner.recovery.fill(0);owner.coordination.fill(0);owner.lifecycles.fill(0);
   other=await browser.newContext({viewport});await routes(other);const restored=await other.newPage();await restored.goto(f.url);await restoreWallet(restored,phrase,true);
   if(mode!=="stale writer"){
    await first.close();page=restored;
    // No SDK restore/audit/coordination: self-authenticated packages suffice.
    await navigate(page,"Settings");
    await openDisclosure(page,"Advanced recovery service addresses");
    await page.getByLabel("Backup service address 1",{exact:true}).fill(a.url);await page.getByLabel("Backup service address 2",{exact:true}).fill(b.url);
   }else{await configureRecovery(restored,[a.url,b.url]);await navigate(restored,"Settings");await openSettingsSection(restored,"advanced");await restored.getByRole("button",{name:"Enable exit access",exact:true}).click();}
  }
  const beforeOutage=f.serviceCalls.length;
  if(mode!=="stale writer"){
   await disconnectCoordinator(f,page,{realDeadline:mode==="coordinator unavailable"});
  }
  await navigate(page,"Settings");
  await navigate(page,"Settings");const recovery=await openBitcoinRecovery(page);
  if(mode==="review navigation")await page.evaluate(()=>(window as typeof window&{armReview:()=>void}).armReview());
  await recovery.getByRole("button",{name:"Review unilateral exit",exact:true}).click();
  if(mode==="review navigation"){
    await expect.poll(()=>page.evaluate(()=>(window as typeof window&{reviewHeld:boolean}).reviewHeld)).toBe(true);
    await expect(recovery.getByRole("status").filter({hasText:"Checking your balance for network fees…"})).toBeVisible();
    const bitcoin=f.calls.bitcoin;
    await navigate(page,"Market");const main=page.getByRole("main",{name:"Market",exact:true});await expect(main).toBeFocused();const scroll=await page.evaluate(()=>scrollY);
    await page.evaluate(()=>(window as typeof window&{releaseReview:()=>void}).releaseReview());
    const hidden=page.locator('[aria-label="Unilateral exit"]');await expect(hidden.getByRole("button",{name:"Review unilateral exit",exact:true,includeHidden:true})).toBeEnabled();
    await expect(main).toBeFocused();expect(await page.evaluate(()=>scrollY)).toBe(scroll);
    const extra=f.bitcoinRequests.slice(bitcoin).map(path=>path.replace(/[a-z0-9]{25,}/gi,"…"));
    expect(f.calls.bitcoin,`Unexpected Bitcoin requests during navigation: ${extra.join(", ")}`).toBe(bitcoin);
    expect(f.calls.register+f.calls.submitArk+f.calls.finalizeArk+f.calls.bitcoinBroadcast).toBe(0);return;
  }
  await expect(recovery.getByLabel("Saved Bitcoin output")).toBeVisible();
  await expect(recovery.getByLabel("Saved Bitcoin output")).toBeFocused();
  await expect(recovery.getByLabel("Saved Bitcoin output")).toBeInViewport();
  await uiCapture(page,"bitcoin-recovery/"+mode,"review");
  if(mode==="pending Ark spend"){
   await expect(recovery.getByRole("button",{name:"Continue",exact:true})).toHaveCount(0);
   await expect(recovery.getByRole("alert")).toContainText("Saved Ark operation");
   await expect(recovery.getByRole("checkbox")).toHaveCount(0);
   expect(f.calls.bitcoinBroadcast).toBe(0);return;
  }
  await recovery.getByRole("button",{name:"Continue",exact:true}).click();
  if(mode==="maturity"){
   await expect(recovery.getByText(/The required wait of about \d+ minutes starts when Bitcoin confirms the transaction that locks your funds/)).toBeVisible();
   await page.evaluate(()=>(window as typeof window&{armReview:()=>void}).armReview());
  }
  if(mode==="already spent")f.spendBitcoin(point);
  if(mode==="provider outage")f.bitcoinOutage(true);
  if(mode==="lost broadcast reply"||mode==="unpublished root reply")f.loseBitcoinReply();
  if(mode==="unpublished root backup")b.rejectWrites=true;
  if(mode!=="maturity"&&mode!=="already spent")f.maturity(Math.floor(Date.now()/1000)+4096);
  const started=performance.now(),bitcoinRequests=f.calls.bitcoin;
  const relayReads=a.reads.length+b.reads.length,publications=[a.writes.length,b.writes.length];
  await recovery.getByRole("button",{name:"Start unilateral exit",exact:true}).click();
  if(mode==="maturity"){
   await expect.poll(()=>page.evaluate(()=>(window as typeof window&{reviewHeld:boolean}).reviewHeld)).toBe(true);
   const activity=recovery.getByRole("status").filter({hasText:"Checking earlier transactions and calculating their fees…"});
   await expect(activity).toBeVisible();
   await expect(activity).toBeInViewport();
   await expect(recovery.getByRole("button",{name:"Start unilateral exit",exact:true})).toBeDisabled();
   expect(f.calls.bitcoinBroadcast).toBe(0);
   await page.evaluate(()=>(window as typeof window&{releaseReview:()=>void}).releaseReview());
  }
  if(mode==="already spent"){
   await expect(recovery.getByRole("alert")).toContainText(/spent/i);
   await expect(recovery.getByRole("button",{name:"Approve and continue",exact:true})).toHaveCount(0);
  }else if(mode!=="provider outage")await recovery.getByRole("button",{name:"Approve and continue",exact:true}).click();
  if(mode==="unpublished root backup"){
   await expect(recovery.getByRole("alert")).toBeVisible();expect(f.calls.bitcoinBroadcast).toBe(0);b.rejectWrites=false;
   await recovery.getByRole("button",{name:"Resume unilateral exit",exact:true}).click();
  await recovery.getByRole("button",{name:"Approve and continue",exact:true}).click();
  }
  if(mode==="maturity"){
   await expect(recovery.getByRole("heading",{name:"Waiting to send your final payment"})).toBeVisible();
   await expect(recovery.getByText(/Waiting for Bitcoin’s required delay\. About \d+ minutes left\./)).toBeVisible();
   await expect(recovery.getByText(/pause and resume later/)).toBeVisible();
   expect(f.calls.bitcoinBroadcast).toBe(0);f.maturity(Math.floor(Date.now()/1000)+4096);
  }
  if(mode==="provider outage"){
   await expect(recovery.getByRole("alert")).toBeVisible();expect(f.calls.bitcoinBroadcast).toBe(0);f.bitcoinOutage(false);
   await expect(recovery.locator(".loading-status")).toHaveCount(0);
   await recovery.getByRole("button",{name:"Start unilateral exit",exact:true}).click();
  await recovery.getByRole("button",{name:"Approve and continue",exact:true}).click();
  }
  if(mode==="lost broadcast reply"||mode==="unpublished root reply"){
   await expect(recovery.getByRole("alert")).toBeVisible();expect(f.calls.bitcoinBroadcast).toBe(1);
   await recovery.getByRole("button",{name:"Resume unilateral exit",exact:true}).click();
  await recovery.getByRole("button",{name:"Approve and continue",exact:true}).click();
  }
  if(mode==="already spent"||mode==="stale writer"||mode==="SDK pending payment"||mode==="SDK pending renewal"){
   await expect(recovery.getByRole("alert")).toBeVisible();expect(f.calls.bitcoinBroadcast).toBe(0);
   if(mode==="SDK pending payment")await expect(recovery.getByRole("alert")).toContainText("pending SDK payment");
  }else{
   await expect(recovery.getByText("Recovery complete. Bitcoin confirmed your payment.",{exact:true})).toBeVisible();expect(f.calls.bitcoinBroadcast).toBe(unpublished?2:1);
   await expect(recovery.getByRole("link",{name:"View transaction"})).toHaveAttribute("href",/\/tx\/[a-f0-9]{64}$/);
   await expect(recovery.getByText("Amount received",{exact:true})).toBeVisible();
   await expect(recovery.getByRole("checkbox")).toHaveCount(0);
  }
  await uiCapture(page,"bitcoin-recovery/"+mode,"outcome");
  if(mode==="maturity"||mode==="coordinator unavailable"){
   const status=f.serviceCalls.slice(beforeOutage).filter(call=>call.operation==="writer"&&call.action==="status");
   expect(status).toHaveLength(2);
   expect(status[0].command).toBeTruthy();
   expect(status[1].command).toBe(status[0].command);
  }
  expect(f.calls.submitArk).toBe(mode==="SDK pending payment"?1:0);expect(f.calls.finalizeArk).toBe(0);expect(f.calls.register).toBe(mode==="SDK pending renewal"?1:0);expect(f.calls.unexpected).toEqual([]);
  console.info(JSON.stringify({fixture:"saved Bitcoin recovery",mode,ms:+(performance.now()-started).toFixed(2),bitcoinBroadcast:f.calls.bitcoinBroadcast,
   bitcoinRequests:f.calls.bitcoin-bitcoinRequests,relayRequests:a.reads.length+b.reads.length-relayReads,
   replicaPublications:a.writes.length+b.writes.length-publications[0]-publications[1],
   publicationBytes:[a,b].reduce((sum,relay,i)=>sum+relay.writes.slice(publications[i]).reduce((bytes,id)=>bytes+Buffer.byteLength(JSON.stringify(relay.records.get(id))),0),0),
   arkEffects:0,liveNetwork:false}));
 }finally{await first.close();await other?.close();await f.close();await a.close();await b.close();}
});

for(const mode of ["success","backup failure","phrase restore","lost package reply","stale writer"] as const)
test(`exact SDK fee sponsorship: ${mode}`,async({browser})=>{
 test.setTimeout(200000);
 const f=await boardingFixture(),a=await relayFixture(),b=await relayFixture(),first=await browser.newContext({viewport});let other:Awaited<ReturnType<typeof browser.newContext>>|undefined,peer:Page|undefined;
 const routes=async(context:typeof first)=>{
  await context.route("https://**",route=>route.abort());
  await context.route("https://mempool.mutinynet.arkade.sh/api/**",async route=>{
   const response=await fetch(f.bitcoinURL+new URL(route.request().url()).pathname.replace(/^\/api/,""),{method:route.request().method(),body:route.request().postData()??undefined});
   await route.fulfill({status:response.status,body:await response.text(),contentType:response.headers.get("content-type")??"text/plain"});
  });
 };
 try{
  await routes(first);
  let page=await first.newPage();await page.goto(f.url);const phrase=await createWallet(page);await configureRecovery(page,[a.url,b.url]);
  await navigate(page,"Settings");await openSettingsSection(page,"advanced");await page.getByRole("button",{name:"Enable exit access",exact:true}).click();await connectWallet(page);
  await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:false}).click();const address=receiveArkAddress((await page.locator("[data-receive-panel] [data-receive-code]").textContent())!);
  const root=await f.fundVirtual(ArkAddress.decode(address).pkScript,42000,0,true,true);
  await waitForExitCoverage(page,1);
  if(mode==="stale writer"){
   // Restore signed root material before its provider copy disappears.
   other=await browser.newContext({viewport});await routes(other);peer=await other.newPage();await peer.goto(f.url);await restoreWallet(peer,phrase,true);await configureRecovery(peer,[a.url,b.url]);
  }
  const restoreRoot=f.unpublishBitcoin(root);
  await navigate(page,"Settings");let recovery=await openBitcoinRecovery(page);
  await recovery.getByRole("button",{name:"Review unilateral exit",exact:true}).click();
  await recovery.getByRole("button",{name:"Continue",exact:true}).click();
  if(mode==="success"){
   await f.deposit((await recovery.getByLabel("Bitcoin fee funding address").textContent())!,722);
   await recovery.getByText("Fee balance and advanced options",{exact:true}).click();
   await recovery.getByText("Sponsor a parent transaction (optional)",{exact:true}).click();
   await recovery.getByRole("button",{name:"Prepare fee sponsorship",exact:true}).click();
  await recovery.getByRole("button",{name:"Approve and continue",exact:true}).click();
   const funding=recovery.getByRole("region",{name:"Recovery network fee"});
   await expect(funding.getByText("Add Bitcoin for the network fee",{exact:true})).toBeVisible();
   await expect(recovery.getByRole("button",{name:"Resume unilateral exit"})).toHaveCount(0);
   await funding.getByRole("button",{name:"Check fee balance"}).click();
   await expect(funding.getByRole("button",{name:"Check fee balance"})).toBeEnabled();
   const instruction=await funding.getByText(/^Send [\d,]+ sats to the fee address/).textContent();
   const quoted=Number(instruction!.match(/^Send ([\d,]+) sats/)![1].replaceAll(",",""));
   expect(quoted).toBeGreaterThanOrEqual(330);
   await f.deposit((await funding.getByLabel("Bitcoin fee funding address").textContent())!,quoted);
   await funding.getByRole("button",{name:"Check fee balance"}).click();
   await expect(funding).toHaveCount(0);
  }
  await recovery.getByText("Fee balance and advanced options",{exact:true}).click();
  await recovery.getByText("Sponsor a parent transaction (optional)",{exact:true}).click();
  await expect(recovery.getByLabel("Bitcoin parent to sponsor")).toHaveValue(root);
  const feeAddress=(await recovery.getByLabel("Bitcoin fee funding address").textContent())!;if(mode!=="success")await f.deposit(feeAddress,10000);
  if(mode==="backup failure")b.rejectWrites=true;
  const prepared=performance.now();await recovery.getByRole("button",{name:"Prepare fee sponsorship",exact:true}).click();
  await recovery.getByRole("button",{name:"Approve and continue",exact:true}).click();
  if(mode==="backup failure"){
   await expect(recovery.getByRole("alert")).toBeVisible();expect(f.calls.bitcoinBroadcast).toBe(0);b.rejectWrites=false;
   await openDisclosure(page,"Fee balance and advanced options");
   await openDisclosure(page,"Sponsor a parent transaction (optional)");
   await recovery.getByRole("button",{name:"Prepare fee sponsorship",exact:true}).click();
  await recovery.getByRole("button",{name:"Approve and continue",exact:true}).click();
  }
  await expect(recovery.getByText("Fee sponsorship saved on both replicas. Review its exact inputs, fee and wallet destination before execution.",{exact:true})).toBeVisible();
  const reserved=recovery.locator("dl div").filter({hasText: "Reserved by saved fee transactions"}).locator("dd");
  if(mode==="success")await expect(reserved).toHaveText(/^[1-9][\d,]* sats$/);
  else await expect(reserved).toHaveText("10,000 sats");
  const prepareMs=performance.now()-prepared,preview=recovery.locator('[aria-label="Saved fee sponsorships"]');
  const child=(await preview.locator("code").first().textContent())!;expect(child).toMatch(/^[a-f0-9]{64}$/);
  expect(f.calls.bitcoinBroadcast).toBe(0);await expect(recovery.getByRole("checkbox")).toHaveCount(0);
  if(mode==="phrase restore"||mode==="stale writer"){
   const owner=deriveKeys(phrase);await f.expireWriter(owner.coordinationPublicKey);owner.recovery.fill(0);owner.coordination.fill(0);owner.lifecycles.fill(0);
   if(mode==="stale writer"){
    // A new record invalidates the peer's audit. Its authority check still
    // requires root existence; simulate provider recovery before handover.
    // Independent execution below remains provider-root independent.
    restoreRoot();
    await configureRecovery(peer!,[a.url,b.url]);
    await openSettingsSection(peer!,"advanced");
    await checkDeviceStatus(peer!);
    await peer!.getByRole("button",{name:"Enable exit access",exact:true}).click();
    f.unpublishBitcoin(root);
   }else{
    other=await browser.newContext({viewport});await routes(other);const restored=await other.newPage();await restored.goto(f.url);await restoreWallet(restored,phrase,true);
    await first.close();page=restored;await navigate(page,"Settings");
    await openDisclosure(page,"Advanced recovery service addresses");
    await page.getByLabel("Backup service address 1",{exact:true}).fill(a.url);await page.getByLabel("Backup service address 2",{exact:true}).fill(b.url);
    await openSettingsSection(page,"advanced");
    recovery=await openBitcoinRecovery(page);await recovery.getByRole("button",{name:"Review unilateral exit",exact:true}).click();
    await recovery.getByRole("button",{name:"Continue",exact:true}).click();
    await expect(recovery.locator('[aria-label="Saved fee sponsorships"] code').first()).toHaveText(child);
   }
  }
  if(mode!=="stale writer"){
   await disconnectCoordinator(f,page);
  }
  if(mode==="lost package reply")f.loseBitcoinReply();f.maturity(Math.floor(Date.now()/1000)+4096);
  const executed=performance.now();await recovery.getByRole("button",{name:"Start unilateral exit",exact:true}).click();
  await recovery.getByRole("button",{name:"Approve and continue",exact:true}).click();
  if(mode==="stale writer"){
   await expect(recovery.getByRole("alert")).toBeVisible();expect(f.calls.bitcoinBroadcast).toBe(0);
  }else{
   if(mode==="lost package reply"){
    await expect(recovery.getByRole("alert")).toBeVisible();expect(f.calls.bitcoinBroadcast).toBe(2);
    await recovery.getByRole("button",{name:"Resume unilateral exit",exact:true}).click();
  await recovery.getByRole("button",{name:"Approve and continue",exact:true}).click();
   }
   await expect(recovery.getByText("Recovery complete. Bitcoin confirmed your payment.",{exact:true})).toBeVisible({timeout:100000});expect(f.calls.bitcoinBroadcast).toBe(3);
  }
  expect(f.calls.register+f.calls.submitArk+f.calls.finalizeArk).toBe(0);expect(f.calls.unexpected).toEqual([]);
  console.info(JSON.stringify({fixture:"exact SDK fee sponsorship",mode,prepareMs:+prepareMs.toFixed(2),executeMs:+(performance.now()-executed).toFixed(2),bitcoinTransactions:f.calls.bitcoinBroadcast,arkEffects:0,liveNetwork:false}));
 }finally{await first.close();await other?.close();await f.close();await a.close();await b.close();}
});
