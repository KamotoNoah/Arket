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
  await reader.getByRole("link", { name: "Restore a wallet", exact: true }).click();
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
  const images: string[] = [];
  page.on("request", request => {
    if (request.url().includes("/assets/help/")) images.push(request.url());
    if (new URL(request.url()).pathname === "/service.json") walletRequests++;
  });
  await page.goto("/#help/start/animal-names");
  const reader = page.getByRole("dialog", { name: "Arket Help Center" });
  await expect(reader.getByRole("heading", { name: "Why do traders have animal names?" })).toBeVisible();
  expect(images).toHaveLength(0);
  await reader.getByText(/^View illustration · A red fox/).click();
  const illustration = reader.getByRole("img", { name: /a red fox in a bow tie/i });
  await expect.poll(() => illustration.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await reader.getByText("View screen · The portrait in the acceptance review", { exact: true }).click();
  const screenshot = reader.getByRole("img", { name: "The portrait in the acceptance review" });
  await expect.poll(() => screenshot.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await reader.getByRole("link", { name: "All guides", exact: true }).click();
  expect(images).toHaveLength(2);
  await reader.getByText("View market illustration", { exact: true }).click();
  await expect.poll(() => reader.locator(".help-market-art").evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  const search = reader.getByRole("searchbox");
  await search.fill("SEED phrase");
  await expect(reader.getByRole("link", { name: /Restore a wallet/ })).toBeVisible();
  await search.fill("deposits fees");
  await search.press("Enter");
  const result = reader.getByRole("link", { name: /Deposits, fees and escrow/ });
  await expect(result).toBeFocused();
  await result.press("Enter");
  await expect(reader.getByRole("cell", { name: "4,500" })).toBeVisible();
  expect(await reader.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.reload();
  await expect(page).toHaveTitle("Deposits, fees and escrow · Arket Help Center");
  expect(walletRequests).toBe(0);
  expect(page.workers()).toHaveLength(0);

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
  await expect(page.getByRole("heading", { name: "Your first trade", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Buy Bitcoin", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Arket Help Center" })).toHaveCount(0);
  await expect(page.getByRole("main", { name: "Market", exact: true })).toBeVisible();
  await expect(premium).toHaveValue("3.5");
});
