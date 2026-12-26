import {
  receiveArkAddress,createWallet,configureRecovery,restoreWallet,unlockWallet,password,connectWallet,
  enableSpending,readRecoveryPhrase,
} from "./helpers";
import {confirmOffer,prepareOfferReview,navigate,openSettingsSection,enterRestorePhrase} from "../../scripts/live-browser";
import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {uiCapture,uiReflow} from "./ui-review";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {generateMnemonic} from "@scure/bip39";
import {wordlist} from "@scure/bip39/wordlists/english.js";

test("numbered recovery fields show a whole word on narrow screens", async ({page}) => {
  await page.goto("/");
  const button = (name:string) => page.getByRole("button", {name,exact:true});
  await button("Restore wallet").click();
  await button("Restore an Arket account").click();
  await button("Show words").click();
  const field = page.getByLabel("Word 12", {exact:true});
  const widest = await field.evaluate(async (input, dictionary) => {
    await document.fonts.ready;
    const style = getComputedStyle(input);
    const context = document.createElement("canvas").getContext("2d")!;
    context.font = style.fontWeight+" "+style.fontSize+" "+style.fontFamily;
    return dictionary.reduce((a,b) => context.measureText(a).width >= context.measureText(b).width ? a : b);
  }, wordlist);
  await field.fill(widest);
  for (const width of [320,360,375,385,390,400,420]) {
    await page.setViewportSize({width,height:844});
    expect(await field.evaluate(el => el.scrollWidth <= el.clientWidth), `Word at ${width}px`).toBe(true);
  }
});

test("restore distinguishes a misspelled word from an invalid checksum and preserves the concealed draft", async ({ page }) => {
  await page.goto("/");
  const button = (name: string) => page.getByRole("button", {name,exact:true});
  const word = (index: number) => page.getByLabel(`Word ${index}`, {exact:true});
  const error = page.getByRole("alert");
  await button("Restore wallet").click();
  await button("Import an ordinary wallet").click();
  await expect(button("Continue with import")).toBeDisabled();
  await button("Restore an Arket account").click();
  await expect(word(1)).toBeFocused();
  const invalid = Array(12).fill("abandon");
  invalid[6] = "invalidword";
  await word(1).fill(invalid.join(" "));
  await expect(error).toContainText("Word 7");
  await expect(word(7)).toBeFocused();
  await expect(word(7)).toHaveAttribute("aria-invalid","true");
  await word(7).fill("abandon");
  await button("Continue").click();
  await expect(error).toContainText("checksum");
  await expect(page.locator('[aria-invalid="true"]')).toHaveCount(0);
  const phrase = generateMnemonic(wordlist,256);
  await word(1).evaluate((field, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain",value.toUpperCase().split(" ").join("\n"));
    field.dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}));
  },phrase);
  await expect(page.getByLabel("Phrase length")).toHaveValue("24");
  await expect(word(24)).toHaveAttribute("type","password");
  await page.getByLabel("Phrase length").selectOption("12");
  await expect(error).toContainText("before shortening");
  await expect(page.getByLabel("Phrase length")).toHaveValue("24");
  await button("Continue").click();
  await expect(word(1)).toHaveCount(0);
  const field = page.getByLabel("Choose a wallet password",{exact:true});
  await field.fill(password);
  await button("Back").click();
  await expect(word(1)).toHaveAttribute("type","password");
  await button("Continue").click();
  await expect(field).toHaveValue("");
  await button("Back").click();
  await button("Back").click();
  await button("Import an ordinary wallet").click();
  await expect(button("Continue with import")).toBeDisabled();
});

test("security guidance describes its focused field without becoming its name",async({browser})=>{
  const f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage();
  try{
    await page.goto(f.url);
    await page.getByRole("button",{name:"Create wallet",exact:true}).click();
    const draft = await readRecoveryPhrase(page);
    await page.getByLabel("I saved my recovery phrase").check();await page.getByRole("button",{name:"Continue",exact:true}).click();
    const passwordField=page.getByLabel("Choose a wallet password",{exact:true});
    await expect(passwordField).toHaveAccessibleName("Choose a wallet password");
    const passwordHint="At least 12 characters. This password unlocks your wallet in this browser. Restore with your recovery phrase.";
    await expect(passwordField).toHaveAccessibleDescription(passwordHint);
    await page.getByRole("button",{name:"Back",exact:true}).click();
    await page.getByRole("button",{name:"Back",exact:true}).click();
    await page.getByRole("button",{name:"Restore wallet",exact:true}).click();
    await enterRestorePhrase(page, draft);
    await expect(passwordField).toHaveAccessibleDescription(passwordHint);
    await page.goto(f.adminURL);
    await expect(page.getByRole("button",{name:"Show Nostr Connect QR code"})).toBeVisible();
    await expect(page.locator('input[type="file"]')).toHaveCount(0);
  }finally{await context.close();await f.close();}
});

