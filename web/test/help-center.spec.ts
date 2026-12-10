import { expect, test } from "@playwright/test";
import { createWallet, navigate } from "./helpers";

test("Help preserves a setup draft through search, article links and browser history", async ({ page }) => {
  await page.goto("/");
  const welcome = page.getByRole("heading", { name: "A Market on the Ark" });
  await expect(welcome).toBeVisible();
  await page.getByRole("button", { name: "Restore wallet", exact: true }).click();
  await expect(welcome).toHaveCount(0);
  const phrase = page.getByLabel("Recovery phrase", { exact: true });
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
  await reader.getByRole("link", { name: /Back up your wallet and trades/ }).click();
  await expect(reader.getByRole("heading", { level: 1 })).toHaveText("Back up your wallet and trades");
  await reader.getByRole("link", { name: "moving to a new device", exact: true }).click();
  await expect(page).toHaveURL(/#help\/problems\/restore$/);
  await page.goBack();
  await expect(reader.getByRole("heading", { level: 1 })).toHaveText("Back up your wallet and trades");
  await page.goBack();
  await expect(search).toHaveValue("archive check");
  await page.goForward();
  await reader.getByRole("button", { name: "Return to Arket" }).click();
  await expect(reader).toHaveCount(0);
  await expect(phrase).toHaveValue("unfinished test input");
  await expect(help).toBeFocused();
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
  const illustration = reader.getByRole("img", { name: /110,000 sats/ });
  await illustration.scrollIntoViewIfNeeded();
  await expect.poll(() => illustration.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await reader.getByRole("combobox", { name: "Jump to a section" }).selectOption("guide-section-3");
  await expect(reader.locator("#guide-section-3")).toBeFocused();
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
  await expect(reader.getByRole("link", { name: /Moving to a new device/ })).toBeVisible();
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

  await page.goto("/#help/market/buy");
  const capture = reader.locator("figure img");
  await capture.scrollIntoViewIfNeeded();
  await expect.poll(() => capture.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(reader.locator("figcaption")).toBeVisible();
  await page.goto("/#help/start/create-wallet");
  await expect(reader.getByRole("heading", { level: 1 })).toHaveText("Back up your wallet and trades");
  await page.goto("/#help/missing-guide");
  await expect(reader.getByRole("heading", { name: "Guide unavailable" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Create wallet", exact: true })).toBeVisible();
});

test("returning from a Help shortcut keeps the unlocked market and its filters", async ({ page }) => {
  await page.goto("/");
  await createWallet(page);
  await navigate(page, "Market");
  const premium = page.getByRole("spinbutton", { name: "Maximum premium (%)" });
  await premium.fill("3.5");
  await page.getByRole("button", { name: "Help", exact: true }).click();
  await page.getByRole("link", { name: "Your first trade", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Before your first trade", exact: true })).toBeVisible();
  await page.getByRole("link", { name: /^buy Bitcoin$/i }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Arket Help Center" })).toHaveCount(0);
  await expect(page.getByRole("main", { name: "Market", exact: true })).toBeVisible();
  await expect(premium).toHaveValue("3.5");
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
  const checkpoints = reader.getByRole("img", { name: /One payout spends the three checkpoint outputs/ });
  await checkpoints.scrollIntoViewIfNeeded();
  await expect.poll(() => checkpoints.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  const movement = reader.locator('img[src$="/escrow-movements.svg"]');
  await movement.scrollIntoViewIfNeeded();
  await expect.poll(() => movement.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await reader.getByRole("link", { name: "Inside Arket", exact: true }).click();
  await index.getByRole("link", { name: /trade signature/ }).click();
  await expect(page).toHaveURL(/#help\/how\/signing-permissions$/);
  const popups = reader.locator("article figure img");
  await expect(popups).toHaveCount(2);
  for (const popup of await popups.all()) {
    await popup.scrollIntoViewIfNeeded();
    await expect.poll(() => popup.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  }
  await reader.getByRole("link", { name: "Inside Arket", exact: true }).click();
  await index.getByRole("link", { name: /Nostr/ }).click();
  await page.reload();
  await expect(reader.getByRole("heading", { level: 1 })).toContainText("Nostr");
  await expect(reader.locator("article figure img")).toBeVisible();
  expect(await reader.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
