import { expect, test, type Locator } from "@playwright/test";
import {createWallet} from "./helpers";
import {navigate} from "../../scripts/live-browser";

async function expectIllustration(image: Locator) {
  await image.scrollIntoViewIfNeeded();
  await expect.poll(() => image.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
}

test("Help preserves a setup draft through search, article links and browser history", async ({ page }) => {
  await page.goto("/");
  const welcome = page.getByRole("heading", { name: "Trade bitcoin. Keep your keys." });
  await expect(welcome).toBeVisible();
  await page.getByRole("button", { name: "Restore wallet", exact: true }).click();
  await expect(welcome).toHaveCount(0);
  await page.getByRole("button", { name: "Restore an Arket account", exact: true }).click();
  const phrase = page.getByLabel("Word 1", { exact: true });
  await phrase.fill("unfinished test input");

  const help = page.getByRole("button", { name: "Help", exact: true });
  await help.click();
  await page.getByRole("link", { name: "Help Center", exact: true }).click();
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  const search = reader.getByRole("searchbox", { name: "Search the Help Center" });
  await search.fill("no-such-guide-9090");
  await expect(reader.getByRole("heading", { name: "No matching guides" })).toBeVisible();
  await reader.getByRole("button", { name: "Browse all guides" }).click();
  await expect(search).toBeFocused();
  await search.fill("archive check");
  await reader.getByRole("link", { name: /Back up and restore your wallet and trades/ }).click();
  await expect(reader.getByRole("heading", { level: 1 })).toHaveText("Back up and restore your wallet and trades");
  await reader.getByRole("link", { name: "encrypted copies" }).click();
  await expect(page).toHaveURL(/#help\/how\/nostr/);
  await page.goBack();
  await expect(reader.getByRole("heading", { level: 1 })).toHaveText("Back up and restore your wallet and trades");
  await page.goBack();
  await expect(search).toHaveValue("archive check");
  await page.goForward();
  await reader.getByRole("button", { name: "Return to Arket" }).click();
  await expect(reader).toHaveCount(0);
  await expect(phrase).toHaveValue("unfinished");
  await expect(page.getByLabel("Word 2", { exact: true })).toHaveValue("test");
  await expect(page.getByLabel("Word 3", { exact: true })).toHaveValue("input");
  await expect(help).toBeFocused();
});

test("Help stays open and keeps the search while the wallet finishes loading", async ({ page }) => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/assets/start-*.js", async route => {
    await pending;
    await route.continue();
  });
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  const search = reader.getByRole("searchbox", { name: "Search the Help Center" });
  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("status")).toHaveText("Opening your wallet…");
    await page.evaluate(() => { location.hash = "help"; });
    await search.fill("archive check");
  } finally {
    release();
  }
  await expect(page.getByRole("button", { name: "Create wallet", includeHidden: true })).toBeAttached();
  await expect(search).toHaveValue("archive check");
  await expect(search).toBeFocused();
  await reader.getByRole("button", { name: "Return to Arket" }).click();
  await expect(page.getByRole("button", { name: "Create wallet", exact: true })).toBeVisible();
});

test("Return to Arket works after earlier history entries have been dropped", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Help", exact: true }).click();
  await page.getByRole("link", { name: "Your first trade", exact: true }).click();
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  const links = reader.getByRole("navigation", { name: "On this page" }).getByRole("link");
  await expect(links.first()).toBeVisible();
  // Fill Chromium's 50-entry history, then leave some entries ahead of us.
  await links.evaluateAll(items => {
    for (let i = 0; i < 55; i++) (items[i % 2] as HTMLAnchorElement).click();
    history.go(-9);
  });
  await expect(page).toHaveURL(/#find-or-post-an-offer$/);
  await reader.getByRole("button", { name: "Return to Arket" }).click();
  await expect(reader).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Help", exact: true })).toBeFocused();
});

test("desktop Help shows full illustrations beside the topics before opening a wallet", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#help");
  const images = page.locator(".help-feature img");
  await expect(images).toHaveCount(2);
  const topics = await page.locator(".help-topics").boundingBox();
  for (const image of await images.all()) {
    await expectIllustration(image);
    const box = await image.boundingBox();
    expect(box!.x + box!.width).toBeLessThan(topics!.x);
    expect(box!.width / box!.height).toBeCloseTo(2, 2);
  }
});

