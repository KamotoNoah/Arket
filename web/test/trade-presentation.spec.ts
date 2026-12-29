import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {receiveArkAddress,createWallet,connectWallet} from "./helpers";
import {navigate,prepareOfferReview,confirmTradeAction} from "../../scripts/live-browser";
import {uiCapture} from "./ui-review";

for(const width of [1440,390])test(`offer progress and returned deposit remain clear at ${width}px`,async({browser})=>{
 test.setTimeout(120000);
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width,height:width===1440?900:844}}),page=await context.newPage();
 const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
 try{
  await page.goto(f.url);await createWallet(page);await connectWallet(page);
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-panel] [data-receive-code]").textContent())!);
  await f.fundVirtual(ArkAddress.decode(address).pkScript,250000,1200);
  await expect(page.locator("[data-wallet-balance]")).toContainText("250,000");
  await navigate(page,"Market");
  await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page,{role:"buyer"});
  await expect(page.getByRole("dialog")).toContainText("0.5% of the trade amount");
  await page.locator(".offer-persona-choice img").evaluateAll(images=>Promise.all(images.map(i=>(i as HTMLImageElement).decode())));
  const name=page.locator(".offer-persona-choice .identity-name");
  await expect(name).toHaveText(/\S+/);
  const size=await name.evaluate(async el=>{
    await document.fonts.ready;
    // Measure a wide combination in the actual font, independent of the random persona.
    const sample=document.createElement("span");
    sample.textContent="Coach Purple Moonbeam Capybara";
    sample.style.cssText="position:absolute;white-space:nowrap";
    el.append(sample);
    const required=sample.getBoundingClientRect().width;
    sample.remove();
    const {width,height}=el.getBoundingClientRect();
    return {width,height,required};
  });
  expect(size.height).toBeLessThan(30);
  expect(size.width).toBeGreaterThanOrEqual(size.required);
  await expect(page.getByRole("button",{name:"Change persona",exact:true})).toBeInViewport({ratio:1});
  await uiCapture(page,`annotations/${width}`,"offer-review",true);
  await page.getByRole("button",{name:"Review deposit",exact:true}).click();
  const approval=page.getByRole("dialog",{name:"Lock 5,000 sats",exact:true});
  await expect(approval.getByLabel("Offer to publish",{exact:true})).toBeVisible();
  await approval.getByRole("button",{name:"Back to trade",exact:true}).click();
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","draft");
  const room=page.locator("[data-trade-panel]"),progress=room.getByRole("list",{name:"Trade progress"});
  await expect(progress.locator('[aria-current="step"]')).toContainText("Offer");
  await expect(room.getByRole("button",{name:"Lock 5,000 sats and publish offer",exact:true})).toBeInViewport({ratio:1});
  if(width===390){
    const action=await room.getByRole("button",{name:"Lock 5,000 sats and publish offer",exact:true}).boundingBox();
    const nav=await page.getByRole("navigation",{name:"Main navigation"}).boundingBox();
    expect(action!.y+action!.height).toBeLessThanOrEqual(nav!.y);
  }
  await uiCapture(page,`annotations/${width}`,"draft",true);
  await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
  await expect(room.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","listed",{timeout:30000});
  await expect(progress.locator('[aria-current="step"]')).toContainText("Public");
  await expect(progress.locator(".is-done")).toContainText("Offer");
  await expect(room.locator(".trade-personas .trade-taker-waiting")).toHaveText("Waiting for a taker");
  await expect(room.locator(".trade-next-action")).toHaveCount(0);
  const pause=await room.getByRole("button",{name:"Pause offer",exact:true}).boundingBox(),close=await room.getByRole("button",{name:"Close offer",exact:true}).boundingBox();
  expect(Math.abs(pause!.y-close!.y)).toBeLessThan(8);
  expect(pause!.x).toBeLessThan(close!.x);
  const closeHelp=room.getByRole("button",{name:"About closing your offer",exact:true});
  await closeHelp.focus();
  await expect(page.getByRole("tooltip")).toHaveText("You can close this unmatched offer and return your full 5,000-sat deposit. No fee or penalty.");
  await closeHelp.press("Escape");
  await expect(page.getByRole("tooltip")).not.toBeVisible();
  await uiCapture(page,`annotations/${width}`,"published",true);
  const viewport=page.viewportSize()!;
  for(const reflowWidth of [320,768,720]){
    await page.setViewportSize({width:reflowWidth,height:844});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  }
  await page.setViewportSize(viewport);
  await confirmTradeAction(page,"Close offer");
  await expect(room.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","withdrawn");
  await expect(room.getByRole("heading",{name:"Offer withdrawn.",exact:true})).toBeVisible();
  await expect(room.locator(".receipt")).toContainText(/Deposit returned\s*5,000 sats/);
  await expect(room.locator(".receipt")).toContainText(/Fee\s*0 sats/);
  await uiCapture(page,`annotations/${width}`,"withdrawn",true);
  await room.getByRole("button",{name:"Open wallet",exact:true}).click();
  await expect(page.locator("[data-wallet-balance]")).toContainText("250,000");
  expect(errors).toEqual([]);
 }finally{await context.close();await f.close();}
});
