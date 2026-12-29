import { test, expect, type Page } from "@playwright/test";
import { ArkAddress, Transaction } from "@arkade-os/sdk";
import { details } from "../src/trade/model";
import { boardingFixture } from "./boarding-fixture";
import {chooseOfferCurrency,confirmOffer,prepareOfferReview,confirmTradeAction,navigate,openSettingsSection,openSavedTrade,takeOffer} from "../../scripts/live-browser";
import {interruptApproval,receiveArkAddress,unlockWallet,createConnectedWallet,setupParticipants} from "./helpers";

test("a narrow payment notice keeps currency and copy controls, then yields to a confirmed escrow conflict",async({browser})=>{
  test.setTimeout(60000);
  const f=await boardingFixture(),method="W".repeat(40);
  const buyer=await browser.newPage({viewport:{width:320,height:568},hasTouch:true}),seller=await browser.newPage();
  let sellerRoot="",releaseSpends!:()=>void;
  const delayed=new Promise<void>(resolve=>releaseSpends=resolve);
  try{
    await setupParticipants([buyer,seller],async page=>{
      await page.goto(f.url);
      await createConnectedWallet(page);
      await page.getByRole("button",{name:"Receive",exact:true}).click();
      const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
      await page.keyboard.press("Escape");
      const root=await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);
      if(page===seller)sellerRoot=root;
      await expect(page.locator("[data-wallet-balance]")).toContainText("300,000");
      await navigate(page,"Market");
    });
    await buyer.context().route(`**/bitcoin/api/tx/${sellerRoot}/outspends`,async route=>{
      await delayed;
      await route.continue();
    });
    await buyer.locator("header.page-title").getByRole("button",{name:"Create offer"}).click();
    const dialog=buyer.getByRole("dialog",{name:"Create an offer"});
    const next=dialog.getByRole("button",{name:"Continue",exact:true});
    await dialog.getByRole("radio",{name:/Buy Bitcoin/}).check();
    await next.click();
    await chooseOfferCurrency(dialog,"CAD");
    await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
    await dialog.getByRole("button",{name:"Add custom method"}).click();
    await dialog.getByLabel("Custom payment method",{exact:true}).fill(method);
    await dialog.getByRole("button",{name:"Add method",exact:true}).click();
    await dialog.getByLabel("Amount (CAD)",{exact:true}).fill("100");
    await next.click();await next.click();await next.click();
    await confirmOffer(buyer);
    await confirmTradeAction(buyer,"Lock 5,000 sats and publish offer");
    await seller.locator("[data-offer-id]").click();
    await takeOffer(seller);
    const copy=buyer.getByRole("button",{name:"Copy payment amount"});
    await expect(copy).toBeVisible({timeout:30000});
    await expect(copy).toBeInViewport({ratio:1});
    expect(await buyer.evaluate(()=>document.documentElement.scrollWidth)).toBe(320);
    await expect(buyer.locator(".trade-notice h3")).toContainText(`Pay 100.00 CAD via Custom · ${method}`);
    await buyer.context().grantPermissions(["clipboard-write","clipboard-read"]);
    await copy.tap();
    expect(await buyer.evaluate(()=>navigator.clipboard.readText())).toBe("100.00");

    // The independent reader can be late. A conflict removes payment advice
    // but must never prevent reporting a payment already made.
    const conflict=new Transaction();
    conflict.addInput({txid:sellerRoot,index:0});
    conflict.addOutput({script:Uint8Array.of(0x51),amount:299000n});
    expect(await (await fetch(f.bitcoinURL+"/tx",{method:"POST",body:conflict.hex})).text()).toBe(conflict.id);
    releaseSpends();
    await expect(buyer.getByText(/Don’t pay\. A confirmed Bitcoin transaction/)).toBeVisible();
    await expect(copy).toHaveCount(0);
    await buyer.getByRole("button",{name:"I've sent 100 CAD"}).tap();
    const review=buyer.getByRole("dialog",{name:"Confirm you sent the payment?"});
    const body=review.locator(".dialog-body");
    await expect(review.getByRole("button",{name:"About payout approval"})).toBeInViewport({ratio:1});
    expect(await body.evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
    await expect(review.locator(".value-list dd")).toHaveText(["104,500 sats","500 sats"]);
    await review.getByRole("button",{name:"Confirm payment sent"}).tap();
    await seller.setViewportSize({width:320,height:568});
    await seller.getByRole("button",{name:"Release Bitcoin",exact:true}).click();
    const release=seller.getByRole("dialog",{name:"Release Bitcoin?"});
    await expect(release).toContainText(`100.00 CAD via Custom · ${method}`);
    expect(await release.locator(".dialog-body").evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
  }finally{releaseSpends();await buyer.close();await seller.close();await f.close();}
});

// The payment-and-confirmation policy through the real browser → Go stack:
// matching fixes the amount and the agreed four-hour-or-longer duration but
// starts no clock; the first verified payout commit that funds the trade
// stamps paymentReadyAt/deadline once; reload, reconnect and later
// configuration never move it; and the agreed time passing never blocks a
// valid payment report or the seller's exact release.
const delivery = (page: Page) => page.locator("[data-trade-id]");
test("payment window: funding starts one clock and a lost payment report reply survives buyer restart", async ({ browser }) => {
  test.setTimeout(420000);
  const f = await boardingFixture();
  const viewport = { width: 1440, height: 900 };
  const makerContext = await browser.newContext({ viewport }), takerContext = await browser.newContext({ viewport });
  const errors: string[] = [];
  // Trade commands use the relay. The maker's free renewal also reads the fixture Bitcoin tip.
  await makerContext.route(url=>url.pathname.startsWith("/api/"),route=>route.abort());
  await takerContext.route("**/api/**",route=>route.abort());
  try {
    const maker = await makerContext.newPage(), taker = await takerContext.newPage();
    for (const page of [maker, taker]) page.on("pageerror", error => errors.push(error.message));
    await setupParticipants([maker, taker],async page=>{
      await page.goto(f.url);
      await createConnectedWallet(page);
      await page.getByRole("button", { name: "Receive", exact: true }).click();
      const address = receiveArkAddress((await page.locator("[data-receive-panel] [data-receive-code]").textContent())!);
      await page.keyboard.press("Escape");
      const funding=await f.fundVirtual(ArkAddress.decode(address).pkScript, 400000, 1200);
      if(page===maker){
        // Too short for this listing and reserve, still spendable for an ordinary payment.
        f.coins.find(coin=>coin.outpoint.txid===funding)!.expiresAt=String(Math.floor(Date.now()/1000)+5*86400);
        f.hint();
      }
      await expect(page.locator("[data-wallet-balance]")).toContainText("400,000", { timeout: 30000 });
    });
    await navigate(maker, "Market");
    await maker.locator("header.page-title").getByRole("button", { name: "Create offer", exact: true }).click();
    const dialog = maker.getByRole("dialog", { name: "Create an offer", exact: true });
    await prepareOfferReview(maker,{role:"seller"});
    await expect(dialog.getByRole("region",{name:"Timing settings",exact:true}).locator("dd").last()).toHaveText("24h");
    await dialog.getByRole("button",{name:"Edit payment windows"}).click();
    await dialog.getByRole("button",{name:"About chat timer",exact:true}).click();
    await expect(dialog.getByRole("tooltip")).toContainText("The clock starts when the Bitcoin and both deposits are secured");
    await dialog.getByRole("button",{name:"About chat timer",exact:true}).press("Escape");
    await dialog.getByRole("button",{name:"Review changes"}).click();
    expect(f.calls.register).toBe(0);
    await confirmOffer(maker);
    const room = delivery(maker);
    await expect(room).toHaveAttribute("data-trade-state", "draft");
    const id = (await room.getAttribute("data-trade-id"))!;
    await maker.getByRole("button", { name: /^Lock 5,000 sats (and|&) publish offer$/ }).click();
    await maker.getByRole("dialog").getByRole("button", { name: /^Lock [\d,]+ sats to escrow$/ }).click();
    await expect(room).toHaveAttribute("data-trade-state", "listed", { timeout: 30000 });
    expect(f.calls.register).toBe(1);
    await navigate(taker, "Market");
    await taker.locator(`[data-offer-id="${id}"]`).click();
    await confirmTradeAction(taker, /^Lock [\d,]+ sats (and|&) (accept offer|take trade)$/);
    // Matched: the amount and duration are fixed, no payment clock exists yet.
    await expect(room).toHaveAttribute("data-trade-state", "matched", { timeout: 30000 });
    const matched = details(await f.trade(id));
    const duration=matched.paymentOptions.find(option=>option.method===matched.paymentMethod)?.seconds;
    expect(duration).toBeGreaterThanOrEqual(4 * 3600);
    expect(matched.matchedAt).toBeGreaterThan(0);
    expect(matched.paymentReadyAt ?? 0).toBe(0);
    expect(matched.deadline ?? 0).toBe(0);
    expect(matched.timingProof).toBeUndefined();
    expect(await maker.locator(".trade-deadline").count()).toBe(0);
    // Delayed funding: the clock starts only when the payout commit secures it.
    await expect(room).toHaveAttribute("data-locked-outputs", "2", { timeout: 30000 });
    await confirmTradeAction(maker, "Lock 100,000 sats");
    await expect(maker.getByRole("region", { name: "Chat", exact: true })).toBeVisible({ timeout: 30000 });
    await expect(room).toHaveAttribute("data-trade-state", "funded", { timeout: 30000 });
    const funded = details(await f.trade(id));
    expect(funded.paymentReadyAt!).toBeGreaterThan(0);
    expect(funded.paymentMethod).toBe(matched.paymentMethod);
    expect(funded.paymentOptions).toEqual(matched.paymentOptions);
    expect(funded.deadline).toBe(funded.paymentReadyAt! + duration!);
    expect(funded.timingProof).toEqual({
      method: funded.paymentMethod, window: duration, readyAt: funded.paymentReadyAt,
      deadline: funded.deadline, signature: expect.stringMatching(/^[0-9a-f]{128}$/),
    });
    // The one shared deadline is visible beside the peers.
    await expect(maker.locator(".trade-deadline")).toHaveCount(1);
    // Reload and reconnect: the authenticated clock is the same one.
    await maker.reload(); await unlockWallet(maker);
    await openSavedTrade(maker, id);
    await expect.poll(async () => details(await f.trade(id)).paymentReadyAt).toBe(funded.paymentReadyAt);
    const again = details(await f.trade(id));
    expect(again.deadline).toBe(funded.deadline);
    expect(again.timingProof!.signature).toBe(funded.timingProof!.signature);
    await expect(maker.getByRole("region", { name: "Chat", exact: true })).toBeVisible({ timeout: 30000 });
    const report=taker.getByRole("button", { name: /^I've sent / });
    const release=maker.getByRole("button",{name:"Release Bitcoin",exact:true});
    await expect(release).toHaveCount(0);
    await report.click();
    const oneReport=await interruptApproval(f,id,taker,"paid",()=>
      taker.getByRole("button",{name:"Confirm payment sent",exact:true}).click());
    await openSavedTrade(taker,id);
    await expect(delivery(taker)).toHaveAttribute("data-trade-state","payment_sent");
    await expect(taker.locator("#trade-next-action")).toContainText("Waiting for seller confirmation");
    await expect(report).toHaveCount(0);
    await expect(room).toHaveAttribute("data-trade-state", "payment_sent", { timeout: 30000 });
    await expect(maker.locator("#trade-next-action")).toContainText("Check that you received it");
    await expect(release).toBeEnabled({ timeout: 30000 });
    const reported=details(await f.trade(id));
    expect(reported.timingProof).toEqual(funded.timingProof);
    expect(reported.locks).toEqual(funded.locks);
    expect(f.calls).toMatchObject({submitArk:3,finalizeArk:3});
    await confirmTradeAction(maker, "Release Bitcoin");
    await expect(room).toHaveAttribute("data-trade-state", "completed", { timeout: 60000 });
    await expect(delivery(taker)).toHaveAttribute("data-trade-state","completed",{timeout:30000});
    oneReport();
    expect(f.calls).toMatchObject({submitArk:4,finalizeArk:4});
    expect(errors).toEqual([]);
  } finally {
    await makerContext.close(); await takerContext.close(); await f.close();
  }
});

test("payment window: after chat closes, a lost release reply survives seller restart with the buyer offline", async ({ browser }) => {
  test.setTimeout(300000);
  const f = await boardingFixture({ fundingLifetime: 30 * 86400 });
  const viewport = { width: 1440, height: 900 };
  const makerContext = await browser.newContext({ viewport }), takerContext = await browser.newContext({ viewport });
  const errors: string[] = [];
  await makerContext.route("**/api/**",route=>route.abort());await takerContext.route("**/api/**",route=>route.abort());
  try {
    const maker = await makerContext.newPage(), taker = await takerContext.newPage();
    for (const page of [maker, taker]) page.on("pageerror", error => errors.push(error.message));
    await setupParticipants([maker, taker],async page=>{
      await page.goto(f.url);
      await createConnectedWallet(page);
      await page.getByRole("button", { name: "Receive", exact: true }).click();
      const address = receiveArkAddress((await page.locator("[data-receive-panel] [data-receive-code]").textContent())!);
      await page.keyboard.press("Escape");
      await f.fundVirtual(ArkAddress.decode(address).pkScript, 400000, 1200);
      await expect(page.locator("[data-wallet-balance]")).toContainText("400,000", { timeout: 30000 });
    });
    // Advancing past the payment deadline must leave this test wallet open.
    await openSettingsSection(maker,"lock");
    await maker.getByLabel("Lock after",{exact:true}).selectOption({label:"Only when I lock it"});
    await navigate(maker, "Market");
    await maker.locator("header.page-title").getByRole("button", { name: "Create offer", exact: true }).click();
    await prepareOfferReview(maker, { role: "seller", currency:"EUR", method: "SEPA transfer" });
    await confirmOffer(maker);
    const room = delivery(maker);
    await expect(room).toHaveAttribute("data-trade-state", "draft");
    const id = (await room.getAttribute("data-trade-id"))!;
    await maker.getByRole("button", { name: /^Lock 5,000 sats (and|&) publish offer$/ }).click();
    await maker.getByRole("dialog").getByRole("button", { name: /^Lock [\d,]+ sats to escrow$/ }).click();
    await expect(room).toHaveAttribute("data-trade-state", "listed", { timeout: 30000 });
    await navigate(taker, "Market");
    await taker.locator(`[data-offer-id="${id}"]`).click();
    await confirmTradeAction(taker, /^Lock [\d,]+ sats (and|&) (accept offer|take trade)$/);
    await expect(room).toHaveAttribute("data-trade-state", "matched", { timeout: 30000 });
    await expect(room).toHaveAttribute("data-locked-outputs", "2", { timeout: 30000 });
    await confirmTradeAction(maker, "Lock 100,000 sats");
    await expect(maker.getByRole("region", { name: "Chat", exact: true })).toBeVisible({ timeout: 30000 });
    await expect(room).toHaveAttribute("data-trade-state", "funded", { timeout: 30000 });
    const funded = details(await f.trade(id));
    expect(funded.timingProof).toBeDefined();
    await taker.getByRole("button", { name: /^I've sent / }).click();
    await taker.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
    await expect(room).toHaveAttribute("data-trade-state", "payment_sent", { timeout: 30000 });
    await expect(maker.getByRole("button", { name: "Release Bitcoin", exact: true })).toBeEnabled({ timeout: 30000 });
    const after = new Date((funded.deadline! + 1) * 1000);
    await maker.clock.setFixedTime(after);
    await maker.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
    await expect(maker.locator(".trade-deadline")).toContainText("Chat closed", {timeout:35000});
    await expect(maker.getByLabel("Message", {exact:true})).toHaveCount(0);
    await expect(maker.getByRole("button", {name:"Release Bitcoin",exact:true})).toBeEnabled();
    // Real session and writer URLs still use the coordinator's live clock.
    // The PostgreSQL acceptance test exercises a genuinely elapsed deadline.
    await maker.clock.setFixedTime(new Date());
    await maker.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await takerContext.setOffline(true);
    const oneRelease=await interruptApproval(f,id,maker,"release",()=>confirmTradeAction(maker,"Release Bitcoin"));
    // The seller's worker must settle the approved payout without another
    // confirmation, opening the room, or the buyer coming back online.
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:60000}).toBe("completed");
    await takerContext.setOffline(false);
    await taker.reload();
    await unlockWallet(taker);
    for(const [page,receipt,balance] of [
      [maker,"The buyer received the Bitcoin.","299,500"],
      [taker,"Your Bitcoin is ready to spend.","499,000"],
    ] as const){
      await openSavedTrade(page,id,true);
      await expect(delivery(page)).toHaveAttribute("data-trade-state","completed");
      await expect(page.locator(".exchange-receipt")).toContainText(receipt);
      await expect(page.getByRole("button",{name:/^I've sent |^Release Bitcoin$|^Ask to cancel$/})).toHaveCount(0);
      await navigate(page,"Home");
      await expect(page.locator("[data-wallet-balance]")).toContainText(balance,{timeout:30000});
    }
    oneRelease();
    expect(f.calls).toMatchObject({submitArk:4,finalizeArk:4});
    expect(errors).toEqual([]);
  } finally {
    await makerContext.close(); await takerContext.close(); await f.close();
  }
});
