import {test,expect} from "@playwright/test";
import {createWallet,navigate,confirmOffer,prepareOfferReview,unlockWallet,openSettingsSection} from "./helpers";
import {boardingFixture} from "./boarding-fixture";
import {uiCapture,uiReflow} from "./ui-review";

for(const width of [1440,390])test(`multiple methods, timers and draft deletion at ${width}px`,async({browser})=>{
 test.setTimeout(90000);
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width,height:900},reducedMotion:"reduce"}),page=await context.newPage();
 const errors:string[]=[];page.on("pageerror",e=>errors.push(e.message));
 try{
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");await page.getByRole("button",{name:"Create offer",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
  await expect(dialog.getByRole("option",{name:"Bank transfer",exact:true})).toHaveCount(0);
  await expect(dialog.locator(".method-option")).toHaveCount(63);
  await dialog.getByRole("option",{name:"Wise",exact:true}).click();
  await dialog.getByRole("option",{name:"Zengin Furikomi",exact:true}).click();
  await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
  await expect(dialog.getByRole("button",{name:"Payment methods",exact:true})).toContainText("Wise, Zengin Furikomi");
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();await dialog.getByLabel("Amount (USD)").fill("100.00");
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  const chat=dialog.getByRole("slider",{name:"Chat timer",exact:true}),publicTimer=dialog.getByRole("slider",{name:"Public timer",exact:true}),funding=dialog.getByRole("slider",{name:"Funding window",exact:true});
  await chat.fill(String(12*3600));await publicTimer.fill(String(6*3600));
  await funding.fill("9300");
  await uiCapture(page,`offer-controls/${width}`,"timers",true);
  await dialog.getByRole("button",{name:"Back",exact:true}).click();await expect(dialog.getByLabel("Amount (USD)")).toHaveValue("100.00");
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();await expect(chat).toHaveValue(String(12*3600));await expect(publicTimer).toHaveValue(String(6*3600));await expect(funding).toHaveValue("9300");
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();await expect(dialog).toContainText("Public timer: 6h");await expect(dialog).toContainText("Chat timer: 12h");
  await expect(dialog).toContainText("Funding window · 2h 35m");
  await uiCapture(page,`offer-controls/${width}`,"review",true);
  const command=f.waitCommand("draft");await confirmOffer(page);const id=JSON.parse((await command).payload).command.trade_id,trade=await f.trade(id),d=JSON.parse(trade.details!);
  expect(d).toMatchObject({paymentMethods:["wise","zengin"],publicDuration:21600,window:43200,directFunding:{fundingWindow:9300}});expect(d.draftExpiresAt).toBeGreaterThan(Date.now()/1000+1750);expect(f.calls.submitArk).toBe(0);
  await page.getByRole("button",{name:"Back to your trades",exact:true}).click();
  const row=page.locator(`[data-owned-offer="${id}"]`);await row.getByRole("button",{name:"Delete draft",exact:true}).click();
  await expect(page.getByRole("dialog",{name:"Delete draft?"})).toBeVisible();await page.getByRole("dialog").getByRole("button",{name:"Delete draft",exact:true}).click();
  await expect(row).toHaveCount(0);await expect(page.getByRole("group",{name:"Offer availability filter"}).getByRole("button",{name:"All",exact:true})).toBeFocused();await page.reload();await unlockWallet(page);await navigate(page,"Trades");await expect(row).toHaveCount(0);
  expect(f.calls.submitArk).toBe(0);expect(errors).toEqual([]);expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  await navigate(page,"Settings");await openSettingsSection(page,"preferences");
  await expect(page.getByRole("checkbox",{name:"Play quiet action sounds"})).toBeVisible();await expect(page.getByRole("button",{name:"View recovery phrase",exact:true})).toBeHidden();
  await openSettingsSection(page,"recovery");await expect(page.getByRole("button",{name:"View recovery phrase",exact:true})).toBeVisible();
  await page.getByRole("navigation",{name:"Settings sections"}).getByRole("button",{name:"Recovery & access",exact:true}).click();await expect(page.getByRole("button",{name:"View recovery phrase",exact:true})).toBeVisible();
  await uiCapture(page,`offer-controls/${width}`,"settings",true);
 }finally{await context.close();await f.close();}
});

