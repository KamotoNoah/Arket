import {confirmOffer,prepareOfferReview} from "./helpers";
import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {createWallet,configureRecovery,restoreWallet,unlockWallet,password,navigate,connectWallet,enableSpending,openSettingsSection} from "./helpers";
import {uiCapture,uiReflow} from "./ui-review";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";

test("security guidance describes its focused field without becoming its name",async({browser})=>{
  const f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage();
  try{
    await page.goto(f.url);
    await page.getByRole("button",{name:"Create wallet",exact:true}).click();
    await page.getByLabel("I saved my recovery phrase").check();await page.getByRole("button",{name:"Continue",exact:true}).click();
    const passwordField=page.getByLabel("Choose a wallet password",{exact:true});
    await expect(passwordField).toHaveAccessibleName("Choose a wallet password");
    await expect(passwordField).toHaveAccessibleDescription("At least 12 characters. This unlocks this browser; your recovery phrase restores your wallet.");
    await page.getByRole("button",{name:"Back",exact:true}).click();
    await page.getByRole("button",{name:"Back",exact:true}).click();
    await page.getByRole("button",{name:"Restore wallet",exact:true}).click();
    await expect(passwordField).toHaveAccessibleDescription(/At least 12 characters.*recovery phrase restores your wallet/);
    await page.goto(f.url+"/#arbiter");await page.reload();
    const key=page.getByLabel("Platform key file",{exact:true});
    await expect(key).toHaveAccessibleDescription("The existing 32-byte private key stays in this tab's memory.");
    await key.setInputFiles({name:"fixture.key",mimeType:"application/octet-stream",buffer:Buffer.alloc(32,1)});
    await expect(key).toHaveAccessibleDescription("Key loaded in this tab.");
  }finally{await context.close();await f.close();}
});

for (const width of [1440, 900, 768, 685, 390, 320]) {
  test(`onboarding stays centered with distinct portraits and correct focus at ${width}px`, async ({browser}) => {
    const f = await boardingFixture();
    const context = await browser.newContext({viewport: {width, height: width === 685 ? 734 : width > 700 ? 900 : 844}});
    try {
      const page = await context.newPage();
      await context.route("https://**", route => route.abort());
      await page.goto(f.url);
      await expect(page.locator(".environment-label")).toContainText("Mutinynet");
      await expect(page.getByRole("button", {name: "Create wallet", exact: true})).toBeVisible();
      // No environment lecture on the welcome screen: the label above says it.
      const gallery = page.locator(".welcome-personas");
      async function portraits() {
        await expect(gallery.locator("img")).toHaveCount(3);
        // Compare only public decorative artwork, without logging large data URLs.
        return gallery.locator("img").evaluateAll(async images => Promise.all(images.map(async image => {
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode((image as HTMLImageElement).src));
          return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
        })));
      }
      const welcomePortraits = await portraits();
      if (width <= 900) {
        const bounds = await gallery.boundingBox();
        expect(Math.abs(bounds!.x + bounds!.width / 2 - width / 2)).toBeLessThan(1);
      }
      await uiCapture(page, `onboarding-layout/${width}`, "arrival", true);
      await page.getByRole("button", {name: "Create wallet", exact: true}).click();
      const generated=page.getByRole("group",{name:"Recovery phrase",exact:true});
      await expect(generated).toBeFocused();
      // Twelve cells, concealed: no word and no word length reaches the screen.
      await expect(generated.locator("[data-phrase-word]")).toHaveCount(0);
      await expect(generated.locator(".phrase-cell")).toHaveCount(12);
      await expect(page.getByLabel("Choose a wallet password")).toHaveCount(0);
      expect(await portraits()).not.toEqual(welcomePortraits);
      await uiCapture(page,`onboarding-layout/${width}`,"backup-concealed",true);
      await page.getByLabel("I saved my recovery phrase").check();await page.getByRole("button",{name:"Continue",exact:true}).click();
      const passwordField=page.getByLabel("Choose a wallet password",{exact:true});
      await expect(passwordField).toBeFocused();await passwordField.fill(password);
      const createPortraits=await portraits();await uiCapture(page,`onboarding-layout/${width}`,"create",true);
      await page.getByRole("button",{name:"Back",exact:true}).click();
      await expect(generated).toBeFocused();await page.getByRole("button",{name:"Back",exact:true}).click();
      await expect(page.getByRole("button",{name:"Create wallet",exact:true})).toBeFocused();
      await page.getByRole("button",{name:"Restore wallet",exact:true}).click();
      await expect(page.getByLabel("Recovery phrase",{exact:true})).toBeFocused();await expect(passwordField).toHaveValue("");
      const restorePortraits=await portraits();expect(restorePortraits).not.toEqual(welcomePortraits);expect(restorePortraits).not.toEqual(createPortraits);
      await uiCapture(page,`onboarding-layout/${width}`,"restore",true);
      await page.getByRole("button",{name:"Back",exact:true}).click();
      await page.getByRole("button",{name:"Create wallet",exact:true}).click();
      await page.getByLabel("I saved my recovery phrase").check();await page.getByRole("button",{name:"Continue",exact:true}).click();
      await passwordField.fill(password);await page.getByRole("button",{name:"Save and open wallet",exact:true}).click();
      await page.getByRole("button", {name: "Lock wallet", exact: true}).click();
      await expect(page.getByLabel("Wallet password", {exact: true})).toBeFocused();
      expect(await portraits()).not.toEqual(restorePortraits);
      await uiCapture(page, `onboarding-layout/${width}`, "locked", true);
      await expect(page.getByRole("group", {name: "Recovery phrase", exact: true})).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(f.calls.register).toBe(0);
      expect(f.calls.submitArk).toBe(0);
      expect(f.calls.bitcoin).toBe(0);
    } finally {
      await context.close();
      await f.close();
    }
  });
}

