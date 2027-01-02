import {expectPublished,receiveArkAddress,connectWallet,createWallet,password} from "./helpers";
import {confirmFundedTake,confirmOffer,confirmTradeAction,prepareOfferReview,reviewFundedTake,navigate,openSavedTrade} from "../../scripts/live-browser";
import { test, expect } from "@playwright/test";
import { ArkAddress } from "@arkade-os/sdk";
import { boardingFixture } from "./boarding-fixture";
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
    const tradesNav=page.getByRole("navigation",{name:"Main navigation"}).getByRole("button",{name:"Your trades",exact:true});
    const tradesSummary=page.getByRole("region",{name:"Your trades",exact:true});
    await expect(tradesNav).toBeVisible();
    await expect(tradesNav.locator(".nav-count")).toHaveCount(0);
    await expect(tradesSummary).toHaveCount(0);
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
      const leftGutter=balanceBounds.x;
      const rightGutter=width-(marketBounds.x+marketBounds.width);
      expect(Math.abs(leftGutter-rightGutter)).toBeLessThanOrEqual(1);
    }
    const bar=page.getByRole("navigation",{name:"Main navigation"});
    const barBox=(await bar.boundingBox())!;
    expect(barBox.y).toBeGreaterThanOrEqual(marketBounds.y+marketBounds.height);
    expect(barBox.width).toBeGreaterThan(barBox.height);
    await expect(wallet.getByRole("button",{name:/QR/})).toHaveCount(0);
    await uiCapture(page,`home/${width}`,"empty",true);
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
    await page.keyboard.press("Escape");
    for(let i=0;i<6;i++)await f.fundVirtual(ArkAddress.decode(address).pkScript,10000+i*1000);
    await expect(page.locator("[data-wallet-total]")).toContainText("75,000");
    const amount = wallet.locator("[data-wallet-total]");
    const picture = wallet.locator('[data-illustrated="true"]');
    await expect(picture).toBeVisible();
    const amountText = await amount.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().toJSON();
    });
    const artwork = (await picture.locator(".ark-water").boundingBox())!;
    expect(amountText.left).toBeGreaterThan(artwork.x);
    expect(amountText.right).toBeLessThan(artwork.x + artwork.width * .58);
    await page.emulateMedia({reducedMotion:"no-preference"});
    const boat=wallet.locator(".ark-water img");
    await expect.poll(()=>boat.evaluate(image=>(image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await page.mouse.move(0,0);
    await picture.hover();
    const movement=()=>picture.evaluate(el=>el.getAnimations({subtree:true}).map(a=>(a as CSSAnimation).animationName));
    expect(await movement()).toEqual(expect.arrayContaining(["lantern","reflection"]));
    await page.emulateMedia({reducedMotion:"reduce"});
    expect(await movement()).not.toContain("lantern");
    await expect(wallet.getByRole("button",{name:"Receive",exact:true})).toHaveCount(1);
    const send = wallet.getByRole("button",{name:"Send",exact:true});
    const receive = wallet.getByRole("button",{name:"Receive",exact:true});
    const sendOffset = async () => (await send.boundingBox())!.y - (await wallet.boundingBox())!.y;
    const beforeOffer = await sendOffset();
    await expect(send).toHaveClass(/button-primary/);
    expect((await send.boundingBox())!.width).toBeCloseTo((await receive.boundingBox())!.width, 0);
    const eye=wallet.getByRole("button",{name:"Hide amounts on Home"});
    const card=(await wallet.locator(".balance-scene").boundingBox())!;
    const toggle=(await eye.boundingBox())!;
    expect(toggle.width).toBeGreaterThanOrEqual(44);
    expect(toggle.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(toggle.y-card.y)).toBeLessThanOrEqual(8);
    expect(Math.abs(toggle.x+toggle.width-card.x-card.width)).toBeLessThanOrEqual(8);
    await eye.click();
    await expect(amount).toHaveText("•••••sats");
    expect(await wallet.getByRole("button",{name:"Show amounts on Home"}).boundingBox()).toEqual(toggle);
    await wallet.getByRole("button",{name:"Show amounts on Home"}).click();
    await expect(amount).toContainText("75,000");
    const createOffer=marketplace.getByRole("button",{name:"Create offer",exact:true});
    await expect(createOffer).toHaveCSS("border-top-color","rgb(105, 105, 115)");
    await uiCapture(page,`home/${width}`,"funded",true);
    for(const [direction,peer] of [["Buy","seller"],["Sell","buyer"]]){
      const entry=marketplace.getByRole("button",{name:`${direction} Bitcoin`,exact:true});
      await expect(entry).toBeInViewport({ratio:1});
      await expect(entry).toHaveAccessibleDescription(`Find a ${peer}`);
      await entry.click();
      await expect(page.getByRole("group",{name:"Trade direction"}).getByRole("button",{name:`${direction} BTC`,exact:true})).toHaveAttribute("aria-pressed","true");
      if(direction==="Buy"){
        const header=page.locator("header.page-title[data-market]");
        const create=header.getByRole("button",{name:"Create offer",exact:true});
        await expect(header.getByRole("heading",{name:"Buy & sell Bitcoin"})).toBeAttached();
        await expect(create).toBeInViewport({ratio:1});
        expect((await header.boundingBox())!.height).toBeLessThanOrEqual(96);
        await uiCapture(page,`market/${width}`,"exchange",true);
        // The fox and otter are part of the same target as the text.
        const box=(await create.boundingBox())!;
        await create.click({position:{x:box.width*.16,y:box.height/2}});
        await expect(page.getByRole("dialog",{name:"Create an offer",exact:true})).toBeVisible();
        await page.keyboard.press("Escape");
      }
      await navigate(page,"Home");
    }
    // Six movements stay off Home: they belong to Activity's own page.
    await navigate(page,"Activity");
    await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    await expect(page.getByRole("heading",{name:"Available balance"})).toHaveCount(0);
    const activity=page.getByRole("region",{name:"Wallet activity"});
    await expect(activity.locator("[data-wallet-activity-id]")).toHaveCount(6);
    await expect(activity.locator('[data-direction="in"] > svg').first()).toHaveCSS("color","rgb(162, 217, 178)");
    await uiCapture(page,`activity/${width}`,"funded-history",true);
    await activity.getByRole("button",{name:"View receipt",exact:true}).first().click();
    await expect(page.getByRole("dialog",{name:"Bitcoin received",exact:true})).toBeVisible();
    await page.keyboard.press("Escape");
    await navigate(page,"Home");
    await createOffer.click();
    const contractDescription="Please use the agreed account.\nSend a message before paying.";
    await prepareOfferReview(page,{contractDescription});await confirmOffer(page);
    await expect(page.getByRole("complementary",{name:"Trade room"})).toBeVisible();
    const publish=page.getByRole("button",{name:"Lock 5,000 sats and publish offer",exact:true});
    await expect(publish).toBeVisible();
    const terms=page.getByRole("region",{name:"Trade amounts and platform fees",exact:true});
    const instructions=terms.getByRole("region",{name:"Maker’s instructions",exact:true});
    await expect(instructions.locator("p")).toHaveText(contractDescription);
    const instructionBounds=(await instructions.boundingBox())!;
    const amountBounds=(await terms.locator(".trade-principal").boundingBox())!;
    const publishBounds=(await publish.boundingBox())!;
    expect(Math.abs(instructionBounds.x-amountBounds.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(instructionBounds.width-amountBounds.width)).toBeLessThanOrEqual(1);
    expect(instructionBounds.y+instructionBounds.height).toBeLessThan(publishBounds.y);
    if(width===390){
      const navBounds=(await page.getByRole("navigation",{name:"Main navigation"}).boundingBox())!;
      expect(publishBounds.y+publishBounds.height).toBeLessThanOrEqual(navBounds.y);
    }
    await uiCapture(page,`home/${width}`,"offer-review",true);
    await expect(tradesNav).toBeVisible();
    await expect(tradesNav.locator(".nav-count")).toHaveCount(0);
    await navigate(page,"Home");
    await expect(tradesSummary).toHaveCount(0);
    await navigate(page,"Market");
    await page.getByRole("button",{name:"Your offers",exact:true}).click();
    const tradesPage=page.getByRole("main",{name:"Your trades",exact:true});
    const draft=tradesPage.getByRole("region",{name:"Unpublished offers",exact:true}).locator("[data-owned-offer]");
    await expect(draft).toHaveCount(1);
    const id=(await draft.getAttribute("data-owned-offer"))!;
    await draft.getByRole("button",{name:"Continue",exact:true}).click();
    if(width===390){
      const submit=f.holdArkSubmit();
      let finishPublish!:()=>void,finishDeposit!:()=>void,finishCheck!:()=>void,atCheck=false,atDeposit=false,atPublish=false;
      const checking=new Promise<void>(resolve=>{finishCheck=resolve;});
      const held=new Promise<void>(resolve=>{finishPublish=resolve;});
      const finalizing=new Promise<void>(resolve=>{finishDeposit=resolve;});
      const stop=f.serviceHook(async(request,phase)=>{
        if(phase!=="request")return;
        const data=JSON.parse(request.payload);
        if(request.operation==="writer"&&data.command.action==="claim"){atCheck=true;await checking;}
        if(request.operation==="execute"&&data.authorization.command.phase==="finalize"&&data.completion?.command.action==="publish"){
          // Keep the coordinator's first observation behind the wallet's.
          // The same signed publication must still work once it catches up.
          atDeposit=true;await finalizing;f.coordinatorVtxoOutage(true);
        }
        if(request.operation==="command"&&data.command.action==="publish"){
          atPublish=true;await held;f.coordinatorVtxoOutage(false);
        }
      });
      const status=page.locator("#trade-next-action");
      const bar=page.getByRole("progressbar",{name:"Trade action in progress"});
      try {
        await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
        await expect(page.getByRole("complementary",{name:"Trade room"})).toBeVisible();
        await expect(page.locator(".trade-personas")).toContainText("Approved by you");
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(page.locator('.progress-rail [aria-current="step"]')).toHaveText("Listing");
        await expect(status).toHaveText("Checking your funds…");
        await expect(bar).toHaveAttribute("aria-valuetext","Step 1 of 4");
        await expect(page.locator(".trade-window .listing-clock")).toHaveCount(0);
        await expect(page.getByText(/You can leave this screen/)).toHaveCount(0);
        await expect.poll(()=>atCheck).toBe(true);
        expect(f.calls.submitArk).toBe(0);
        await uiCapture(page,"home/390","offer-approved",true);
        finishCheck();
        await submit.entered;
        await expect(status).toHaveText("Locking your deposit…");
        await expect(bar).toHaveAttribute("aria-valuetext","Step 2 of 4");
        await expect(bar).toHaveCSS("height","3px");
        await bar.scrollIntoViewIfNeeded();
        await uiCapture(page,"home/390","locking-status",true);
        const original=await bar.elementHandle(),bounds=await bar.boundingBox();
        submit.release();
        await expect.poll(()=>atDeposit).toBe(true);
        await expect(status).toHaveText("Confirming your deposit…");
        await expect(bar).toHaveAttribute("aria-valuetext","Step 3 of 4");
        finishDeposit();
        await expect.poll(()=>atPublish).toBe(true);
        await expect(status).toHaveText("Deposit locked. Publishing…");
        await expect(bar).toHaveAttribute("aria-valuetext","Step 4 of 4");
        await expect(page.locator('[data-trade-state]')).toHaveAttribute("data-trade-state","draft");
        await expect(terms.getByText("Automatic pairing",{exact:true})).toHaveCount(0);
        expect(await original.evaluate(element=>element.isConnected)).toBe(true);
        expect(await bar.boundingBox()).toEqual(bounds);
        const current=status;
        const labelBounds=(await current.boundingBox())!,barBounds=(await bar.boundingBox())!;
        expect(Math.abs(labelBounds.x-barBounds.x)).toBeLessThanOrEqual(1);
        expect(labelBounds.y+labelBounds.height).toBeLessThanOrEqual(barBounds.y);
        await uiCapture(page,"home/390","publishing-status",true);
        await navigate(page,"Home");
        const progress=page.getByRole("button",{name:"View progress",exact:true});
        await expect(page.getByRole("status").filter({has:progress})).toContainText("Deposit locked. Publishing…");
        await expect(tradesNav.locator(".nav-count")).toHaveCount(0);
        expect(await sendOffset()).toBeCloseTo(beforeOffer,0);
        await progress.click();
        await expect(status).toHaveText("Deposit locked. Publishing…");
        await navigate(page,"Market");
        await expect(page.getByRole("status").filter({has:progress})).toContainText("Deposit locked. Publishing…");
        await page.getByRole("button",{name:"Your offers",exact:true}).click();
        const pending=tradesPage.getByRole("region",{name:"Publishing",exact:true});
        await expect(pending).toContainText("Deposit locked. Publishing…");
        await expect(pending.getByRole("button")).toHaveCount(1);
        await expect(draft).toHaveCount(0);
        await expect(tradesPage.getByRole("region",{name:"Your public offers"})).toHaveCount(0);
        await uiCapture(page,"home/390","pending-offer",true);
        await expect(pending.getByRole("button",{name:"View progress"})).toBeEnabled();
        await openSavedTrade(page,id);
        await expect(status).toHaveText("Deposit locked. Publishing…");
      } finally {finishCheck();submit.release();finishDeposit();finishPublish();stop();f.coordinatorVtxoOutage(false);}
    } else {
      await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
    }
    expect(await expectPublished(page,f)).toBe(id);
    await expect(page.getByText("Approved by you",{exact:true})).toHaveCount(0);
    await expect(page.locator('.progress-rail [aria-current="step"]')).toHaveText("Public");
    await expect(terms.getByText("Automatic pairing",{exact:true})).toBeVisible();
    await navigate(page,"Home");
    const offerPreview=tradesSummary.getByRole("region",{name:"Your public offers",exact:true});
    await expect(offerPreview.locator(`[data-activity-trade="${id}"]`)).toContainText("Open offer");
    if(width===390)expect(await sendOffset()).toBeCloseTo(beforeOffer,0);
    await expect(tradesSummary.getByRole("region",{name:"Trade in progress",exact:true})).toHaveCount(0);
    await uiCapture(page,`home/${width}`,"public-offer",true);
    const tradeCount=tradesNav.locator(".nav-count");
    await expect(tradeCount).toHaveText("1");
    await wallet.getByRole("button",{name:"Hide amounts on Home"}).click();
    await expect(offerPreview.locator(".trade-row-amount")).toHaveText("•••••");
    await wallet.getByRole("button",{name:"Show amounts on Home"}).click();
    await expect(offerPreview.locator(".trade-row-amount")).toContainText("5,000 sats");
    if(width===390){
      const countBounds=(await tradeCount.boundingBox())!;
      const iconBounds=(await tradesNav.locator("svg").boundingBox())!;
      expect(countBounds.y).toBeLessThan(iconBounds.y+iconBounds.height);
      await expect(tradeCount).toBeInViewport({ratio:1});
    }
    await tradesSummary.getByRole("button",{name:"View all trades",exact:true}).click();
    await expect(tradesPage.getByRole("heading",{name:"Your trades",exact:true})).toBeVisible();
    await expect(tradesPage.locator("header").getByRole("button",{name:"Create offer",exact:true})).toBeVisible();
    await expect(tradesPage.getByRole("button",{name:"Create offer",exact:true})).toHaveCount(1);
    await expect(tradesPage.getByRole("group",{name:"Offer availability filter"})).toHaveCount(0);
    const publicOffers=tradesPage.getByRole("region",{name:"Your public offers",exact:true});
    await expect(publicOffers.locator(`[data-owned-offer="${id}"]`)).toBeVisible();
    await uiCapture(page,`home/${width}`,"your-trades",true);
    await navigate(page,"Home");
    await offerPreview.locator(`[data-activity-trade="${id}"]`).click();
    await expect(page.getByRole("complementary",{name:"Trade room"})).toBeVisible();
    await expect(page.locator(".trade-index-host")).toBeHidden();
    await navigate(page,"Home");await uiReflow(page,`home/${width}`,"reflow");
    expect(f.calls.submitArk).toBe(1);expect(f.calls.register).toBe(0);
    if(width===1689){
      // The first offer used the pointer. Reopen by keyboard after reflow
      // so activation doesn't depend on the button's screen position.
      await expect(createOffer).toBeVisible();
      await createOffer.press("Enter");
      await prepareOfferReview(page);await confirmOffer(page);
      await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
      const otherOffer=await expectPublished(page,f);
      await navigate(page,"Home");
      const peerContext=await browser.newContext();
      try {
        const peer=await peerContext.newPage();
        await peer.goto(f.url);await createWallet(peer);await connectWallet(peer);
        await navigate(peer,"Home");
        await peer.getByRole("button",{name:"Receive",exact:true}).click();
        const peerAddress=receiveArkAddress((await peer.locator("[data-receive-code]").textContent())!);
        await peer.keyboard.press("Escape");
        await f.fundVirtual(ArkAddress.decode(peerAddress).pkScript,300000);
        await expect(peer.locator("[data-wallet-total]")).toContainText("300,000");
        await navigate(peer,"Market");
        await peer.locator(`[data-offer-id="${id}"]`).click();
        await reviewFundedTake(peer);
        await peer.getByRole("checkbox",{name:"I’ve read and accept the maker’s instructions."}).check();
        await confirmFundedTake(peer);
        await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000,message:"The coordinator admitted the funded take"}).toMatch(/^(matched|funded)$/);
        await expect(page.getByRole("region",{name:"Trade in progress",exact:true}).locator(`[data-activity-trade="${id}"]`)).toBeVisible();
        await expect(offerPreview.locator("[data-activity-trade]")).toHaveCount(1);
        await expect(offerPreview.locator(`[data-activity-trade="${otherOffer}"]`)).toBeVisible();
        await expect(tradeCount).toHaveText("2");
        await uiCapture(page,"home/combined","home",true);
        await tradesSummary.getByRole("button",{name:"View all trades",exact:true}).click();
        await expect(tradesPage.getByRole("region",{name:"In progress",exact:true}).locator(`[data-activity-trade="${id}"]`)).toBeVisible();
        await expect(publicOffers.locator(`[data-owned-offer="${otherOffer}"]`)).toBeVisible();
        await tradesPage.getByRole("button",{name:"Create offer",exact:true}).click({trial:true});
        await uiCapture(page,"home/combined","your-trades",true);
      } finally {await peerContext.close();}
    }
    expect(errors).toEqual([]);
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
    const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
    await page.keyboard.press("Escape");
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
    held=f.holdVtxoReadAfter(0);
    await page.getByLabel("Wallet password",{exact:true}).fill(password);
    await page.getByRole("button",{name:"Unlock wallet",exact:true}).click();await held.entered;
    await expect(page.locator("[data-wallet-total]")).toHaveText(/^0\s*sats$/);
    const scene=page.locator('.home-balance[data-illustrated="true"]');
    const updating=scene.getByRole("status",{name:"Updating balance"});
    await expect(updating).toBeVisible();
    await page.emulateMedia({reducedMotion:"no-preference"});
    const wave=updating.locator("path").first();
    await expect(wave).toHaveCSS("animation-name","ripple");
    await expect(updating).toHaveCSS("opacity","1");
    await page.emulateMedia({reducedMotion:"reduce"});
    await expect(wave).toHaveCSS("animation-name","none");
    await expect(updating).toBeVisible();
    await expect(scene).toContainText("Last known balance");
    await expect(page.getByRole("button",{name:"Send",exact:true})).toBeDisabled();
    await expect(page.getByRole("button",{name:"Create offer",exact:true})).toBeEnabled();
    const before=await scene.boundingBox();
    const visibility=scene.getByRole("button",{name:"Hide amounts on Home"});
    const visibilityBefore=await visibility.boundingBox();
    await expect(page.locator(".wallet-security-line")).toHaveCount(0);
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    await expect(page.locator("[data-receive-code]")).toHaveCount(0);
    held.release();held=undefined;
    const freshAddress=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
    expect(ArkAddress.decode(freshAddress).pkScript.length).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-wallet-total]")).toHaveText(/^42,000\s*sats$/);
    await expect(scene).toContainText("Available balance");
    await expect(scene.getByRole("status")).toHaveCount(0);
    expect(await scene.boundingBox()).toEqual(before);
    expect(await visibility.boundingBox()).toEqual(visibilityBefore);
    await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
    await expect(page.getByRole("status",{name:"Checking wallet balance"})).toHaveCount(0);
    await uiCapture(page,"home/loading","resolved",true);
    await navigate(page,"Activity");
    await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    await expect(page.getByRole("heading",{name:"Available balance"})).toHaveCount(0);
    const activity=page.getByRole("region",{name:"Wallet activity"});
    await expect(activity.locator("[data-wallet-activity-id]")).toContainText("42,000");
    await expect.poll(()=>page.evaluate(async()=>{
      const db=await new Promise<IDBDatabase>((resolve,reject)=>{const open=indexedDB.open("arket.v3.mutinynet:arket-local-v1.vault");open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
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
  const firstRead = f.holdVtxoReadAfter(0);
  try {
    await page.goto(f.url); await createWallet(page, false);
    const home = page.locator(".wallet-overview");
    const send = home.getByRole("button", { name: "Send", exact: true });
    const buy = home.getByRole("button", { name: "Buy Bitcoin", exact: true });
    await firstRead.entered;
    await expect(home.getByRole("status", { name: "Checking wallet balance" })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const positions = () => Promise.all([send.boundingBox(), buy.boundingBox()]);
    const loading = await positions();
    firstRead.release();
    await expect(home.locator('[data-illustrated="true"]')).toBeVisible();
    await expect(home.getByText("Your wallet is empty. Receive Bitcoin to fund it.")).toBeVisible();
    expect(await positions()).toEqual(loading);
    // The wallet payment action is the only filled control on Home.
    await expect(home.locator(".button-primary")).toHaveCount(1);
    // Home states numbers, not explainers: no deposit lecture, no help badges.
    // The full deposit and dispute terms live in the offer review and lock dialog.
    await expect(home.getByText(/refundable deposit/)).toHaveCount(0);
    await expect(home.locator(".help-trigger")).toHaveCount(0);
    // An empty wallet can still preview a Lightning payment.
    await expect(send).toBeEnabled();
    await expect(home.getByRole("button", { name: "Receive", exact: true })).toHaveClass(/button-primary/);
    await expect(home.getByRole("link", { name: "A new face for every trade" })).toHaveAttribute("href", "#help/start/animal-names");
    await expect(page.getByRole("region", { name: "Three ways money moves here" })).toHaveCount(0);
    await uiCapture(page, "home/hierarchy", "empty", true);
    await page.getByRole("button", { name: "Receive", exact: true }).click();
    const address = receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
    await page.keyboard.press("Escape");
    await f.fundVirtual(ArkAddress.decode(address).pkScript, 10000);
    await expect(page.locator("[data-wallet-total]")).toContainText("10,000");
    await expect(home.getByText("Your wallet is empty. Receive Bitcoin to fund it.")).toHaveCount(0);
    await expect(home.locator(".button-primary")).toHaveCount(1);
  } finally { firstRead.release(); await context.close(); await f.close(); }
});