test("rate failure stops progress, retries in place and a late currency response cannot overwrite the draft",async({browser})=>{
 test.setTimeout(90000);
 const f=await boardingFixture(),context=await browser.newContext();await context.route("https://**",r=>r.abort());
 let fail=true,release:()=>void=()=>{};const held=new Promise<void>(resolve=>release=resolve);
 const stop=f.serviceHook(async(request,phase)=>{
  if(request.operation!=="rates")return;
  const currency=JSON.parse(request.payload).currency;
  if(fail&&phase==="request"){await f.fulfillService(request,503,{code:"rate_unavailable",message:"Fixture rate unavailable"});return false;}
  if(currency==="JPY"&&phase==="request")await held;
 });
 const page=await context.newPage();try{
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");await page.getByRole("button",{name:"Create offer",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Create an offer"});await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await expect(dialog).toContainText("Live rate unavailable");await expect(dialog.getByRole("button",{name:"Continue",exact:true})).toBeDisabled();
  await uiCapture(page,"offers/errors","rate-failed",true);
  // No method is preselected: with one chosen, only the failed rate holds the step.
  await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
  await dialog.getByRole("option",{name:"SEPA transfer",exact:true}).click();
  await expect(dialog.getByRole("button",{name:"Continue",exact:true})).toBeDisabled();
  fail=false;await dialog.getByRole("button",{name:"Try again",exact:true}).click();await expect(dialog.getByRole("button",{name:"Continue",exact:true})).toBeEnabled();
  await dialog.getByLabel("Currency").selectOption("JPY");await dialog.getByLabel("Currency").selectOption("EUR");release();
  await expect(dialog).toContainText("1 BTC = 100,000 EUR");await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await expect(dialog.getByLabel("Amount (EUR)")).toHaveValue("100.00");
  expect(f.calls.submitArk).toBe(0);
 }finally{stop();release();await context.close();await f.close();}
});

test("review edits return to the summary and only the corrected terms reach the draft",async({browser})=>{
 test.setTimeout(90000);
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();
 try{
  await page.goto(f.url);await createWallet(page);await navigate(page,"Market");
  await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page,{role:"seller"});
  const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
  await dialog.locator(".offer-review-item").getByRole("button",{name:"Change amount",exact:true}).click();
  await dialog.getByLabel("Amount (USD)",{exact:true}).fill("110.00");
  await dialog.getByRole("button",{name:"Review changes",exact:true}).click();
  await expect(dialog.getByRole("region",{name:"Offer review"})).toContainText("$110.00");
  await dialog.locator(".offer-review-item").getByRole("button",{name:"Change payment",exact:true}).click();
  await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
  for(const option of await dialog.getByRole("listbox",{name:"Payment methods",exact:true}).getByRole("option",{selected:true}).all())await option.click();
  await dialog.getByLabel("Search payment methods").fill("wise");
  await dialog.getByRole("option",{name:"Wise",exact:true}).click();
  await dialog.getByRole("button",{name:"Review changes",exact:true}).click();
  await expect(dialog.getByRole("region",{name:"Offer review"})).toContainText("Wise");
  await dialog.getByRole("button",{name:"Revisit side",exact:true}).click();
  await dialog.getByRole("radio",{name:"Buy Bitcoin",exact:false}).check();
  await dialog.getByRole("button",{name:"Review changes",exact:true}).click();
  await expect(dialog.getByRole("region",{name:"Offer review"})).toContainText("Buy Bitcoin for");
  await expect(dialog).toContainText("5,500-sat deposit. Nothing is locked yet.");
  await uiCapture(page,"journey/review-edit","corrected-review",true);
  await page.evaluate(async()=>{await Promise.allSettled(document.getAnimations().filter(a=>Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a=>a.finished));});
  await uiCapture(page,"journey/review-edit","corrected-review-settled",true);
  expect(f.calls.submitArk).toBe(0);
  const draft=f.waitCommand("draft");
  await confirmOffer(page);
  const trade=await f.trade(JSON.parse((await draft).payload).command.trade_id),payload=JSON.parse(JSON.parse(trade.details!).makerConsent.command.payload);
  expect(trade.maker_role).toBe("buyer");
  expect(payload).toMatchObject({fiat:"11000",minimumFiat:"11000",paymentMethods:["wise"],publicDuration:86400,paymentMethod:"wise",window:4*3600});
  expect(f.calls.submitArk).toBe(0);
 }finally{await context.close();await f.close();}
});