test("shared guides and illustrations work on a phone before opening a wallet", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  let walletRequests = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/service.json") walletRequests++;
  });
  await page.goto("/#help/how/behind-a-trade");
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  await expect(reader.getByRole("heading", { level: 1 })).toHaveText("Who can move the Bitcoin in escrow?");
  await expectIllustration(reader.getByRole("img", { name: /110,000 sats/ }));
  const dispute = "What does a dispute request authorize?";
  await reader.getByRole("combobox", { name: "Jump to a section" }).selectOption({ label: dispute });
  await expect(reader.getByRole("heading", { name: dispute })).toBeFocused();
  await reader.getByRole("link", { name: "All guides", exact: true }).click();
  await reader.getByRole("navigation", { name: "Jump to a topic" }).getByRole("button", { name: "Your wallet" }).click();
  await expect(reader.getByRole("heading", { name: "Your wallet" })).toBeFocused();
  const search = reader.getByRole("searchbox");
  await search.fill("Why do I need a deposit?");
  await expect(reader.getByRole("region", { name: "Search results" }).getByRole("link").first())
    .toHaveAttribute("href", "#help/start/first-trade");
  await search.fill("my balance is wrong");
  await expect(reader.getByRole("region", { name: "Search results" }).getByRole("link").first())
    .toHaveAttribute("href", "#help/wallet/balance");
  await search.fill("SEED phrase");
  await expect(reader.getByRole("link", { name: /Back up and restore your wallet and trades/ })).toBeVisible();
  await search.fill("deposits fees");
  await search.press("Enter");
  const result = reader.getByRole("link", { name: /How much are trade deposits and fees/ });
  await expect(result).toBeFocused();
  await result.press("Enter");
  await expect(reader.getByRole("cell", { name: "4,500" })).toBeVisible();
  expect(await reader.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.reload();
  await expect(page).toHaveTitle("How much are trade deposits and fees? · Arket Help Center");
  expect(walletRequests).toBe(0);
  expect(page.workers()).toHaveLength(0);

  await page.goto("/#help/start/first-trade");
  await expect(reader.getByRole("heading", { level: 1 })).toHaveText("Before your first trade");
  for (const file of ["buyer-lock-review", "seller-payment-check"]) {
    const figure = reader.locator("figure").filter({ has: page.locator(`img[src$="/${file}.webp"]`) });
    await expectIllustration(figure.getByRole("img"));
    await expect(figure.locator("figcaption")).toBeVisible();
  }
  await page.goto("/#help/wallet/backups");
  await expect(reader.getByRole("heading", { level: 1 })).toHaveText("Back up and restore your wallet and trades");
  await page.goto("/#help/missing-guide");
  await expect(reader.getByRole("heading", { name: "Guide unavailable" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Create wallet", exact: true })).toBeVisible();
});

test("returning from a Help shortcut keeps the unlocked market and its filters", async ({ page }) => {
  await page.goto("/");
  await createWallet(page);
  await navigate(page, "Market");
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const premium = page.getByRole("spinbutton", { name: "Maximum premium (%)" });
  await premium.fill("3.5");
  await page.getByRole("button", { name: "Help", exact: true }).click();
  await page.getByRole("link", { name: "Your first trade", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Before your first trade", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "post your own offer" }).click();
  await expect(page).toHaveURL(/#help\/market\/create-offer/);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Arket Help Center" })).toHaveCount(0);
  await expect(page.getByRole("main", { name: "Market", exact: true })).toBeVisible();
  await expect(premium).toHaveValue("3.5");
});

test("mobile navigation keeps wallet actions in reach and Help in Settings", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/");
  await createWallet(page, false);
  const header = page.locator(".shell-topbar");
  await expect(header.getByRole("button", { name: "Trade updates" })).toBeInViewport();
  await expect(header.getByRole("button", { name: "Lock wallet" })).toBeInViewport();
  await expect(header.getByRole("button", { name: "Help" })).toHaveCount(0);

  const nav = page.getByRole("navigation", { name: "Main navigation" });
  const settings = nav.getByRole("button", { name: "Settings" });
  // Sample immediately on activation so a short animation cannot finish between assertions.
  const activate = () => settings.evaluate(button => {
    (button as HTMLButtonElement).click();
    return button.querySelector("svg")!.getAnimations().length;
  });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  expect(await activate()).toBe(1);
  const help = page.getByRole("button", { name: "Help", exact: true });
  await expect(page.locator(".settings-page").getByRole("button", { name: "Help" })).toBeVisible();
  await help.click();
  await page.getByRole("link", { name: "Your first trade", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Arket Help Center" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(help).toBeFocused();
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await activate()).toBe(0);

  await page.setViewportSize({ width: 1100, height: 720 });
  await expect(page.locator(".shell-sidebar").getByRole("button", { name: "Help" })).toBeInViewport();
  await help.click();
  await expect(page.getByRole("link", { name: "Help Center", exact: true })).toBeInViewport();
});

test("payment shortcuts open the right section and keep it on reload", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto("/");
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  for (const [shortcut, route, heading] of [
    ["Wallet payment pending?", "wallet/balance#did-my-wallet-payment-go-through", "Did my wallet payment go through?"],
    ["I paid the seller", "problems/trade-payment#i-paid-wheres-my-bitcoin", "I paid. Where’s my Bitcoin?"],
  ]) {
    await page.getByRole("button", { name: "Help", exact: true }).click();
    await page.getByRole("link", { name: shortcut, exact: true }).click();
    await expect(page).toHaveURL("/#help/" + route);
    const section = reader.getByRole("heading", { name: heading, exact: true });
    await expect(section).toBeFocused();
    await page.reload();
    await expect(section).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(reader).toHaveCount(0);
  }
});

test("Inside Arket connects the technical guides, their diagrams and the signature popups", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto("/#help");
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  await reader.getByRole("link", { name: /Inside Arket/ }).click();
  await expect(page).toHaveTitle("Inside Arket · Arket Help Center");
  const index = reader.getByRole("region", { name: "Technical guides" });
  await index.getByRole("link", { name: /Where does the Bitcoin go/ }).click();
  const readiness = reader.locator("details").filter({ hasText: "Ready to pay · Authorize" });
  await expect(readiness.getByText("forfeit PSBTs", { exact: true })).toBeHidden();
  await readiness.locator("summary").click();
  await expect(readiness.getByText("forfeit PSBTs", { exact: true })).toBeVisible();
  await expectIllustration(reader.getByRole("img", { name: /One payout spends both checkpoint outputs/ }));
  await expectIllustration(reader.locator('img[src$="/escrow-movements.svg"]'));
  await reader.getByRole("link", { name: "Inside Arket", exact: true }).click();
  await index.getByRole("link", { name: /Who can move the Bitcoin in escrow/ }).click();
  await expect(page).toHaveURL(/#help\/how\/behind-a-trade$/);
  await expectIllustration(reader.locator('article img[src$="/escrow-spend-permission.webp"]'));
  const permissions = reader.locator('article img[src$="/dispute-signing-permission.webp"]');
  await expect(permissions).toBeHidden();
  await reader.locator("summary").filter({ hasText: "What permissions does Request show?" }).click();
  await expectIllustration(permissions);
  await reader.getByRole("link", { name: "Inside Arket", exact: true }).click();
  await index.getByRole("link", { name: /Nostr/ }).click();
  await page.reload();
  await expect(reader.getByRole("heading", { level: 1 })).toContainText("Nostr");
  await expect(reader.locator("article figure img")).toBeVisible();
  expect(await reader.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("optional escrow details stay out of the guides until requested", async ({ page }) => {
  await page.goto("/#help");
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  await expect(reader.getByRole("heading", { name: "Your wallet" })).toBeVisible();
  await expect(reader).not.toContainText(/renew/i);
  await reader.getByRole("searchbox").fill("wallet");
  await expect(reader.getByRole("region", { name: "Search results" })).not.toContainText(/renew/i);
  for (const path of ["start/first-trade", "start/trade-funds", "how/behind-a-trade"]) {
    await page.goto("/#help/" + path);
    await expect(reader.getByRole("article")).toHaveAttribute("data-guide", path);
    await expect(reader).not.toContainText(/renew/i, { useInnerText: true });
  }
  await reader.locator("summary").filter({ hasText: "What does the buyer approve" }).click();
  await reader.getByRole("link", { name: "escrow renews" }).click();
  await expect(reader.getByRole("heading", { name: "What happens when escrow renews?" })).toBeFocused();
  await reader.locator("summary").filter({ hasText: "What happens to the signed payout?" }).click();
  await expectIllustration(reader.locator('article img[src$="/escrow-clocks.svg"]'));
});

test("Inside Arket compares checkpoint signatures before the provider replies", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/#help/inside-arket");
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  await reader.getByRole("link", { name: /What is an Ark checkpoint/ }).click();
  const example = reader.getByRole("figure", { name: "Checkpoint signature comparison" });
  const signatures = example.getByRole("definition");
  await expect(signatures).toHaveText(["Both signatures", "Unsigned"]);
  await example.getByRole("button", { name: "1 step" }).click();
  await expect(signatures).toHaveText(["Both signatures", "Both signatures"]);
  await expect(example).toContainText("claim the sats after a delay");
  await example.getByRole("button", { name: "Arket · 2 steps" }).click();
  await expect(signatures).toHaveText(["Both signatures", "Unsigned"]);
  await expectIllustration(reader.locator('article img[src$="/escrow-checkpoints.svg"]'));
  expect(await reader.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await reader.getByRole("link", { name: "original trade" }).click();
  await expect(reader.getByRole("heading", { name: "I paid. Where’s my Bitcoin?" })).toBeFocused();
  expect(page.workers()).toHaveLength(0);
});

test("the overview explains how to move Bitcoin and illustrates trade history", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/#help");
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  const link = reader.getByRole("link", { name: /Where do my trade funds go/ });
  await expect(link).toBeInViewport();
  await link.click();
  await expect(page).toHaveURL(/#help\/start\/trade-funds$/);
  const wallet = reader.getByRole("figure", { name: "Moving Bitcoin into and out of Ark" });
  const directions = wallet.getByRole("group", { name: "Payment direction" });
  await expect(directions.getByRole("button", { pressed: true })).toHaveAccessibleName("Receive");
  await expect(wallet.getByRole("term")).toHaveText(["Lightning", "Bitcoin on-chain", "Ark"]);
  await expect(wallet).toContainText("Unified QR code");
  await expect(wallet.getByRole("definition")).toHaveText([/Arkade Money.*Ark wallet/, /convert.*confirms/i, /directly.*Ark wallet/]);
  await directions.getByRole("button", { name: "Send" }).click();
  await expect(directions.getByRole("button", { pressed: true })).toHaveAccessibleName("Send");
  await expect(wallet.getByRole("definition")).toHaveText([/invoice.*swap/, /Withdraw.*Bitcoin address/, /Ark address/]);
  await expect(wallet.getByRole("heading")).toHaveText("Scan or paste");
  await directions.getByRole("button", { name: "Receive" }).click();
  await expect(wallet.getByRole("heading")).toHaveText("Share one QR code");
  await expect(reader.getByRole("heading", { name: "How does trade escrow work?" })).toBeVisible();
  await expectIllustration(reader.locator('img[src$="/trade-history.webp"]'));
  await reader.getByRole("link", { name: "withdraw both purchases together" }).click();
  await expect(reader.getByRole("heading", { name: "Withdraw to a Bitcoin address" })).toBeFocused();
  await page.goBack();
  await expect(reader.getByRole("link", { name: /who signs at each step/i }))
    .toHaveAttribute("href", /^#help\/how\/behind-a-trade(?:#what-am-i-signing)?$/);
  await reader.getByRole("link", { name: "Inside Arket", exact: true }).click();
  await link.click();
  await reader.getByRole("link", { name: "Try a new persona" }).click();
  await expect(page).toHaveURL(/#help\/start\/animal-names$/);
  expect(page.workers()).toHaveLength(0);
});

test("Inside Arket illustrates which combinations can sign and opens the matching detail from search", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 540 });
  await page.goto("/#help/inside-arket");
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  const example = reader.getByRole("region", { name: "Escrow signature example" });
  await expect(example).toContainText("2 of 3 · Normal release");
  const buyer = example.getByRole("button", { name: "Buyer" });
  const seller = example.getByRole("button", { name: "Seller" });
  await seller.click();
  await expect(example).toContainText("1 of 3 · Still locked");
  await example.getByRole("button", { name: "Arket" }).click();
  await expect(example).toContainText("2 of 3 · Dispute settlement");
  await buyer.click();
  await expect(example).toContainText("1 of 3 · Still locked");
  await seller.click();
  await expect(example).toContainText("2 of 3 · Release or ruling");
  await expect(example).toContainText("buyer’s prior approval");
  await expect(example).toContainText("Ark provider also signs");
  await reader.getByRole("link", { name: /How Arket uses Ark/ }).click();
  await expect(reader.getByRole("img", { name: /30,000-sat input/ })).toBeVisible();
  await reader.getByRole("link", { name: "Search guides" }).click();
  await reader.getByRole("searchbox").fill("forfeit PSBTs");
  await reader.getByRole("link", { name: /Where does the Bitcoin go/ }).click();
  const match = reader.getByText("forfeit PSBTs", { exact: true });
  await expect(match).toBeVisible();
  await expect(match).toBeInViewport();
  await page.goBack();
  await expect(reader.getByRole("searchbox")).toHaveValue("forfeit PSBTs");
  expect(page.workers()).toHaveLength(0);
});

test("the buyer and seller example, fee comparison and sample personas work without a wallet", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/#help");
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  await reader.getByRole("link", { name: /Before your first trade/ }).click();
  const example = reader.getByRole("region", { name: "Example trade" });
  await expect(example.locator(".identity-name")).toHaveText(["Herb Rabbit", "Sofa Owl"]);
  await expect(example.locator("strong")).toHaveText(["5,000 sats", "105,000 sats"]);
  await reader.getByRole("combobox", { name: "Jump to a section" }).selectOption({ label: "Pay the seller" });
  const payment = reader.getByRole("heading", { name: "Pay the seller", exact: true });
  await expect(payment).toBeFocused();
  await expect(payment).toBeInViewport();
  await expect(page).toHaveURL(/#help\/start\/first-trade#pay-the-seller$/);
  await reader.getByRole("link", { name: "trading fee" }).click();
  const fees = reader.getByRole("region", { name: "Example fees" });
  await expect(fees).toContainText("104,000 sats");
  await fees.getByRole("button", { name: "Buyer posted" }).click();
  await expect(fees).toContainText("104,500 sats");
  await expect(fees.getByRole("row", { name: "Returned 4,500 4,000" })).toBeVisible();
  await reader.getByRole("link", { name: "All guides" }).click();
  const personas = reader.getByRole("link", { name: /A new face for every trade/ });
  await personas.click();
  const name = reader.locator(".identity-name");
  await expect(name).toContainText("Rabbit");
  const portrait = reader.locator(".help-persona .identity-portrait");
  const photo = portrait.locator("img");
  await expect(photo).toHaveAttribute("src", /^data:image\/webp/);
  const frame = await portrait.getAttribute("style");
  const original = await photo.getAttribute("src");
  const stages = reader.getByRole("group", {name: "Example trade stage"});
  for (const label of ["Waiting", "Closed", "Your turn"]) {
    const button = stages.getByRole("button", {name: label});
    const before = await photo.getAttribute("src");
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(photo.last()).not.toHaveAttribute("src", before!);
    await expect(photo).toHaveCount(1);
    expect(await portrait.getAttribute("style")).toBe(frame);
  }
  expect(await photo.getAttribute("src")).toBe(original);
  await reader.getByRole("button", { name: "Change persona" }).click();
  await expect(name).toContainText("Owl");
  expect(await portrait.getAttribute("style")).not.toBe(frame);
  await expect(reader).not.toContainText(/\b(standings?|reputation|established|veteran)\b/i);
  await page.goBack();
  await expect(personas).toBeFocused();
  await reader.getByRole("button", { name: "Your wallet" }).click();
  const position = await reader.evaluate(el => el.scrollTop);
  expect(position).toBeGreaterThan(0);
  await reader.getByRole("link", { name: /Send, receive or withdraw Bitcoin/ }).click();
  await reader.getByRole("link", { name: "All guides" }).click();
  await expect.poll(() => reader.evaluate(el => el.scrollTop)).toBeCloseTo(position, 0);
  expect(page.workers()).toHaveLength(0);
});

test("search distinguishes wallet transfers from paying a seller", async ({ page }) => {
  await page.goto("/#help");
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  const search = reader.getByRole("searchbox");
  const result = reader.getByRole("region", { name: "Search results" }).getByRole("link").first();
  for (const query of ["standing", "reputation"]) {
    await search.fill(query);
    await expect(reader.getByRole("heading", { name: "No matching guides" })).toBeVisible();
  }
  for (const [question, id] of [
    ["where does my payout go", "start/trade-funds"],
    ["what is Ark", "how/ark"],
    ["inbound capacity", "start/trade-funds"],
    ["where are my sats?", "wallet/balance"],
    ["restore wallet", "wallet/backups"],
    ["what if I lose my phone", "wallet/backups"],
    ["seller hasn’t released bitcoin", "problems/trade-payment"],
    ["trade dispute", "problems/cancel-dispute"],
    ["order expired", "problems/trade-payment"],
    ["I’ve sent", "start/first-trade"],
    ["release bitcoin", "start/first-trade"],
    ["I paid but no bitcoin", "problems/trade-payment"],
    ["wallet payment stuck", "wallet/balance"],
    ["waiting for maker approval", "problems/trade-payment"],
    ["escrow renewal", "wallet/renewal"],
    ["offline renewal", "wallet/renewal"],
    ["checkpoints", "how/checkpoints"],
    ["one-shot submission", "how/checkpoints"],
    ["who can see my name", "start/animal-names"],
    ["send btc", "wallet/receive"],
  ]) {
    await search.fill(question);
    await expect(result).toHaveAttribute("href", "#help/" + id);
  }
  await result.click();
  await reader.getByRole("link", { name: "Search guides" }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("send btc");
});

test("direct Help links focus the requested section", async ({ page }) => {
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  for (const [route, section] of [
    ["start/trade-funds#how-does-trade-escrow-work", "How does trade escrow work?"],
    ["wallet/balance#did-my-wallet-payment-go-through", "Did my wallet payment go through?"],
    ["wallet/backups#move-to-a-new-device", "Move to a new device"],
    ["how/behind-a-trade#what-am-i-signing", "What am I signing?"],
    ["wallet/renewal#what-happens-when-escrow-renews", "What happens when escrow renews?"],
    ["wallet/renewal#which-funds-can-the-renewal-service-cover", "Which funds can the renewal service cover?"],
  ]) {
    await page.goto("/#help/" + route);
    await expect(reader.getByRole("article")).toHaveAttribute("data-guide", route.split("#")[0]);
    await expect(reader.getByRole("heading", { name: section, exact: true })).toBeFocused();
  }
});

test("section links can be shared and revisited from a different screen size", async ({ page }) => {
  await page.setViewportSize({ width: 1240, height: 800 });
  await page.goto("/#help/start/trade-funds");
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  const contents = reader.getByRole("navigation", { name: "On this page" });
  const section = "Withdrawing to cold storage";
  const link = contents.getByRole("link", { name: section });
  await expect(link).toHaveAttribute("href", "#help/start/trade-funds#withdrawing-to-cold-storage");
  await link.click();
  const heading = reader.getByRole("heading", { name: section });
  await expect(heading).toBeFocused();
  await page.setViewportSize({ width: 390, height: 700 });
  await page.reload();
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  const jump = reader.getByRole("combobox", { name: "Jump to a section" });
  await jump.selectOption({ label: "Buying Bitcoin on Ark" });
  await expect(page).toHaveURL(/#help\/start\/trade-funds#buying-bitcoin-on-ark$/);
  await page.goBack();
  await expect(heading).toBeFocused();
});

test("a missing Help script offers a return to the unfinished wallet form", async ({page})=>{
  const errors:string[]=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/assets/HelpCenter-*.js",route=>route.abort());
  await page.goto("/");
  await page.getByRole("button",{name:"Restore wallet",exact:true}).click();
  await page.getByRole("button",{name:"Restore an Arket account",exact:true}).click();
  const word=page.getByLabel("Word 1",{exact:true});
  await word.fill("unfinished");
  const help=page.getByRole("button",{name:"Help",exact:true});
  await help.click();
  await page.getByRole("link",{name:"Help Center",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Arket Help Center"});
  await expect(dialog.getByRole("alert")).toContainText("Could not load",{timeout:4000});
  await dialog.getByRole("button",{name:"Return to Arket"}).click();
  await expect(dialog).toHaveCount(0);
  await expect(help).toBeFocused();
  await expect(word).toHaveValue("unfinished");
  expect(errors).toEqual([]);
});
