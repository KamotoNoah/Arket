import { ArkAddress } from "@arkade-os/sdk";
import { expect, test, type Locator } from "@playwright/test";
import {
  reviewRuling,confirmOffer,confirmTradeAction,navigate,openDisclosure,openSavedTrade,
  prepareOfferReview,takeOffer,
} from "../../scripts/live-browser";
import type { Trade } from "../src/protocol";
import { details } from "../src/trade/model";
import { loginFixtureAdmin } from "./amber-fixture";
import { boardingFixture } from "./boarding-fixture";
import {interruptApproval,createConnectedWallet,receiveArkAddress,setupParticipants,submitStatementWithoutChat,unlockWallet} from "./helpers";
import { uiCapture, uiReflow } from "./ui-review";

async function sendMessage(room: Locator, recipient: "buyer" | "seller" | "arbiter", text: string) {
  const draft = room.getByRole("textbox", {name: `Message the ${recipient}`, exact: true});
  await draft.fill(text);
  await room.getByRole("button", {name: "Send message", exact: true}).click();
  await expect(room.getByText(text, {exact: true})).toBeVisible();
  await expect(draft).toHaveValue("");
}

test("each trader has a separate arbiter conversation, independent of the frozen chat and ruling", async ({browser}) => {
  test.setTimeout(180_000);
  const f = await boardingFixture({clockOffset: 45 - 3 * 3600});
  const contexts = await Promise.all([390, 1440, 1440].map(width =>
    browser.newContext({viewport: {width, height: 900}})));
  const [buyer, seller, admin] = await Promise.all(contexts.map(context => context.newPage()));
  const errors: string[] = [];
  for (const page of [buyer, seller, admin]) page.on("pageerror", error => errors.push(error.name));
  try {
    await setupParticipants([buyer, seller], async page => {
      await page.goto(f.url);
      await createConnectedWallet(page);
      await page.getByRole("button", {name: "Receive", exact: true}).click();
      const address = receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
      await page.keyboard.press("Escape");
      await f.fundVirtual(ArkAddress.decode(address).pkScript, 300000);
      await expect(page.locator("[data-wallet-balance]")).toContainText("300,000");
      await navigate(page, "Market");
    });
    await seller.locator("header.page-title").getByRole("button", {name: "Create offer"}).click();
    await prepareOfferReview(seller, {role: "seller"});
    await confirmOffer(seller);
    await confirmTradeAction(seller, "Lock 5,000 sats and publish offer",{manualPairing:true});
    await expect(seller.locator("[data-trade-state]")).toHaveAttribute("data-trade-state", "listed");
    const id = (await seller.locator("[data-trade-id]").getAttribute("data-trade-id"))!;
    await buyer.locator(`[data-offer-id="${id}"]`).click();
    await takeOffer(buyer);
    await confirmTradeAction(seller, /^Lock [\d,]+ sats$/);
    await expect(buyer.locator("[data-trade-state]")).toHaveAttribute("data-trade-state", "funded", {timeout: 30_000});
    const buyerRoom = buyer.getByRole("region", {name: "Arbiter chat", exact: true});
    const sellerRoom = seller.getByRole("region", {name: "Arbiter chat", exact: true});
    await expect(buyerRoom).toHaveCount(0);
    const original = "Only the original trade partners should see this.";
    await seller.getByLabel("Message", {exact: true}).fill(original);
    await seller.getByRole("button", {name: "Send", exact: true}).click();
    await expect(buyer.getByRole("log", {name: "Trade messages"})).toContainText(original);
    const started = Math.floor(Date.now() / 1000);
    await confirmTradeAction(buyer, "Open dispute");
    await expect(buyerRoom).toBeVisible();
    await expect(sellerRoom).toBeVisible();
    await expect(buyer.getByLabel("Message", {exact: true})).toHaveCount(0);
    const deadline = details(await f.trade(id)).statementDeadline!;
    expect(deadline).toBeGreaterThanOrEqual(started + 86400);
    expect(deadline).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 86400);
    for (const page of [buyer, seller]) {
      const notice = page.getByRole("region", {name: "Dispute", exact: true}).locator(".statement-time");
      await expect(notice).toContainText(/24 hours.*risk losing/i);
      await expect(notice).not.toContainText(/24h [1-9]/);
      await expect(notice.locator("time")).toHaveAttribute("datetime", new Date(deadline * 1000).toISOString());
    }
    await admin.goto(f.adminURL);
    await loginFixtureAdmin(admin, f.arbiterKey);
    await admin.getByLabel("Trade ID", {exact: true}).fill(id);
    await admin.getByRole("button", {name: "Review submissions", exact: true}).click();
    await expect(admin.getByText("Not submitted", {exact: true})).toHaveCount(2);
    await expect(admin.getByText(original)).toHaveCount(0);
    const attemptRuling = (trade: Trade) => {
      const terms = details(trade);
      return admin.request.post(f.adminURL + "/api/admin/ruling", {
        headers: {Origin: f.adminURL},
        data: {
          trade: id, revision: trade.revision, generation: terms.generation, chatHeads: {},
          evidenceIDs: Object.values(terms.evidence ?? {}).map(entry => entry.command.command_id).sort(),
          allocation: ["principal", "maker_bond", "taker_bond"].map(role =>
            ({role, buyerBps: 4500, sellerBps: 5000, arbiterBps: 500})),
          approvers: "either",
        },
      });
    };
    const cannotRuleYet = async () => {
      await expect(admin.getByRole("checkbox", {name: /I reviewed every submitted statement/})).toBeDisabled();
      await expect(admin.getByRole("button", {name: "Review ruling", exact: true})).toBeDisabled();
      const early = await attemptRuling(await f.trade(id));
      expect(early.status()).toBe(409);
      expect(await early.text()).toMatch(/both statements|24-hour/i);
    };
    await cannotRuleYet();
    const statement = "Please check the agreed payment.";
    // Lose the receipt, then restart before this wallet can retry. The signed
    // statement must be recovered without offering a second submission.
    await buyer.getByLabel("Statement for the platform").fill(statement);
    await buyer.getByRole("radio", {name: /Share no chat/}).check();
    const oneStatement = await interruptApproval(f, id, buyer, "evidence", () =>
      buyer.getByRole("button", {name: "Send my statement", exact: true}).click());
    await openSavedTrade(buyer, id);
    const receipt = buyer.getByRole("region", {name: "Dispute", exact: true});
    await expect(receipt.getByRole("heading", {name: "Statement received"})).toBeVisible();
    await expect(receipt.getByRole("button", {name: "Send my statement"})).toHaveCount(0);
    await expect(receipt).toContainText("both statements arrive or the 24-hour window ends");
    await expect(receipt).toContainText("Manual review can take several days");
    await expect(receipt).not.toContainText("risk losing");
    await expect(receipt.locator(".statement-time")).toHaveCount(0);
    await expect(buyerRoom).toContainText("close the app while you wait");
    await expect(sellerRoom).not.toContainText("close the app");
    await expect(seller.locator(".statement-time time")).toHaveAttribute("datetime", new Date(deadline * 1000).toISOString());
    await uiCapture(buyer, "arbiter-chat", "waiting", true);
    // The case dashboard polls every five seconds and trader threads every six.
    await expect(admin.locator(".evidence-statement")).toHaveText(statement, {timeout: 15_000});
    await cannotRuleYet();
    oneStatement();
    await submitStatementWithoutChat(seller, "I am still waiting for this payment.");
    await expect(receipt).toContainText("Both statements have arrived.", {timeout: 15_000});
    await expect(receipt).not.toContainText("24-hour");
    await expect(admin.locator(".evidence-statement")).toHaveCount(2, {timeout: 15_000});
    const saved = await f.trade(id), dispute = details(saved);
    const evidence = f.serviceCalls.filter(call => call.trade === id && call.action === "evidence");
    expect(new Set(evidence.map(call => call.command))).toEqual(new Set(
      Object.values(dispute.evidence!).map(entry => entry.command.command_id),
    ));
    expect(dispute.statementDeadline).toBe(deadline);
    expect(dispute.disputeTranscript).toHaveLength(1);
    const inbox = admin.getByRole("region", {name: "Case messages", exact: true});
    const select = async (role: "Buyer" | "Seller") => {
      const button = inbox.getByRole("button", {name: role, exact: true});
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
    };

    const buyerText = "My transfer reference is こんにちは <42>.";
    const sellerText = "My statement still shows no credit.";
    const buyerReply = "I’ll check the reference you sent.";
    const sellerReply = "When did you last check for the credit?";
    const awaitingReplies = async () => {
      const response = await admin.request.post(f.adminURL + "/api/admin/query", {
        headers: {Origin: f.adminURL},
        data: {view: "disputes", filter: "open", at: Math.floor(Date.now() / 1000)},
      });
      expect(response.status()).toBe(200);
      const body = await response.text();
      for (const privateText of [buyerText, sellerText, buyerReply, sellerReply]) expect(body).not.toContain(privateText);
      const snapshot = JSON.parse(body);
      expect(snapshot.trades).toContainEqual(expect.objectContaining({id}));
      return snapshot.awaiting_replies?.[id]?.sort();
    };
    const envelopes: string[] = [];
    f.serviceHook(async (request, phase) => {
      if (phase === "request" && request.operation === "case_chat" && JSON.parse(request.payload).message)
        envelopes.push(request.payload);
    });
    await select("Buyer");
    // The protocol limit is measured in UTF-8 bytes, including multibyte input.
    await buyerRoom.getByRole("textbox").fill("あ".repeat(667));
    await expect(buyerRoom.getByRole("textbox")).toHaveAttribute("aria-invalid", "true");
    await expect(buyerRoom.getByRole("button", {name: "Send message"})).toBeDisabled();
    await sendMessage(buyerRoom, "arbiter", buyerText);
    await sendMessage(sellerRoom, "arbiter", sellerText);
    await expect(inbox.getByText(buyerText, {exact: true})).toBeVisible({timeout: 15_000});
    await expect(inbox).not.toContainText(sellerText);
    await expect(inbox.getByRole("button", {name: "Seller", exact: true})).toContainText("Unread", {timeout: 15_000});
    await expect(admin.getByRole("checkbox", {name: /I reviewed every submitted statement/})).toBeDisabled();
    await uiCapture(admin, "arbiter-chat", "unread", true);
    // Reading a conversation and answering it are different dashboard states.
    expect(await awaitingReplies()).toEqual(["buyer", "seller"]);
    await admin.getByRole("button", {name: "Back to dashboard", exact: true}).click();
    const row = admin.locator(".admin-trade-row").filter({hasText: id});
    await expect(row).toContainText("Buyer and seller awaiting replies");
    await uiCapture(admin, "arbiter-chat", "queue", true);
    await row.getByRole("button", {name: "Review case", exact: true}).click();
    await expect(inbox.getByText(buyerText, {exact: true})).toBeVisible();
    await inbox.getByRole("textbox", {name: "Message the buyer"}).fill(buyerReply);
    await select("Seller");
    await expect(inbox.getByRole("textbox", {name: "Message the seller"})).toHaveValue("");
    await expect(inbox.getByText(sellerText, {exact: true})).toBeVisible();
    await expect(inbox).not.toContainText(buyerText);
    await sellerRoom.locator("summary").click();
    await expect(sellerRoom.getByRole("textbox")).toHaveCount(0);
    // A dropped reply can be recovered from the next read without sending twice.
    let dropped = false;
    await admin.route("**/api/admin/case-chat", async route => {
      if (route.request().postDataJSON().message?.text !== sellerReply) return route.continue();
      const result = await route.fetch();
      dropped = result.ok();
      await route.abort();
    });
    await sendMessage(inbox, "seller", sellerReply);
    expect(dropped).toBe(true);
    await admin.unroute("**/api/admin/case-chat");
    expect(await awaitingReplies()).toEqual(["buyer"]);
    await expect(sellerRoom.getByRole("status")).toHaveText("New reply", {timeout: 15_000});
    // The hidden activity list keeps the event. Only a redundant toast is wrong.
    expect(await seller.getByRole("complementary", {name: "New trade update"}).filter({hasText: "The arbiter replied to you"}).count()).toBe(0);
    await uiCapture(seller, "arbiter-chat", "new-reply", true);
    await openDisclosure(seller, "Arbiter chat");
    await expect(sellerRoom.getByText("New reply", {exact: true})).toHaveCount(0);
    await select("Buyer");
    await expect(inbox.getByRole("textbox", {name: "Message the buyer"})).toHaveValue(buyerReply);
    await sendMessage(inbox, "buyer", buyerReply);
    expect(await awaitingReplies()).toBeUndefined();
    await expect(sellerRoom.getByText(sellerReply, {exact: true})).toBeVisible({timeout: 15_000});
    await expect(buyerRoom.getByText(buyerReply, {exact: true})).toBeVisible({timeout: 15_000});
    expect(await buyer.getByRole("complementary", {name: "New trade update"}).filter({hasText: "The arbiter replied to you"}).count()).toBe(0);
    for (const [room, other, reply] of [[buyerRoom, sellerText, sellerReply], [sellerRoom, buyerText, buyerReply]] as const) {
      await expect(room).not.toContainText(other);
      await expect(room).not.toContainText(reply);
      await expect(room).not.toContainText(original);
    }
    expect(envelopes.length).toBeGreaterThanOrEqual(2);
    for (const text of [buyerText, sellerText]) expect(envelopes.join("")).not.toContain(text);
    const current = await f.trade(id);
    expect(current.revision).toBe(saved.revision);
    expect(details(current).evidence).toEqual(dispute.evidence);
    expect(details(current).disputeTranscript).toEqual(dispute.disputeTranscript);
    await uiCapture(buyer, "arbiter-chat", "buyer", true);
    await uiCapture(admin, "arbiter-chat", "operator", true);
    await uiReflow(buyer, "arbiter-chat", "buyer");
    await uiReflow(admin, "arbiter-chat", "operator");

    // A second dashboard could have reviewed this same trade revision before
    // the messages arrived. That old decision must fail even with valid evidence.
    const stale = await attemptRuling(saved);
    expect(stale.status()).toBe(409);
    expect(await stale.text()).toMatch(/case messages/i);
    expect(details(await f.trade(id)).ruling).toBeUndefined();
    await select("Seller");
    await expect(inbox.getByText(sellerReply, {exact: true})).toBeVisible();
    await select("Buyer");
    await expect(inbox.getByText(buyerReply, {exact: true})).toBeVisible();
    // The seller misses the ruling entirely and reopens the saved case.
    await seller.goto("about:blank");
    await reviewRuling(admin, {buyer: 45, seller: 50, arbiter: 5});
    await admin.getByRole("dialog", {name: "Confirm ruling"}).getByRole("button", {name: "Confirm ruling", exact: true}).click();
    await expect.poll(async () => details(await f.trade(id)).ruling, {timeout: 30000, message: "Coordinator saved the reviewed ruling"}).toBeDefined();
    await expect(admin.getByRole("heading", {name: "Exact ruling saved."})).toBeVisible();
    await expect(buyer.getByRole("button", {name: "Approve dispute payment", exact: true})).toBeEnabled();
    await navigate(buyer, "Home");
    await openSavedTrade(buyer, id);
    await expect(buyerRoom.getByText(buyerReply, {exact: true})).toBeVisible();
    await expect(buyerRoom).not.toContainText(sellerReply);
    await expect(buyerRoom).toContainText("Read-only");
    await expect(buyerRoom.getByRole("textbox")).toHaveCount(0);
    await seller.goto(f.url);
    await unlockWallet(seller);
    await openSavedTrade(seller, id);
    await expect(sellerRoom.getByText(sellerReply, {exact: true})).toBeVisible();
    await expect(sellerRoom.getByRole("textbox")).toHaveCount(0);
    await expect(inbox.getByRole("textbox")).toHaveCount(0);
    await admin.getByRole("button", {name: "Sign out of dashboard", exact: true}).click();
    await expect(admin.getByText(buyerReply)).toHaveCount(0);
    // Both traders review the same ruling. Only one approval may settle it.
    const {submitArk, finalizeArk} = f.calls;
    for (const page of [seller, buyer]) {
      await page.getByRole("button", {name: "Approve dispute payment", exact: true}).click();
      await expect(page.getByRole("dialog").getByRole("button", {name: "Confirm dispute payment"})).toBeEnabled();
    }
    await buyer.getByRole("dialog").getByRole("button", {name: "Confirm dispute payment", exact: true}).click();
    const staleReview = seller.getByRole("dialog", {name: "Approve dispute payment?"});
    await expect(staleReview.getByRole("button", {name: "Confirm dispute payment"})).toBeDisabled({timeout: 30_000});
    await expect(staleReview).toContainText("This trade changed");
    await staleReview.getByRole("button", {name: "Back to trade"}).click();
    for (const [page,room,reply,other,award,balance] of [
      [buyer,buyerRoom,buyerReply,sellerReply,"49,500","344,500"],
      [seller,sellerRoom,sellerReply,buyerReply,"55,000","250,000"],
    ] as const) {
      await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","resolved",{timeout:30_000});
      await expect(room.getByText(reply, {exact:true})).toBeVisible();
      await page.reload();
      await unlockWallet(page);
      await navigate(page, "Home");
      await expect(page.locator("[data-wallet-balance]")).toContainText(balance, {timeout: 30_000});
      await openSavedTrade(page, id, true);
      const settlement = page.locator(".trade-actions .receipt");
      await expect(settlement).toContainText("Dispute settled.");
      await expect(settlement.locator("div").filter({hasText: "You received"}).locator("dd")).toHaveText(`${award} sats`);
      await expect(page.getByRole("button", {name: /Approve dispute payment|Send my statement/})).toHaveCount(0);
      await expect(room.getByText(reply, {exact:true})).toBeVisible();
      await expect(room).not.toContainText(other);
      await expect(room.getByRole("textbox")).toHaveCount(0);
    }
    expect(f.calls.submitArk).toBe(submitArk + 1);
    expect(f.calls.finalizeArk).toBe(finalizeArk + 1);
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
    await f.close();
  }
});