for (const width of [1440, 900, 768, 685, 667, 390, 320]) {
  test(`onboarding reserves illustrations for welcome and unlock and moves focus at ${width}px`, async ({browser}) => {
    const f = await boardingFixture();
    const context = await browser.newContext({viewport: {width, height: width === 667 ? 375 : width === 685 ? 734 : width > 700 ? 900 : 844}});
    try {
      const page = await context.newPage();
      await context.route("https://**", route => route.abort());
      await page.goto(f.url);
      await expect(page.locator(".environment-label")).toContainText("Mutinynet");
      await expect(page.getByRole("button", {name: "Create wallet", exact: true})).toBeVisible();
      const picture = page.locator(".setup-picture img");
      await expect(picture).toHaveAttribute("src", "/assets/brand/cover.webp");
      await expect.poll(() => picture.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      await expect(page.getByRole("button", {name:"Restore wallet",exact:true})).toBeInViewport({ratio:1});
      await uiCapture(page, `onboarding-layout/${width}`, "arrival", true);
      await page.getByRole("button", {name: "Create wallet", exact: true}).click();
      const generated=page.getByRole("group",{name:"Recovery phrase",exact:true});
      await expect(generated).toBeFocused();
      // Twelve cells, concealed: no word and no word length reaches the screen.
      await expect(generated.locator("[data-phrase-word]")).toHaveCount(0);
      await expect(generated.locator(".phrase-cell")).toHaveCount(12);
      await expect(page.getByLabel("Choose a wallet password")).toHaveCount(0);
      await expect(picture).toHaveCount(0);
      await expect(page.getByRole("button",{name:"Show phrase",exact:true})).toBeInViewport({ratio:1});
      await uiCapture(page,`onboarding-layout/${width}`,"backup-concealed",true);
      await page.getByLabel("I saved my recovery phrase").check();await page.getByRole("button",{name:"Continue",exact:true}).click();
      const passwordField=page.getByLabel("Choose a wallet password",{exact:true});
      await expect(passwordField).toBeFocused();await passwordField.fill(password);
      await expect(picture).toHaveCount(0);await uiCapture(page,`onboarding-layout/${width}`,"create",true);
      await page.getByRole("button",{name:"Back",exact:true}).click();
      await expect(generated).toBeFocused();await page.getByRole("button",{name:"Back",exact:true}).click();
      await expect(page.getByRole("button",{name:"Create wallet",exact:true})).toBeFocused();
      await page.getByRole("button",{name:"Restore wallet",exact:true}).click();
      await expect(page.getByRole("button",{name:"Restore an Arket account",exact:true})).toBeFocused();
      await expect(passwordField).toHaveCount(0);
      await expect(picture).toHaveCount(0);
      await uiCapture(page,`onboarding-layout/${width}`,"restore",true);
      await page.getByRole("button",{name:"Back",exact:true}).click();
      await page.getByRole("button",{name:"Create wallet",exact:true}).click();
      await page.getByLabel("I saved my recovery phrase").check();await page.getByRole("button",{name:"Continue",exact:true}).click();
      await passwordField.fill(password);await page.getByRole("button",{name:"Save and open wallet",exact:true}).click();
      await page.getByRole("button", {name: "Lock wallet", exact: true}).click();
      await expect(page.getByLabel("Wallet password", {exact: true})).toBeFocused();
      await expect(picture).toHaveAttribute("src", "/assets/brand/boat.webp");
      await expect.poll(() => picture.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      await expect(page.getByRole("button",{name:"Unlock wallet",exact:true})).toBeInViewport({ratio:1});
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
    await expect(page.getByRole("region",{name:"Next trade action"}).getByRole("status")).toContainText("You need 5,000 more sats to publish this offer.");
    await uiCapture(page,"onboarding","insufficient-trade-funds");
    await page.getByRole("button",{name:"Receive 5,000 sats",exact:true}).click();
    await expect(receive.locator("[data-receive-code]")).toContainText("amount=0.00005000");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button",{name:"Receive 5,000 sats",exact:true})).toBeFocused();
    const peer=await restored.newPage();await peer.goto(f.url);await restoreWallet(peer,phrase);await configureRecovery(peer,[a.url,b.url]);
    await openSettingsSection(peer,"advanced");
    await peer.getByRole("button",{name:"Check again",exact:true}).click();
    await expect(peer.getByText("Another device has exit access.",{exact:true})).toBeVisible();
    await expect(peer.getByRole("button",{name:"Enable exit access",exact:true})).toHaveCount(0);
    await uiCapture(peer,"settings","another-device");
    await navigate(peer,"Home");
    const restoredNotice=peer.locator(".restore-arrival");
    await expect(restoredNotice.getByRole("status")).toHaveText("Wallet restored",{timeout:30000});
    await expect(restoredNotice.locator("img,svg:not(button svg)")).toHaveCount(0);
    await restoredNotice.getByRole("button",{name:"Dismiss"}).click();
    await expect(restoredNotice).toHaveCount(0);
    await restored.setOffline(true);
    const offline=peer.getByRole("status").filter({hasText:"You’re offline."});
    await expect(offline).toBeVisible();
    await restored.setOffline(false);
    await expect(offline).toHaveCount(0);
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
    const dialog=page.getByRole("dialog",{name:"Receive Bitcoin",exact:true}),copy=dialog.getByRole("button",{name:"Copy payment request",exact:true});
    await expect(dialog.getByText("Scan or share to receive bitcoin onchain or via Arkade.")).toBeVisible();
    await expect(dialog.getByRole("banner")).toHaveCount(0);
    await expect(dialog.locator("summary").filter({hasText:"Arkade"})).toBeVisible();
    await expect(dialog.getByRole("heading",{name:"Receive Bitcoin",exact:true})).toBeFocused();await expect(dialog.locator("[data-receive-code]")).toBeInViewport({ratio:1});await expect(copy).toBeInViewport({ratio:1});
    const bounds=await dialog.boundingBox(),button=await copy.boundingBox();expect(button!.y+button!.height).toBeLessThanOrEqual(Math.min(844,bounds!.y+bounds!.height));
    await uiCapture(page,`receive/${width}`,"receive-ready",true);
    const enlarge=dialog.getByRole("button",{name:"Enlarge QR code"});
    for(const viewport of [{width,height:844},{width:568,height:width}]){
      await page.setViewportSize(viewport);
      const normal=await dialog.locator(".payment-qr").boundingBox();
      await enlarge.tap();
      const zoom=page.getByRole("dialog",{name:"Receive QR code"});
      const code=zoom.getByRole("img",{name:"Receive payment request QR code"});
      await expect(code).toBeInViewport({ratio:1});
      expect((await code.boundingBox())!.width).toBeGreaterThan(normal!.width);
      await zoom.getByRole("button",{name:"Close Receive QR code"}).tap();
      await expect(enlarge).toBeFocused();
    }
    await page.setViewportSize({width,height:844});
    const address=receiveArkAddress((await dialog.locator("[data-receive-code]").textContent())!);await copy.focus();const scroll=await page.evaluate(()=>scrollY);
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
        await expect(page.locator(".setup-picture img")).toBeVisible();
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
      const address = receiveArkAddress((await receive.locator("[data-receive-code]").textContent())!);
      await f.fundVirtual(ArkAddress.decode(address).pkScript, 42000);
      await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
      await receive.locator("summary").filter({hasText:"Arkade"}).click();
      const ark = receive.getByRole("tab", { name: "Ark", exact: true });
      await ark.click();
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
      await openSettingsSection(page,"advanced");
      const disclosure = page.locator("summary").filter({hasText:"Exit access details"}).locator("..");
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
  await expect(page.locator(".environment-label")).toHaveCount(0);
  await page.goto(process.env.ARKET_TEST_ADMIN_URL!);
  await expect(page.getByRole("heading",{name:"Administration",exact:true})).toBeVisible();
  await expect(page.locator(".environment-label")).toHaveCount(0);
});
