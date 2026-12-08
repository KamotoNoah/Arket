import {chooseReceiveFormat} from "../../scripts/live-browser";
import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {openSettingsSection,receiveArkAddress, createWallet,navigate,unlockWallet} from "./helpers";
import {observeWallet,options,runWalletJourney,walletState} from "../../scripts/live-lightning";
import {confirmTradeAction} from "../../scripts/live-browser";

test("runner observes background SDK balances before any execution reply",async({browser})=>{
 const f=await boardingFixture(),context=await browser.newContext(),errors:string[]=[];
 try{
  await observeWallet(context);await context.route("https://**",route=>route.abort());
  const page=await context.newPage();page.on("pageerror",error=>errors.push(error.name));
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  await f.fundVirtual(ArkAddress.decode(receiveArkAddress((await page.locator("[data-receive-code]").textContent())!)).pkScript,12345);
  await expect(page.locator("[data-wallet-balance]")).toContainText("12,345");
  await expect.poll(async()=>(await walletState(page)).availableSats).toBe("12345");
  expect(errors).toEqual([]);expect(f.calls.submitArk).toBe(0);
 }finally{await context.close();await f.close();}
});

test("runner does not count an invalidated confirmation click as a submitted action",async({page})=>{
  // A click can be delivered while the review rejects it. The runner must
  // inspect that outcome before advancing, without repeating an accepted action.
  await page.setContent(`<button id="open">Lock 100,000 sats</button><dialog>
    <p hidden>This trade changed. Close this review and check the updated terms.</p>
    <button id="confirm">Lock 100,000 sats to escrow</button></dialog>`);
  await page.evaluate(()=>{
    const scope=window as typeof window&{reviews:number;submitted:number};scope.reviews=scope.submitted=0;
    const dialog=document.querySelector("dialog")!,confirm=document.querySelector<HTMLButtonElement>("#confirm")!,changed=dialog.querySelector("p")!;
    document.querySelector<HTMLButtonElement>("#open")!.onclick=()=>{scope.reviews++;confirm.disabled=false;changed.hidden=true;dialog.showModal();};
    confirm.onclick=()=>{if(scope.reviews===1){confirm.disabled=true;changed.hidden=false;return;}scope.submitted++;dialog.close();};
  });
  await confirmTradeAction(page,"Lock 100,000 sats");
  expect(await page.evaluate(()=>{const scope=window as typeof window&{reviews:number;submitted:number};return {reviews:scope.reviews,submitted:scope.submitted};})).toEqual({reviews:2,submitted:1});
  await expect(page.getByRole("dialog")).not.toBeVisible();
});

test("ordinary runner rejects retired transport-only safety modes and defaults to the stable preview",()=>{
  expect(options(["--mutinynet-owner-authorized"]).url).toBe("http://127.0.0.1:8195");
  for(const flag of ["--observe-only","--reconcile-only"])
    expect(()=>options(["--mutinynet-owner-authorized",flag])).toThrow("Unknown runner option");
  expect(()=>options([])).toThrow("authorization required");
  expect(()=>options(["--mutinynet-owner-authorized","--self-payment","--ark-transfer"])).toThrow("one rail");
  expect(()=>options(["--mutinynet-owner-authorized","--url=https://example.org"])).toThrow("loopback");
});

