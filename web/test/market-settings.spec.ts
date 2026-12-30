import {writeFile} from "node:fs/promises";
import {ArkAddress} from "@arkade-os/sdk";
import {expect,test} from "@playwright/test";
import {checkpointTrade,details,verifyTradeConsent} from "../src/trade/model";
import {boardingFixture} from "./boarding-fixture";
import {createConnectedWallet,receiveArkAddress,setupParticipants} from "./helpers";
import {confirmFundedTake,confirmOffer,confirmTradeAction,navigate,reviewFundedTake} from "../../scripts/live-browser";

for(const outcome of ["settlement","partial deposit penalty"] as const)
test(`configured offer limits, timing and fees survive acceptance and ${outcome}`,async({browser},info)=>{
  test.setTimeout(180_000);
  const marketConfigFile=info.outputPath("market.json");
  await writeFile(marketConfigFile,JSON.stringify({
    min_sats:10_000,max_sats:75_000,deposit_bps:2000,
    platform_fee_bps:350,maker_fee_bps:150,slash_bps:6500,slash_platform_bps:3500,
    currencies:["USD"],payment_methods:["wise"],max_methods:1,
    min_premium_bps:-100,max_premium_bps:100,
    min_listing_seconds:1800,default_listing_seconds:3600,max_listing_seconds:7200,
    draft_lifetime_seconds:1200,
    payment:{
      methods:{wise:"slow"},classes:{slow:{min:6,default:8,max:10}},
      chat_hours:{slow:3},funding_windows:{slow:{choices:[12600,14400],default:12600}},
    },
  }));
  const f=await boardingFixture({marketConfigFile});
  const maker=await browser.newPage({reducedMotion:"reduce"}),taker=await browser.newPage({reducedMotion:"reduce"});
  try{
    await setupParticipants([maker,taker],async page=>{
      await page.goto(f.url);
      await createConnectedWallet(page);
      await page.getByRole("button",{name:"Receive",exact:true}).click();
      const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
      await page.keyboard.press("Escape");
      await f.fundVirtual(ArkAddress.decode(address).pkScript,300000,1200);
      await expect(page.locator("[data-wallet-balance]")).toContainText("300,000");
      await navigate(page,"Market");
    });

    await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
    const offer=maker.getByRole("dialog",{name:"Create an offer",exact:true});
    const next=offer.getByRole("button",{name:"Continue",exact:true});
    await offer.getByRole("radio",{name:/Sell Bitcoin/}).check();
    await next.click();
    await expect(offer).toContainText("10,000–75,000 sats");
    await offer.getByRole("button",{name:"Payment methods",exact:true}).click();
    await expect(offer.getByRole("option")).toHaveCount(1);
    await offer.getByRole("option",{name:"Wise",exact:true}).click();
    const amount=offer.getByLabel("Amount (USD)",{exact:true});
    for(const invalid of ["9.99","75.01"]){
      await amount.fill(invalid);
      await next.click();
      await expect(offer).toContainText("Choose an amount worth 10,000–75,000 sats");
    }
    // $12 at the deterministic fixture rate is below the old 22,000-sat minimum.
    await amount.fill("12.00");
    const premium=offer.getByLabel("Premium (%)",{exact:true});
    await premium.fill("1.01");
    await next.click();
    await expect(offer).toContainText("Enter a premium from −1% to 1%");
    await premium.fill("0");
    await next.click();
    const penaltyHelp=offer.getByRole("button",{name:"About deposit penalty",exact:true});
    await expect(offer.getByText(/65% of your matched deposit/)).toBeHidden();
    await penaltyHelp.focus();
    await expect(offer.getByRole("tooltip")).toContainText("65% of your matched deposit");
    await penaltyHelp.press("Escape");
    await offer.getByText("Change timing",{exact:true}).click();
    await expect(offer.getByLabel("Time to secure the trade",{exact:true})).toHaveValue("12600");
    await expect(offer.getByRole("slider",{name:"Keep my offer listed for"})).toHaveValue("3600");
    await next.click();
    await expect(offer).toContainText("8h · Chat 3h");
    await next.click();
    await expect(offer.locator(".offer-review-pricing")).toContainText("2,400 sats");
    await expect(offer).toContainText("1.5% of the trade amount");
    await confirmOffer(maker);
    await confirmTradeAction(maker,"Lock 2,400 sats and publish offer",{manualPairing:true});
    const room=maker.locator("[data-trade-state]");
    await expect(room).toHaveAttribute("data-trade-state","listed");
    const id=(await room.getAttribute("data-trade-id"))!;

    await taker.locator(`[data-offer-id="${id}"]`).click();
    await reviewFundedTake(taker);
    const review=taker.getByRole("dialog");
    await expect(review).toContainText("Chat closes after 3h");
    await review.locator("summary").filter({hasText:"Trade terms"}).click();
    await expect(review).toContainText("Platform fee · 2%");
    await expect(review).toContainText("240 sats");
    if(outcome==="partial deposit penalty")await maker.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await confirmFundedTake(taker);
    if(outcome==="settlement"){
      await expect(room).toHaveAttribute("data-locked-outputs","2",{timeout:30000});
      await confirmTradeAction(maker,"Lock 12,000 sats");
      await expect(room).toHaveAttribute("data-trade-state","funded",{timeout:30000});
      await expect(maker.getByRole("timer")).toContainText("Payment window ends");
      await taker.getByRole("button",{name:/^I've sent 12(\.00)? USD$/}).click();
      await taker.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
      await confirmTradeAction(maker,"Release Bitcoin");
      await expect(room).toHaveAttribute("data-trade-state","completed",{timeout:30000});
      const completed=await f.trade(id);
      verifyTradeConsent(completed);
      expect(checkpointTrade(completed).economics).toEqual(completed.economics);
      // 12,000 sats move to the buyer. Each wallet pays only its own agreed fee.
      for(const [page,balance] of [[maker,"287,820"],[taker,"311,760"]] as const){
        await navigate(page,"Home");
        await expect(page.locator("[data-wallet-balance]")).toContainText(balance);
      }
      return;
    }
    const cancel=taker.getByRole("button",{name:"Cancel trade",exact:true});
    await expect(cancel).toBeEnabled({timeout:30000});
    const accepted=await f.trade(id),d=details(accepted);
    expect(accepted).toMatchObject({
      principal_sats:"12000",maker_bond_sats:"2400",taker_bond_sats:"2400",maker_fee_sats:"180",taker_fee_sats:"240",
      economics:{minSats:10000,maxSats:75000,depositBps:2000,makerFeeBps:150,takerFeeBps:200,slashBps:6500,slashPlatformBps:3500},
    });
    expect(d.publicDuration).toBe(3600);
    expect(d.directFunding?.fundingWindow).toBe(12600);
    expect(d.paymentOptions).toEqual([{method:"wise",class:"slow",seconds:28800,chatSeconds:10800}]);
    verifyTradeConsent(checkpointTrade(accepted));

    await cancel.click();
    const penalty=taker.getByRole("dialog",{name:"Cancel and pay a penalty?",exact:true});
    await expect(penalty).toContainText("The other trader receives 1,014 sats and the platform receives 546 sats.");
    await penalty.getByRole("button",{name:"Cancel and pay 1,560 sats",exact:true}).click();
    await expect.poll(async()=>details(await f.trade(id)).earlyCancellation?.returns[accepted.taker!]?.observed,{timeout:45000}).toBeTruthy();
    verifyTradeConsent(checkpointTrade(await f.trade(id)));
  }finally{
    await maker.close();await taker.close();await f.close();
  }
});
