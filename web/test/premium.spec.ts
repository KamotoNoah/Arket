import {receiveArkAddress,createWallet,unlockWallet,connectWallet} from "./helpers";
import {reviewFundedTake,confirmFundedTake,navigate,confirmOffer,prepareOfferReview,confirmTradeAction} from "../../scripts/live-browser";
import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {uiCapture,uiReflow} from "./ui-review";
import {checkpointTrade,details,verifyTradeConsent} from "../src/trade/model";

for(const [role,premium,principal,bond,width] of [["buyer","+5","142858","7,143",1440],["seller","-5","157895","7,895",390]] as const)
test(`maker ${role} premium ${premium}% survives pause, reload and exact taker acceptance`,async({browser})=>{
 test.setTimeout(150000);
 const f=await boardingFixture(),maker=await browser.newContext({viewport:{width,height:900},reducedMotion:"reduce"}),taker=await browser.newContext({viewport:{width,height:900},reducedMotion:"reduce"});
 const page=await maker.newPage(),other=await taker.newPage(),errors:string[]=[];
 for(const p of [page,other])p.on("pageerror",error=>errors.push(error.message));
 try{
  for(const p of [page,other]){
   await p.goto(f.url);await createWallet(p);await connectWallet(p);await navigate(p,"Home");
   await p.getByRole("button",{name:"Receive",exact:true}).click();
   const address=receiveArkAddress((await p.locator("[data-receive-code]").textContent())!);await p.keyboard.press("Escape");
   await f.fundVirtual(ArkAddress.decode(address).pkScript,300000,1200);await expect(p.locator("[data-wallet-balance]")).toContainText("300,000");
  }
  await navigate(page,"Market");await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page,{role,minimum:"150.00",contractDescription:role==="buyer"?"Use Wise & include <reference>.":undefined});
  const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
  await dialog.getByRole("button",{name:"Edit payment and amount",exact:true}).click();
  await expect(dialog.getByRole("button",{name:"Update rate",exact:true})).toBeEnabled();
  const rateReads=f.serviceCalls.filter(call=>call.operation==="rates").length;
  await dialog.getByLabel("Premium (%)",{exact:true}).fill(premium.replace("+",""));
  const label=`5% ${premium==="+5"?"above":"below"} market`, compact=`Premium ${premium}%`;
  await expect(dialog).toContainText(label);await uiCapture(page,`premium/${role}`,"amount",true);await uiReflow(page,`premium/${role}`,"amount");
  await dialog.getByRole("button",{name:"Review changes",exact:true}).click();
  await expect(dialog.locator(".offer-review-pricing")).toContainText(`Premium${premium}%`);await expect(dialog).toContainText("0.5% of the trade amount");
  const submit=dialog.getByRole("button",{name:"Review deposit",exact:true});await submit.hover();
  await expect.poll(()=>submit.evaluate(button=>{
   const luminance=(color:string)=>color.match(/[\d.]+/g)!.slice(0,3).map(Number).map(n=>n/255).map(n=>n<=.04045?n/12.92:((n+.055)/1.055)**2.4).reduce((sum,n,i)=>sum+n*[.2126,.7152,.0722][i],0);
   const style=getComputedStyle(button),a=luminance(style.color),b=luminance(style.backgroundColor);
   return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
  })).toBeGreaterThanOrEqual(4.5);
  await uiCapture(page,`premium/${role}`,"review",true);
  expect(f.serviceCalls.filter(call=>call.operation==="rates").length).toBe(rateReads);
  await confirmOffer(page);
  await confirmTradeAction(page,`Lock ${bond} sats and publish offer`);
  const room=page.locator("[data-trade-state]");await expect(room).toHaveAttribute("data-trade-state","listed");
  const id=(await room.getAttribute("data-trade-id"))!,before=await f.trade(id);
  expect(before.principal_sats).toBe(principal);expect(details(before).premiumBps).toBe(Number(premium)*100);
  await page.getByRole("button",{name:"Pause offer",exact:true}).click();await expect(room).toHaveAttribute("data-trade-state","paused");
  // Explicit navigation during unlock cancels restoration of the saved room.
  await page.reload();await unlockWallet(page,false);
  await expect(room).toHaveAttribute("data-trade-id",id);
  await expect(room).toHaveAttribute("data-trade-state","paused");
  await page.getByRole("button",{name:"Back to your trades",exact:true}).click();
  const saved=page.locator(`[data-owned-offer="${id}"]`);await expect(saved.locator(".offer-fiat")).toHaveText(compact);
  await saved.getByRole("button",{name:"Resume offer",exact:true}).click();await expect(saved.getByRole("button",{name:"Pause offer",exact:true})).toBeVisible();
  await navigate(other,"Market");const offer=other.locator(`[data-offer-id="${id}"]`);await expect(offer).toContainText(compact);
  await expect(offer.getByRole("button")).toHaveAccessibleName(premium==="+5"?/Premium \+5%\s*Above market/:/Premium -5%\s*Below market/);
  await uiCapture(other,`premium/${role}`,"market",true);
  await offer.click();
  await reviewFundedTake(other);
  const review=other.getByRole("dialog");await expect(review).toContainText(label);
  await uiCapture(other,`premium/${role}`,"acceptance",true);
  if(role==="buyer"){
   const acceptInstructions=review.getByRole("checkbox",{name:"I’ve read and accept the maker’s instructions."});
   await acceptInstructions.check();
   const takes=f.serviceCalls.filter(call=>call.operation==="take").length;
   // Let the open review age while the coordinator continues serving real signed prices.
   await other.clock.setFixedTime(new Date(Date.now()+14*60_000+5000));
   await confirmFundedTake(other);
   await expect(review.getByRole("button",{name:"Retry price update"})).toBeVisible();
   expect(f.serviceCalls.filter(call=>call.operation==="take")).toHaveLength(takes);
   await other.clock.setFixedTime(new Date());
   await review.getByRole("button",{name:"Retry price update"}).click();
   await review.getByRole("button",{name:"Review current price"}).click();
   await expect(acceptInstructions).not.toBeChecked();
   await acceptInstructions.check();
  }
  await confirmFundedTake(other);
  await expect(other.locator(`[data-trade-id="${id}"]`)).toHaveAttribute("data-trade-state",/^(matched|funded)$/,{timeout:30000});
  const accepted=await f.trade(id),d=details(accepted),restored=checkpointTrade(accepted);
  expect(accepted.taker).toBeTruthy();
  expect(accepted.principal_sats).toBe(principal);expect(accepted.maker_bond_sats).toBe(before.maker_bond_sats);
  expect(JSON.parse(d.makerConsent.command.payload).premiumBps).toBe(Number(premium)*100);
  expect(JSON.parse(d.takerConsent!.command.payload).premiumBps).toBe(Number(premium)*100);
  verifyTradeConsent(restored);expect(details(restored).premiumBps).toBe(Number(premium)*100);expect(errors).toEqual([]);
 }finally{await maker.close();await taker.close();await f.close();}
});