for(const height of [600,844])test(`new wallet sessions open Home at the top; navigation retains scroll at 390×${height}`,async({browser})=>{
  const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height}});
  try{
    const page=await context.newPage();await page.goto(f.url);
    await createWallet(page);await navigate(page,"Home");
    await expect(page.locator("[data-wallet-balance]")).toContainText("0");
    await uiCapture(page,`session-scroll/${height}`,"created-home",true);
    expect(await page.evaluate(()=>scrollY)).toBe(0);
    await expect(page.locator(".shell-topbar")).toBeInViewport({ratio:1});
    const scrollable=await page.evaluate(()=>document.documentElement.scrollHeight>document.documentElement.clientHeight);
    if(scrollable){
      await page.mouse.wheel(0,80);
      await expect.poll(()=>page.evaluate(()=>scrollY)).toBeGreaterThan(0);
      const scroll=await page.evaluate(()=>scrollY);
      await navigate(page,"Settings");await navigate(page,"Home");
      expect(await page.evaluate(()=>scrollY)).toBe(scroll);
    }else{
      // The compact one-job Home layout fits this viewport exactly: there is
      // nothing to scroll, and the topbar stays fully visible without it.
      await page.mouse.wheel(0,80);
      expect(await page.evaluate(()=>scrollY)).toBe(0);
      await expect(page.locator(".shell-topbar")).toBeInViewport({ratio:1});
    }
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await unlockWallet(page);await navigate(page,"Home");
    await uiCapture(page,`session-scroll/${height}`,"unlocked-home",true);
    expect(await page.evaluate(()=>scrollY)).toBe(0);
    await expect(page.locator(".shell-topbar")).toBeInViewport({ratio:1});
    expect(f.calls.submitArk).toBe(0);expect(f.calls.register).toBe(0);
  }finally{await context.close();await f.close();}
});

test("wallet onboarding explains recovery, preserves recoverable inputs and isolates device authority",async({browser})=>{
  test.setTimeout(120000);
  const viewport=process.env.ARKET_UI_PHONE?{width:390,height:844}:{width:1440,height:900};
  const f=await boardingFixture(),a=await relayFixture(),b=await relayFixture(),original=await browser.newContext({viewport}),restored=await browser.newContext({viewport});
  try{
    const page=await original.newPage();await page.goto(f.url);
    await page.getByRole("button",{name:"Create wallet",exact:true}).waitFor();await page.keyboard.press("Tab");
    await expect(page.getByRole("link",{name:"Skip to content"})).toBeFocused();await page.keyboard.press("Enter");await expect(page.getByRole("main")).toBeFocused();
    const phrase=await createWallet(page);await configureRecovery(page,[a.url,b.url]);
    await enableSpending(page);await connectWallet(page);
    await expect(page.locator("[data-wallet-balance]")).toContainText("0");await uiCapture(page,"onboarding","connected-empty");
    await page.getByRole("button",{name:"Receive",exact:true}).click();await uiCapture(page,"onboarding","receive-click",true);
    const receive=page.getByRole("dialog",{name:"Receive Bitcoin",exact:true});
    await expect(receive.getByRole("heading",{name:"Receive Bitcoin",exact:true})).toBeFocused();
    await expect(receive.locator("[data-receive-code]")).toBeInViewport({ratio:1});await uiCapture(page,"onboarding","receive");
    await navigate(page,"Market");await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(page);await confirmOffer(page);
    await expect(page.getByRole("region",{name:"Next trade action"}).getByRole("status")).toContainText("This step needs 5,000 sats.");
    await uiCapture(page,"onboarding","insufficient-trade-funds");
    const peer=await restored.newPage();await peer.goto(f.url);await restoreWallet(peer,phrase);await configureRecovery(peer,[a.url,b.url]);
    await openSettingsSection(peer,"recovery");
    await peer.getByRole("button",{name:"Check again",exact:true}).click();
    await expect(peer.getByText("Another device may control these saved operations. Check before enabling this device.",{exact:true})).toBeVisible();
    await expect(peer.getByRole("button",{name:"Enable saved-operation access",exact:true})).toHaveCount(0);
    await uiCapture(peer,"settings","another-device");
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();await uiCapture(page,"onboarding","locked");
    await page.getByLabel("Wallet password",{exact:true}).fill("incorrect-device-password");await page.getByRole("button",{name:"Unlock wallet",exact:true}).click();
    await expect(page.getByRole("alert")).toBeVisible();await uiCapture(page,"onboarding","wrong-password");
    await unlockWallet(page);await navigate(page,"Home");await expect(page.getByRole("region",{name:"Ark wallet",exact:true})).toBeVisible();
    await uiCapture(page,"onboarding","reopened");await uiReflow(page,"onboarding","wallet-reflow");
    expect(f.calls.register).toBe(0);expect(f.calls.submitArk).toBe(0);expect(password.length).toBeGreaterThanOrEqual(12);
  }finally{await original.close();await restored.close();await f.close();await a.close();await b.close();}
});