test("named offer templates reopen as editable drafts without carrying consent or redundant rate reads",async({browser})=>{
 test.setTimeout(60000);
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();
 try{
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(page,{role:"seller",minimum:"100.00",maximum:"200.00"});
  const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
  await dialog.getByText("Manage templates",{exact:true}).click();await dialog.getByLabel("Template name").fill("Weekend range");
  await dialog.getByRole("button",{name:"Save preset",exact:true}).click();
  await expect(dialog.getByLabel("Offer template",{exact:true})).not.toHaveValue("");
  const id=await dialog.getByLabel("Offer template",{exact:true}).inputValue(),reads=f.serviceCalls.filter(call=>call.operation==="rates").length;
  await dialog.getByRole("button",{name:"Revisit side",exact:true}).click();
  await dialog.getByLabel("Offer template",{exact:true}).selectOption("");await dialog.getByLabel("Offer template",{exact:true}).selectOption(id);
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await expect(dialog.getByLabel("Minimum amount (USD)")).toHaveValue("100.00");await expect(dialog.getByLabel("Maximum amount (USD)")).toHaveValue("200.00");
  expect(f.serviceCalls.filter(call=>call.operation==="rates").length).toBe(reads);
  expect(f.serviceCalls.filter(call=>call.operation==="command")).toHaveLength(0);
  await page.reload();await unlockWallet(page);await navigate(page,"Home");await page.getByRole("button",{name:"Create offer",exact:true}).click();
  await expect(dialog.getByLabel("Offer template").locator("option")).toHaveCount(2);
  await dialog.getByLabel("Offer template").selectOption(id);
  await expect(dialog.getByRole("radio",{name:/Sell Bitcoin/})).toBeChecked();
  await dialog.getByText("Manage templates",{exact:true}).click();await dialog.getByLabel("Template name").fill("Renamed range");await dialog.getByRole("button",{name:"Rename",exact:true}).click();
  await expect(dialog.getByLabel("Offer template").locator("option:checked")).toHaveText("Renamed range");
  await dialog.getByRole("button",{name:"Delete template",exact:true}).click();await expect(dialog.getByLabel("Offer template").locator("option")).toHaveCount(1);
  await uiCapture(page,"templates/390","deleted",true);
  expect(f.serviceCalls.filter(call=>call.operation==="command")).toHaveLength(0);
 }finally{await context.close();await f.close();}
});

test("offer display clock does not reread SDK wallet activity",async({browser})=>{
 test.setTimeout(60000);
 const f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage();
 await page.addInitScript(()=>{
  Object.assign(window,{activityReads:0});const Native=window.Worker;
  window.Worker=class extends Native{constructor(...args:ConstructorParameters<typeof Worker>){super(...args);const post=this.postMessage.bind(this);this.postMessage=(message,options)=>{if(message?.command?.method==="activity")(window as any).activityReads++;Reflect.apply(post,this,[message,options]);};}};
 });
 try{
  await page.clock.install();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await expect(page.locator("[data-application]")).toHaveAttribute("data-owned-trades-ready","true");
  await expect.poll(()=>page.evaluate(()=>(window as any).activityReads)).toBeGreaterThan(0);
  await expect(page.locator(".loading-status:visible")).toHaveCount(0);
  const before=await page.evaluate(()=>(window as any).activityReads);
  // Only the page clock advances; SDK ownership and maintenance remain in the worker.
  await page.clock.runFor(31000);await page.waitForTimeout(100);
  expect(await page.evaluate(()=>(window as any).activityReads)).toBe(before);
  expect(f.calls.submitArk).toBe(0);
 }finally{await context.close();await f.close();}
});
