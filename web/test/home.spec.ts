import {confirmOffer,prepareOfferReview} from "./helpers";
import { test, expect } from "@playwright/test";
import { ArkAddress } from "@arkade-os/sdk";
import { boardingFixture } from "./boarding-fixture";
import { createWallet, navigate, unlockWallet } from "./helpers";
import { uiCapture, uiReflow } from "./ui-review";

for (const width of [1689, 768, 390]) test(`Home keeps wallet history in Activity and opens market actions at ${width}px`, async ({browser}) => {
  test.setTimeout(90000);
  const f=await boardingFixture(),context=await browser.newContext({viewport:{width,height:width===390?844:900},reducedMotion:"reduce"});
  await context.route("https://**",route=>route.abort());
  const page=await context.newPage(),errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
  try {
    await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
    await expect(page.getByRole("button",{name:"Refresh balance",exact:true})).toHaveCount(0);
    await expect(page.getByRole("button",{name:"Open settings for this wallet",exact:true})).toHaveCount(0);
    // Home is a wallet and a waiting list, not a ledger: no payments and no
    // live contracts on an empty account.
    await expect(page.getByRole("region",{name:"Trade in progress",exact:true})).toHaveCount(0);
    await expect(page.getByRole("region",{name:"Wallet activity",exact:true})).toHaveCount(0);
    await expect(page.getByRole("heading",{name:"Recent activity",exact:true})).toHaveCount(0);
    await expect(page.locator(".wallet-security-line")).toHaveCount(0);
    const wallet=page.getByRole("region",{name:"Ark wallet",exact:true});
    const marketplace=page.getByRole("region",{name:"Marketplace",exact:true});
    await expect(wallet.getByRole("heading",{level:1})).toBeVisible();
    await expect(marketplace).toBeInViewport({ratio:1});
    const balanceBounds=(await wallet.boundingBox())!;
    const marketBounds=(await marketplace.boundingBox())!;
    expect(marketBounds.x).toBe(balanceBounds.x);
    expect(marketBounds.width).toBe(balanceBounds.width);
    expect(marketBounds.y).toBeGreaterThan(balanceBounds.y+balanceBounds.height);
    if(width===1689){
      const sidebar=(await page.getByRole("complementary").filter({has:page.getByRole("navigation",{name:"Main navigation"})}).boundingBox())!;
      const leftGutter=balanceBounds.x-(sidebar.x+sidebar.width);
      const rightGutter=width-(marketBounds.x+marketBounds.width);
      expect(Math.abs(leftGutter-rightGutter)).toBeLessThanOrEqual(1);
    }
    await uiCapture(page,`home/${width}`,"empty",true);
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    const address=(await page.locator("[data-receive-code]").textContent())!;
    await page.keyboard.press("Escape");
    for(let i=0;i<6;i++)await f.fundVirtual(ArkAddress.decode(address).pkScript,10000+i*1000);
    await expect(page.locator("[data-wallet-total]")).toContainText("75,000");
    const amountCenter=await wallet.locator("[data-wallet-total]").evaluate(element=>{
      const range=document.createRange();
      range.selectNodeContents(element);
      const bounds=range.getBoundingClientRect();
      return bounds.left+bounds.width/2;
    });
    const sendBounds=(await wallet.getByRole("button",{name:"Send",exact:true}).boundingBox())!;
    const receiveBounds=(await wallet.getByRole("button",{name:"Receive",exact:true}).boundingBox())!;
    expect(Math.abs(amountCenter-(sendBounds.x+receiveBounds.x+receiveBounds.width)/2)).toBeLessThanOrEqual(1);
    const createOffer=marketplace.getByRole("button",{name:"Create offer",exact:true});
    await expect(createOffer).toHaveCSS("border-top-color","rgb(105, 105, 115)");
    await uiCapture(page,`home/${width}`,"funded",true);
    for(const [direction,peer] of [["Buy","seller"],["Sell","buyer"]]){
      const entry=marketplace.getByRole("button",{name:`${direction} Bitcoin`,exact:true});
      await expect(entry).toBeInViewport({ratio:1});
      await expect(entry).toHaveAccessibleDescription(`Find a ${peer}`);
      await entry.click();
      await expect(page.getByRole("group",{name:"Trade direction"}).getByRole("button",{name:`${direction} BTC`,exact:true})).toHaveAttribute("aria-pressed","true");
      await navigate(page,"Home");
    }
    // Six movements stay off Home: they belong to Activity's own page.
    await navigate(page,"Activity");
    await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    const activity=page.getByRole("region",{name:"Wallet activity"});
    await expect(activity.locator("[data-wallet-activity-id]")).toHaveCount(6);
    await expect(activity.locator('[data-direction="in"] > svg').first()).toHaveCSS("color","rgb(162, 217, 178)");
    await uiCapture(page,`activity/${width}`,"funded-history",true);
    await activity.getByRole("button",{name:"View receipt",exact:true}).first().click();
    await expect(page.getByRole("dialog",{name:"Bitcoin received",exact:true})).toBeVisible();
    await page.keyboard.press("Escape");
    await navigate(page,"Home");
    await createOffer.click();
    const offer=page.getByRole("dialog",{name:"Create an offer",exact:true});
    await prepareOfferReview(page);await confirmOffer(page);
    await expect(page.getByRole("complementary",{name:"Trade room"})).toBeVisible();
    await expect(page.getByRole("button",{name:"Lock 5,000 sats and publish offer",exact:true})).toBeVisible();
    // Creating the offer lands in its own trade space, and Home stays a wallet.
    await expect(page.getByRole("navigation",{name:"Main navigation"}).getByRole("button",{name:"Trades",exact:true})).toBeVisible();
    await navigate(page,"Home");
    // An unmatched offer is not work in progress, so Home says nothing about it.
    await expect(page.getByRole("region",{name:"Trade in progress",exact:true})).toHaveCount(0);
    for(let i=0;i<5;i++){
      await page.getByRole("button",{name:"Create offer",exact:true}).click();
      await prepareOfferReview(page);
      await confirmOffer(page);
      await expect(page.getByRole("button",{name:"Lock 5,000 sats and publish offer",exact:true})).toBeVisible();
      await navigate(page,"Home");
    }
    await uiCapture(page,`home/${width}`,"listed-offers",true);
    await page.evaluate(()=>scrollTo(0,0));await uiCapture(page,`home/${width}`,"top",true);
    // The live contracts live on their own page, one focused room each.
    await navigate(page,"Trades");
    const tradesNav=page.getByRole("navigation",{name:"Main navigation"}).getByRole("button",{name:"Trades",exact:true});
    const tradeCount=tradesNav.locator(".nav-count");
    await expect(tradeCount).toHaveText("6");
    if(width===390){
      const countBounds=(await tradeCount.boundingBox())!;
      const iconBounds=(await tradesNav.locator("svg").boundingBox())!;
      expect(countBounds.y).toBeLessThan(iconBounds.y+iconBounds.height);
      await expect(tradeCount).toBeInViewport({ratio:1});
    }
    // The just-created trade opens in its own focused space.
    await expect(page.getByRole("complementary",{name:"Trade room"})).toBeVisible();
    await expect(page.locator(".trade-index-host")).toBeHidden();
    await uiCapture(page,`home/${width}`,"trade-space",true);
    await page.getByRole("button",{name:"Back to your trades",exact:true}).click();
    await expect(page.locator(".trade-index-host")).toBeVisible();
    await expect(page.locator(".trade-index [data-owned-offer]")).toHaveCount(6);
    await page.locator(".trade-index [data-owned-offer]").first().getByRole("button",{name:"Continue",exact:true}).click();
    await expect(page.getByRole("complementary",{name:"Trade room"})).toBeVisible();
    await expect(page.locator(".trade-index-host")).toBeHidden();
    await navigate(page,"Home");await uiReflow(page,`home/${width}`,"reflow");
    expect(f.calls.submitArk).toBe(0);expect(f.calls.register).toBe(0);expect(errors).toEqual([]);
  } finally {await context.close();await f.close();}
});