for(const width of [390,320])test(`Receive opens in the actual ${width}px phone viewport and SDK updates preserve focus`,async({browser})=>{
  const f=await boardingFixture(),context=await browser.newContext({viewport:{width,height:844},isMobile:true,hasTouch:true});
  try{
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
    const receive=page.getByRole("button",{name:"Receive",exact:true});await receive.tap();await uiCapture(page,`receive/${width}`,"receive-tap",true);
    const dialog=page.getByRole("dialog",{name:"Receive Bitcoin",exact:true}),copy=dialog.getByRole("button",{name:"Copy address",exact:true});
    await expect(dialog).toHaveAccessibleDescription("Use the same network as the wallet sending to you.");
    await expect(dialog.getByRole("banner")).toHaveCount(0);
    await expect(dialog.getByText("Other formats",{exact:true})).toBeVisible();
    await expect(dialog.getByRole("heading",{name:"Receive Bitcoin",exact:true})).toBeFocused();await expect(dialog.locator("[data-receive-code]")).toBeInViewport({ratio:1});await expect(copy).toBeInViewport({ratio:1});
    const bounds=await dialog.boundingBox(),button=await copy.boundingBox();expect(button!.y+button!.height).toBeLessThanOrEqual(Math.min(844,bounds!.y+bounds!.height));
    await uiCapture(page,`receive/${width}`,"receive-ready",true);
    const address=(await dialog.locator("[data-receive-code]").textContent())!;await copy.focus();const scroll=await page.evaluate(()=>scrollY);
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    await expect(copy).toBeFocused();expect(await page.evaluate(()=>scrollY)).toBe(scroll);
    await page.keyboard.press("Escape");await expect(dialog).not.toBeVisible();await expect(receive).toBeFocused();
    await page.keyboard.press("Enter");await expect(dialog).toBeVisible();await expect(dialog.getByRole("heading",{name:"Receive Bitcoin",exact:true})).toBeFocused();
    // Explicit Receive enables SDK Bitcoin observation and background capture;
    // these focus/scroll checks must not dispatch any financial effect.
    expect(f.calls.register).toBe(0);expect(f.calls.submitArk).toBe(0);expect(f.calls.bitcoinBroadcast).toBe(0);
  }finally{await context.close();await f.close();}
});

