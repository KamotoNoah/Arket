import {expect,test,type Page} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {createConnectedWallet,receiveArkAddress,setupParticipants} from "./helpers";
import {confirmFundedTake,confirmOffer,navigate,prepareOfferReview,reviewFundedTake} from "../../scripts/live-browser";

async function requestFunds(page:Page,amount:number){
  await page.getByRole("button",{name:`Receive ${amount.toLocaleString("en-US")} sats`,exact:true}).click();
  const receive=page.getByRole("dialog",{name:"Receive Bitcoin"});
  const code=receive.locator("[data-receive-code]");
  await expect(code).toBeVisible();
  const request=(await code.textContent())!;
  expect(new URL(request).searchParams.get("amount")).toBe((amount/1e8).toFixed(8));
  return ArkAddress.decode(receiveArkAddress(request)).pkScript;
}

for(const close of [false,true])test(`in-trade funding ${close?"leaves a listing free to close":"reviews a fresh quote after partial receipts"}`,async({browser})=>{
  test.setTimeout(150000);
  const relays=await Promise.all([relayFixture(),relayFixture()]);
  const f=await boardingFixture({recoveryRelays:relays.map(r=>r.url)});
  const contexts=await Promise.all([390,390].map(width=>browser.newContext({viewport:{width,height:844}})));
  const pages=await Promise.all(contexts.map(context=>context.newPage()));
  const [maker,taker]=pages;
  const errors:string[]=[];
  try{
    await setupParticipants(pages,async page=>{
      page.on("pageerror",error=>errors.push(error.message));
      await page.goto(f.url);
      await createConnectedWallet(page);
      await navigate(page,"Market");
    });
    await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
    await prepareOfferReview(maker,{role:"seller",minimum:"100",maximum:"200"});
    const wizard=maker.getByRole("dialog");
    await wizard.getByRole("button",{name:"Edit payment and amount"}).click();
    await wizard.getByRole("button",{name:"Payment methods"}).click();
    await wizard.getByLabel("Search payment methods").fill("wise");
    await wizard.getByRole("option",{name:"Wise",exact:true}).click();
    await wizard.getByRole("button",{name:"Review changes"}).click();
    await confirmOffer(maker);
    const state=maker.locator("[data-trade-state]");
    const id=(await state.getAttribute("data-trade-id"))!;
    const deposit=await requestFunds(maker,10000);
    await f.fundVirtual(deposit,10000);
    const lock=maker.getByRole("dialog").getByRole("button",{name:"Lock 10,000 sats to escrow",exact:true});
    await expect(lock).toBeEnabled({timeout:30000});
    expect(f.calls.submitArk).toBe(0);
    await lock.click();
    await expect(state).toHaveAttribute("data-trade-state","listed",{timeout:30000});
    await taker.locator(`[data-offer-id="${id}"]`).click();
    await taker.getByLabel("Trade amount (USD)",{exact:true}).fill("123.46");
    const method=taker.getByRole("radio",{name:/^Wise/});
    await method.check();
    const script=await requestFunds(taker,6173);
    const receive=taker.getByRole("dialog",{name:"Receive Bitcoin"});
    await expect(receive).toContainText("This offer stays open");
    expect((await f.trade(id)).state).toBe("listed");
    const calls=f.serviceCalls.length;
    if(close){
      await maker.getByRole("button",{name:"Close offer",exact:true}).click();
      await maker.getByRole("dialog").getByRole("button",{name:"Close offer",exact:true}).click();
      await expect(receive).toBeHidden();
      await expect(taker.getByText(/no longer available/)).toBeVisible();
      await f.fundVirtual(script,6173);
      await expect(taker.locator("[data-wallet-balance]")).toContainText("6,173");
      await expect(taker.getByRole("dialog")).toHaveCount(0);
    }else{
      await f.fundVirtual(script,3000);
      await expect(receive).toContainText("3,173 more spendable sats");
      await expect(receive.locator("[data-receive-code]")).toContainText("amount=0.00003173");
      await f.fundVirtual(script,3173);
      const review=taker.getByRole("dialog",{name:"Lock 6,173 sats"});
      await expect(review).toBeVisible({timeout:30000});
      await expect(review).toContainText("$123.46 USD");
      await expect(review.getByRole("button",{name:"Lock 6,173 sats to escrow"})).toBeEnabled();
      expect(f.serviceCalls.slice(calls).filter(call=>call.operation==="rates")).toHaveLength(1);
      expect(f.calls.submitArk).toBe(1);
      await taker.keyboard.press("Escape");
      await expect(method).toBeChecked();
      await expect(taker.getByLabel("Trade amount (USD)",{exact:true})).toHaveValue("123.46");
      expect((await f.trade(id)).state).toBe("listed");
    }
    expect(f.serviceCalls.slice(calls).some(call=>call.action==="match")).toBe(false);
    if(!close){
      // Interrupt admission after the coordinator received the signed take.
      // One explicit approval must suffice, even if status is slow to return.
      let lost=false,resume!:()=>void;
      const gate=new Promise<void>(resolve=>{resume=resolve;});
      const remove=f.serviceHook(async(request,phase)=>{
        if(request.operation!=="take")return;
        const call=JSON.parse(request.payload);
        if(phase==="reply"&&call.phase==="prepare"&&!lost){
          lost=true;
          await f.fulfillService(request,503,{code:"unavailable",message:"Interrupted admission."});
          return false;
        }
        if(phase==="request"&&call.phase==="status")await gate;
      });
      try{
        await reviewFundedTake(taker);
        await confirmFundedTake(taker);
        await expect.poll(()=>f.serviceCalls.some(call=>call.takePhase==="status"),{timeout:30000}).toBe(true);
        expect(lost).toBe(true);
        await expect(taker.getByText("Checking your saved contribution…",{exact:true})).toBeVisible();
        await expect(taker.getByRole("button",{name:/and accept offer$/})).toHaveCount(0);
        expect(f.calls.submitArk).toBe(1);
        resume();
        await expect.poll(async()=>(await f.trade(id)).state,{timeout:45000}).toBe("matched");
        expect(new Set(f.serviceCalls.filter(call=>call.takePhase).map(call=>call.command)).size).toBe(1);
        expect(f.calls.submitArk).toBe(2);
      }finally{resume();remove();}
    }
    expect(errors).toEqual([]);
  }finally{
    await Promise.all(contexts.map(context=>context.close()));
    await f.close();
    await Promise.all(relays.map(r=>r.close()));
  }
});
