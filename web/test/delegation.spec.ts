import {test, expect} from "@playwright/test";
import {boardingFixture} from "./boarding-fixture";
import {routeExecutor} from "./executor-fixture";
import {createWallet,unlockWallet,connectWallet} from "./helpers";
import {navigate,openSettingsSection} from "../../scripts/live-browser";

for (const width of [1440, 390]) test(`offline renewal registers with the executor and respects pause at ${width}px`, async ({browser}) => {
  const fixture = await boardingFixture({executor: true});
  const context = await browser.newContext({viewport: {width, height: 900}});
  try {
    const executor = await routeExecutor(context, fixture.url + "/executor", fixture.info.signerPubkey);
    executor.setUnavailable(true);
    const page = await context.newPage();
    await page.goto(fixture.url);
    await createWallet(page);
    await connectWallet(page);
    await navigate(page, "Settings");
    await openSettingsSection(page,"wallet");
    const setting = page.getByRole("checkbox", {name: "Allow Arkade to renew funds", exact: true});
    await expect(setting).toBeChecked();
    await expect(setting).toHaveAccessibleDescription("Up to 1,000 sats per renewal.");
    const help = page.getByRole("button",{name:"About Wallet maintenance"});
    await help.click();
    await expect(page.getByRole("tooltip")).toContainText("Existing addresses keep their terms.");
    await help.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect.poll(() => executor.attempts.length).toBeGreaterThan(0);
    await setting.uncheck();
    await expect(setting).toBeEnabled();
    const before = executor.attempts.length;
    await page.getByRole("button", {name:"Lock wallet", exact:true}).click();
    await unlockWallet(page);
    await connectWallet(page);
    await navigate(page, "Settings");
    await openSettingsSection(page,"wallet");
    await expect(setting).not.toBeChecked();
    expect(executor.attempts).toHaveLength(before);
    executor.setUnavailable(false);
    await setting.check();
    await expect.poll(() => executor.attempts.length).toBeGreaterThan(before);
    await expect(setting).toBeEnabled();
    await navigate(page, "Home");
    await page.getByRole("button", {name:"Receive",exact:true}).click();
    for (const attempt of executor.attempts) {
      expect(attempt).toMatchObject({maxFee: 1_000, renewalWindow: 1800});
    }
    await expect(page.locator("[data-receive-code]").first()).toContainText(executor.attempts.at(-1)!.address);
    expect(fixture.calls.register).toBe(0);
    expect(fixture.calls.submitArk).toBe(0);
  } finally {
    await context.close();
    await fixture.close();
  }
});