for(const rail of ["ark","bitcoin"] as const)
test(`maintained ${rail} runner uses normal UI without relay/writer prerequisites`,async({browser})=>{
  test.setTimeout(90000);
  const a=await relayFixture(),b=await relayFixture(),f=await boardingFixture({recoveryRelays:[a.url,b.url]}),contexts=await Promise.all([browser.newContext(),browser.newContext()]);
  let writers=0;const rows:Record<string,unknown>[]=[];
  try{
    for(const context of contexts){
      await observeWallet(context);await context.route("https://**",route=>route.abort());
      f.serviceHook(async(request,phase)=>{if(phase==="request"&&(request.operation==="writer"||request.operation==="execute")){writers++;return false;}});
    }
    const [receiver,payer]=await Promise.all(contexts.map(c=>c.newPage()));
    for(const page of [receiver,payer]){await page.goto(f.url);await createWallet(page);await navigate(page,"Home");}
    await payer.getByRole("button",{name:"Receive",exact:true}).click();
    await f.fundVirtual(ArkAddress.decode(receiveArkAddress((await payer.locator("[data-receive-code]").textContent())!)).pkScript,42000);
    await payer.keyboard.press("Escape");await expect(payer.locator("[data-wallet-balance]")).toContainText("42,000");
    a.rejectWrites=true;b.rejectWrites=true;
    const journey=runWalletJourney(receiver,payer,{rail,amount:10000},value=>rows.push(value));
    // Index the actual finalized commitment's Bitcoin output. The synthetic
    // chain does not discover new addresses itself; no replacement deposit.
    if(rail==="bitcoin"){
      await expect.poll(async()=>!!(await walletState(payer)).withdrawal?.txid,{timeout:30000}).toBe(true);
      const source=(await walletState(payer)).withdrawal!;
      f.indexBitcoinPayout((await walletState(receiver)).receiving!.address!,source.txid!);
    }
    await journey;
    expect(writers).toBe(0);expect(rows.at(-1)?.status).toContain("Observed outcome");
    expect(rows.at(-1)?.clickToFeedbackMs).toEqual(expect.any(Number));
    if(rail==="ark"){
      expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
      const first=(await walletState(payer)).payment!.id;
      await runWalletJourney(receiver,payer,{rail,amount:10000},()=>{});
      expect((await walletState(payer)).payment!.id).not.toBe(first);
      await runWalletJourney(receiver,payer,{rail,amount:10000,resume:true},()=>{});
      await payer.reload();await unlockWallet(payer);
      // SDK history survives; the Home command receipt is session-local. Its
      // absence must stop the runner rather than create a replacement send.
      await expect(runWalletJourney(receiver,payer,{rail,amount:10000,resume:true},()=>{})).rejects.toThrow("Original Ark payment");
      expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);
    }else{
      expect(f.calls.register).toBe(2);expect(f.calls.finalize).toBe(2);
      expect((await walletState(receiver)).receivingEnabled).toBe(true);
    }
    console.info(JSON.stringify({fixture:"maintained ordinary runner",rail,writers,calls:f.calls,results:rows,live:false}));
  }finally{await Promise.allSettled(contexts.map(c=>c.close()));await f.close();await a.close();await b.close();}
});

test("runner preserves receiving pause and rejects a missing original operation",async({browser})=>{
  test.setTimeout(60000);
  const f=await boardingFixture(),contexts=await Promise.all([browser.newContext(),browser.newContext()]);
  try{
    for(const context of contexts){await observeWallet(context);await context.route("https://**",route=>route.abort());}
    const [receiver,payer]=await Promise.all(contexts.map(c=>c.newPage()));
    for(const page of [receiver,payer]){await page.goto(f.url);await createWallet(page);}
    await navigate(receiver,"Home");await receiver.getByRole("button",{name:"Receive",exact:true}).click();
    await chooseReceiveFormat(receiver,"Bitcoin");await receiver.keyboard.press("Escape");
    await navigate(receiver,"Settings");await openSettingsSection(receiver,"wallet");
    await receiver.getByRole("button",{name:"Pause automatic conversion",exact:true}).click();
    await expect.poll(async()=>(await walletState(receiver)).receivingEnabled).toBe(false);
    await expect(runWalletJourney(receiver,payer,{rail:"bitcoin",amount:10000},()=>{})).rejects.toThrow("paused");
    await expect(runWalletJourney(receiver,payer,{rail:"ark",amount:10000,resume:true},()=>{})).rejects.toThrow("Original Ark payment");
    expect((await walletState(receiver)).receivingEnabled).toBe(false);expect(f.calls.register).toBe(0);expect(f.calls.submitArk).toBe(0);
  }finally{await Promise.allSettled(contexts.map(c=>c.close()));await f.close();}
});
