import {test,expect} from "@playwright/test";
import {ArkAddress,OnchainWallet,SingleKey} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {receiveArkAddress,createWallet,unlockWallet,connectWallet} from "./helpers";
import {navigate,openDisclosure} from "../../scripts/live-browser";
import {arkOnly} from "../src/wallet/ark";
import {uiCapture} from "./ui-review";

for(const mode of ["partial","full","lost registration","lost forfeits","changed fee","failed recheck","observation failure","two receipts"] as const)
test(`ordinary SDK Bitcoin withdrawal without writer or recovery services: ${mode}`,async({browser})=>{
 test.setTimeout(60000);
 const a=await relayFixture(),b=await relayFixture();a.rejectWrites=b.rejectWrites=true;a.disconnectOnRead=b.disconnectOnRead=true;
 const f=await boardingFixture({recoveryRelays:[a.url,b.url]}),context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();
 let writers=0;
 let enter!:()=>void,release!:()=>void;
 const entered=new Promise<void>(resolve=>{enter=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
 if(mode==="partial")await context.route("**/v1/batch/tree/submitNonces",async route=>{enter();await held;await route.continue().catch(()=>{});});
 f.serviceHook(async(request,phase)=>{if(phase==="request"&&(request.operation==="writer"||request.operation==="execute")){writers++;return false;}});
 try{
  await page.goto(f.url);await createWallet(page);await connectWallet(page);
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
  await page.keyboard.press("Escape");
  await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
  await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
  const destination=(await OnchainWallet.create(SingleKey.fromRandomBytes(),"mutinynet",arkOnly)).address;
  await page.getByRole("button",{name:"Send",exact:true}).click();
  await page.getByLabel("Recipient",{exact:true}).fill(destination);
  const panel=page.getByRole("region",{name:"Bitcoin withdrawal",exact:true});
  if(mode==="full")await panel.getByLabel("Send all available Ark funds").check();
  else await panel.getByLabel("Recipient amount in sats").fill("20000");
  await panel.getByRole("button",{name:"Review Bitcoin withdrawal",exact:true}).click();
  await expect(panel.getByLabel("Bitcoin withdrawal review")).toBeVisible();
  await uiCapture(page,"sdk-withdrawal",`${mode}-review`);
  if(mode==="lost registration")f.loseRegisterReply(true);
  const bitcoinTransaction=f.url+"/bitcoin/api/tx/*/hex";
  if(mode==="lost forfeits"){
   f.loseFinalizeReply(true);
   // Keep confirmation unavailable across reload until the saved receipt is visible.
   await context.route(bitcoinTransaction,route=>route.fulfill({status:503,body:"Bitcoin observation unavailable"}));
  }
  if(mode==="failed recheck")f.vtxoOutage(true);
  if(mode==="observation failure")await context.route(bitcoinTransaction,route=>route.fulfill({contentType:"text/plain",body:"00"}));
  if(mode==="changed fee")f.info.fees.intentFee.offchainInput="100.0";
  await panel.getByRole("button",{name:/Send .* sats to Bitcoin/}).click();
  if(mode==="partial"){
   await entered;await expect(panel.getByRole("status")).toContainText("Submitting your reviewed Bitcoin withdrawal");
   await expect(panel).toContainText("20,000 sats to");
   await uiCapture(page,"sdk-withdrawal","partial-processing");release();
  }
  if(mode==="failed recheck"){
   await expect(panel.getByRole("alert")).toContainText("could not be checked");
   expect(f.calls.register).toBe(0);await expect(panel.getByLabel("Bitcoin withdrawal review")).toBeVisible();return;
  }
  if(mode==="observation failure"){
   const warning=panel.getByRole("status").filter({hasText:/^Waiting for confirmation/});
   await expect(warning).toBeVisible();
   await uiCapture(page,"sdk-withdrawal","observation-failure");
   await expect(panel.getByText("Bitcoin confirmation could not be checked. Your withdrawal record is saved.",{exact:true})).toBeVisible();
   await expect(warning).toContainText("Its funds stay reserved");
   await expect(panel).not.toContainText("No new withdrawal was submitted");
   await openDisclosure(page,"Provider confirmation needed");
   const details=panel.locator("details").filter({hasText:"Provider confirmation needed"});
   const operationID=(await details.locator("code").textContent())!;
   expect(operationID).toMatch(/^[0-9a-f]{64}$/);
   expect(f.calls.register).toBe(1);expect(f.calls.finalize).toBe(1);expect(writers).toBe(0);
   await page.keyboard.press("Escape");
   await page.locator(".wallet-overview").getByRole("button",{name:"View withdrawal",exact:true}).click();
   await expect(panel.getByText("Bitcoin confirmation could not be checked. Your withdrawal record is saved.",{exact:true})).toBeVisible();
   await openDisclosure(page,"Provider confirmation needed");
   await expect(details.locator("code")).toHaveText(operationID);
   await context.unroute(bitcoinTransaction);
   await page.reload();await unlockWallet(page,false);
   await navigate(page,"Activity");await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
   const receipt=page.getByRole("region",{name:"Wallet activity"}).locator("article").filter({hasText:"Bitcoin withdrawal · 20,000 sats"});
   await receipt.getByRole("button",{name:"Check Bitcoin confirmation",exact:true}).click();
   await expect(receipt).toContainText("Confirmed on Bitcoin");
   expect(f.calls.register).toBe(1);expect(f.calls.finalize).toBe(1);
   await uiCapture(page,"sdk-withdrawal","observation-recovered");
   return;
  }
  if(mode==="changed fee"){
   const review=panel.getByLabel("Bitcoin withdrawal review");
   await expect(review.getByRole("listitem").filter({hasText:"Network fee"}).locator("strong")).toHaveText("100 sats");
   await expect(review).toContainText("20,000 sats to recipient");
   await expect(review.locator(".payment-review dd")).toHaveText("20,100 sats");
   expect(f.calls.register).toBe(0);
   await panel.getByRole("button",{name:/Send .* sats to Bitcoin/}).click();
  }
  if(mode==="lost registration"||mode==="lost forfeits"){
   if(mode==="lost registration")await expect(panel.getByText("The withdrawal result is not confirmed. Your withdrawal record is saved.",{exact:true})).toBeVisible();
   else {
    // Interrupt at the actual lost reply, even if the SDK is still waiting
    // for its event stream. The receipt must survive this reload too.
    await expect.poll(()=>f.calls.errors).toContain("fixture lost provider reply");
    expect(f.calls.finalize).toBe(1);
   }
   await page.reload();await unlockWallet(page,false);
   if(mode==="lost registration")await expect(page.locator(".wallet-overview").getByText(
    "Waiting for withdrawal confirmation",{exact:true})).toBeVisible();
   else{
    // SDK reconciliation can retire the pending row during opening. Its
    // completed receipt belongs to lazy history, not a startup archive read.
    await navigate(page,"Activity");await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    const receipt=page.getByRole("region",{name:"Wallet activity"}).locator("article").filter({hasText:"Bitcoin withdrawal · 20,000 sats"});
    await expect(receipt).toHaveCount(1);
    await expect(receipt).toContainText("Sent for processing. Waiting for confirmation.");
    await expect(page.getByText("Verify recovery in Settings to include saved invoices and pending operations.",{exact:true})).toHaveCount(0);
    await context.unroute(bitcoinTransaction);
    await receipt.getByRole("button",{name:"Check Bitcoin confirmation",exact:true}).click();
    await expect(receipt).toContainText("Confirmed on Bitcoin");
    await uiCapture(page,"sdk-withdrawal","lost-forfeits-reloaded-receipt");
    await navigate(page,"Home");
    await expect(page.locator(".wallet-overview").getByText("Bitcoin withdrawal confirmed",{exact:true})).toBeVisible();
   }
   await f.fundVirtual(ArkAddress.decode(address).pkScript,5000);
   await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
   expect(f.calls.register).toBe(1);expect(f.calls.finalize).toBe(mode==="lost registration"?0:1);
  }else{
   await expect(panel.getByText("Bitcoin withdrawal confirmed",{exact:true})).toBeVisible({timeout:30000});
   expect(f.calls.register).toBe(1);expect(f.calls.finalize).toBe(1);
  }
  if(mode==="two receipts"){
   await page.keyboard.press("Escape");
   await page.getByRole("button",{name:"Send",exact:true}).click();
   await page.getByLabel("Recipient",{exact:true}).fill(destination);
   await panel.getByRole("button",{name:"New Bitcoin withdrawal",exact:true}).click();
   await panel.getByLabel("Recipient amount in sats").fill("8000");
   await panel.getByRole("button",{name:"Review Bitcoin withdrawal",exact:true}).click();
   await panel.getByRole("button",{name:/Send .* sats to Bitcoin/}).click();
   await expect(panel.getByText("Bitcoin withdrawal confirmed",{exact:true})).toBeVisible();
   await page.keyboard.press("Escape");
   for(let reload=0;reload<2;reload++){
    if(reload){await page.reload();await unlockWallet(page,false);}
    await navigate(page,"Activity");await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    const activity=page.getByRole("region",{name:"Wallet activity"});
    for(const amount of ["20,000","8,000"]){
     const receipt=activity.locator("article").filter({hasText:`Bitcoin withdrawal · ${amount} sats`});
     await expect(receipt).toContainText("Confirmed on Bitcoin");
    }
    await uiCapture(page,"sdk-withdrawal",`two-confirmed-${reload}`);
   }
   expect(f.calls.register).toBe(2);expect(f.calls.finalize).toBe(2);
  }
  expect(writers).toBe(0);expect(f.calls.abort).toBe(0);
  await uiCapture(page,"sdk-withdrawal",`${mode}-outcome`);
 }catch(error){
  await test.info().attach("withdrawal provider effects",{body:JSON.stringify(f.calls),contentType:"application/json"});
  throw error;
 }finally{release();await context.close();await f.close();await a.close();await b.close();}
});
