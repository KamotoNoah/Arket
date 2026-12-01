import { test, expect } from "@playwright/test";
import { boardingFixture } from "./boarding-fixture";
import { createWallet, navigate, confirmOffer,prepareOfferReview } from "./helpers";
import { uiCapture } from "./ui-review";

// Playful identity is display only. These cases hold the two rules that keep it
// from becoming confusing or unsafe: a wallet face is never a trade face, and a
// full persona name appears only where the trade itself is on screen.
test("the shell stays anonymous: only trades carry faces", async ({ browser }) => {
  test.setTimeout(120000);
  const f = await boardingFixture();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  await context.route("https://**", route => route.abort());
  const page = await context.newPage();
  try {
    await page.goto(f.url); await createWallet(page); await navigate(page, "Home");
    // The wallet itself has no persona anywhere on the shell: no face can ever
    // be mistaken for the one a counterparty sees.
    await expect(page.locator(".shell-sidebar .identity")).toHaveCount(0);
    await expect(page.locator(".shell-topbar .identity")).toHaveCount(0);

    await page.getByRole("button", { name: "Create offer", exact: true }).click();
    const offer = page.getByRole("dialog", { name: "Create an offer", exact: true });
    await prepareOfferReview(page);
    await confirmOffer(page);
    const room = page.getByRole("complementary", { name: "Trade room" });
    await expect(room).toBeVisible();

    // The pair of faces is labelled as one unit, in the product's own words.
    await expect(room.locator(".trade-personas")).toHaveCount(1);
    await expect(room.locator(".trade-personas")).toHaveAttribute("aria-label", "You and your trading partner");
    // The room is the one place the full generated name belongs.
    await expect(room.locator(".trade-persona .identity-name").first()).toHaveText(/^[A-Z][a-z]+(?: [A-Z][a-z]+){3}$/);
    // Each face carries its own palette tint rather than a shared accent.
    await expect(room.locator(".trade-persona.is-own .identity").first()).toHaveAttribute("style", /--persona-tint: #/);
    await uiCapture(page, "persona/room", "draft", true);
  } finally { await context.close(); await f.close(); }
});

test("board rows stay compact: short names, palette tint, no full personas", async ({ browser,baseURL }) => {
  test.setTimeout(60000);
  const context = await browser.newContext({baseURL, viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  await context.route("https://**", route => route.abort());
  const page = await context.newPage();
  try {
    await page.goto("/"); await createWallet(page); await navigate(page, "Market");
    const names = page.locator(".offer-person .identity-name");
    await expect(names.first()).toBeVisible();
    await expect(names.first()).not.toHaveText("Loading name...");
    const words = await names.evaluateAll(nodes => nodes.map(node => node.textContent!.trim().split(/\s+/).length));
    expect(words.every(count=>count===2)).toBe(true);
    await expect(page.locator(".offer-person .identity.is-tinted").first()).toBeVisible();
    await uiCapture(page, "persona/board", "offers", true);
  } finally { await context.close(); }
});
