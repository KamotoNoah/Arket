import {writeFile} from "node:fs/promises";
import {test,expect,type Locator} from "@playwright/test";
import {createWallet,unlockWallet,setAutomaticSaleFunding} from "./helpers";
import {navigate,confirmOffer,prepareOfferReview,openSettingsSection,chooseOfferCurrency,replaceOfferMethod} from "../../scripts/live-browser";
import {boardingFixture} from "./boarding-fixture";
import {currencies,paymentMethods} from "../src/trade/catalog";
import {DEFAULT_ECONOMICS,validFundingWindow} from "../src/trade/terms";
import {uiCapture} from "./ui-review";

test("wallet accepts every funding duration advertised by the coordinator",async()=>{
 const fixture=await boardingFixture();
 try{
  const {fundingWindows,offerLimits,paymentWindows,escrowReserve}=await fixture.configuration();
  expect(Object.keys(fundingWindows).sort()).toEqual(["instant","regular","slow"]);
  expect(offerLimits.defaultListing).toBe(86400);
  expect(paymentWindows.length).toBeGreaterThan(0);
  expect(escrowReserve).toBe(102*3600);
  for(const [group,policy] of Object.entries(fundingWindows)){
   expect(policy.choices,group).toContain(policy.default);
   for(const seconds of policy.choices)expect(validFundingWindow(seconds),group+" funding window "+seconds).toBe(true);
  }
 }finally{await fixture.close();}
});

test("explicit settings retries repair invalid policy and a refused draft without resubmitting it",async({page})=>{
 test.setTimeout(60000);
 const f=await boardingFixture();
 try{
  const config=await f.configuration();
  let reads=0;
  f.serviceHook(async(request,phase)=>{
    if(phase!=="request"||request.operation!=="configuration")return;
    reads++;
    if(reads===1)await f.fulfillService(request,200,{...config,offerLimits:undefined});
    else if(reads===2)await f.fulfillService(request,200,{...config,economics:{...DEFAULT_ECONOMICS,makerFeeBps:75}});
    else return;
    return false;
  });
  await page.goto(f.url);await createWallet(page,false);
  await page.getByRole("button",{name:"Create offer",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Create an offer"});
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await expect(dialog).toContainText("Could not load fees");
  expect(reads).toBe(1);
  await dialog.getByRole("button",{name:"Try again",exact:true}).click();
  await expect(dialog.getByLabel("Amount (USD)",{exact:true})).toBeVisible();
  await dialog.getByRole("button",{name:"Back",exact:true}).click();
  await prepareOfferReview(page,{minimum:"100"});
  const fee=dialog.getByText("Platform fee",{exact:true}).locator("..");
  await expect(fee).toContainText("0.75%");
  await confirmOffer(page);
  await expect(dialog).toContainText("trade limits or fees changed");
  expect(reads).toBe(2);
  await dialog.getByRole("button",{name:"Refresh market settings"}).click();
  await expect(fee).toContainText("0.5%");
  await expect(dialog.getByRole("region",{name:"Offer review"})).toContainText("$100.00");
  expect(reads).toBe(3);
  expect(f.serviceCalls.filter(call=>call.action==="draft")).toHaveLength(1);
  await confirmOffer(page);
  await expect(page.getByRole("complementary",{name:"Trade room"})).toBeVisible();
  expect(f.serviceCalls.filter(call=>call.action==="draft")).toHaveLength(2);
  expect(f.calls.submitArk).toBe(0);
 }finally{await f.close();}
});

test("the fixed premium prices both ends of the reviewed range and signs the mixed payment windows",async({page},info)=>{
 test.setTimeout(60000);
 const marketConfigFile=info.outputPath("market.json");
 await writeFile(marketConfigFile,JSON.stringify({min_premium_bps:250,max_premium_bps:250}));
 const f=await boardingFixture({marketConfigFile});
 try{
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Create offer",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Create an offer"});
  const next=dialog.getByRole("button",{name:"Continue",exact:true});
  await dialog.getByRole("radio",{name:/Sell Bitcoin/}).check();
  await next.click();
  const premium=dialog.getByLabel("Premium (%)",{exact:true});
  await expect(premium).toHaveValue("2.5");
  await expect(premium).not.toBeEditable();
  await chooseOfferCurrency(dialog,"EUR");
  await replaceOfferMethod(dialog,"SEPA Instant");
  await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
  await dialog.getByRole("option",{name:"SEPA transfer",exact:true}).click();
  await dialog.getByRole("button",{name:"Amount range",exact:true}).click();
  await dialog.getByLabel("Minimum amount (EUR)",{exact:true}).fill("51.25");
  await dialog.getByLabel("Maximum amount (EUR)",{exact:true}).fill("102.50");
  await expect(dialog).toContainText("50,000–100,000 sats");
  await next.click();await next.click();await next.click();
  await expect(dialog.locator(".offer-review-pricing")).toContainText("Premium+2.5%");
  const draft=f.waitCommand("draft");
  await confirmOffer(page);
  const trade=await f.trade(JSON.parse((await draft).payload).command.trade_id);
  const signed=JSON.parse(JSON.parse(trade.details!).makerConsent.command.payload);
  expect(signed).toMatchObject({currency:"EUR",minimumFiat:"5125",fiat:"10250",minimum:"50000",principal:"100000",premiumBps:250,
    directFunding:{fundingWindow:9000},paymentOptions:[{method:"sepa-instant",seconds:21600},{method:"sepa",seconds:172800}]});
  expect(signed.directFunding).not.toHaveProperty("autoPairSellerMaxSats");
  expect(f.calls.submitArk).toBe(0);
 }finally{await f.close();}
});

