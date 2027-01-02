import {loginFixtureAdmin} from "./amber-fixture";
import {expectPublished,receiveArkAddress,submitStatementWithoutChat,unlockWallet,createConnectedWallet,setupParticipants} from "./helpers";
import {
  reviewFundedTake,confirmFundedTake,reviewRuling,confirmOffer,prepareOfferReview,navigate,
  confirmTradeAction,openSavedTrade,
} from "../../scripts/live-browser";
import { test, expect } from "@playwright/test";
import { ArkAddress } from "@arkade-os/sdk";
import { boardingFixture } from "./boarding-fixture";
import { relayFixture } from "./relay-fixture";
import { details, rulingSigner } from "../src/trade/model";
import { uiCapture } from "./ui-review";

for (const makerRole of ["buyer", "seller"] as const) for (const outcome of ["release", "dispute"] as const)
test(`range market: ${makerRole} maker, ${outcome}, maximum maker bond and selected taker bond`, async ({ browser }) => {
  // A dispute adds two statements, an independent arbiter session and an offline maker.
  test.setTimeout(outcome==="dispute"?180000:120000);
  const a = await relayFixture(), b = await relayFixture();
  a.rejectWrites = b.rejectWrites = true; a.disconnectOnRead = b.disconnectOnRead = true;
  const f = await boardingFixture({ clockOffset:outcome==="dispute"?45-9000:undefined, recoveryRelays: [a.url, b.url] });
  const width = makerRole === "buyer" ? 1440 : 390;
  const contexts = await Promise.all([browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 } }), browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 } })]);
  const pages = await Promise.all(contexts.map(context => context.newPage()));
  const [maker, taker] = pages, buyer = makerRole === "buyer" ? maker : taker, seller = makerRole === "seller" ? maker : taker;
  let releaseGraphs!: () => void;
  let finishFunding=()=>{};
  const graphGate = new Promise<void>(resolve => { releaseGraphs = resolve; });
  const errors: string[] = [];
  let lostPairReply=false;
  if(makerRole==="buyer"&&outcome==="release")f.serviceHook(async(request,phase)=>{if(phase==="reply"&&request.operation==="command"&&JSON.parse(request.payload).command?.action==="pair_bond"&&!lostPairReply){lostPairReply=true;return false;}});
  for (const context of contexts) await context.route("**/bitcoin/api/tx/*/hex", async route => { await graphGate; await route.continue().catch(() => {}); });
  try {
    await setupParticipants(pages,async page=>{
      page.on("pageerror", error => errors.push(error.name));
      await page.goto(f.url); await createConnectedWallet(page);
      await page.getByRole("button", { name: "Receive", exact: true }).click();
      const address = receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
      await f.fundVirtual(ArkAddress.decode(address).pkScript, 500000, 1200);
      await expect(page.locator("[data-wallet-balance]")).toContainText("500,000");
      await navigate(page, "Market");
    });
    await maker.locator("header.page-title").getByRole("button", { name: "Create offer", exact: true }).click();
    await prepareOfferReview(maker,{role:makerRole,minimum:"100.00",maximum:"200.00"});
    const wizard=maker.getByRole("dialog");await wizard.getByRole("button",{name:"Edit payment and amount",exact:true}).click();await wizard.getByRole("button",{name:"Payment methods",exact:true}).click();await wizard.getByLabel("Search payment methods").fill("wise");await wizard.getByRole("option",{name:"Wise",exact:true}).click();await wizard.getByRole("button",{name:"Review changes",exact:true}).click();
    await uiCapture(maker, `range/${makerRole}/${outcome}`, "offer-range", true);
    await confirmOffer(maker);
    const room = maker.locator("[data-trade-id]");
    await confirmTradeAction(maker, "Lock 10,000 sats and publish offer",{manualPairing:makerRole==="buyer"&&outcome==="release"});
    const id = await expectPublished(maker,f);
    const offer = taker.locator(`[data-offer-id="${id}"]`);
    const heading=taker.locator(".detail-navigation");
    await expect(offer).toContainText("$100.00–$200.00");
    const homeRow=maker.locator(`[data-activity-trade="${id}"]`);
    if(outcome==="release"){
      await navigate(maker,"Home");
      await expect(homeRow).toContainText("2 payment methods");
      await homeRow.click();
      await expect(room).toHaveAttribute("data-trade-state","listed");
      const filters=taker.getByRole("button",{name:"Filters",exact:true});
      await filters.click();
      await taker.getByLabel("Filter currency",{exact:true}).selectOption("USD");
      const open=offer.getByRole("button");
      // The fixture has just one offer. Use a short phone viewport so returning
      // to the top by mistake can't pass the scroll restoration check.
      const original=taker.viewportSize()!;
      if(width===390)await taker.setViewportSize({width,height:360});
      await open.evaluate(button=>button.scrollIntoView({block:"center",behavior:"instant"}));
      await open.focus();
      const top=await taker.evaluate(()=>window.scrollY);
      if(width===390)expect(top).toBeGreaterThan(0);
      // A public row can render its range immediately, but cannot authorize
      // a take until the signed terms arrive. Back stays usable throughout.
      let releaseListing!:()=>void;
      const listingGate=new Promise<void>(resolve=>{releaseListing=resolve;});
      const stop=f.serviceHook(async(request,phase)=>{
        if(phase==="request"&&request.operation==="listing"&&JSON.parse(request.payload).id===id)await listingGate;
      });
      try{
        await open.press("Enter");
        await expect(taker.getByRole("progressbar",{name:"Checking offer terms"})).toBeVisible();
        await expect(heading.locator(".detail-amount")).toHaveText("$100.00–$200.00 USD");
        await expect(heading.locator(".detail-payment-context")).toContainText("2 payment methods");
        await expect(taker.getByRole("button",{name:/accept offer/i})).toHaveCount(0);
        await taker.getByRole("button",{name:"Back to Market",exact:true}).click();
      }finally{stop();releaseListing();}
      await expect(open).toBeFocused();
      await expect(taker.getByLabel("Filter currency",{exact:true})).toHaveValue("USD");
      await expect.poll(()=>taker.evaluate(()=>window.scrollY)).toBe(top);
      if(width===390)await taker.setViewportSize(original);
    }
    await offer.click();
    // The review panel's own rows carry the money a taker approves; they must
    // render integer sats, never an uninterpolated expression.
    const terms = taker.getByRole("region", { name: "Trade amounts and platform fees" });
    await expect(terms).toContainText(/Platform fee\s*≈ \d[\d,]* sats/);
    await expect(heading.locator(".detail-amount")).toHaveText("$100.00–$200.00 USD");
    // The fee row carries the money the taker approves; the deposit return
    // stays off the pre-consent panel.
    await expect(terms).not.toContainText("Deposit return on completion");
    await expect(terms).not.toContainText("{sats(String");
    const amount=taker.getByLabel("Trade amount (USD)",{exact:true});
    await amount.click();
    await amount.pressSequentially("99.99");
    await expect(amount).toHaveValue("99.99");
    await expect(taker.getByRole("button", { name: "Accept offer",exact:true })).toBeDisabled();
    await expect(terms.locator(".trade-principal")).toContainText("$99.99");
    await expect(terms.locator(".trade-principal")).not.toContainText("200,000");
    await taker.getByLabel("Trade amount (USD)",{exact:true}).fill("123.46");
    await expect(heading.locator(".detail-amount")).toHaveText("$123.46 USD");
    await taker.getByRole("radio",{name:/^Wise/}).check();
    await expect(heading.locator(".detail-payment-context")).toContainText("Wise");
    await expect(terms).toContainText("6,173 sats");
    await expect(taker.getByText(/maker deposit at risk/i)).toHaveCount(0);
    await reviewFundedTake(taker);
    await expect(taker.getByRole("dialog")).toContainText("$123.46 USD");
    await expect(taker.getByRole("dialog").getByRole("button",{name:/^Lock [\d,]+ sats to escrow$/})).toBeEnabled();
    if(makerRole==="buyer"){
      await expect(taker.getByRole("dialog")).toContainText("123,460 sats for the sale and a 6,173-sat deposit");
      await expect(taker.getByRole("dialog")).toContainText("129,633 sats");
    }else await expect(taker.getByRole("dialog")).toContainText("6,173 sats");
    await uiCapture(taker, `range/${makerRole}/${outcome}`, "selected-review", true);
    // Hold the seller's actual SDK submission after its local reservation.
    // The falling available balance must keep progress, not flash Add funds.
    let heldFunding:ReturnType<typeof f.holdArkSubmit>|undefined;
    if(makerRole==="buyer"){heldFunding=f.holdArkSubmit(129633);finishFunding=heldFunding.release;}
    await confirmFundedTake(taker);
    if(makerRole==="buyer"){
      await heldFunding!.entered;
      await expect(seller.getByRole("button",{name:/^Receive [\d,]+ sats$/})).toHaveCount(0);
      const action=seller.getByRole("region",{name:"Next trade action"});
      await expect(action.getByRole("status")).toHaveText("Securing your trade…");
      await expect(action.getByRole("button")).toHaveCount(0);
      await expect(action.getByRole("textbox")).toHaveCount(0);
      await expect(heading.locator(".detail-amount")).toHaveText("$123.46 USD");
      await expect(heading.locator(".detail-payment-context")).toContainText("Wise");
      await expect(terms.locator(".trade-principal")).toContainText("$123.46");
      await expect(terms.locator(".trade-principal")).toContainText("123,460 sats");
      await expect(terms).not.toContainText("≈");
      await expect(terms).not.toContainText(/maker deposit at risk/i);
      await expect(terms).toContainText("Wise");
      await expect(action.getByRole("progressbar")).toBeVisible();
      heldFunding!.release();
    }
    if(makerRole==="buyer"&&outcome==="release"){
      await expect.poll(()=>lostPairReply).toBe(true);
      await maker.reload();await unlockWallet(maker);await openSavedTrade(maker,id);
    }
    if (makerRole === "seller") {
      await expect(room).toHaveAttribute("data-locked-outputs", "2",{timeout:30000});
      heldFunding=f.holdArkSubmit(133460);finishFunding=heldFunding.release;
      await confirmTradeAction(seller, "Lock 123,460 sats");
      await heldFunding!.entered;await expect(seller.getByRole("button",{name:/^Receive [\d,]+ sats$/})).toHaveCount(0);
      const handoff="Lock approved. Arket will finish in the background.";
      await expect(seller.locator("#trade-next-action")).toHaveText(handoff);
      await expect(seller.getByText(/Keep Arket open and unlocked/)).toHaveCount(0);
      if(outcome==="release"){
        await navigate(seller,"Home");
        await expect(homeRow).toContainText("Lock approved");
        await homeRow.click();
        await expect(seller.locator("#trade-next-action")).toHaveText(handoff);
        await expect(seller.getByRole("progressbar")).toHaveCount(0);
        await expect(seller.getByRole("textbox",{name:"Message",exact:true})).toBeEditable();
      }
      heldFunding!.release();
    }
    for (const page of [buyer, seller]) await expect(page.getByRole("region", { name: "Chat", exact: true })).toBeVisible({ timeout: 30000 });
    await expect(buyer.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","funded",{timeout:30000});
    await expect(buyer.getByRole("log",{name:"Trade messages"})).toHaveText("Agree with seller on where to send the payment");
    // Reserve room for a short exchange while keeping the composer in view.
    const logHeight=(await buyer.getByRole("log",{name:"Trade messages"}).boundingBox())!.height;
    expect(logHeight).toBeGreaterThanOrEqual(140);
    expect(logHeight).toBeLessThanOrEqual(160);
    await expect(buyer.getByLabel("Message",{exact:true})).toBeInViewport({ratio:1});
    await expect(room).toHaveAttribute("data-trade-state","funded",{timeout:30000});
    const funded = await f.trade(id!);
    expect(funded).toMatchObject({ principal_sats: "123460", fiat_minor: "12346", maker_bond_sats: "10000", taker_bond_sats: "6173", maker_fee_sats: "618", taker_fee_sats: "1235" });
    const fundedTerms=details(funded);
    expect(fundedTerms).toMatchObject({makerBondPaired:true,paymentOptions:[{method:"ach"},{method:"wise"}],paymentMethod:"wise"});
    expect(funded.trade_window).toBe(fundedTerms.paymentOptions[0].seconds);
    expect(fundedTerms.deadline!-fundedTerms.paymentReadyAt!).toBe(fundedTerms.paymentOptions[1].seconds);
    if (outcome === "release") {
      await navigate(maker,"Home");
      await expect(homeRow).toContainText("Wise");
      await homeRow.click();
      await expect(room).toHaveAttribute("data-trade-state","funded");
      if(width===1440){
        // Reserve a desktop scrollbar gutter even in headless Chromium.
        const bar=buyer.locator(".shell-sidebar");
        await bar.evaluate(el=>{el.style.insetInlineEnd="15px";});
        await buyer.setViewportSize({width,height:450});
        const field=buyer.getByRole("textbox",{name:"Message",exact:true});
        await field.evaluate(el=>{
          const bar=document.querySelector(".shell-sidebar")!.getBoundingClientRect();
          window.scrollBy({top:el.getBoundingClientRect().bottom-bar.top+4,behavior:"instant"});
          el.focus({preventScroll:true});
        });
        await field.fill("First line\nSecond line\nThird line");
        await expect.poll(()=>field.evaluate(el=>
          document.querySelector(".shell-sidebar")!.getBoundingClientRect().top-el.getBoundingClientRect().bottom
        )).toBeGreaterThanOrEqual(7);
        await field.clear();
        await bar.evaluate(el=>{el.style.removeProperty("inset-inline-end");});
        await buyer.setViewportSize({width,height:900});
      }else{
        await buyer.setViewportSize({width:320,height:568});
        await buyer.evaluate(()=>window.scrollTo({top:0,behavior:"instant"}));
        const report=buyer.getByRole("button",{name:"I've sent 123.46 USD",exact:true});
        await expect.poll(()=>report.evaluate(el=>
          document.querySelector(".shell-sidebar")!.getBoundingClientRect().top-el.getBoundingClientRect().bottom
        )).toBeGreaterThanOrEqual(0);
        await buyer.setViewportSize({width,height:844});
      }
      await buyer.getByRole("button", { name: "I've sent 123.46 USD", exact: true }).click();
      await buyer.getByRole("button", { name: "Confirm payment sent", exact: true }).click();
      await confirmTradeAction(seller, "Release Bitcoin");
    } else {
      await confirmTradeAction(buyer, "Open dispute");
      await buyer.getByLabel("Statement for the platform").fill("Please review the complete locked pool and the selected range amount.");
      await buyer.getByRole("button", { name: "Send my statement", exact: true }).click();
      await expect(buyer.getByRole("heading", { name: "Statement received", exact: true })).toBeVisible();
      await submitStatementWithoutChat(seller,"Please review the amount I locked for this sale.");
      // The losing maker supplies neither a ruling signature nor a recovery
      // acknowledgement. Locking terminates its SDK worker before the ruling.
      await maker.getByRole("button",{name:"Lock wallet",exact:true}).first().click();
      await expect(maker.getByLabel("Wallet password",{exact:true})).toBeVisible();
      const admin = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 } });
      try {
        const review = await admin.newPage(); await review.goto(f.adminURL);
        await loginFixtureAdmin(review,f.arbiterKey);
        await review.locator(".admin-trade-row").filter({ hasText: id }).getByRole("button", { name: "Review case", exact: true }).click();
        await reviewRuling(review,{buyer:makerRole==="buyer"?0:90,seller:makerRole==="seller"?0:90,arbiter:10},makerRole==="buyer"?"seller":"buyer");
        await expect(review.getByRole("dialog").getByRole("definition").filter({hasText:"125,670 sats"})).toHaveCount(1);
        await expect(review.getByRole("dialog")).toContainText("13,963 sats");
        await uiCapture(review, `range/${makerRole}/${outcome}`, "percentage-ruling", true);
        await review.getByRole("dialog").getByRole("button",{name:"Confirm ruling",exact:true}).click();
        await expect.poll(async()=>details(await f.trade(id!)).ruling,{timeout:30000,message:"Coordinator recorded the ruling"}).toBeDefined();
        await expect(review.getByRole("heading", { name: "Exact ruling saved.", exact: true })).toBeVisible();
      } finally { await admin.close(); }
      const current = await f.trade(id!);
      expect(rulingSigner(current,makerRole)).toBe(false);
      expect(JSON.parse(current.details!).allocation).toEqual(["principal","maker_bond","taker_bond"].map(role=>({role,buyerBps:makerRole==="buyer"?0:9000,sellerBps:makerRole==="seller"?0:9000,arbiterBps:1000})));
      await taker.getByRole("button",{name:"Approve dispute payment",exact:true}).click();await taker.getByRole("dialog").getByRole("button",{name:"Confirm dispute payment",exact:true}).click();
    }
    await expect((outcome==="dispute"?taker:maker).locator("[data-trade-id]")).toHaveAttribute("data-trade-state", outcome === "release" ? "completed" : "resolved", { timeout: 30000 });
    await uiCapture(outcome==="dispute"?taker:maker, `range/${makerRole}/${outcome}`, "observed-receipt", true);
    if(outcome==="dispute")await unlockWallet(maker);
    const amounts = outcome === "dispute" ? { buyer: makerRole==="buyer"?0:125670, seller: makerRole==="seller"?0:125670 } : makerRole === "buyer" ? { buyer: 132842, seller: 4938 } : { buyer: 128398, seller: 9382 };
    for (const [role, page] of [["buyer", buyer], ["seller", seller]] as const) {
      const contribution = role === "buyer" ? makerRole === "buyer" ? 10000 : 6173 : 123460 + (makerRole === "seller" ? 10000 : 6173);
      await navigate(page, "Home");
      await expect(page.locator("[data-wallet-balance]")).toContainText((500000 - contribution + amounts[role]).toLocaleString("en-US"));
      await expect(page.locator(`[data-activity-trade="${id}"]`)).toHaveCount(0);
      await openSavedTrade(page,id,true);
      const receipt=page.locator(`[data-trade-id="${id}"]`);
      await expect(receipt).toHaveAttribute("data-trade-state",outcome==="release"?"completed":"resolved");
      await page.reload();await unlockWallet(page);await openSavedTrade(page,id,true);
      await expect(receipt).toHaveAttribute("data-trade-state",outcome==="release"?"completed":"resolved");
    }
    expect(errors).toEqual([]);
  } finally { finishFunding();releaseGraphs(); await Promise.all(contexts.map(context => context.close())); await f.close(); await a.close(); await b.close(); }
});