test("Home shows the saved balance during a held SDK read and refreshes in place",async({browser})=>{
  test.setTimeout(60000);
  const f=await boardingFixture(),context=await browser.newContext({viewport:{width:1440,height:900}});
  await context.route("https://**",route=>route.abort());
  let held:ReturnType<typeof f.holdVtxoReadAfter>|undefined;
  try {
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);
    await navigate(page,"Home");
    await expect(page.locator("[data-wallet-total]")).toHaveText(/^0\s*sats$/);
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    const address=(await page.locator("[data-receive-code]").textContent())!;
    await page.keyboard.press("Escape");
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
    held=f.holdVtxoReadAfter(0);
    await page.getByLabel("Wallet password",{exact:true}).fill((await import("./helpers")).password);
    await page.getByRole("button",{name:"Unlock wallet",exact:true}).click();await held.entered;
    await expect(page.locator("[data-wallet-total]")).toHaveText(/^0\s*sats$/);
    await expect(page.locator(".wallet-security-line")).toHaveCount(0);
    await expect(page.getByRole("button",{name:"Receive",exact:true})).toBeEnabled();
    held.release();held=undefined;
    await expect(page.locator("[data-wallet-total]")).toHaveText(/^42,000\s*sats$/);
    await expect(page.getByRole("status",{name:"Checking wallet balance"})).toHaveCount(0);
    await uiCapture(page,"home/loading","resolved",true);
    await navigate(page,"Activity");
    await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    const activity=page.getByRole("region",{name:"Wallet activity"});
    await expect(activity.locator("[data-wallet-activity-id]")).toContainText("42,000");
    await expect.poll(()=>page.evaluate(async()=>{
      const db=await new Promise<IDBDatabase>((resolve,reject)=>{const open=indexedDB.open("arket.v2.vault");open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
      try{return await new Promise<boolean>((resolve,reject)=>{
        const range=IDBKeyRange.bound("secret:settings:cached-activity:","secret:settings:cached-activity:\uffff");
        const read=db.transaction("vault").objectStore("vault").openKeyCursor(range);
        read.onsuccess=()=>resolve(!!read.result);read.onerror=()=>reject(read.error);
      });}finally{db.close();}
    })).toBe(true);
    await page.close();
    held=f.holdVtxoReadAfter(0);
    const reopened=await context.newPage();await reopened.goto(f.url);
    await navigate(reopened,"Activity");await reopened.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    await expect(reopened.getByRole("region",{name:"Wallet activity"}).locator("[data-wallet-activity-id]")).toContainText("42,000");
    held.release();held=undefined;
    expect(f.calls.submitArk+f.calls.register).toBe(0);
  } finally {held?.release();await context.close();await f.close();}
});

test("Home keeps one action hierarchy and explains the empty wallet once", async ({ browser }) => {
  const f = await boardingFixture();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  await context.route("https://**", route => route.abort());
  const page = await context.newPage();
  try {
    await page.goto(f.url); await createWallet(page); await navigate(page, "Home");
    const home = page.locator(".wallet-overview");
    // The wallet payment action is the only filled control on Home.
    await expect(home.locator(".button-primary")).toHaveCount(1);
    // Home states numbers, not explainers: no deposit lecture, no help badges.
    // The full deposit and dispute terms live in the offer review and lock dialog.
    await expect(home.getByText(/refundable deposit/)).toHaveCount(0);
    await expect(home.locator(".help-trigger")).toHaveCount(0);
    await expect(home.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    // No primer lecture: the empty caption alone states the next step.
    await expect(page.getByRole("region", { name: "Three ways money moves here" })).toHaveCount(0);
    await expect(home.getByText("Your wallet is empty. Receive test Bitcoin to get started.")).toBeVisible();
    await uiCapture(page, "home/hierarchy", "empty", true);
    await page.getByRole("button", { name: "Receive", exact: true }).click();
    const address = (await page.locator("[data-receive-code]").textContent())!;
    await page.keyboard.press("Escape");
    await f.fundVirtual(ArkAddress.decode(address).pkScript, 10000);
    await expect(page.locator("[data-wallet-total]")).toContainText("10,000");
    await expect(home.getByText("Your wallet is empty. Receive test Bitcoin to get started.")).toHaveCount(0);
    await expect(home.locator(".button-primary")).toHaveCount(1);
  } finally { await context.close(); await f.close(); }
});