test("automatic sale funding is off by default and follows the current fixed sale quote",async({page})=>{
 test.setTimeout(90000);
 const f=await boardingFixture();
 try{
  await page.setViewportSize({width:768,height:900});
  await page.goto(f.url);await createWallet(page);
  await openSettingsSection(page,"wallet");
  const setting=page.getByRole("checkbox",{name:"Fund sales automatically",exact:true});
  await expect(setting).not.toBeChecked();
  await setAutomaticSaleFunding(page,true);
  await page.reload();await unlockWallet(page,false);
  await openSettingsSection(page,"wallet");
  await expect(setting).toBeChecked();
  await uiCapture(page,"offer-controls","sale-funding-setting");
  await navigate(page,"Home");
  const create=page.getByRole("button",{name:"Create offer",exact:true});
  await create.click();
  await prepareOfferReview(page,{role:"seller",minimum:"100.00"});
  const dialog=page.getByRole("dialog",{name:"Create an offer"});
  const reserve=dialog.getByText("Reserved for automatic funding",{exact:true}).locator("..");
  await expect(reserve).toContainText("100,000 sats");
  await uiCapture(page,"offer-controls","sale-funding-review");
  const edit=dialog.getByRole("button",{name:"Edit payment and amount"});
  const review=dialog.getByRole("button",{name:"Review changes"});
  await edit.click();
  await dialog.getByRole("button",{name:"Amount range",exact:true}).click();
  await dialog.getByLabel("Maximum amount (USD)",{exact:true}).fill("200.00");
  await review.click();
  await expect(reserve).toHaveCount(0);
  await edit.click();
  await dialog.getByRole("button",{name:"Fixed amount",exact:true}).click();
  await dialog.getByLabel("Amount (USD)",{exact:true}).fill("150.00");
  await review.click();
  await expect(reserve).toContainText("150,000 sats");
  await page.keyboard.press("Escape");
  await setAutomaticSaleFunding(page,false);
  await navigate(page,"Home");await create.click();
  await expect(dialog.getByRole("button",{name:"Review deposit"})).toBeVisible();
  await expect(reserve).toHaveCount(0);
  await page.reload();await unlockWallet(page,false);
  await openSettingsSection(page,"wallet");
  await expect(setting).not.toBeChecked();
 }finally{await f.close();}
});

