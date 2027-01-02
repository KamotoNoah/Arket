import {test, expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {routeExecutor} from "./executor-fixture";
import {createWallet,unlockWallet,connectWallet,createConnectedWallet} from "./helpers";
import {chooseReceiveFormat,navigate,openDisclosure,openSettingsSection} from "../../scripts/live-browser";

test("offline deposits require an explicit address and never replace ordinary receiving", async ({browser}) => {
  const fixture = await boardingFixture({executor:true});
  const context = await browser.newContext({viewport:{width:390,height:844}});
  try {
    const executor = await routeExecutor(context, fixture.url + "/executor", fixture.info.signerPubkey);
    const boarding = () => executor.attempts.filter(attempt => attempt.onchain);
    const page = await context.newPage();
    await page.goto(fixture.url);
    await createWallet(page);
    await connectWallet(page);
    const receive = page.getByRole("button",{name:"Receive",exact:true});
    const code = page.locator("[data-receive-code]");
    await receive.click();
    await expect(code).toHaveText(/^bitcoin:tb1p/);
    const ordinary = (await code.innerText()).split("?")[0];
    await chooseReceiveFormat(page,"Bitcoin");
    await expect(code).toHaveText(ordinary);
    const request = async () => {
      await openDisclosure(page,"Receive while Arket is closed");
      await page.getByRole("button",{name:"Get offline address"}).click();
    };
    expect(boarding()).toHaveLength(0);
    executor.setInvalidBoardingAddress(true);
    await request();
    await expect(page.getByText(/Couldn’t prepare an offline Bitcoin address/)).toBeVisible();
    await expect(code).toHaveCount(0);
    const regular = page.getByRole("button",{name:"Use regular address"});
    await regular.click();
    await expect(code).toHaveText(ordinary);
    executor.setInvalidBoardingAddress(false);
    await request();
    await expect(regular).toBeVisible();
    expect(boarding()).toHaveLength(2);
    const registered = boarding()[1];
    expect(registered).toMatchObject({maxFee:1000,renewalWindow:1800});
    await expect(code).toHaveText("bitcoin:"+registered.address);
    expect("bitcoin:"+registered.address).not.toBe(ordinary);
    await fixture.deposit(registered.address);
    await page.keyboard.press("Escape");
    await receive.click();
    // A completed renewal registration can rotate the displayed HD key.
    await expect(code).toHaveText(/^bitcoin:tb1p.*\?/);
    await expect(code).not.toContainText(registered.address);
    const reopened = (await code.innerText()).split("?")[0];
    await chooseReceiveFormat(page,"Bitcoin");
    await expect(page.getByText("42,000 sats incoming")).toBeVisible({timeout:30000});
    await expect(code).toHaveText(reopened);
    await request();
    await expect(code).toHaveText("bitcoin:"+registered.address);
    await regular.click();
    const watch = executor.live.get(registered.address)!;
    for (const mismatch of [
      {variables:{...watch.variables,max_fee:"e903"}},
      {inputs:[{...watch.inputs[0],script:"00"}]},
      {status:"cancelled"},
    ]) {
      executor.live.set(registered.address,{...watch,...mismatch});
      await request();
      await expect(page.getByText(/Couldn’t prepare an offline Bitcoin address/)).toBeVisible();
      await expect(code).toHaveCount(0);
      await regular.click();
      expect(boarding()).toHaveLength(2);
    }
    // A proxy's generic 404 is not evidence that the executor forgot this address.
    await context.route(fixture.url+"/executor/v1/delegation?**",route=>route.fulfill({status:404}),{times:1});
    await request();
    await expect(page.getByText(/Couldn’t prepare an offline Bitcoin address/)).toBeVisible();
    await expect(code).toHaveCount(0);
    await regular.click();
    expect(boarding()).toHaveLength(2);
    // Only an explicit NOT_FOUND can recreate the same approved registration.
    executor.live.delete(registered.address);
    await request();
    await expect(code).toHaveText("bitcoin:"+registered.address);
    expect(boarding()).toHaveLength(3);
    expect(boarding()[2]).toEqual(registered);
    expect(fixture.calls.register).toBe(0);
    expect(fixture.calls.submitArk).toBe(0);
  } finally {
    await context.close();
    await fixture.close();
  }
});

test("an offline deposit address stays valid while the previous key rotates on unlock", async ({page,context}) => {
  const fixture = await boardingFixture({executor:true});
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  try {
    const endpoint = fixture.url + "/executor";
    const {attempts} = await routeExecutor(context, endpoint, fixture.info.signerPubkey);
    const boarding = () => attempts.filter(a => a.onchain);
    const request = async () => {
      await page.getByRole("button",{name:"Receive",exact:true}).click();
      await chooseReceiveFormat(page,"Bitcoin");
      await openDisclosure(page,"Receive while Arket is closed");
      await page.getByRole("button",{name:"Get offline address"}).click();
      await expect(page.getByRole("button",{name:"Use regular address"})).toBeVisible();
    };
    await page.goto(fixture.url);
    await createConnectedWallet(page);
    await expect.poll(() => attempts.some(a => !a.onchain)).toBe(true);
    await request();
    const code = page.locator("[data-receive-code]");
    const first = boarding()[0];
    await expect(code).toHaveText("bitcoin:"+first.address);
    await page.goto("about:blank");
    const paired = attempts.find(a => !a.onchain && a.owner === first.owner)!;
    await fixture.fundVirtual(ArkAddress.decode(paired.address).pkScript,42_000);

    // The SDK persists the next key before its background registration finishes.
    // Let the explicit request for that key complete first.
    let rotating = false;
    await context.route(endpoint+"/v1/delegation",async route => {
      const req = route.request();
      if (!rotating && req.method()==="POST" && "boarding_exit_delay" in req.postDataJSON().variables) {
        rotating = true;
        await pending;
      }
      await route.fallback();
    });
    await page.goto(fixture.url);
    await unlockWallet(page,false);
    await expect.poll(() => rotating).toBe(true);
    await request();
    const next = boarding()[1];
    expect(next.address).not.toBe(first.address);
    await expect(code).toHaveText("bitcoin:"+next.address);
    release();
    await expect.poll(() => boarding()[2]?.address).toBe(next.address);
    await expect(code).toHaveText("bitcoin:"+next.address);
  } finally {
    release();
    await page.close();
    await fixture.close();
  }
});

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
