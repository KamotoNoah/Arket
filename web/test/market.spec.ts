import {POLICY} from "../src/protocol";
import {test,expect} from "@playwright/test";
import {createWallet,openMarket,observeMarketMessages} from "./helpers";
import {uiCapture} from "./ui-review";
import {boardingFixture} from "./boarding-fixture";

test("read-only fixture offers cannot invoke the removed sample protocol",async({browser})=>{
 const context=await browser.newContext(),page=await context.newPage();
 const trace=await observeMarketMessages(context);
 const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
 await context.route("https://**",route=>route.abort());
 await context.route("**/api/**",route=>route.abort());
 try{
  await page.goto("/");await createWallet(page);await openMarket(page,false);
  // Native SDK fixtures may leave other offers in the shared disposable DB.
  // These exact seeded examples must remain read-only regardless of that history.
  const first='article[data-offer-id="00000000-0000-4000-8000-000000000001"]';
  const examples=page.locator(`${first}, article[data-offer-id="00000000-0000-4000-8000-000000000002"]`);
  try{await expect(examples).toHaveCount(2);}
  catch(error){console.info(JSON.stringify({fixture:"read-only seeded market",errors,trace:await trace(page),
    connected:await page.locator("[data-application]").getAttribute("data-coordinator-connected"),
    articles:await page.locator("article[data-offer-id]").count()}));throw error;}
  await examples.first().click();
  await expect(page.getByRole("heading",{name:"Trade details unavailable",exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"Reload trade",exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:/Reserve fixture|Retry saved reservation/})).toHaveCount(0);
  for(const width of [1440,390]){
   await page.setViewportSize({width,height:width===1440?900:844});
   await expect(page.getByRole("button",{name:"Reload trade",exact:true})).toBeInViewport();
   expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
   await uiCapture(page,"market/missing-details",`read-only-${width}`,true);
  }
 }finally{await context.close();}
});

test("public listings reopen offline",async({browser})=>{
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}});
 const id="00000000-0000-4000-8000-000000000001",first=`article[data-offer-id="${id}"]`;
 const trade:import("../src/protocol").Trade={id,revision:"1",state:"listed",maker_role:"seller",maker:"a".repeat(64),
  principal_sats:"100000",fiat_currency:"USD",fiat_minor:"10000",policy_id:POLICY,maker_bond_sats:"5000",
  taker_bond_sats:"5000",maker_fee_sats:"500",taker_fee_sats:"500",fixture:true};
 const seed=f.serviceHook(async(request,phase)=>{
  if(phase==="request"&&request.operation==="snapshot"&&JSON.parse(request.payload).listed){
   await f.fulfillService(request,200,{trades:[trade],cursor:"0"});return false;
  }
 });
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await openMarket(page);
  await expect(page.locator(first)).toBeVisible();seed();
  await expect.poll(()=>page.evaluate(id=>JSON.parse(localStorage.getItem("arket.v3.mutinynet:arket-local-v1.public-listings")??"[]").some((row:{id:string})=>row.id===id),id)).toBe(true);
  await page.evaluate(()=>{
   const key="arket.v3.mutinynet:arket-local-v1.public-listings";
   const rows=JSON.parse(localStorage.getItem(key)!);
   localStorage.setItem(key,JSON.stringify([...rows,{...rows[0],id:crypto.randomUUID(),policy_id:"unknown"}]));
  });
  await page.close();
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  const stop=f.serviceHook(async(request,phase)=>{if(phase==="request"&&["authenticate","snapshot"].includes(request.operation))await held;});
  try{
   const reopened=await context.newPage();await reopened.goto(f.url);await openMarket(reopened,false);
   await expect(reopened.locator(first)).toBeVisible();
   await expect(reopened.locator("article[data-offer-id]")).toHaveCount(1);
   expect(await reopened.locator("[data-application]").getAttribute("data-coordinator-connected")).not.toBe("true");
   expect(await reopened.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  }finally{release();stop();}
 }finally{await context.close();await f.close();}
});