for(const width of [1440,390])test(`multiple methods, timers and draft deletion at ${width}px`,async({browser})=>{
 test.setTimeout(90000);
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width,height:900},reducedMotion:"reduce"}),page=await context.newPage();
 const errors:string[]=[];page.on("pageerror",e=>errors.push(e.message));
 try{
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");await page.getByRole("button",{name:"Create offer",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  const currency=dialog.getByRole("button",{name:"Currency USD",exact:true});
  await currency.click();
  await expect(dialog.getByRole("listbox",{name:"Currencies",exact:true}).locator("img").first()).toBeVisible();
  await uiCapture(page,`offer-controls/${width}`,"currency-dropdown",true);
  await page.keyboard.press("Escape");
  await expect(currency).toBeFocused();
  await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
  const options=dialog.getByRole("listbox",{name:"Payment methods",exact:true}).getByRole("option");
  await expect(options.first()).toHaveAccessibleName("Zelle");
  await expect(dialog.getByRole("option",{name:"Cash in person",exact:true})).toHaveCount(0);
  await expect(dialog.getByRole("option",{name:"Cash App",exact:true})).toHaveCount(1);
  await expect(dialog.getByRole("option",{name:"Bank transfer",exact:true})).toHaveCount(0);
  await expect(dialog.getByRole("option",{name:"SEPA transfer",exact:true})).toHaveCount(0);
  await expect(dialog.getByRole("option",{name:"SWIFT international transfer",exact:true})).toHaveCount(0);
  await dialog.getByRole("option",{name:"Wise",exact:true}).click();
  await expect(dialog.getByRole("listbox",{name:"Payment methods",exact:true})).toHaveCount(0);
  await expect(dialog.getByRole("button",{name:"Payment methods",exact:true})).toBeFocused();
  await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
  await dialog.getByRole("option",{name:"Zengin Furikomi",exact:true}).click();
  await expect(dialog.getByRole("listbox",{name:"Payment methods",exact:true})).toHaveCount(0);
  await expect(dialog.getByRole("button",{name:"Payment methods",exact:true})).toContainText("Wise, Zengin Furikomi");
  const amount=dialog.getByLabel("Amount (USD)",{exact:true});
  await expect(dialog.getByText(/^1 BTC [=≈] /)).toBeVisible();
  await expect(amount).toHaveValue("");
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await expect(dialog).toContainText("Enter an amount.");
  await dialog.getByRole("button",{name:"Amount range",exact:true}).click();
  await expect(dialog.getByLabel("Minimum amount (USD)",{exact:true})).toHaveValue("");
  await expect(dialog.getByLabel("Maximum amount (USD)",{exact:true})).toHaveValue("");
  await dialog.getByRole("button",{name:"Fixed amount",exact:true}).click();
  await amount.fill("100.00");
  await dialog.getByRole("button",{name:"Update rate",exact:true}).click();
  await expect(dialog.getByRole("button",{name:"Update rate",exact:true})).toBeEnabled();
  await expect(amount).toHaveValue("100.00");
  await expect(dialog.getByRole("slider")).toHaveCount(0);
  await expect(dialog.getByLabel("Premium (%)",{exact:true})).toBeVisible();
  const premiumHelp=dialog.getByRole("button",{name:"About Premium (%)",exact:true});
  await premiumHelp.click();
  await expect(dialog.getByRole("tooltip")).toContainText("2% above the market rate");
  await premiumHelp.press("Escape");
  await expect(dialog.getByRole("tooltip")).toHaveCount(0);
  await uiCapture(page,`offer-controls/${width}`,"payment-and-amount",true);
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  const chat=dialog.getByRole("slider",{name:/Wise/});
  await expect(dialog.getByRole("slider")).toHaveCount(0);
  await dialog.getByText("Change timing",{exact:true}).click();
  const listing=dialog.getByRole("group",{name:"Keep my offer listed for",exact:true});
  await listing.getByRole("button",{name:"3h",exact:true}).click();
  const slider=listing.getByRole("slider");
  await expect(slider).toHaveValue("10800");
  await slider.press("ArrowRight");
  await expect(listing.locator("output")).toHaveText("3h 1m");
  expect(await listing.locator("output").evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await slider.fill(String(7*3600));
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await expect(chat).toBeHidden();
  await dialog.getByText("Change timing",{exact:true}).click();
  await chat.fill(String(12*3600));
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  const timing=dialog.getByRole("region",{name:"Timing settings",exact:true});
  await timing.getByRole("button",{name:"Edit timing"}).click();
  const funding=dialog.getByLabel("Time to secure the trade",{exact:true});
  await expect(funding).toHaveValue("9000");
  await funding.selectOption("10800");
  await dialog.getByRole("button",{name:"Review changes"}).click();
  await expect(timing.getByText("Your time to secure the trade").locator("..")).toContainText("3h");
  await expect(timing.getByText(/Wise/).locator("..")).toContainText("12h");
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await uiCapture(page,`offer-controls/${width}`,"review",true);
  const command=f.waitCommand("draft");await confirmOffer(page);const id=JSON.parse((await command).payload).command.trade_id,trade=await f.trade(id),d=JSON.parse(trade.details!);
  expect(d).not.toHaveProperty("paymentMethods");
  expect(d).toMatchObject({publicDuration:25200,paymentOptions:[{method:"wise",seconds:43200},{method:"zengin"}],directFunding:{fundingWindow:10800}});expect(d.draftExpiresAt).toBeGreaterThan(Date.now()/1000+1750);expect(f.calls.submitArk).toBe(0);
  await page.getByRole("button",{name:"Back to your trades",exact:true}).click();
  const row=page.locator(`[data-owned-offer="${id}"]`);await row.getByRole("button",{name:"Delete draft",exact:true}).click();
  await expect(page.getByRole("dialog",{name:"Delete draft?"})).toBeVisible();await page.getByRole("dialog").getByRole("button",{name:"Delete draft",exact:true}).click();
  await expect(row).toHaveCount(0);await expect(page.getByRole("region",{name:"Offer management",exact:true})).toBeFocused();await page.reload();await unlockWallet(page);await navigate(page,"Home");
  await expect(page.getByRole("navigation",{name:"Main navigation"}).getByRole("button",{name:"Your trades",exact:true}).locator(".nav-count")).toHaveCount(0);
  await navigate(page,"Market");await expect(page.getByRole("button",{name:"Your offers",exact:true})).toHaveCount(0);
  expect(f.calls.submitArk).toBe(0);expect(errors).toEqual([]);expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  await navigate(page,"Settings");await openSettingsSection(page,"lock");
  await expect(page.getByRole("button",{name:"Lock now",exact:true})).toBeVisible();await expect(page.getByRole("button",{name:"View recovery phrase",exact:true})).toBeHidden();
  await openSettingsSection(page,"recovery");await expect(page.getByRole("button",{name:"View recovery phrase",exact:true})).toBeVisible();
  await navigate(page,"Settings");await openSettingsSection(page,"recovery");await expect(page.getByRole("button",{name:"View recovery phrase",exact:true})).toBeVisible();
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
  await dialog.getByRole("option",{name:"ACH transfer",exact:true}).click();
  await expect(dialog.getByRole("button",{name:"Continue",exact:true})).toBeDisabled();
  fail=false;await dialog.getByRole("button",{name:"Try again",exact:true}).click();await expect(dialog.getByRole("button",{name:"Continue",exact:true})).toBeEnabled();
  await chooseOfferCurrency(dialog,"JPY");await chooseOfferCurrency(dialog,"EUR");release();
  await expect(dialog).toContainText("1 BTC = 100,000 EUR");
  await expect(dialog.getByLabel("Amount (EUR)")).toHaveValue("");
  await replaceOfferMethod(dialog,"SWIFT international transfer");
  await dialog.getByLabel("Amount (EUR)").fill("100");
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await expect(dialog).toContainText("Fixture EUR corridor");
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  const draft=f.waitCommand("draft");
  await confirmOffer(page);
  const saved=await f.trade(JSON.parse((await draft).payload).command.trade_id);
  expect(JSON.parse(JSON.parse(saved.details!).makerConsent.command.payload).swift)
    .toEqual({currency:"EUR",route:"Fixture EUR corridor",hours:120});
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
  await dialog.getByRole("button",{name:"Edit payment and amount",exact:true}).click();
  await dialog.getByLabel("Amount (USD)",{exact:true}).fill("110.00");
  await dialog.getByRole("button",{name:"Review changes",exact:true}).click();
  await expect(dialog.getByRole("region",{name:"Offer review"})).toContainText("$110.00");
  await dialog.getByRole("button",{name:"Edit payment and amount",exact:true}).click();
  await replaceOfferMethod(dialog,"Wise");
  await dialog.getByRole("button",{name:"Review changes",exact:true}).click();
  await expect(dialog.getByRole("region",{name:"Offer review"})).toContainText("Wise");
  await dialog.getByRole("button",{name:"Edit payment and amount",exact:true}).click();
  await dialog.getByRole("button",{name:"Back",exact:true}).click();
  await dialog.getByRole("radio",{name:"Buy Bitcoin",exact:false}).check();
  await dialog.getByRole("button",{name:"Review changes",exact:true}).click();
  await expect(dialog.getByRole("region",{name:"Offer review"})).toContainText("Buy Bitcoin for");
  await expect(dialog).toHaveAccessibleDescription("");
  await expect(dialog.locator(".offer-review-pricing dd")).toContainText(["5,500 sats"]);
  await uiCapture(page,"journey/review-edit","corrected-review",true);
  await page.evaluate(async()=>{await Promise.allSettled(document.getAnimations().filter(a=>Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a=>a.finished));});
  await uiCapture(page,"journey/review-edit","corrected-review-settled",true);
  expect(f.calls.submitArk).toBe(0);
  const draft=f.waitCommand("draft");
  await confirmOffer(page);
  const trade=await f.trade(JSON.parse((await draft).payload).command.trade_id),payload=JSON.parse(JSON.parse(trade.details!).makerConsent.command.payload);
  expect(trade.maker_role).toBe("buyer");
  expect(payload).toMatchObject({fiat:"11000",minimumFiat:"11000",publicDuration:86400,paymentOptions:[{method:"wise",seconds:6*3600}]});
  for(const field of ["window","paymentMethods","paymentMethod"])expect(payload).not.toHaveProperty(field);
  expect(f.calls.submitArk).toBe(0);
 }finally{await context.close();await f.close();}
});


