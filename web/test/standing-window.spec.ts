import {test,expect} from "@playwright/test";
import {expectStanding} from "./standing-helpers";
import {observeWallet} from "../../scripts/live-lightning";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {receiveArkAddress,createWallet,restoreWallet} from "./helpers";
import {navigate,prepareOfferReview,confirmOffer,confirmTradeAction,openSavedTrade,openSettingsSection,takeOffer} from "../../scripts/live-browser";

test("a funded offer does not block another offer, and each bond returns once",async({browser})=>{
 test.setTimeout(120000);
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}});
 try{
  const page=await context.newPage();await page.goto(f.url);const phrase=await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);await page.keyboard.press("Escape");
  await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);
  await expect(page.locator("[data-wallet-balance]")).toContainText("300,000");
  const offers:string[]=[];
  for(let i=0;i<2;i++){
   await navigate(page,"Market");await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
   await prepareOfferReview(page);await confirmOffer(page);
   const room=page.locator("[data-trade-id]");
   await expect(room).toHaveAttribute("data-trade-state","draft");
   offers.push((await room.getAttribute("data-trade-id"))!);
   await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
   await expect(room).toHaveAttribute("data-trade-state","listed",{timeout:30000});
  }
  expect(new Set(offers).size).toBe(2);
  expect(await Promise.all(offers.map(async id=>(await f.trade(id)).state))).toEqual(["listed","listed"]);
  expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);
  expect(f.serviceCalls.filter(c=>c.operation==="execute"&&c.action==="funding")).toHaveLength(2);
  expect(f.serviceCalls.filter(c=>c.operation==="command"&&c.action==="standing")).toHaveLength(0);
  let lost=false;
  const stop=f.serviceHook(async(request,phase)=>{
   if(!lost&&request.operation==="command"&&phase==="reply"&&JSON.parse(request.payload).command?.action==="standing"){
    lost=true;return false;
   }
  });
  for(const id of offers){
   await navigate(page,"Trades");await openSavedTrade(page,id);
   await confirmTradeAction(page,"Close offer");
   await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("withdrawn");
  }
  await expect.poll(()=>lost).toBe(true);stop();
  await context.close();
  const restoredContext=await browser.newContext({viewport:{width:390,height:844}});
  try{
   let identified=0;
   const remove=f.serviceHook(async(request,phase)=>{
    if(phase==="delivered"&&request.operation==="trade"&&JSON.parse(request.payload).standing_window)identified++;
   });
   try{
    const restored=await restoredContext.newPage();await restored.goto(f.url);await restoreWallet(restored,phrase);
    await navigate(restored,"Market");
    await expect.poll(()=>identified,{timeout:30000}).toBeGreaterThan(0);
   }finally{remove();}
   expect(f.serviceCalls.filter(c=>c.operation==="command"&&c.action==="standing")).toHaveLength(1);
  }finally{await restoredContext.close();}
 }finally{await context.close();await f.close();}
});

test("two matched trades reconcile one maker reputation without another admission round trip",async({browser})=>{
 test.setTimeout(150000);
 const f=await boardingFixture(),contexts=await Promise.all([0,1,2].map(()=>browser.newContext()));
 try{
  const [maker,...takers]=await Promise.all(contexts.map(async context=>{
   await observeWallet(context);
   const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
   await page.getByRole("button",{name:"Receive",exact:true}).click();
   const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);await page.keyboard.press("Escape");
   await f.fundVirtual(ArkAddress.decode(address).pkScript,500000);
   await expect(page.locator("[data-wallet-balance]")).toContainText("500,000");
   await navigate(page,"Market");return page;
  }));
  const ids:string[]=[],makerActors=new Set<string>(),makerClosures=new Set<string>();
  f.serviceHook(async(request,phase)=>{
   if(request.operation!=="command"||phase!=="request")return;
   const {command}=JSON.parse(request.payload);
   if(command?.action==="standing"&&makerActors.has(command.actor))makerClosures.add(command.command_id);
  });
  for(const taker of takers){
   await navigate(maker,"Market");await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
   await prepareOfferReview(maker,{role:"seller"});await confirmOffer(maker);
   const room=maker.locator("[data-trade-id]");await expect(room).toHaveAttribute("data-trade-state","draft",{timeout:30000});
   const id=(await room.getAttribute("data-trade-id"))!;ids.push(id);
   await confirmTradeAction(maker,"Lock 5,000 sats and publish offer",{manualPairing:true});
   await expect(room).toHaveAttribute("data-trade-state","listed",{timeout:30000});
   makerActors.add((await f.trade(id)).maker);
   await taker.locator(`[data-offer-id="${id}"]`).click();await takeOffer(taker);
   await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("matched");
   await confirmTradeAction(maker,/^Lock [\d,]+ sats$/);
   await expect(taker.getByRole("region",{name:"Chat",exact:true})).toBeVisible({timeout:30000});
  }
  expect(new Set(ids).size).toBe(2);
  await expect.poll(()=>Promise.all(ids.map(async id=>(await f.trade(id)).state)),{timeout:30000}).toEqual(["funded","funded"]);
  expect(f.serviceCalls.filter(c=>c.action==="standing")).toHaveLength(0);
  for(const [index,taker] of takers.entries()){
   const id=ids[index]!;
   await navigate(maker,"Trades");await openSavedTrade(maker,id);
   await taker.getByRole("button",{name:/^I've sent /}).click();
    await taker.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
   await expect(maker.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","payment_sent");
   await confirmTradeAction(maker,"Release Bitcoin");
   await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("completed");
   await navigate(maker,"Market");
   await expectStanding(maker,index+1);
   if(index===0){
    expect((await f.trade(ids[1]!)).state).toBe("funded");
    expect(makerClosures.size).toBe(0);
   }
  }
  await expect.poll(()=>makerClosures.size).toBe(1);
  await expect(maker.locator("body")).not.toContainText(/\b(?:standings?|reputation)\b/i);
  await navigate(maker,"Settings");
  await expect(maker.locator("body")).not.toContainText(/\b(?:standings?|reputation)\b/i);
  await openSettingsSection(maker,"wallet");
  const reputation=maker.locator("details").filter({has:maker.getByText("Reputation",{exact:true})});
  await expect(reputation.locator("summary")).toBeVisible();
  await expect(reputation.locator(".disclosure-content")).toBeHidden();
  await reputation.locator("summary").click();
  await expect(reputation.getByText("New · 2 points",{exact:true})).toBeVisible();
  await expect(reputation).toContainText("This score is experimental. Arket doesn’t currently use it for trading.");
  await navigate(maker,"Home");
  await expect(reputation).toHaveCount(0);
 }finally{await Promise.all(contexts.map(context=>context.close()));await f.close();}
});
