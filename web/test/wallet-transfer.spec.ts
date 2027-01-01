import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {observeWallet,walletState} from "../../scripts/live-lightning";
import {createWallet} from "./helpers";
import {navigate,openPayment} from "../../scripts/live-browser";

for(const delayed of [false,true])test(`everyday SDK transfer reaches both browsers; delayed output observation ${delayed}`,async({browser})=>{
  const f=await boardingFixture(),sender=await browser.newContext(),receiver=await browser.newContext();
  let checking=false,writerRequests=0;
  let releaseOutput!:()=>void;
  const checked=new Promise<void>(resolve=>{releaseOutput=resolve;});
  let releaseGraphs!:()=>void,backgroundGraphRequests=0;
  const graphs=new Promise<void>(resolve=>{releaseGraphs=resolve;});
  for(const context of [sender,receiver]){
    await context.route("**/bitcoin/api/tx/*/hex",async route=>{backgroundGraphRequests++;await graphs;await route.continue().catch(()=>{});});

    await context.route("https://**",route=>route.abort());
  }
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&["writer","execute"].includes(request.operation)){writerRequests++;await f.fulfillService(request,503,{code:"unavailable",message:"Fixture service unavailable."});return false;}});
  if(delayed)await sender.route("**/v1/indexer/vtxos?**",async route=>{
    if(f.calls.finalizeArk&&new URL(route.request().url()).searchParams.has("outpoints")){
      if(!checking)return route.fulfill({json:{vtxos:[]}});
      // An SDK hint can recheck the output while Playwright is still clicking.
      // Keep the receipt from replacing the button until the click lands.
      await checked;
    }
    return route.continue();
  });
  try{
    async function open(context:typeof sender){
      await observeWallet(context);
      const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
      await expect.poll(async()=>(await walletState(page))?.address).toBeTruthy();
      const address=(await walletState(page)).address!;
      return {page,address};
    }
    const [source,target]=await Promise.all([open(sender),open(receiver)]);
    await f.fundVirtual(ArkAddress.decode(source.address).pkScript,42000);
    await expect(source.page.locator("[data-wallet-balance]")).toContainText("42,000");
    await openPayment(source.page,"ark");await source.page.getByLabel("Recipient").fill(target.address);
    await source.page.getByLabel("Amount in sats").fill("10000");
    await source.page.getByRole("button",{name:"Review payment",exact:true}).click();
    const control=source.page.getByRole("button",{name:"Send 10000 sats",exact:true});
    await source.page.evaluate(()=>document.addEventListener("click",()=>{
      const start=performance.now();
      const observer=new MutationObserver(()=>{
        const dialog=document.querySelector('dialog[open]');
        if(!dialog?.textContent?.includes("Sending your payment")&&!dialog?.querySelector('button[disabled]'))return;
        document.documentElement.dataset.transferFeedbackMs=String(performance.now()-start);
        observer.disconnect();
        requestAnimationFrame(()=>requestAnimationFrame(()=>{
          document.documentElement.dataset.transferFrameMs=String(performance.now()-start);
        }));
      });
      observer.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true});
    },{once:true,capture:true}));
    const reads=f.calls.vtxos,started=performance.now();await control.click();
    if(delayed){
      const check=source.page.getByRole("button",{name:"Check payment",exact:true});
      await expect(check).toBeVisible();
      await expect(source.page.getByRole("heading",{name:"Bitcoin sent",exact:true})).toHaveCount(0);
      await expect(source.page.getByRole("alert")).toHaveCount(0);
      expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
      checking=true;
      await check.click();
      releaseOutput();
    }
    await expect(source.page.getByRole("heading",{name:"Bitcoin sent",exact:true})).toBeVisible();
    await expect(target.page.locator("[data-wallet-balance]")).toContainText("10,000");
    await expect(source.page.locator("[data-wallet-balance]")).toContainText("32,000");
    const observedMs=performance.now()-started;
    const feedback=await source.page.locator("html").evaluate(element=>({
      feedbackDOMMs:Number(element.dataset.transferFeedbackMs),frameOpportunityMs:Number(element.dataset.transferFrameMs),
      timings:JSON.parse(document.querySelector("[data-wallet-timings]")?.getAttribute("data-wallet-timings")??"{}"),
    }));
    expect(feedback.feedbackDOMMs).toBeGreaterThanOrEqual(0);
    const paymentReads=f.calls.vtxos-reads;
    await source.page.keyboard.press("Escape");
    for(const {page}of [source,target]){
      await navigate(page,"Activity");await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
      const activity=page.getByRole("region",{name:"Wallet activity"});
      const payment=activity.locator("[data-wallet-activity-id]").filter({hasText:"Ark transfer · 10,000 sats"});
      await expect(payment).toHaveCount(1);
      await expect(payment).toHaveAttribute("data-status","observed");
    }
    expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
    expect(f.calls.bitcoin).toBe(0);expect(writerRequests).toBe(0);expect(f.calls.unexpected).toEqual([]);
    console.info(JSON.stringify({fixture:"two-browser SDK transfer",samples:1,delayedObservation:delayed,clickToBothBalancesMs:observedMs,
      ...feedback,feedbackIsDOMCommit:true,physicalPaintMeasured:false,arkReads:paymentReads,
      submits:1,finalizes:1,writerRequests,bitcoinReads:0,backgroundGraphRequestsHeld:backgroundGraphRequests,mandatoryReplicaWaits:0,liveNetwork:false}));
  }finally{releaseOutput();releaseGraphs();await sender.unrouteAll({behavior:"ignoreErrors"});await receiver.unrouteAll({behavior:"ignoreErrors"});await sender.close();await receiver.close();await f.close();}
});