test("named offer templates reopen as editable drafts without carrying consent or redundant rate reads",async({browser})=>{
 test.setTimeout(60000);
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();
 try{
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  const reads=(operation:string)=>f.serviceCalls.filter(call=>call.operation===operation).length;
  await expect.poll(()=>reads("configuration")).toBeGreaterThan(0);
  const startup=reads("configuration");
  await page.getByRole("button",{name:"Create offer",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
  await expect.poll(()=>reads("rates")).toBe(1);
  expect(reads("configuration")).toBe(startup);
  expect(reads("command")).toBe(0);
  const templates=dialog.getByRole("region",{name:"Offer presets",exact:true});
  const saveFirst=dialog.getByRole("button",{name:"Save this order as preset",exact:true});
  const manage=dialog.getByRole("button",{name:"Manage templates",exact:true});
  await expect(templates).toHaveCount(0);
  await prepareOfferReview(page,{role:"seller",minimum:"100.00",maximum:"200.00"});
  expect(reads("rates")).toBe(1);
  expect(reads("command")).toBe(0);
  await expect(saveFirst).toBeEnabled();
  await expect(dialog.getByLabel("Offer template")).toHaveCount(0);
  await expect(manage).toHaveCount(0);
  await expect(templates).toBeVisible();
  const timing=await dialog.getByRole("region",{name:"Timing settings",exact:true}).boundingBox();
  expect((await templates.boundingBox())!.y).toBeGreaterThanOrEqual(timing!.y+timing!.height);
  await uiCapture(page,"templates/390","first-save-review",true);
  await saveFirst.click();
  await dialog.getByLabel("Template name").fill("Weekend range");
  await dialog.getByRole("button",{name:"Save",exact:true}).click();
  await expect(dialog.getByLabel("Offer template",{exact:true})).not.toHaveValue("");
  const id=await dialog.getByLabel("Offer template",{exact:true}).inputValue();
  await dialog.getByRole("button",{name:"Edit payment and amount",exact:true}).click();
  await dialog.getByRole("button",{name:"Back",exact:true}).click();
  const side=await dialog.getByRole("region",{name:"Offer side",exact:true}).boundingBox();
  expect((await templates.boundingBox())!.y).toBeGreaterThanOrEqual(side!.y+side!.height);
  await uiCapture(page,"templates/390","saved-templates-side",true);
  await dialog.getByLabel("Offer template",{exact:true}).selectOption("");await dialog.getByLabel("Offer template",{exact:true}).selectOption(id);
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await expect(dialog.getByLabel("Minimum amount (USD)")).toHaveValue("100.00");await expect(dialog.getByLabel("Maximum amount (USD)")).toHaveValue("200.00");
  expect(reads("rates")).toBe(1);
  expect(reads("command")).toBe(0);
  await page.reload();await unlockWallet(page);await navigate(page,"Home");await page.getByRole("button",{name:"Create offer",exact:true}).click();
  await expect(dialog.getByLabel("Offer template").locator("option")).toHaveCount(2);
  await dialog.getByLabel("Offer template").selectOption(id);
  await expect(dialog.getByRole("radio",{name:/Sell Bitcoin/})).toBeChecked();
  await dialog.getByRole("button",{name:"Manage templates",exact:true}).click();
  const manager=page.getByRole("dialog",{name:"Offer presets",exact:true});
  await manager.getByLabel("Template name").fill("Renamed range");
  await manager.getByRole("button",{name:"Rename",exact:true}).click();
  await expect(manager.getByRole("button",{name:"Use Renamed range",exact:true})).toBeVisible();
  await manager.getByRole("button",{name:"Delete template",exact:true}).click();
  await expect(manager).toContainText("No saved presets");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(templates).toHaveCount(0);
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

test("the currency picker reorders methods and every currency and payment SVG decodes",async({page})=>{
 test.setTimeout(60000);
 const fixture=await boardingFixture();
 try{
  await page.goto(fixture.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Create offer",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  async function checkIcons(icons:Locator,count:number){
   await expect(icons).toHaveCount(count);
   // Only options that enter the viewport request their images.
   await expect(icons.last()).not.toHaveAttribute("src",/.+/);
   for(const icon of await icons.all()){
    await icon.scrollIntoViewIfNeeded();
    await expect(icon).toHaveAttribute("src",/^\/assets\/(currencies|payment-methods)\/[a-z0-9-]+\.svg$/);
   }
   await icons.evaluateAll(images=>Promise.all(images.map(image=>(image as HTMLImageElement).decode())));
  }
  await dialog.getByRole("button",{name:"Currency USD",exact:true}).click();
  await checkIcons(dialog.getByRole("listbox",{name:"Currencies"}).locator("img.currency-asset"),currencies.length);
  await page.keyboard.press("Escape");
  const trigger=dialog.getByRole("button",{name:"Payment methods",exact:true});
  const menu=dialog.getByRole("listbox",{name:"Payment methods",exact:true});
  for(const [currency,first] of [["JPY","Zengin Furikomi"],["BRL","PIX"],["NZD","Wise"],["EUR","SEPA Instant"]]){
   await chooseOfferCurrency(dialog,currency);
   await trigger.click();
   await expect(menu.getByRole("option").first()).toHaveAccessibleName(first);
   if(currency==="EUR"){
    await checkIcons(dialog.locator(".method-menu img.method-asset"),paymentMethods.length);
    await dialog.getByLabel("Search payment methods").fill("cash");
    await expect(menu.getByRole("option",{name:"Cash App",exact:true})).toBeVisible();
    await expect(menu.getByRole("option",{name:"Cash in person",exact:true})).toHaveCount(0);
   }
   await page.keyboard.press("Escape");
  }
 }finally{await fixture.close();}
});

test("external crypto payments keep their selected order and the offer currency",async({page})=>{
 test.setTimeout(60000);
 const f=await boardingFixture();
 try{
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Create offer",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
  const next=dialog.getByRole("button",{name:"Continue",exact:true});
  await next.click();
  for(const [search,name] of [["xmr","Monero (XMR)"],["usdc","USDC"],["usdt","USDT"]]){
   await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
   await dialog.getByLabel("Search payment methods").fill(search);
   await dialog.getByRole("option",{name,exact:true}).click();
  }
  await expect(dialog).toContainText("Use a separate wallet");
  await dialog.getByLabel("Amount (USD)",{exact:true}).fill("100");
  await next.click();await next.click();await next.click();
  const draft=f.waitCommand("draft");
  await confirmOffer(page);
  const trade=await f.trade(JSON.parse((await draft).payload).command.trade_id);
  expect(trade.fiat_currency).toBe("USD");
  const signed=JSON.parse(JSON.parse(trade.details!).makerConsent.command.payload);
  expect(signed.paymentOptions).toMatchObject(["xmr","usdc","usdt"].map(method=>({method,class:"regular",seconds:86400})));
  expect(f.calls.submitArk).toBe(0);
 }finally{await f.close();}
});

test("a maker can find gift cards and sign the exact storefronts in order",async({page})=>{
 const f=await boardingFixture();
 try{
  await page.setViewportSize({width:390,height:844});
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Create offer",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
  const next=dialog.getByRole("button",{name:"Continue",exact:true});
  await next.click();
  for(const label of ["Amazon USA Gift Card","Amazon UK Gift Card","Google Play Gift Code"]){
   await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
   await dialog.getByLabel("Search payment methods").fill("gift");
   await expect(dialog.getByRole("option")).toHaveCount(24);
   await dialog.getByRole("option",{name:label,exact:true}).click();
  }
  await dialog.getByLabel("Amount (USD)",{exact:true}).fill("100");
  await next.click();await next.click();await next.click();
  const draft=f.waitCommand("draft");
  await confirmOffer(page);
  const trade=await f.trade(JSON.parse((await draft).payload).command.trade_id);
  const signed=JSON.parse(JSON.parse(trade.details!).makerConsent.command.payload);
  expect(signed.paymentOptions.map((o:{method:string})=>o.method)).toEqual(["amazon-giftcard-us","amazon-giftcard-uk","google-play-gift-code"]);
 }finally{await f.close();}
});

test("a maker can add, remove and sign multiple public custom payment names",async({page})=>{
 test.setTimeout(60000);
 const f=await boardingFixture();
 try{
  await page.setViewportSize({width:390,height:844});
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Create offer",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
  const next=dialog.getByRole("button",{name:"Continue",exact:true});
  const trigger=dialog.getByRole("button",{name:"Payment methods",exact:true});
  const search=dialog.getByLabel("Search payment methods");
  const custom=dialog.getByRole("button",{name:"Add custom method",exact:true});
  const name=dialog.getByLabel("Custom payment method",{exact:true});
  const add=dialog.getByRole("button",{name:"Add method",exact:true});
  await next.click();
  await trigger.click();await search.fill("Local transfer");await custom.click();
  await expect(name).toHaveValue("Local transfer");
  await expect(dialog).toContainText("This name is public");
  await name.fill(" ");await expect(add).toBeDisabled();
  await name.fill("A|B");await expect(add).toBeDisabled();
  await name.fill("x".repeat(41));await expect(add).toBeDisabled();
  await name.fill(" Local transfer ");await name.press("Enter");
  await expect(trigger).toContainText("Custom · Local transfer");
  await trigger.click();await custom.click();await name.fill("LOCAL TRANSFER");
  await expect(add).toBeDisabled();
  await name.fill("銀行振込");await add.click();
  await trigger.click();await dialog.getByRole("option",{name:"Custom · Local transfer",exact:true}).click();
  await expect(trigger).not.toContainText("Local transfer");
  for (const method of ["USDT","Wise"]){
   await trigger.click();await search.fill(method);
   await dialog.getByRole("option",{name:method,exact:true}).click();
  }
  await trigger.click();await search.fill("São Paulo");await search.press("Enter");
  await expect(name).toHaveValue("São Paulo");await add.click();
  await trigger.click();await expect(custom).toBeDisabled();
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Amount (USD)",{exact:true}).fill("100");
  await next.click();await next.click();await next.click();
  await expect(dialog).toContainText("Custom · 銀行振込");
  await expect(dialog).toContainText("Custom · São Paulo");
  const draft=f.waitCommand("draft");
  await confirmOffer(page);
  const trade=await f.trade(JSON.parse((await draft).payload).command.trade_id);
  const signed=JSON.parse(JSON.parse(trade.details!).makerConsent.command.payload);
  expect(signed.paymentOptions.map((o:{method:string})=>o.method)).toEqual(["custom:銀行振込","usdt","wise","custom:São Paulo"]);
  expect(f.calls.submitArk).toBe(0);
 }finally{await f.close();}
});