for (const [width, reducedMotion] of [[1440, "no-preference"], [390, "no-preference"], [390, "reduce"]] as const) {
  test(`motion preserves keyboard, mounted drafts and immediate secret dismissal: ${width}, ${reducedMotion}`, async ({ browser }) => {
    const f = await boardingFixture(), a = await relayFixture(), b = await relayFixture();
    const context = await browser.newContext({ viewport: { width, height: width === 1440 ? 900 : 844 }, reducedMotion });
    try {
      const page = await context.newPage();
      await page.goto(f.url);
      if (reducedMotion === "reduce") {
        await expect(page.locator(".welcome-personas img")).toHaveCount(3);
        for (const control of ["Create wallet", "Back", "Restore wallet"]) {
          await page.getByRole("button", {name: control, exact: true}).click();
          expect(await page.locator(".onboarding-grid").evaluate(element => element.getAnimations({subtree: true})
            .some(animation => Number(animation.effect?.getComputedTiming().duration) > 1))).toBe(false);
        }
        await page.getByRole("button", {name: "Back", exact: true}).click();
      }
      await createWallet(page);
      await configureRecovery(page, [a.url, b.url]);
      await enableSpending(page);
      await connectWallet(page);
      await page.getByRole("button", { name: "Receive", exact: true }).click();
      const receive = page.getByRole("dialog", { name: "Receive Bitcoin", exact: true });
      await expect(receive.getByRole("heading", { name: "Receive Bitcoin", exact: true })).toBeFocused();
      if (reducedMotion === "reduce") {
        expect(await receive.evaluate(element => element.getAnimations({ subtree: true })
          .some(animation => Number(animation.effect?.getComputedTiming().duration) > 1))).toBe(false);
      }
      const address = (await receive.locator("[data-receive-code]").textContent())!;
      await f.fundVirtual(ArkAddress.decode(address).pkScript, 42000);
      await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
      await receive.getByText("Other formats",{exact:true}).click();
      const ark = receive.getByRole("tab", { name: "Ark", exact: true });
      await ark.focus();
      await page.keyboard.press("ArrowRight");
      await expect(receive.getByRole("tab", { name: "Bitcoin", exact: true })).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(ark).toBeFocused();
      await expect(ark).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("Escape");
      await expect(receive).not.toBeVisible();
      // The rapid Bitcoin→Ark switch can leave receiving setup pending. If its
      // opener is disabled, closing must focus main instead of losing focus.
      await expect.poll(() => page.evaluate(() =>
        document.activeElement === document.querySelector("main") ||
        document.activeElement?.textContent?.trim() === "Receive",
      )).toBe(true);

      await page.getByRole("button", { name: "Send", exact: true }).click();
      const send = page.getByRole("dialog", { name: "Send Bitcoin", exact: true });
      const recipient = send.getByLabel("Recipient", { exact: true });
      await expect(recipient).toBeFocused();
      await recipient.fill(address);
      const amount = send.getByLabel("Amount in sats", { exact: true });
      await amount.fill("1000");
      const mountedAmount = await amount.elementHandle();
      await f.fundVirtual(ArkAddress.decode(address).pkScript, 1000);
      await expect(page.locator("[data-wallet-balance]")).toContainText("43,000");
      await expect(amount).toBeFocused();
      expect(await amount.evaluate((element, original) => element === original, mountedAmount)).toBe(true);
      await expect(amount).toHaveValue("1000");
      await page.keyboard.press("Escape");
      await expect(send).not.toBeVisible();

      await navigate(page, "Settings");
      await openSettingsSection(page,"recovery");
      const disclosure = page.locator("summary").filter({hasText:"Device and saved-operation details"}).locator("..");
      const summary = disclosure.locator("summary");
      const content = disclosure.locator(".disclosure-content");
      const mountedContent = await content.elementHandle();
      await summary.click();
      await expect(content).toBeVisible();
      if (reducedMotion === "reduce") {
        expect(await disclosure.evaluate(element => getComputedStyle(element, "::details-content").transitionDuration)).toBe("0s");
      }
      await summary.press("Enter");
      await expect(content).not.toBeVisible();
      await summary.press("Enter");
      await expect(content).toBeVisible();
      expect(await content.evaluate((element, original) => element === original, mountedContent)).toBe(true);
      await navigate(page, "Market");
      await navigate(page, "Home");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(amount).toHaveValue("1000");
      await expect(recipient).toHaveValue(address);
      await page.keyboard.press("Escape");

      await navigate(page, "Settings");
      await openSettingsSection(page,"recovery");
      await page.getByRole("button", { name: "View recovery phrase", exact: false }).click();
      const secret = page.getByRole("dialog", { name: "Recovery phrase", exact: true });
      await secret.getByLabel("Wallet password", { exact: true }).fill(password);
      await secret.getByRole("button", { name: "Reveal recovery phrase", exact: true }).click();
      await expect(secret.locator("[data-phrase-word]")).toHaveCount(0);
      await secret.getByRole("button", { name: "Lock wallet", exact: true }).click();
      await expect(secret).toHaveCount(0);
      await expect(page.getByLabel("Wallet password", { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(f.calls.register).toBe(0);
      expect(f.calls.submitArk).toBe(0);
      expect(f.calls.bitcoinBroadcast).toBe(0);
    } finally {
      await context.close();
      await f.close();
      await a.close();
      await b.close();
    }
  });
}

test("network badge follows the descriptor and retries an unknown network", async ({ page }) => {
  let network = "unknown";
  await page.route("**/service.json", route => route.fulfill({ json: { network } }));
  await page.goto("/");
  const retry = page.getByRole("button", { name: "Network not verified. Retry network check" });
  await expect(retry).toBeVisible();
  network = "mutinynet";
  await retry.click();
  await expect(page.locator(".environment-label")).toHaveText("Mutinynet");
  network = "mainnet";
  await page.reload();
  await expect(page.locator(".environment-label")).toHaveText("Mainnet");
  await page.goto("/#admin");
  await page.reload();
  await expect(page.locator(".environment-label")).toHaveText("Administration · Mainnet");
});
