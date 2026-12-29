import {test,expect,type BrowserContext} from "@playwright/test";
import {prepareOfferReview,confirmOffer} from "../../scripts/live-browser";
import {uiCapture} from "./ui-review";
import {LAB_SCENES} from "../src/dev/trade-scenes";

test.use({baseURL:process.env.ARKET_TEST_LAB_URL});

async function isolate(context:BrowserContext) {
  const origin=new URL(process.env.ARKET_TEST_LAB_URL!).origin;
  const effects:string[]=[],errors:string[]=[];
  await context.addInitScript(()=>{
    const effects:string[]=[];
    Object.assign(window,{labEffects:effects});
    const open=indexedDB.open.bind(indexedDB);
    indexedDB.open=(...args)=>{effects.push("indexedDB");return open(...args);};
    const Worker=window.Worker;
    window.Worker=class extends Worker {constructor(...args:ConstructorParameters<typeof Worker>){effects.push("worker");super(...args);}};
    const Socket=window.WebSocket;
    window.WebSocket=class extends Socket {constructor(...args:ConstructorParameters<typeof Socket>){effects.push("websocket");super(...args);}};
    const drop=indexedDB.deleteDatabase.bind(indexedDB);indexedDB.deleteDatabase=(...args)=>{effects.push("indexedDB delete");return drop(...args);};
    const databases=indexedDB.databases.bind(indexedDB);indexedDB.databases=()=>{effects.push("indexedDB read");return databases();};
  });
  context.on("request",request=>{
    const url=new URL(request.url());
    if(!/^https?:$/.test(url.protocol))return;
    if(url.origin!==origin||url.pathname.startsWith("/api/")||["fetch","xhr","eventsource"].includes(request.resourceType())&&!url.pathname.startsWith("/assets/"))effects.push(url.pathname);
  });
  context.on("page",page=>page.on("pageerror",error=>errors.push(error.message)));
  return {effects,errors};
}

async function telegramLab(context:BrowserContext) {
  const check=await isolate(context),page=await context.newPage();
  await page.goto("/?state=draft&maker=buyer&viewer=buyer&viewport=phone&telegram=1");
  const inbox=page.getByRole("region",{name:"Telegram inbox",exact:true});
  const click=(name:string)=>inbox.getByRole("button",{name,exact:true}).click();
  const frame=page.frameLocator('iframe[title="Interactive trade preview"]');
  const verifyLocal=async()=>{
    for(const root of [page,frame])
      expect(await root.locator("body").evaluate(()=>Reflect.get(window,"labEffects"))).toEqual([]);
    expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
  };
  return {page,frame,click,log:inbox.getByRole("log"),verifyLocal};
}

test("lab Telegram separates the published offer from private updates and sends only a generic chat alert to the peer",async({context})=>{
  const {page,frame,click,log,verifyLocal}=await telegramLab(context);
  await frame.getByRole("button",{name:"Lock 5,000 sats and publish offer",exact:true}).click();
  await frame.getByRole("button",{name:"Lock 5,000 sats to escrow",exact:true}).click();
  await expect(log).toContainText("Trade 334772");
  await expect(log).toContainText("Your offer is live.");
  await expect(log).not.toContainText("New offer");
  await click("Seller inbox");
  await expect(log).toContainText("New offer · Sell BTC");
  await expect(log).toContainText("Find offer 334772 in Arket.");
  await expect(log).not.toContainText("Your offer is live.");
  await page.getByLabel("Starting state",{exact:true}).selectOption("funded");
  await expect(log).toContainText("Escrow is funded.");
  await page.getByLabel("Screen size",{exact:true}).selectOption("small");
  await expect(page.locator("iframe")).toHaveAttribute("width","320");
  await frame.getByLabel("Message",{exact:true}).fill("Private payment reference");
  await frame.getByRole("button",{name:"Send",exact:true}).click();
  await expect(frame.getByRole("log",{name:"Trade messages"})).toContainText("Private payment reference");
  await frame.getByRole("button",{name:/^I've sent /}).click();
  await expect(log).not.toContainText("The buyer reported payment.");
  await frame.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
  for(const role of ["Seller","Buyer"]){
    await click(role+" inbox");
    await expect(log).toContainText("The buyer reported payment. This does not confirm receipt.");
    expect((await log.innerText()).match(/Escrow is funded\./g)).toHaveLength(1);
    await expect(log).not.toContainText("Private payment reference");
    await expect(log.getByText(/New message from your trading partner/)).toHaveCount(role==="Seller"?1:0);
  }
  await verifyLocal();
});

test("lab Telegram settings, tests and pairing stay local to one trader on a phone",async({context})=>{
  const {page,click,log,verifyLocal}=await telegramLab(context);
  await page.setViewportSize({width:390,height:844});
  await click("Alert settings");
  await page.getByRole("switch",{name:"Trade updates"}).uncheck();
  await page.getByRole("button",{name:"Save changes",exact:true}).click();
  await page.getByLabel("Starting state",{exact:true}).selectOption("funded");
  await click("Seller inbox");
  await expect(log).toContainText("Escrow is funded.");
  await click("Buyer inbox");
  await expect(log).not.toContainText("Escrow is funded.");
  await click("Send test");
  await expect(log).toContainText("Arket test alert.");
  await click("Clear messages");
  await expect(log).not.toContainText("Arket test alert.");
  await click("Disconnect");
  await expect(log).toContainText("Disconnected.");
  await page.getByLabel("Starting state",{exact:true}).selectOption("payment_sent");
  await click("Seller inbox");
  await expect(log).toContainText("The buyer reported payment.");
  await click("Buyer inbox");
  await expect(log).not.toContainText("The buyer reported payment.");
  await click("Connect");
  await expect(log).toContainText("Your Arket confirmation code is");
  const code=(await log.innerText()).match(/confirmation code is (\d{6})/)![1];
  const input=page.getByLabel("Confirmation code",{exact:true});
  await input.fill(code==="000000"?"111111":"000000");
  await click("Enable alerts");
  await expect(page.getByRole("alert")).toBeVisible();
  await input.fill(code);
  await click("Enable alerts");
  await expect(log).toContainText("Arket is connected.");
  await click("Seller inbox");
  await expect(log).toContainText("Escrow is funded.");
  await expect(log).not.toContainText("confirmation code");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  await verifyLocal();
});

test("lab Telegram filters new offers even while collapsed and resets the simulation",async({context})=>{
  const {page,click,log,verifyLocal}=await telegramLab(context);
  await click("Seller inbox");
  await click("Alert settings");
  await page.getByRole("button",{name:/Buy or sell · Any currency/}).click();
  await page.getByLabel("Currency",{exact:true}).selectOption("EUR");
  await page.getByRole("button",{name:"Update filter"}).click();
  await page.getByRole("button",{name:"Save changes"}).click();
  const scene=page.getByLabel("Starting state",{exact:true});
  await scene.selectOption("listed");
  await expect(log).not.toContainText("New offer");
  await page.getByRole("button",{name:"Hide inbox"}).click();
  await scene.selectOption("mixed-offer");
  await page.getByRole("button",{name:"Telegram inbox"}).click();
  await expect(log).toContainText("100.00 EUR");
  await expect(log.locator("article")).toHaveCount(1);
  await click("Send test");
  await page.getByRole("button",{name:"Reset preview"}).click();
  await click("Seller inbox");
  await expect(log.locator("article")).toHaveCount(1);
  await expect(log).toContainText("100.00 EUR");
  await expect(page).toHaveURL(/telegram=1/);
  await verifyLocal();
});

for(const surface of ["market","offers"])test(`create and publish a custom lab offer from ${surface}`,async({browser,baseURL})=>{
 const context=await browser.newContext({baseURL}),check=await isolate(context),page=await context.newPage();
 try{
  await page.goto(`/?frame=1&surface=${surface}&count=0&scenario=empty`);
  if(surface==="market")await expect(page.getByRole("heading",{name:"No open offers",exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Create offer",exact:true}).first().click();
  await prepareOfferReview(page,{role:"seller",minimum:"80",maximum:"125",method:"Wise",contractDescription:"Use the agreed reference."});
  await confirmOffer(page);
  const room=page.locator("[data-trade-state]");
  await expect(room).toHaveAttribute("data-trade-state","draft");
  await expect(page.locator(".trade-principal")).toContainText("You sell up to");
  await expect(page.locator(".trade-principal")).toContainText("You receive up to");
  await expect(page.getByRole("complementary",{name:"Trade room"})).toContainText("Use the agreed reference.");
  await room.getByRole("button",{name:"Lock 6,250 sats and publish offer"}).click();
  await page.getByRole("button",{name:"Lock 6,250 sats to escrow"}).click();
  await expect(room).toHaveAttribute("data-trade-state","listed");
  await expect(page.locator(".trade-principal")).toContainText("You receive up to");
  await expect(page.getByRole("complementary",{name:"Trade room"})).toContainText("Wise");
  await expect(page.getByRole("complementary",{name:"Trade room"})).toContainText("Use the agreed reference.");
  await page.getByRole("button",{name:"Back to your trades"}).click();
  await expect(page.locator("[data-owned-offer]")).toHaveCount(1);
  expect(await page.evaluate(()=>(window as any).labEffects)).toEqual([]);
  expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
 }finally{await context.close();}
});

for(const width of [1440,390])test(`compact trade confirmation, empty chat and participant ruling at ${width}px`,async({browser,baseURL})=>{
 const context=await browser.newContext({baseURL,viewport:{width,height:900},reducedMotion:"reduce"}),check=await isolate(context),page=await context.newPage();
 try{
  await page.goto("/?frame=1&state=draft&maker=buyer&viewer=buyer");
  await page.getByRole("button",{name:"Lock 5,000 sats and publish offer",exact:true}).click();
  const dialog=page.getByRole("dialog");
  await expect(dialog.getByRole("figure",{name:"Signing overview"})).toContainText("Locked deposit");
  await expect(dialog.getByText("Platform fee",{exact:true})).toBeHidden();
  await expect(dialog.locator(".dialog-consequences")).toHaveCount(0);
  await uiCapture(page,`compact-trade/${width}`,"funding-review",true);
  await dialog.getByRole("button",{name:"Lock 5,000 sats to escrow",exact:true}).click();
  await expect(page.locator("#trade-next-action")).toHaveText("Checking your funds…");
  await expect(page.getByText("Payment progress",{exact:true})).toHaveCount(0);
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","listed");
  await page.goto("/?frame=1&state=funded&maker=seller&viewer=buyer&scenario=empty");
  const messages=page.getByRole("log",{name:"Trade messages"});
  await expect(messages).toHaveText("Agree with seller on where to send the payment");
  const composer=page.getByLabel("Message",{exact:true});
  const start=await composer.boundingBox();
  expect((await messages.boundingBox())!.height).toBeLessThanOrEqual(160);
  await uiCapture(page,`compact-trade/${width}`,"empty-chat",true);
  await composer.fill("Hello");
  await page.getByRole("button",{name:"Send",exact:true}).click();
  await expect(messages.getByText("Hello",{exact:true})).toBeInViewport({ratio:1});
  expect(await composer.boundingBox()).toEqual(start);
  await page.goto("/?frame=1&state=disputed&maker=buyer&viewer=buyer");
  const statement=page.getByRole("textbox",{name:"Statement for the platform"});
  await expect(statement).toBeVisible();
  const formBounds=(await statement.boundingBox())!;
  const termsBounds=(await page.locator(".trade-principal").boundingBox())!;
  expect(Math.abs(formBounds.x-termsBounds.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(formBounds.width-termsBounds.width)).toBeLessThanOrEqual(1);
  await expect(page.getByRole("button",{name:"Send my statement"})).toBeDisabled();
  await statement.fill("The payment has not arrived.");
  await page.getByRole("radio",{name:/Share no chat/}).check();
  await expect(page.getByRole("button",{name:"Send my statement"})).toBeEnabled();
  await uiCapture(page,`compact-trade/${width}`,"statement",true);
  await page.goto("/?frame=1&state=ruling-buyer&maker=seller&viewer=buyer");
  const dispute=page.getByRole("region",{name:"Dispute",exact:true});
  await expect(dispute.getByRole("list")).toHaveCount(0);
  await expect(dispute.locator("[aria-label='Combined dispute payouts']")).toContainText("Buyer receives");
  await expect(dispute.locator(".allocation-row")).toHaveCount(0);
  await expect(dispute.getByRole("button",{name:"Approve dispute payment",exact:true})).toBeEnabled();
  await uiCapture(page,`compact-trade/${width}`,"ruling",true);
  await page.goto("/?frame=1&surface=arbitration&maker=seller");
  await expect(page.locator(".allocation-row:visible")).toHaveCount(3);
  await page.getByRole("button",{name:"Review ruling",exact:true}).click();
  await expect(page.getByRole("dialog").locator(".allocation-row")).toHaveCount(3);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  expect(await page.evaluate(()=>(window as any).labEffects)).toEqual([]);expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
 }finally{await context.close();}
});

for(const width of [1440,390])test(`direct offer actions at ${width}px`,async({page})=>{
  await page.setViewportSize({width,height:900});
  await page.goto("/?frame=1&state=listed&maker=seller&viewer=buyer");
  await page.getByRole("button",{name:/accept offer/i}).click();
  const review=page.getByRole("dialog");
  await review.getByText("Trade terms",{exact:true}).click();
  await expect(review.getByText("Your funds lock before the match.")).toBeVisible();
  await expect(review.getByText("You authorize a full automatic return to your wallet if someone else accepts first, or if the maker cancels early or misses the funding deadline.")).toBeVisible();
});

test("every trade lab scene renders the product screen without wallet, API or database access",async({browser,baseURL})=>{
  test.setTimeout(120000);
  const context=await browser.newContext({baseURL,viewport:{width:390,height:844}}),check=await isolate(context),page=await context.newPage();
  try{
    for(const scene of LAB_SCENES){
      await page.goto(`/?frame=1&state=${scene.id}&maker=buyer&viewer=buyer&viewport=phone`);
      if(["maker-absent","bond-pending","bond-settled"].includes(scene.id))await expect(page.getByRole("heading",{name:"The funding window ended"})).toBeVisible();
      else await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state",scene.state);
      if(scene.id==="bond-pending"||scene.id==="bond-settled"){
        const receipt=page.locator(".receipt");
        await expect(receipt).toContainText(scene.id==="bond-pending"?"Penalty pending":"Penalty paid");
        await expect(receipt).not.toContainText(/Compensation|Your funds have returned/);
      }
      await expect(page.getByText("Visual preview · sample funds",{exact:true})).toBeVisible();
      if(scene.id==="listed"){
        await expect(page.locator('.progress-rail [aria-current="step"]')).toContainText("Public");
        const waiting=page.locator(".trade-personas").getByRole("status");
        await expect(waiting).toHaveText("Waiting for a taker");
        expect(await waiting.evaluate(node=>getComputedStyle(node,"::before").animationName)).toBe("taker-wait");
        await page.emulateMedia({reducedMotion:"reduce"});
        expect(await waiting.evaluate(node=>getComputedStyle(node,"::before").animationName)).toBe("none");
        await page.emulateMedia({reducedMotion:"no-preference"});
      }
      if(scene.id==="matched"){
        await expect(page.getByRole("region",{name:"Chat",exact:true})).toBeVisible();
        await expect(page.getByText("Waiting for a taker",{exact:true})).toHaveCount(0);
      }
      expect(await page.evaluate(()=>({effects:(window as unknown as {labEffects:string[]}).labEffects,overflow:document.documentElement.scrollWidth>innerWidth})),scene.id).toEqual({effects:[],overflow:false});
    }
    expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
  }finally{await context.close();}
});

test("expanded lab shares bounded lists, availability and receipts without live owners",async({browser,baseURL})=>{
 test.setTimeout(120000);
 const context=await browser.newContext({baseURL,viewport:{width:390,height:844},reducedMotion:"reduce"}),check=await isolate(context),page=await context.newPage();
 try{
  for(const surface of ["market","offers","progress","history","wallet"]){
   await page.goto(`/?frame=1&surface=${surface}&count=250&seed=coherent&scenario=mixed`);
   await expect(page.getByRole("heading",{name:surface==="market"?"Market":surface==="offers"?"Your offers":surface==="progress"?"In progress":surface==="history"?"Trade history":"Wallet activity",exact:true}).first()).toBeVisible();
   const rows=page.locator(surface==="market"?"[data-offer-id]":surface==="offers"?"[data-owned-offer]":surface==="wallet"?"[data-wallet-activity-id]":"[data-activity-trade]");
   await expect(rows).toHaveCount(25);
   if(surface==="history"){
    for(const [action,sign] of [["Buy Bitcoin","+"],["Sell Bitcoin","−"]]){
     const completed=rows.filter({hasText:action}).filter({hasText:"Completed"}).first();
     await expect(completed.locator(".trade-row-amount small")).toHaveText(`${sign}100,000 sats`);
    }
    await expect(rows.filter({hasText:"Withdrawn"}).first().locator(".trade-row-amount small")).toHaveText("100,000 sats");
   }
   await page.getByRole("button",{name:/^More (offers|trades|history|wallet activity)$/}).click();await expect(rows).toHaveCount(50);
   expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  }
  await page.goto("/?frame=1&surface=offers&count=5&seed=coherent");
  const id=(await page.locator("[data-owned-offer]").filter({has:page.getByRole("button",{name:"Pause offer",exact:true})}).first().getAttribute("data-owned-offer"))!,row=page.locator(`[data-owned-offer="${id}"]`);
  const deposit=await row.locator(".offer-state strong").textContent();
  await row.getByRole("button",{name:"Pause offer",exact:true}).focus();await page.keyboard.press("Enter");
  await expect(row).toContainText("Paused · Hidden from the market");await expect(row.locator(".offer-state strong")).toHaveText(deposit!);
  await expect(row.getByRole("button",{name:"Resume offer",exact:true})).toBeFocused();
  await page.getByRole("navigation",{name:"Sample screens"}).getByRole("button",{name:"Market",exact:true}).click();await expect(page.locator(`[data-offer-id="${id}"]`)).toHaveCount(0);
  await page.getByRole("navigation",{name:"Sample screens"}).getByRole("button",{name:"Your offers",exact:true}).click();
  const returned=page.locator(`[data-owned-offer="${id}"]`);await returned.getByRole("button",{name:"Resume offer",exact:true}).click();await expect(returned.locator(".offer-state")).toContainText("Listed");
  await returned.getByRole("button",{name:"Open offer",exact:true}).click();await expect(page.locator("[data-trade-id]")).toHaveAttribute("data-trade-id",id);
  await page.getByRole("button",{name:"Back to your trades",exact:true}).click();await expect(returned).toBeVisible();
  await returned.getByRole("button",{name:"Close offer",exact:true}).click();await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("dialog").getByRole("button",{name:"Close offer",exact:true}).click();await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","withdrawn");
  await page.getByRole("button",{name:"Back to your trades",exact:true}).click();
  await page.getByRole("navigation",{name:"Sample screens"}).getByRole("button",{name:"Trade history",exact:true}).click();await expect(page.locator(`[data-activity-trade="${id}"]`)).toBeVisible();
  await page.getByRole("navigation",{name:"Sample screens"}).getByRole("button",{name:"Wallet activity",exact:true}).click();
  await page.getByRole("button",{name:"View receipt",exact:true}).first().click();await expect(page.getByRole("dialog")).toContainText("Amount and latest payment status.");await page.keyboard.press("Escape");
  await page.getByRole("navigation",{name:"Sample screens"}).getByRole("button",{name:"Market",exact:true}).click();
  const publicOffer=page.locator("[data-offer-id]").first(),acceptedID=await publicOffer.getAttribute("data-offer-id");
  await publicOffer.click();await page.getByRole("radio",{name:/Wise/}).check();await page.getByRole("button",{name:/sats and accept offer/}).click();
  await page.getByRole("dialog").getByRole("button",{name:/^Lock [\d,]+ sats to escrow$/}).click();
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","matched");
  await page.getByRole("button",{name:"Back to your trades",exact:true}).click();
  await expect(page.locator(`[data-offer-id="${acceptedID}"]`)).toHaveCount(0);
  await page.getByRole("navigation",{name:"Sample screens"}).getByRole("button",{name:"In progress",exact:true}).click();
  await expect(page.locator(`[data-activity-trade="${acceptedID}"]`)).toBeVisible();
  expect(await page.evaluate(()=>(window as any).labEffects)).toEqual([]);expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
 }finally{await context.close();}
});

for(const width of [390,1440])test(`offer groups retain keyboard focus and support pagination: ${width}`,async({browser,baseURL})=>{
 const context=await browser.newContext({baseURL,viewport:{width,height:900},reducedMotion:"reduce"}),check=await isolate(context),page=await context.newPage();
 const offers=page.getByRole("region",{name:"Your public offers",exact:true});
 const rows=page.locator("[data-owned-offer]");
 try{
  await page.goto("/?frame=1&surface=offers&count=5&seed=focus");
  await expect(rows).toHaveCount(5);
  await expect(offers.locator("[data-owned-offer]")).toHaveCount(4);
  await expect(page.getByRole("region",{name:"Unpublished offers",exact:true}).locator("[data-owned-offer]")).toHaveCount(1);
  const row=offers.locator("[data-owned-offer]").filter({has:page.getByRole("button",{name:"Pause offer",exact:true})}).first();
  const id=await row.getAttribute("data-owned-offer");
  await row.getByRole("button",{name:"Pause offer",exact:true}).focus();
  await page.keyboard.press("Enter");
  const paused=offers.locator(`[data-owned-offer="${id}"]`);
  await expect(paused.getByRole("button",{name:"Resume offer",exact:true})).toBeFocused();
  await paused.getByRole("button",{name:"Open offer",exact:true}).click();
  await page.getByRole("button",{name:"Back to your trades",exact:true}).click();
  await expect(paused.getByRole("button",{name:"Resume offer",exact:true})).toBeVisible();
  await page.goto("/?frame=1&surface=offers&count=50&seed=focus");
  await expect(rows).toHaveCount(25);
  await page.getByRole("button",{name:"More trades",exact:true}).click();
  await expect(rows).toHaveCount(50);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);expect(await page.evaluate(()=>(window as any).labEffects)).toEqual([]);
 }finally{await context.close();}
});

for(const scenario of ["empty","loading","unknown","failed","taken","stale","paused"])
test(`expanded lab scenario is explicit and isolated: ${scenario}`,async({browser,baseURL})=>{
 const context=await browser.newContext({baseURL}),check=await isolate(context),page=await context.newPage();
 try{
  await page.goto(`/?frame=1&surface=${scenario==="stale"?"room":"offers"}&state=listed&maker=buyer&viewer=seller&scenario=${scenario}&count=5`);
  if(scenario==="empty")await expect(page.getByRole("heading",{name:"No offers yet",exact:true})).toBeVisible();
  else if(scenario==="loading")await expect(page.getByRole("status").filter({hasText:"Loading your offers"})).toBeVisible();
  else if(scenario==="paused"){await expect(page.getByRole("button",{name:"Pause offer",exact:true})).toHaveCount(0);await expect(page.getByRole("button",{name:"Resume offer",exact:true})).toHaveCount(5);}
  else if(scenario==="stale"){await expect(page.getByText("This offer is no longer available.")).toBeVisible();await expect(page.getByRole("button",{name:/sats and accept offer/})).toHaveCount(0);}
  else if(scenario==="taken"){
   const row=page.locator("[data-owned-offer]").first(),id=await row.getAttribute("data-owned-offer");
   await row.getByRole("button",{name:"Pause offer",exact:true}).click();
   await expect(page.locator(`[data-owned-offer="${id}"]`)).toHaveCount(0);
   await expect(page.getByRole("status")).toContainText("This offer was taken. Open the trade to continue.");
   await page.getByRole("button",{name:"Open trade",exact:true}).click();await expect(page.locator("[data-trade-id]")).toHaveAttribute("data-trade-id",id!);
   await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","matched");
  }
  else{const row=page.locator("[data-owned-offer]").first();await row.getByRole("button",{name:"Pause offer",exact:true}).click();await expect(row).toContainText(scenario==="unknown"?"Checking whether your offer paused":"Sample refusal");if(scenario==="unknown"){await row.getByRole("button",{name:"Check saved result",exact:true}).click();await expect(row).toContainText("Paused · Hidden from the market");}}
  expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);expect(await page.evaluate(()=>(window as any).labEffects)).toEqual([]);
 }finally{await context.close();}
});

test("lab controls use real viewport sizes, retain shareable links and work on a phone",async({browser,baseURL})=>{
  const context=await browser.newContext({baseURL,viewport:{width:390,height:844},reducedMotion:"reduce"}),check=await isolate(context),page=await context.newPage();
  try{
    await page.goto("/?state=funded&maker=buyer&viewer=seller&viewport=phone");
    await expect(page.getByRole("heading",{name:"Trade lab",exact:true})).toBeVisible();
    const frame=page.frameLocator("iframe");
    await expect(frame.getByText("You · seller",{exact:true})).toBeVisible();
    const fullSize=await page.getByRole("link",{name:"Open at full size"}).evaluate(link=>(link as HTMLAnchorElement).href);
    expect(fullSize).toBe(page.frames()[1].url());
    expect(new URL(fullSize).pathname).toBe("/");
    await page.getByLabel("Screen size",{exact:true}).selectOption("small");
    await expect(page.locator("iframe")).toHaveAttribute("width","320");
    await expect.poll(()=>page.frames()[1]?.evaluate(()=>innerWidth)).toBe(320);
    await page.getByLabel("View as",{exact:true}).selectOption("buyer");
    await expect(frame.getByRole("button",{name:/^I've sent /})).toBeEnabled();
    await page.getByLabel("Offer created by",{exact:true}).selectOption("seller");
    await expect(page).toHaveURL(/maker=seller/);
    await expect(frame.getByText("You · buyer",{exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Next state",exact:true}).click();
    await expect(page).toHaveURL(/state=payment_sent/);
    await page.goBack();await expect(page).toHaveURL(/state=funded/);
    await page.getByRole("button",{name:"Reset preview",exact:true}).click();
    await expect(frame.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","funded");
    await page.getByLabel("Starting state",{exact:true}).selectOption("refunded");
    await expect(frame.getByText("Trade cancelled.",{exact:true})).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
    await page.setViewportSize({width:1440,height:900});
    await page.getByRole("searchbox",{name:"Find a state"}).fill("nothing matches this");
    await expect(page.getByText("No matching states. Try another word.")).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
    expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
  }finally{await context.close();}
});

test("a retired offer never asks for fresh funds and keeps the maker's return available",async({browser,baseURL})=>{
  const context=await browser.newContext({baseURL,viewport:{width:390,height:844}}),check=await isolate(context),page=await context.newPage();
  try{
    for(const [state,viewer] of [["draft","seller"],["listed","buyer"],["listed","seller"],["paused","seller"]]){
      await page.goto(`/?frame=1&state=${state}&maker=seller&viewer=${viewer}&scenario=retired`);
      await expect(page.getByText(viewer==="buyer"?/This offer is no longer available/:/Ark changed its signing key/)).toBeVisible();
      await expect(page.getByRole("button",{name:/sats and (accept|publish)|^Receive .*sats|^(Pause|Resume|Renew) offer$/})).toHaveCount(0);
      await expect(page.getByText(/You need .* more sats/)).toHaveCount(0);
      if(viewer==="seller"&&state!=="draft")await expect(page.getByRole("button",{name:"Close offer",exact:true})).toBeEnabled();
    }
    expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
  }finally{await context.close();}
});

for(const maker of ["buyer","seller"] as const)test(`lab offer acceptance uses the current review with a ${maker} maker`,async({browser,baseURL})=>{
  const viewer=maker==="buyer"?"seller":"buyer";
  const context=await browser.newContext({baseURL,viewport:{width:390,height:844}}),check=await isolate(context),page=await context.newPage();
  try{
    await page.goto(`/?frame=1&state=listed&maker=${maker}&viewer=${viewer}`);
    await expect(page.locator(".trade-estimate-note")).toHaveText("Fixed when you accept.");
    await expect(page.getByRole("button",{name:/sats and accept offer/})).toBeEnabled();
    await page.getByRole("button",{name:/sats and accept offer/}).click();
    const review=page.getByRole("dialog"),choice=review.getByRole("region",{name:"Your name and picture for this trade",exact:true});
    await expect(choice.locator(".identity-name")).toHaveText(/\S+/);
    const originalName=await choice.locator(".identity-name").innerText();
    const original=await choice.locator("img").getAttribute("src");
    await choice.getByRole("button",{name:"Change persona",exact:true}).click();
    await expect(choice.locator("img")).not.toHaveAttribute("src",original!);
    await expect(choice.locator(".identity-name")).not.toHaveText(originalName);
    await expect(review).not.toContainText(/\b(?:standings?|reputation|offline)\b/i);
    await expect(review).not.toContainText(/renewal|new name and portrait|window starts/i,{useInnerText:true});
    for(const [name,detail] of [
      ["About trade persona","Each trade gets a new name and portrait."],
      ["About payment window","The window starts when escrow is ready."],
      ["Sign. About who signs",viewer==="buyer"?"one free escrow renewal":"free escrow renewals"],
    ]){
      const trigger=review.getByRole("button",{name,exact:true});
      await trigger.click();
      await expect(review.getByRole("tooltip")).toContainText(detail);
      await trigger.press("Escape");
      await expect(review.getByRole("tooltip")).toHaveCount(0);
    }
    const selected=await choice.locator(".identity-name").textContent();
    await page.keyboard.press("Escape");
    await page.getByRole("button",{name:/sats and accept offer/}).click();
    await expect(choice.locator(".identity-name")).toHaveText(selected!);
    if(viewer==="seller")await expect(review).toContainText("100,000 sats for the sale and a 5,000-sat deposit together in escrow");
    await review.getByRole("button",{name:`Lock ${viewer==="seller"?"105,000":"5,000"} sats to escrow`,exact:true}).click();
    await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","matched");
    await expect(page.getByRole("region",{name:"Chat",exact:true})).toBeVisible();
    if(viewer==="buyer")await expect(page.getByRole("button",{name:/^I've sent /})).toHaveCount(0);
    await page.getByRole("button",{name:maker==="buyer"?"Simulate buyer wallet returning":"Simulate seller funding"}).click();
    await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","funded");
    await expect(page.locator(".trade-persona.is-own .identity-name")).toHaveText(selected!);
    await expect(page.locator(".trade-estimate-note")).toHaveCount(0);
    expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
  }finally{await context.close();}
});

for(const maker of ["buyer","seller"] as const)test(`lab actions keep real confirmations and receipts with a ${maker} maker`,async({browser,baseURL})=>{
  const context=await browser.newContext({baseURL,viewport:{width:390,height:844}}),check=await isolate(context),page=await context.newPage();
  try{
    await page.goto(`/?frame=1&state=payment_sent&maker=${maker}&viewer=seller`);
    await expect(page.locator(".trade-persona .identity-name").first()).toHaveText(/\S+/);
    const names=await page.locator(".trade-persona .identity-name").allTextContents();
    await expect(page.getByRole("button",{name:"Release Bitcoin",exact:true})).toBeEnabled();
    await page.getByRole("button",{name:"Release Bitcoin",exact:true}).click();
    await expect(page.getByRole("dialog",{name:"Release Bitcoin?",exact:true})).toContainText(/received \$100(?:\.00)? USD via/);
    await page.getByRole("button",{name:"Confirm payment and release",exact:true}).click();
    await expect(page.locator("#trade-next-action")).toHaveText("Sending Bitcoin to the buyer…");
    await expect(page.getByRole("button",{name:"Release Bitcoin",exact:true})).toHaveCount(0);
    await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","completed");
    await expect(page.getByText("Trade complete.",{exact:true})).toBeVisible();
    await expect(page.locator(".trade-persona .identity-name")).toHaveText(names);
    await page.getByRole("button",{name:"Open wallet",exact:true}).click();
    await expect(page.getByText(/Preview only: no funds moved/)).toBeVisible();
    await page.goto(`/?frame=1&state=funded&maker=${maker}&viewer=buyer`);
    await expect(page.getByLabel("Message",{exact:true})).toBeVisible();
    await page.getByLabel("Message",{exact:true}).fill("Reviewing the payment instructions.");
    await page.getByRole("button",{name:"Send",exact:true}).click();
    await expect(page.getByText("Reviewing the payment instructions.",{exact:true})).toBeVisible();
    await expect(page.locator(".trade-actions")).not.toContainText(/Funds secured|Ready for fiat payment/);
    await page.getByRole("button",{name:"I've sent 100 USD",exact:true}).click();
    await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","funded");
    const paymentReport=page.getByRole("dialog",{name:"Confirm you sent the payment?"});
    await expect(paymentReport).toContainText(/sent \$100(?:\.00)? USD/);
    await expect(paymentReport).toContainText("The Bitcoin stays in escrow until release.");
    await expect(paymentReport).not.toContainText(/renewal/i,{useInnerText:true});
    const approval=paymentReport.getByRole("button",{name:"About payout approval"});
    await approval.click();
    await expect(paymentReport.getByRole("tooltip")).toContainText("release the same payout after escrow renewal without you signing again. Amounts and destinations stay fixed.");
    await approval.press("Escape");
    await expect(paymentReport.getByRole("definition")).toHaveText(maker==="buyer"?["104,500 sats","500 sats"]:["104,000 sats","1,000 sats"]);
    await expect(paymentReport).not.toContainText(/return each trader|refund|no payment is owed/i);
    await page.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
    await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","payment_sent");
    await expect(page.locator("#trade-next-action")).toHaveText("Waiting for seller confirmation and Bitcoin release");
    await expect(page.locator(".trade-actions")).not.toContainText("Waiting for the seller");
    expect(await page.evaluate(()=>(window as unknown as {labEffects:string[]}).labEffects)).toEqual([]);
    expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
  }finally{await context.close();}
});

test("a cancellation request replaces release controls until confirmed",async({page})=>{
  await page.setViewportSize({width:360,height:640});
  await page.goto("/?frame=1&state=payment_sent&maker=buyer&viewer=seller");
  const release=page.getByRole("button",{name:"Release Bitcoin",exact:true});
  await expect(release).toBeInViewport({ratio:1});
  await expect(page.locator("#trade-next-action")).toContainText("Check that you received it");
  await page.getByText("More trade options",{exact:true}).click();
  await page.getByRole("button",{name:"Ask to cancel"}).click();
  await page.getByRole("dialog").getByRole("button",{name:"Ask to cancel"}).click();
  await expect(page.locator("#trade-next-action")).toHaveText(/Sending your cancellation request/);
  await expect(release).toHaveCount(0);
  await expect(page.getByText("Payment reported",{exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"Withdraw my request"}).click();
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","payment_sent");
  await expect(release).toBeEnabled();
});

test("payment responds immediately and only shows progress after a quarter second",async({page})=>{
  await page.emulateMedia({reducedMotion:"reduce"});
  const start=Date.UTC(2026,0,1);
  await page.clock.install({time:start});
  await page.goto("/?frame=1&state=funded&maker=seller&viewer=buyer");
  const paid=page.getByRole("button",{name:"I've sent 100 USD",exact:true});
  const chat=page.locator(".chat-compose");
  await expect(chat).toBeVisible();
  const position=await chat.boundingBox();
  await paid.click();
  const confirm=page.getByRole("button",{name:"Confirm payment sent",exact:true});
  await expect(confirm).toBeEnabled();
  await page.clock.pauseAt(start+60000);
  await confirm.click();
  const status=page.locator("#trade-next-action");
  await expect(status).toHaveText("Confirming payment…");
  await expect(paid).toHaveCount(0);
  const bar=page.getByRole("progressbar");
  await page.clock.runFor(249);
  await expect(bar).toHaveCount(0);
  expect(await chat.boundingBox()).toEqual(position);
  await page.clock.runFor(1);
  await expect(bar).toHaveCount(1);
  expect(await chat.boundingBox()).toEqual(position);
  await page.clock.runFor(150);
  await expect(status).toHaveText("Waiting for seller confirmation and Bitcoin release");
  await expect(bar).toHaveCount(0);
  expect(await chat.boundingBox()).toEqual(position);
});

test("an expired deposit waiting on Bitcoin time needs no open wallet",async({page})=>{
  await page.clock.install();
  await page.goto("/?frame=1&state=withdrawing&scenario=stale");
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","withdrawing");
  await expect(page.locator("#trade-next-action")).toContainText("Bitcoin block time");
  await page.clock.fastForward(60*60*1000);
  await expect(page.locator("#trade-next-action")).toContainText("Arket retries automatically");
  await expect(page.getByRole("progressbar")).toHaveCount(0);
  await expect(page.getByText(/Still working|Keep Arket open|Your full deposit is available/)).toHaveCount(0);
});

test("agreed returns show progress and delayed guidance to the seller",async({page})=>{
  const start=Date.now();
  await page.clock.install({time:start});
  await page.clock.pauseAt(start+60000);
  await page.goto("/?frame=1&state=refunding&maker=buyer&viewer=seller");
  const status=page.locator("#trade-next-action");
  await expect(status).toHaveText("Returning your funds…");
  await page.clock.fastForward(500);
  const bar=page.getByRole("progressbar");
  await expect(bar).toHaveCount(1);
  const position=await bar.boundingBox();
  await page.clock.fastForward(7000);
  const slow=page.getByText("Keep Arket open and unlocked.",{exact:true});
  await expect(slow).toHaveCount(0);
  await page.clock.fastForward(1000);
  await expect(slow).toBeVisible();
  await page.clock.fastForward(12000);
  await expect(slow).toHaveCount(1);
  expect(await bar.boundingBox()).toEqual(position);
  await expect(status).toHaveText("Returning your funds…");
  await expect(page.getByText("Trade cancelled.",{exact:true})).toHaveCount(0);
});

for(const [state,message,receipt] of [["refunding","Return pending.","Trade cancelled."],["releasing","Bitcoin release pending.","Bitcoin received."]])
test(`the buyer sees a stable pending status during ${state}`,async({page})=>{
  await page.clock.install();
  await page.goto(`/?frame=1&state=${state}&maker=buyer&viewer=buyer`);
  const room=page.locator("[data-trade-state]");
  await expect(room).toHaveAttribute("data-trade-state",state);
  for(const elapsed of [500,20000]){
    await page.clock.fastForward(elapsed);
    await expect(room.getByRole("status")).toHaveText([message]);
    await expect(room.getByRole("progressbar")).toHaveCount(0);
    await expect(page.getByText(/Keep Arket open and unlocked/)).toHaveCount(0);
  }
  await expect(page.getByText(receipt,{exact:true})).toHaveCount(0);
});

test("pressing a trade portrait wiggles only its animal and respects reduced motion",async({page})=>{
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.goto("/?frame=1&state=payment_sent&maker=buyer&viewer=seller");
  const people=page.locator("button.trade-persona");
  await expect(people).toHaveCount(2);
  await expect(people.last().locator(".identity-expression img").last()).toBeVisible();
  for(const person of await people.all()){
    // Sample in the click task so a busy worker can't miss the brief motion.
    const counts=await person.evaluate(async (el:HTMLButtonElement)=>{
      const animals=Array.from(document.querySelectorAll(".trade-persona .identity-expression"));
      el.click();el.click();
      const active=animals.map(a=>a.getAnimations());
      await Promise.all(active.flat().map(animation=>animation.finished));
      return active.map((list,i)=>[el.contains(animals[i]),list.length,animals[i].getAnimations().length]);
    });
    expect(counts).toEqual(expect.arrayContaining([[true,1,0],[false,0,0]]));
  }
  await page.emulateMedia({reducedMotion:"reduce"});
  expect(await people.last().evaluate((el:HTMLButtonElement)=>{
    el.click();
    return el.querySelector(".identity-expression")!.getAnimations().length;
  })).toBe(0);
});

for(const width of [320,390,768,1100])test(`trade review keeps peer portraits on one row and the payment action in view at ${width}px`,async({browser,baseURL})=>{
  const context=await browser.newContext({baseURL,viewport:{width,height:844},reducedMotion:"reduce"}),page=await context.newPage();
  try{
    await page.goto("/?frame=1&state=payment_sent&maker=buyer&viewer=seller");
    const portraits=page.locator(".trade-persona .identity-portrait");
    await expect(portraits).toHaveCount(2);
    await expect(page.locator(".trade-persona .identity-name").first()).toHaveText(/\S+/);
    const [own,peer]=await portraits.evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().toJSON()));
    expect(Math.abs(own.top-peer.top)).toBeLessThan(1);
    expect(peer.left).toBeGreaterThan(own.right);
    const partner=page.locator(".trade-persona:not(.is-own) .identity-name");
    await expect(partner).toHaveText(/\S+/);
    const peerName=await partner.innerText();
    const author=page.locator(".chat-message:not(.is-own) .identity-name").first();
    await expect(author).toHaveAttribute("title",peerName);
    await expect(author).toHaveText(peerName.split(" ").slice(-2).join(" "));
    const labels=page.locator(".detail-title h2, .detail-amount, .trade-persona .identity-name");
    expect(await labels.evaluateAll(async nodes=>{
      await document.fonts.ready;
      return nodes.every(node=>node.scrollWidth<=node.clientWidth+1&&node.scrollHeight<=node.clientHeight+1);
    })).toBe(true);
    await expect(page.getByRole("button",{name:"Release Bitcoin",exact:true})).toBeInViewport({ratio:1});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  }finally{await context.close();}
});

for(const viewer of ["buyer","seller"] as const)test(`elapsed agreed time retains the ${viewer} payment action, read-only chat and resolution`,async({browser,baseURL})=>{
  const context=await browser.newContext({baseURL,viewport:{width:390,height:844},reducedMotion:"reduce"}),check=await isolate(context),page=await context.newPage();
  try{
    await page.goto(`/?frame=1&state=${viewer==="buyer"?"expired":"expired-payment-sent"}&viewer=${viewer}`);
    const action=page.getByRole("button",{name:viewer==="buyer"?/^I've sent /:"Release Bitcoin",exact:true});
    await expect(action).toBeEnabled();
    if(viewer==="seller")await action.click();
    // Fixed scenario time already places the authenticated display deadline
    // in the past. Real clock transitions are covered by payment-window.spec.
    if(viewer==="seller"){
      await expect(page.getByRole("button",{name:"Confirm payment and release",exact:true})).toBeEnabled();
      await page.getByRole("button",{name:"Back to trade",exact:true}).click();
    }
    await expect(action).toBeEnabled();
    await expect(page.getByRole("timer")).toContainText("Chat closed");
    await expect(page.getByText("Ready for payment",{exact:true})).toHaveCount(0);
    await expect(page.getByText(/The payment window has ended/)).toBeVisible();
    const options=page.locator("details").filter({has:page.locator("summary",{hasText:"Resolve this trade"})});
    await expect(options).not.toHaveAttribute("open","");
    await options.locator("summary").click();
    await expect(page.getByRole("button",{name:"Ask to cancel",exact:true})).toBeEnabled();
    await expect(page.getByRole("button",{name:"Open dispute",exact:true})).toBeEnabled();
    const resolve=await page.getByRole("group",{name:"Trade resolution options",exact:true}).boundingBox();
    const chat=await page.getByRole("region",{name:"Chat",exact:true}).boundingBox();
    expect(resolve!.y).toBeGreaterThan(chat!.y+chat!.height);
    await expect(page.getByLabel("Message",{exact:true})).toHaveCount(0);
    await expect(page.getByText(/Chat is read-only/)).toBeVisible();
    await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state",viewer==="buyer"?"funded":"payment_sent");
    expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
  }finally{await context.close();}
});

test("a seller with read-only chat waits for the buyer’s report without a prompt to send instructions",async({page})=>{
  for(const maker of ["buyer","seller"]){
    await page.goto(`/?frame=1&state=expired&maker=${maker}&viewer=seller&scenario=empty`);
    const chat=page.getByRole("region",{name:"Chat",exact:true});
    await expect(chat).toContainText("Chat is read-only. The buyer can still report a payment already sent.");
    await expect(chat).not.toContainText("where to send the payment");
    await expect(chat.getByLabel("Message",{exact:true})).toHaveCount(0);
    await expect(page.getByRole("button",{name:"Release Bitcoin",exact:true})).toHaveCount(0);
  }
});

test("empty chat after a payment report guides each trader without asking for payment again",async({page})=>{
  for(const viewer of ["buyer","seller"]){
    await page.goto(`/?frame=1&state=payment_sent&scenario=empty&viewer=${viewer}`);
    const log=page.getByRole("log",{name:"Trade messages"});
    await expect(log).toContainText(viewer==="buyer"?"Don’t pay again.":"Check your account for the full payment");
    await expect(log).not.toContainText("where to send the payment");
  }
});

test("seller can review a release while chat fails on a phone",async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.goto("/?frame=1&state=payment_sent&viewer=seller&scenario=failed");
  await expect(page.getByText("Could not refresh the conversation. Retrying automatically.")).toBeVisible();
  await page.getByText("More trade options",{exact:true}).click();
  await expect(page.getByRole("button",{name:/Dispute available at/})).toBeDisabled();
  await page.getByRole("button",{name:"Release Bitcoin",exact:true}).click();
  await page.getByRole("button",{name:"Confirm payment and release",exact:true}).click();
  await expect(page.getByText("Trade complete.",{exact:true})).toBeVisible();
});

test("a seller maker can send chat after a quick buyer approval without a late hint",async({page})=>{
  await page.clock.install();
  await page.goto("/?frame=1&state=seller-funded&maker=seller&viewer=seller");
  const room=page.locator("[data-trade-state]");
  await expect(room).toHaveAttribute("data-trade-state","matched");
  await expect(room.getByRole("status")).toHaveCount(0);
  await expect(page.getByRole("region",{name:"Chat",exact:true})).toContainText("Chat opens when the payment window starts.");
  await expect(page.getByLabel("Message",{exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"Simulate buyer wallet returning"}).click();
  await expect(room).toHaveAttribute("data-trade-state","funded");
  await page.getByLabel("Message",{exact:true}).fill("I’m here.");
  await page.getByRole("button",{name:"Send",exact:true}).click();
  await expect(page.getByRole("log",{name:"Trade messages"})).toContainText("I’m here.");
  await page.clock.fastForward(9000);
  await expect(room.getByRole("status")).toHaveText(["Waiting for the buyer to report payment."]);
});

test("a seller who took an offer can read chat while the buyer wallet is away and reply when payment opens",async({page})=>{
  await page.clock.install();
  await page.goto("/?frame=1&state=matched&maker=buyer&viewer=seller");
  const room=page.locator("[data-trade-state]");
  const composer=page.getByLabel("Message",{exact:true});
  await expect(page.getByRole("log",{name:"Trade messages"})).toBeVisible();
  await expect(composer).toHaveCount(0);
  await page.clock.fastForward(20000);
  await expect(room).toHaveAttribute("data-trade-state","matched");
  await expect(room.getByRole("status")).toHaveCount(0);
  await expect(page.getByRole("region",{name:"Chat",exact:true})).toContainText("Chat opens when the payment window starts.");
  await expect(room.getByRole("progressbar")).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  await page.getByRole("button",{name:"Simulate buyer wallet returning"}).click();
  await expect(room).toHaveAttribute("data-trade-state","funded");
  await composer.fill("I’m here.");
  await page.getByRole("button",{name:"Send",exact:true}).click();
  await expect(page.getByRole("log",{name:"Trade messages"})).toContainText("I’m here.");
});

test("seller can open a dispute before the buyer authorizes payout",async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.goto("/?frame=1&state=seller-funded&maker=buyer&viewer=seller");
  await expect(page.getByRole("region",{name:"Chat",exact:true})).toContainText("Chat opens when the payment window starts.");
  await expect(page.getByLabel("Message",{exact:true})).toHaveCount(0);
  await expect(page.locator("#trade-next-action")).toHaveCount(0);
  await expect(page.getByRole("button",{name:/Dispute available at/})).toBeDisabled();
  await page.getByRole("button",{name:"Advance to funding deadline"}).click();
  await page.getByRole("button",{name:"Open dispute",exact:true}).click();
  const review=page.getByRole("dialog");
  await expect(review).not.toContainText(/renewal|offline/i,{useInnerText:true});
  const request=review.getByRole("button",{name:"Request. About who signs"});
  await request.focus();
  await expect(review.getByRole("tooltip")).toContainText("Dispute request and one free renewal");
  await request.press("Escape");
  await page.getByRole("dialog").getByRole("button",{name:"Open dispute",exact:true}).click();
  await expect(page.getByText("You opened this dispute",{exact:true})).toBeVisible();
  await expect(page.getByRole("region",{name:"Chat",exact:true})).toHaveCount(0);
});

test("the first short message stays compact and the composer follows the keyboard",async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.goto("/?frame=1&state=matched&maker=seller&viewer=buyer");
  const input=page.getByRole("textbox",{name:"Message",exact:true});
  const send=page.getByRole("button",{name:"Send",exact:true});
  const log=page.getByRole("log",{name:"Trade messages"});
  await expect(input).toBeEnabled();
  const height=async()=>input.evaluate(el=>el.clientHeight);
  const single=await height();
  expect(single).toBeLessThanOrEqual(50);
  await input.focus();
  await page.setViewportSize({width:390,height:410});
  const reserved=await log.evaluate(el=>el.clientHeight);
  await input.fill("Hey");
  await send.click();
  await expect(log.getByText("Hey",{exact:true})).toBeInViewport({ratio:1});
  await expect(input).toBeFocused();
  await expect(input).toBeInViewport({ratio:1});
  await expect(send).toBeInViewport({ratio:1});
  expect(reserved).toBeLessThan(60);
  expect(await log.evaluate(el=>el.clientHeight)).toBe(reserved);
  await expect(page.getByRole("button",{name:"Expand chat"})).toHaveCount(0);
  const text="First line\nSecond line\nThird line";
  await input.fill(text);
  await expect.poll(height).toBeGreaterThan(single);
  await expect(input).toBeInViewport({ratio:1});
  await page.setViewportSize({width:390,height:844});
  await expect(input).toHaveValue(text);
});

for(const width of [320,390,768,1100])test(`trade conversation keeps payment details above chat, confirmation below and amounts last at ${width}px`,async({browser,baseURL})=>{
  const context=await browser.newContext({baseURL,viewport:{width,height:844},reducedMotion:"reduce",timezoneId:"Asia/Tokyo"}),check=await isolate(context),page=await context.newPage();
  try{
    for(const state of ["draft","insufficient-funds","buyer-funded"]){
      await page.goto(`/?frame=1&state=${state}&maker=buyer&viewer=buyer`);
      await expect(page.getByRole("heading",{name:/^Buy BTC/})).toBeVisible();
      await expect(page.getByRole("button",{name:"Back to your trades",exact:true})).toHaveText("");
      await expect(page.getByText("Trade ID: 334772",{exact:true})).toBeVisible();
      await expect(page.getByRole("button",{name:"Ask to cancel",exact:true})).toHaveCount(0);
      await expect(page.getByRole("button",{name:"Open dispute",exact:true})).toHaveCount(0);
      if(state==="draft")await expect(page.getByText("Check your deposit and fee before publishing.",{exact:true})).toHaveCount(0);
      if(state==="insufficient-funds"){
        const notice=page.getByRole("status").filter({hasText:"You need 4,000 more sats to publish this offer."});
        await expect(notice).toBeVisible();
        const fund=page.getByRole("button",{name:"Receive 4,000 sats",exact:true});
        await expect(fund).toBeInViewport({ratio:1});await fund.click();
        await expect(page.getByText(/Preview only: no funds moved/)).toBeVisible();
      }
    }
    await page.goto("/?frame=1&state=funded&maker=buyer&viewer=buyer");
    await expect(page.locator("#trade-next-action")).toHaveCount(0);
    const terms=page.getByRole("region",{name:"Trade amounts and platform fees",exact:true});
    await expect(terms).toContainText("Premium 0%");
    await expect(terms.locator(".trade-payment-method img")).toBeVisible();
    await expect(page.locator(".trade-deadline")).not.toContainText("Asia/Tokyo");
    const chat=page.getByRole("region",{name:"Chat",exact:true}),log=page.getByRole("log",{name:"Trade messages",exact:true});
    await expect(page.getByLabel("Message",{exact:true})).toBeVisible();
    // The sample payment instructions and reply fit together on a typical phone.
    if(width>=390){
      await expect(log.locator(".chat-message")).toHaveCount(2);
      await expect.poll(()=>log.evaluate(node=>node.scrollHeight-node.clientHeight)).toBe(0);
    }
    await expect(page.getByRole("list",{name:"Trade progress"})).toHaveCount(0);
    const actions=page.getByRole("region",{name:"Next trade action",exact:true});
    const report=page.getByRole("button",{name:/^I've sent /});
    await expect(actions.getByRole("heading")).toContainText("Pay $100.00 via ACH transfer");
    await expect(report).toBeInViewport({ratio:1});
    const positions=await Promise.all([actions,chat,report,terms].map(part=>part.boundingBox()));
    expect(positions[0]!.y+positions[0]!.height).toBeLessThanOrEqual(positions[1]!.y+1);
    expect(positions[1]!.y+positions[1]!.height).toBeLessThanOrEqual(positions[2]!.y+1);
    expect(positions[2]!.y+positions[2]!.height).toBeLessThanOrEqual(positions[3]!.y+1);
    await expect(page.getByRole("button",{name:"Ask to cancel",exact:true})).not.toBeVisible();
    const summary=page.locator("summary",{hasText:"More trade options"});
    await summary.click();await expect(page.getByRole("button",{name:"Ask to cancel",exact:true})).toBeVisible();
    await expect(page.getByRole("button",{name:/Dispute available at/})).toBeDisabled();await summary.click();
    const before=await page.evaluate(()=>document.documentElement.scrollHeight);
    for(let i=0;i<16;i++){
      await page.getByLabel("Message",{exact:true}).fill(`Preview message ${i}. The agreed amount is unchanged.`);
      await page.getByRole("button",{name:"Send",exact:true}).click();
      await expect(page.getByText(`Preview message ${i}. The agreed amount is unchanged.`,{exact:true})).toBeVisible();
    }
    await expect(page.getByLabel("Message",{exact:true})).toBeFocused();
    await expect(page.getByLabel("Message",{exact:true})).toHaveValue("");
    const box=await log.evaluate(node=>({client:node.clientHeight,scroll:node.scrollHeight}));
    expect(box.client).toBeLessThanOrEqual(160);expect(box.scroll).toBeGreaterThan(box.client*2);
    expect(Math.abs((await chat.boundingBox())!.height-positions[1]!.height)).toBeLessThan(4);
    expect(await page.evaluate(()=>document.documentElement.scrollHeight)).toBeLessThanOrEqual(before+120);
    if(width===390){
      const expand=page.getByRole("button",{name:"Expand chat"});
      await expect(expand).toHaveAttribute("aria-controls",(await log.getAttribute("id"))!);
      await expand.click();
      await expect.poll(()=>log.evaluate(node=>node.clientHeight)).toBeGreaterThan(box.client);
      await expect.poll(()=>log.evaluate(node=>node.scrollHeight-node.scrollTop-node.clientHeight)).toBeLessThan(2);
      await page.getByRole("button",{name:"Collapse chat"}).click();
      await expect.poll(()=>log.evaluate(node=>node.clientHeight)).toBe(box.client);
      // Expand before the browser delivers the scroll event for the new position.
      await expand.evaluate(button=>{
        document.getElementById(button.getAttribute("aria-controls")!)!.scrollTop=0;
        (button as HTMLElement).click();
      });
      await expect(expand).toHaveCount(0);
      expect(await log.evaluate(node=>node.scrollTop)).toBe(0);
      await page.getByRole("button",{name:"Collapse chat"}).click();
      await log.evaluate(node=>{node.scrollTop=node.scrollHeight;});
      await page.getByLabel("Message",{exact:true}).focus();
      await page.setViewportSize({width,height:410});
      await expect(page.getByLabel("Message",{exact:true})).toBeInViewport({ratio:1});
      await expect.poll(()=>log.evaluate(node=>node.scrollHeight-node.scrollTop-node.clientHeight)).toBeLessThan(2);
      await log.evaluate(node=>{node.scrollTop=0;});
      await page.setViewportSize({width,height:844});
      await expect.poll(()=>log.evaluate(node=>node.scrollTop)).toBe(0);
      await expand.press("Enter");
      await expect(page.getByRole("button",{name:"Collapse chat"})).toHaveAttribute("aria-expanded","true");
      expect(await log.evaluate(node=>node.scrollTop)).toBe(0);
      await page.getByRole("button",{name:"Collapse chat"}).press("Enter");
      await expect(expand).toHaveAttribute("aria-expanded","false");
      expect(await log.evaluate(node=>node.scrollTop)).toBe(0);
    }
    await page.getByLabel("Message",{exact:true}).fill("Keep this draft when the payment state changes.");
    await page.getByRole("button",{name:/^I've sent /}).click();
    await page.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
    await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","payment_sent");
    await expect(page.getByLabel("Message",{exact:true})).toHaveValue("Keep this draft when the payment state changes.");
    expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
    expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
  }finally{await context.close();}
});

for(const width of [390,1440])test(`shared ruling review, linked trade activity and templates stay isolated at ${width}px`,async({browser,baseURL})=>{
 const context=await browser.newContext({baseURL,viewport:{width,height:900},reducedMotion:"reduce"}),check=await isolate(context),page=await context.newPage();
 try{
  await page.goto("/?frame=1&surface=arbitration&maker=seller&count=5");
  await page.getByRole("button",{name:"Return contributions",exact:true}).click();
  await expect(page.getByRole("group",{name:/Buyer deposit/})).toContainText("5,000 sats");
  await page.getByRole("button",{name:"Review ruling",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Confirm ruling",exact:true});await expect(dialog).toContainText("Either trader");
  await expect(dialog.getByRole("button",{name:"Back",exact:true})).toBeFocused();
  await uiCapture(page,`matrix-lab/${width}`,"confirmation",true);
  await page.keyboard.press("Escape");await expect(dialog).toHaveCount(0);
  await page.goto("/?frame=1&surface=wallet&maker=seller&count=5");
  await expect(page.getByText(/^Locked for trade .* sats$/).first()).toBeVisible();
  const purchase=page.locator("[data-wallet-activity-id]").filter({hasText:"Bought Bitcoin · after fee"}).first();
  await expect(purchase).toHaveAttribute("data-sign","+");
  await purchase.getByRole("button",{name:"View movement receipt",exact:true}).click();
  const movement=page.getByRole("dialog");
  await expect(movement).toContainText("Deposit returned");
  await expect(movement.locator(".amount-medium")).toHaveText("+99,500 sats");
  await expect(movement.getByText("Net wallet movement",{exact:true})).toHaveCount(1);
  await expect(movement.getByText("Trade amount",{exact:true}).locator("..")).toContainText("100,000 sats");
  await page.keyboard.press("Escape");await uiCapture(page,`matrix-lab/${width}`,"activity",true);
  await page.goto("/?frame=1&surface=templates&maker=seller&count=5");
  const template=page.getByLabel("Offer template",{exact:true});
  const save=page.getByRole("button",{name:"Save preset",exact:true});
  const manage=page.getByRole("button",{name:"Manage templates",exact:true});
  const manager=page.getByRole("dialog",{name:"Offer presets",exact:true});
  const closeManager=manager.getByRole("button",{name:"Close Offer presets",exact:true});
  const remove=manager.getByRole("button",{name:"Delete template",exact:true});
  const rename=manager.getByRole("button",{name:"Rename",exact:true});
  async function saveNew(name:string) {
    await save.click();await page.getByLabel("Template name").fill(name);
    await page.getByRole("button",{name:"Save",exact:true}).click();
    await expect(template.locator("option:checked")).toHaveText(name);
  }
  await manage.click();
  await manager.getByLabel("Template name").fill("Renamed sample");await rename.click();
  await expect(manager.getByRole("button",{name:"Use Renamed sample",exact:true})).toBeVisible();
  await uiCapture(page,`matrix-lab/${width}`,"template",true);
  await closeManager.click();
  await saveNew("Second sample");
  await manage.click();await manager.getByRole("button",{name:"Edit Renamed sample",exact:true}).click();await remove.click();
  await expect(manager.locator("li")).toHaveCount(1);
  await closeManager.click();
  await saveNew("Third sample");
  await manage.click();await manager.getByLabel("Template name").fill("Updated third sample");await rename.click();
  await expect(manager.getByRole("button",{name:"Use Updated third sample",exact:true})).toBeVisible();
  await remove.click();
  await manager.getByRole("button",{name:"Edit Second sample",exact:true}).click();
  await remove.click();
  await expect(manager).toContainText("No saved presets");
  await manager.getByRole("button",{name:"New preset",exact:true}).click();
  await page.getByLabel("Template name").fill("New first sample");
  await page.getByRole("button",{name:"Save",exact:true}).click();
  await expect(template.locator("option:checked")).toHaveText("New first sample");
  expect(await page.evaluate(()=>(window as any).labEffects)).toEqual([]);expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
 }finally{await context.close();}
});

test("Buy and Sell arrows follow a touch and reset when a scroll cancels it",async({browser,baseURL})=>{
 const context=await browser.newContext({baseURL,viewport:{width:390,height:844},hasTouch:true,isMobile:true,reducedMotion:"no-preference"});
 const check=await isolate(context),page=await context.newPage();
 try{
  await page.goto('/?frame=1&surface=market&count=50&seed=methods');
  for(const side of ["buy","sell"]){
   const row=page.locator(`.market-row[data-side="${side}"]`).first(),arrow=row.locator('.market-arrow path');
   await row.scrollIntoViewIfNeeded();
   const start=(await arrow.boundingBox())!,box=await row.boundingBox();
   const touch={pointerType:"touch",isPrimary:true};
   await row.dispatchEvent("pointerdown",touch);
   const sign=side==="buy"?-1:1;
   await expect.poll(async()=>{
    const {x,y}=(await arrow.boundingBox())!;
    return sign*(x-start.x)>0 && sign*(y-start.y)<0;
   }).toBe(true);
   expect(await row.boundingBox()).toEqual(box);
   await row.dispatchEvent("pointercancel",touch);
   await expect.poll(()=>arrow.boundingBox()).toEqual(start);
  }
  expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
 }finally{await context.close();}
});

for(const width of [1440,390,320])test(`market filters, sorting and compact fiat rows survive navigation at ${width}px`,async({browser,baseURL})=>{
 const context=await browser.newContext({baseURL,viewport:{width,height:width===320?568:900},reducedMotion:"reduce"}),check=await isolate(context),page=await context.newPage();
 try{
  await page.goto('/?frame=1&surface=market&count=50&seed=methods');
  const rows=page.locator('[data-offer-id]');
  await expect(rows).toHaveCount(25);
  const first=rows.first();
  await expect(first.getByRole('button')).toHaveAccessibleName(/USD Premium 0% Zelle/);
  await expect(first.getByText('Your offer',{exact:true})).toBeVisible();
  await expect(rows.nth(1).getByText('Your offer',{exact:true})).toHaveCount(0);
  await expect(rows.locator('[data-ending-soon]')).toHaveCount(0);
  await expect(rows.locator('button button')).toHaveCount(0);
  const amount=(await first.locator('.market-amount').boundingBox())!;
  const premium=(await first.locator('.market-premium').boundingBox())!;
  expect(amount.x+amount.width).toBeLessThan(premium.x);
  const methods=first.locator('.market-method');
  const methodBox=(await methods.boundingBox())!;
  const clock=(await first.locator('.market-expiry svg').boundingBox())!;
  const singleClock=(await rows.filter({has:page.locator('.payment-method-label:only-child')}).first().locator('.market-expiry svg').boundingBox())!;
  expect(clock.x).toBeCloseTo(singleClock.x,0);
  if(width===1440){
    await expect(page.locator('.market-columns > span')).toHaveText(['Side','Fiat amount','Premium','Payment method','Listing time'],{useInnerText:true});
    const premiumHelp=page.getByRole('button',{name:'Premium. About premium',exact:true});
    await premiumHelp.focus();
    await expect(page.getByRole('tooltip')).toContainText('2% above the market rate');
    await premiumHelp.press('Escape');
    await expect(premiumHelp).toBeFocused();
    expect(premium.x+premium.width).toBeLessThan(methodBox.x);
  }else{
    expect(premium.x-(amount.x+amount.width)).toBeLessThan(24);
    expect(premium.y+premium.height).toBeLessThan(methodBox.y);
    const firstMethod=(await methods.locator('.payment-method-label').first().boundingBox())!;
    expect(Math.abs(clock.y+clock.height/2-firstMethod.y-firstMethod.height/2)).toBeLessThan(1);
  }
  await expect(methods).toContainText('Zelle');
  await expect(methods).toContainText('Wise');
  await expect(methods.locator('.payment-method-label')).toHaveCount(4);
  await expect(rows.first()).not.toContainText(/sats/i);
  const filters=page.getByRole('button',{name:/^Filters/});
  const currency=page.getByLabel('Filter currency',{exact:true});
  await expect(filters).toHaveAttribute('aria-expanded','false');
  await expect(currency).toBeHidden();
  const direction=page.getByRole('group',{name:'Trade direction'});
  const start=(await direction.boundingBox())!;
  const controls=(await filters.boundingBox())!;
  expect(controls.y+controls.height-start.y).toBeLessThanOrEqual(width===1440?50:100);
  await filters.click();
  await expect(filters).toHaveAttribute('aria-expanded','true');
  const help=page.getByRole('button',{name:'About maximum premium'});
  await help.focus();
  await expect(page.getByRole('tooltip')).toContainText('At 0%');
  await help.press('Escape');
  await expect(currency).toBeVisible();
  await currency.selectOption('EUR');
  const methodOptions=page.getByLabel('Filter payment method',{exact:true}).locator('option');
  await expect(methodOptions.nth(1)).toHaveText('SEPA Instant');
  await expect(page.getByRole('heading',{name:'No matching offers',exact:true})).toBeVisible();
  await expect(page.getByRole("heading",{name:"No open offers",exact:true})).toHaveCount(0);
  await currency.selectOption('USD');
  await expect(methodOptions.nth(1)).toHaveText('Zelle');
  await page.getByRole('button',{name:'Buy BTC',exact:true}).click();
  await expect(rows.first().getByRole('button')).toHaveAccessibleName(/^Buy Bitcoin/);
  await expect(rows.locator('[data-side="sell"]')).toHaveCount(0);
  await page.getByRole('button',{name:'All offers',exact:true}).click();
  const sort=page.getByLabel('Sort loaded offers',{exact:true});
  await sort.selectOption('premiumLow');
  await expect(rows.first()).toContainText('-3%');
  await sort.selectOption('premiumHigh');
  await expect(rows.first()).toContainText('+2.5%');
  await page.getByLabel('Filter payment method',{exact:true}).selectOption('zelle');
  await expect(page.locator('.method-filter-control img')).toHaveAttribute('src','/assets/payment-methods/zelle.svg');
  const maximum=page.getByLabel('Maximum premium (%)',{exact:true});
  await maximum.fill('0');
  await expect(filters).toHaveAccessibleName('Filters (3)');
  await maximum.press('Escape');
  await expect(filters).toBeFocused();
  await expect(filters).toHaveAttribute('aria-expanded','false');
  const applied=page.getByRole('group',{name:'Active filters'});
  await expect(applied.getByRole('button',{name:'Remove USD filter'})).toBeVisible();
  await expect(applied.getByRole('button',{name:'Remove Zelle filter'})).toBeVisible();
  await expect(applied.getByRole('button',{name:'Remove Max 0% filter'})).toBeVisible();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('0%');
  await expect(rows.first()).toContainText('Zelle');
  const offered=rows.first(),id=await offered.getAttribute('data-offer-id');
  const rowButton=offered.getByRole('button');
  await rowButton.focus();
  const arrow=rowButton.locator('.market-side svg');
  await expect(arrow).toHaveAttribute('aria-hidden','true');
  expect(await arrow.evaluate(svg=>svg.getAnimations({subtree:true}).length)).toBe(0);
  await rowButton.press('Enter');
  await page.getByRole('button',{name:'Back to Market',exact:true}).click();
  await expect(applied).toBeVisible();
  await filters.click();
  await expect(currency).toHaveValue('USD');
  await expect(sort).toHaveValue('premiumHigh');
  await expect(page.getByLabel('Filter payment method',{exact:true})).toHaveValue('zelle');
  await expect(page.getByLabel('Maximum premium (%)',{exact:true})).toHaveValue('0');
  await expect(page.locator(`[data-offer-id="${id}"]`)).toBeVisible();
  await uiCapture(page,`offer-controls/${width}`,'market-filtered',true);
  await filters.click();
  await applied.getByRole('button',{name:'Remove Zelle filter'}).click();
  await expect(filters).toHaveAccessibleName('Filters (2)');
  await expect(applied).not.toContainText('Zelle');
  await expect(rows.first()).toContainText('0%');
  await page.getByRole('button',{name:'Clear filters',exact:true}).click();
  await expect(applied).toBeHidden();
  await expect(filters).toHaveAccessibleName('Filters');
  await expect(rows).toHaveCount(25);
  await filters.click();
  await expect(currency).toHaveValue('');
  await expect(sort).toHaveValue('premiumHigh');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
 }finally{await context.close();}
});

for(const width of [1440,390])test(`signing infographic keeps exact roles, approvals and lab isolation at ${width}px`,async({browser,baseURL})=>{
 const context=await browser.newContext({baseURL,viewport:{width,height:900},reducedMotion:"reduce"}),check=await isolate(context),page=await context.newPage();
 try{
  await context.grantPermissions(["clipboard-read","clipboard-write"]);
  for(const [scene,maker,viewer,action]of [["draft","buyer","buyer","Lock 5,000 sats and publish offer"],["listed","seller","buyer","Lock 5,000 sats and accept offer"],["listed","buyer","seller","Lock 105,000 sats and accept offer"],["matched","seller","seller","Lock 100,000 sats"],["payment_sent","buyer","seller","Release Bitcoin"],["ruling-buyer","seller","buyer","Approve dispute payment"]] as const){
   await page.goto(`/?frame=1&state=${scene}&maker=${maker}&viewer=${viewer}`);
   await page.getByRole("button",{name:action,exact:true}).click();
   const dialog=page.getByRole("dialog"),flow=dialog.getByRole("figure",{name:"Signing overview"});
   await expect(flow).toBeVisible();
   await expect.poll(()=>flow.locator(".signing-connections path").evaluateAll(paths=>paths.length>0&&paths.every(path=>(path as SVGPathElement).getTotalLength()>0))).toBe(true);
   const seals=flow.locator(".signing-seals");
   await expect(seals.getByRole("img",{name:"Platform",exact:true})).toHaveCount(scene==="ruling-buyer"||scene==="matched"||scene==="draft"?1:0);
   await expect(seals.locator(".identity-portrait img").first()).toBeVisible();
   const who=flow.getByRole("button",{name:"About who signs"});
   await who.click();
   const roles=flow.getByRole("list",{name:"Who signs"});
   await expect(roles).toContainText("You sign");
   if(scene==="payment_sent")await expect(roles.locator('[data-signing="saved"]')).toContainText("Buyer");
   if(scene==="ruling-buyer"){
    await expect(roles.locator('[data-signing="saved"]')).toContainText("Platform");
    await expect(flow.getByRole("tooltip")).not.toContainText(/\b(?:online|offline)\b/i);
   }
   await who.press("Escape");
   if(scene==="draft"){
    const deposit=flow.getByRole("listitem").filter({hasText:"Locked deposit"});
    await expect(deposit.locator(".identity-portrait img")).toBeVisible();
    await expect(deposit.getByRole("img",{name:"Platform",exact:true})).toBeVisible();
    const spend=deposit.getByRole("button",{name:"About who can spend this output"});
    await spend.focus();
    await expect(deposit.getByRole("tooltip")).toContainText("move only this deposit");
    await spend.press("Escape");
    const manual=dialog.getByRole("checkbox",{name:"Manual pairing"});
    await expect(manual).toBeHidden();
    await dialog.locator("summary").filter({hasText:"Advanced"}).click();
    await expect(manual).not.toBeChecked();
    await expect(dialog).toContainText("of a match to verify the trade and avoid a deposit penalty");
    await manual.check();
    await expect(seals.getByRole("img",{name:"Platform",exact:true})).toHaveCount(0);
    await spend.focus();
    await expect(deposit.getByRole("tooltip")).toContainText("Normally, you and Arket both sign (2-of-2).");
    await expect(deposit.getByRole("tooltip")).toContainText("After the timelock, Arket and the Ark provider can settle a no-show claim.");
    await uiCapture(page,`signing/${width}`,"publication-deposit-help",true);
    await spend.press("Escape");
    await expect(deposit.getByRole("tooltip")).toBeHidden();
   }
   if(scene==="listed"||scene==="matched"){
    const outputs=flow.locator('[data-signing-node="output"]');
    await expect(outputs).toHaveCount(1);
    await expect(flow.locator('[data-signing-node="input"]')).toHaveCount(scene==="matched"?2:1);
    if(viewer==="seller")await expect(outputs).toContainText("105,000");
    for(const output of await outputs.all()){
     await expect(output.locator(".identity-portrait img")).toHaveCount(2);
     await expect(output.getByRole("img",{name:"Platform",exact:true})).toBeVisible();
     const quorum=output.getByRole("button",{name:"2 of 3. About who can spend this output"});
     await expect(quorum).toBeVisible();
     await quorum.focus();
     await expect(output.getByRole("tooltip")).toContainText("Buyer + seller, buyer + Arket, or seller + Arket");
     await quorum.press("Escape");
    }
   }
   if(scene==="payment_sent"||scene==="ruling-buyer"){
    const copy=flow.getByRole("button",{name:/^Copy VTXO outpoint [a-f0-9]{64}:\d+$/}).first();
    const outpoint=(await copy.getAttribute("title"))!;
    await copy.click();
    await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe(outpoint);
   }
   await expect(dialog.locator(".dialog-footer .button-primary")).toBeInViewport({ratio:1});
   await uiCapture(page,`signing/${width}`,`${scene}-${maker}`,true);
   await dialog.getByRole("button",{name:"Back to trade",exact:true}).click();
   await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state",scene==="ruling-buyer"?"disputed":scene);
   expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  }
  await page.goto('/?frame=1&surface=arbitration&maker=seller');
  await page.getByRole("button",{name:"Review ruling",exact:true}).click();
  const review=page.getByRole("dialog");await expect(review.getByRole("figure",{name:"Signing overview"})).toBeVisible();
  await expect(review.locator(".signing-seals").getByRole("img",{name:"Platform",exact:true})).toBeVisible();
  await expect(review.locator('[data-signing="either"]')).toHaveCount(2);await expect(review.locator(".allocation-row")).toHaveCount(3);
  await uiCapture(page,`signing/${width}`,"arbiter",true);
  expect(await page.evaluate(()=>(window as any).labEffects)).toEqual([]);expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
 }finally{await context.close();}
});

test("trade updates at phone width preserve focus and open the matching room",async({browser,baseURL})=>{
 const context=await browser.newContext({baseURL,viewport:{width:390,height:844},reducedMotion:"reduce"}),check=await isolate(context),page=await context.newPage();
 try{
  await page.goto("/?frame=1&surface=updates&state=funded&maker=seller&viewer=seller");
  const simulate=page.getByRole("button",{name:"Show payment report"});
  await simulate.click();
  await expect(simulate).toBeFocused();
  await expect(page.getByRole("complementary",{name:"New trade update"})).toContainText("The buyer reported payment");
  const bell=page.getByRole("button",{name:"Trade updates, unread"});
  await bell.click();
  const panel=page.getByRole("dialog",{name:"Trade updates"});
  await expect(panel.getByRole("button",{name:/The buyer reported payment/})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(bell).toBeFocused();
  await bell.click();
  await panel.getByRole("button",{name:/The buyer reported payment/}).click();
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","payment_sent");
  await expect(page.locator(".account-controls").getByRole("button",{name:"Trade updates",exact:true})).toBeVisible();
  expect(await page.evaluate(()=>(window as any).labEffects)).toEqual([]);
  expect(check.effects).toEqual([]);expect(check.errors).toEqual([]);
 }finally{await context.close();}
});


test("lab maker no-show returns the taker contribution before the bond settles",async({page})=>{
  await page.goto("/?frame=1&state=matched&maker=seller&viewer=buyer");
  await page.getByRole("button",{name:"Advance to funding deadline"}).click();
  await page.getByRole("button",{name:"Recover locked funds"}).click();
  const review=page.getByRole("dialog");
  await expect(review.locator("dt",{hasText:"Your contribution returned"}).locator("..")).toContainText("5,000 sats");
  await expect(review.locator("dt",{hasText:"Your share of the maker’s deposit"}).locator("..")).toContainText("2,500 sats");
  await expect(review.locator("time")).toHaveAttribute("datetime",/Z$/);
  await expect(review).toContainText("Your share appears in your wallet once the Ark provider confirms the payout.");
  await page.getByRole("dialog").getByRole("button",{name:"Return my funds"}).click();
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","refunding");
  const receipt=page.locator(".receipt");
  await expect(receipt.getByText("Your funds have returned",{exact:true})).toBeVisible();
  await expect(receipt.locator("dt",{hasText:"Returned to you"}).locator("..")).toContainText("5,000 sats");
  await expect(receipt.locator("dt",{hasText:"Compensation pending"}).locator("..")).toContainText("2,500 sats");
  await expect(receipt).not.toContainText("7,500 sats");
  await page.getByRole("button",{name:"Advance to bond settlement"}).click();
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","refunded");
  await expect(receipt.locator("dt",{hasText:"Compensation received"}).locator("..")).toContainText("2,500 sats");
  await expect(receipt).not.toContainText("pending");
});

test("mixed lab offer starts the selected method’s clock only when escrow is ready",async({page})=>{
  await page.goto("/?frame=1&state=mixed-offer&maker=seller&viewer=buyer");
  const methods=page.getByRole("group",{name:"Pay with"});
  await expect(methods).toContainText("6h");
  await expect(methods).toContainText("48h");
  const selected=page.locator(".trade-payment-method");
  await expect(selected).toHaveText("Choose a payment method");
  await methods.locator('input[value="swift"]').check();
  await expect(selected).toHaveText("SWIFT international transfer");
  await page.getByRole("button",{name:/sats and accept offer/}).click();
  const review=page.getByRole("dialog");
  await expect(review).toContainText("Payment window · 72h");
  const summary=review.getByLabel("Offer to accept",{exact:true});
  await expect(summary).toContainText("SWIFT international transfer");
  await expect(summary).not.toContainText("SEPA");
  await expect(summary).toContainText("€100.00 EUR");
  await expect(summary).toContainText("100,000 sats");
  await expect(summary.locator("div").filter({hasText:"Platform fee"})).toContainText("1,000 sats");
  await review.getByRole("button",{name:/^Lock .* sats to escrow/}).click();
  const paid=page.getByRole("button",{name:/^I've sent /});
  await expect(paid).toHaveCount(0);
  await expect(page.getByRole("region",{name:"Chat",exact:true})).toContainText("The seller can reply once the payment window opens.");
  const composer=page.getByLabel("Message",{exact:true});
  await expect(composer).toBeEnabled();
  await composer.fill("Can you confirm the transfer details?");
  // An incoming wallet update shouldn't scroll to the lab controls or steal focus.
  await page.getByRole("button",{name:"Simulate seller funding"}).dispatchEvent("click");
  await expect(page.getByText(/The seller can reply/)).toHaveCount(0);
  await expect(paid).toBeEnabled();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("Can you confirm the transfer details?");
});

test("seller-maker can read chat from match and write only when the payment window opens",async({page})=>{
  const start=Date.UTC(2026,0,1);
  await page.clock.install({time:start});
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.setViewportSize({width:390,height:844});
  await page.goto("/?frame=1&state=matched&maker=seller&viewer=seller");
  const chat=page.getByRole("region",{name:"Chat",exact:true});
  const fundingHint=chat.getByText("Lock the bitcoin principal before you can chat.",{exact:true});
  await expect(fundingHint).toBeVisible();
  const shackle=page.locator(".trade-exchange .exchange-shackle");
  await expect(shackle).not.toHaveCSS("transform","none");
  const reserved=await chat.evaluate(el=>el.clientHeight);
  await expect(page.getByLabel("Message",{exact:true})).not.toBeVisible();
  await page.getByRole("button",{name:"Lock 100,000 sats",exact:true}).click();
  const confirm=page.getByRole("dialog").getByRole("button",{name:"Confirm and secure trade"});
  await expect(confirm).toBeEnabled();
  await page.clock.pauseAt(start+60000);
  await confirm.click();
  const room=page.locator("[data-trade-state]"),status=room.getByRole("status");
  await expect(status).toHaveText(["Locking your Bitcoin…"]);
  await expect(room.getByRole("progressbar")).toHaveAttribute("aria-valuetext","Step 1 of 2");
  await page.clock.runFor(400); // The lab confirms the lock here.
  const composer=page.getByLabel("Message",{exact:true});
  await expect(composer).toHaveCount(0);
  await expect(fundingHint).not.toBeVisible();
  await expect(shackle).toHaveCSS("transform","none");
  await expect(room.getByRole("heading",{name:"Bitcoin locked",exact:true})).toBeVisible();
  await expect(room).toHaveAttribute("data-trade-state","matched");
  await expect(status).toHaveCount(0);
  await expect(chat).toContainText("Chat opens when the payment window starts.");
  await expect(room.getByRole("progressbar")).toHaveCount(0);
  await page.clock.fastForward(20000);
  await expect(status).toHaveCount(0);
  await expect(chat).toContainText("Chat opens when the payment window starts.");
  await expect(room.getByRole("progressbar")).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  expect(Math.abs(await chat.evaluate(el=>el.clientHeight)-reserved)).toBeLessThan(4);
  await page.getByRole("button",{name:"Simulate buyer wallet returning"}).dispatchEvent("click");
  await expect(room).toHaveAttribute("data-trade-state","funded");
  await expect(status).toHaveText(["Waiting for the buyer to report payment."]);
  await expect(composer).toBeEnabled();
  await composer.fill("Here are my details");
  const position=await composer.boundingBox();
  await page.clock.fastForward(20000);
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("Here are my details");
  expect(await composer.boundingBox()).toEqual(position);
  expect(Math.abs(await chat.evaluate(el=>el.clientHeight)-reserved)).toBeLessThan(4);
});

test("the escrow lock shows trade terms without inferring a wallet check or payment readiness",async({page})=>{
  await page.setViewportSize({width:320,height:568});
  await page.goto("/?frame=1&state=seller-funded&maker=seller&viewer=buyer");
  const button=page.getByRole("button",{name:"View escrow details"});
  await button.press("Enter");
  const dialog=page.getByRole("dialog",{name:"Trade escrow"});
  await expect(dialog).toContainText("The payment window hasn’t opened yet.");
  await expect(dialog.getByRole("definition")).toHaveText(["100,000 sats","5,000 sats","5,000 sats"]);
  await expect(dialog).toContainText("two of three signatures");
  await expect(dialog.locator("time")).toHaveCount(0);
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
  await expect(page.getByRole("button",{name:/^I've sent /})).toHaveCount(0);
  await page.goto("/?frame=1&state=funded&maker=buyer&viewer=seller");
  await button.click();
  await expect(dialog).toContainText("Showing the agreed amounts");
  await expect(dialog.getByText("Ark outputs",{exact:true})).toHaveCount(0);
});

test("funding early leaves the original dispute deadline in force",async({page})=>{
  await page.goto("/?frame=1&state=matched&maker=seller&viewer=buyer");
  await page.getByRole("button",{name:"Simulate seller funding"}).click();
  await expect(page.getByRole("button",{name:/^I've sent /})).toBeEnabled();
  await page.getByText("More trade options",{exact:true}).click();
  await expect(page.getByRole("button",{name:/Dispute available at/})).toBeDisabled();
  await page.getByRole("button",{name:"Advance to funding deadline"}).click();
  await expect(page.getByRole("button",{name:"Open dispute",exact:true})).toBeEnabled();
});

test("offer reviews show what each trader gives, the payment direction and the unchanged full trade ID", async ({page,context}) => {
  await context.grantPermissions(["clipboard-read","clipboard-write"]);
  await page.setViewportSize({width:320,height:700});
  for (const maker of ["buyer","seller"] as const) {
    const viewer=maker==="buyer"?"seller":"buyer";
    await page.goto(`/?frame=1&state=mixed-offer&maker=${maker}&viewer=${viewer}`);
    await expect(page.locator(".trade-exchange")).toHaveAttribute("data-scene","review");
    const values=page.locator(".trade-principal > div");
    await expect(values.first()).toContainText("You give");
    await expect(values.last()).toContainText("You receive");
    await expect(values.first()).toContainText(viewer==="buyer"?"EUR":"sats");
    await expect(values.last()).toContainText(viewer==="buyer"?"sats":"EUR");
    await expect(page.getByRole("group",{name:viewer==="buyer"?"Pay with":"Receive payment via"})).toBeVisible();
    await expect(page.getByRole("list",{name:"Trade progress"})).toHaveCount(0);
    await page.getByRole("button",{name:"Copy trade ID 334772"}).click();
    await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe("lab-only-334772");
    await expect(page.getByText("Trade ID copied",{exact:true})).toHaveCount(1);
  }
});

test("the exchange distinguishes a report from a release and never replays delivery on a saved receipt",async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.emulateMedia({reducedMotion:"reduce"});
  for(const [state,scene] of [
    ["matched","match"],["funded","escrow"],["payment_sent","report"],["releasing","release"],
    ["disputed","dispute"],["refunded","inactive"],["completed","complete"]
  ]){
    await page.goto(`/?frame=1&state=${state}&viewer=buyer&maker=seller`);
    const pair=page.locator(".trade-exchange");
    await expect(pair).toHaveAttribute("data-scene",scene);
    const hasBitcoin=scene!=="dispute"&&scene!=="inactive";
    await expect(pair.locator(".exchange-bitcoin")).toHaveCount(hasBitcoin?1:0);
    await expect(pair.locator(".exchange-line")).toHaveCount(hasBitcoin?2:0);
    await expect(pair.locator(".exchange-link svg")).toHaveCount(scene==="inactive"?0:1);
    const shackle=pair.locator(".exchange-shackle");
    if(scene==="match")await expect(shackle).not.toHaveCSS("transform","none");
    if(scene==="escrow")await expect(shackle).toHaveCSS("transform","none");
    if(hasBitcoin){
      await expect(pair.locator(".exchange-bitcoin > *")).toHaveCount(1);
      const [left,right,mark]=await Promise.all([pair.locator(".identity-portrait").first(),
        pair.locator(".identity-portrait").last(),pair.locator(".exchange-bitcoin")].map(el=>el.boundingBox()));
      const x=mark!.x+mark!.width/2,y=mark!.y+mark!.height/2;
      if(scene==="complete"){
        expect(x).toBeGreaterThan(left!.x+left!.width/2);
        expect(x).toBeLessThan(left!.x+left!.width);
        expect(y).toBeGreaterThan(left!.y+left!.height/2);
        expect(y).toBeLessThan(left!.y+left!.height);
      }else{
        expect(Math.abs(x-(left!.x+left!.width+right!.x)/2)).toBeLessThan(1);
        expect(Math.abs(y-(left!.y+left!.height/2))).toBeLessThan(1);
      }
    }
    expect(await pair.evaluate(node=>node.getAnimations({subtree:true}).length)).toBe(0);
  }
  const receipt=page.locator(".exchange-receipt");
  await expect(receipt.locator(".receipt-principal")).toHaveText("+100,000 sats");
  await expect(receipt.getByText("Net after fee",{exact:true}).locator("..")).toContainText("+99,000 sats");
  await expect(receipt).toContainText("Deposit returned after fee");
  await expect(receipt).toContainText("ACH transfer");
  await expect(receipt.locator("time")).toHaveCount(1);
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.reload();
  await expect(receipt).toBeVisible();
  expect(await page.locator(".trade-exchange").evaluate(node=>node.getAnimations({subtree:true}).length)).toBe(0);
  await page.goto("/?frame=1&state=completed&viewer=seller&maker=seller");
  await expect(receipt.locator(".receipt-principal")).toHaveText("−100,000 sats");
  await expect(receipt.getByText("Net after fee",{exact:true}).locator("..")).toContainText("−100,500 sats");
});

test("only live completion delivers the coin toward the buyer, from either perspective",async({page})=>{
  // Hold the exchange at a reproducible point, independent of the browser's frame rate.
  await page.addInitScript(()=>{
    const animate=Element.prototype.animate;
    Element.prototype.animate=function(...args){
      const animation=animate.apply(this,args);
      if(this.closest(".trade-exchange")){
        animation.pause();
        animation.currentTime=Number(animation.effect!.getTiming().duration)*.3;
      }
      return animation;
    };
  });
  for(const viewer of ["buyer","seller"]){
    await page.setViewportSize({width:viewer==="buyer"?320:768,height:844});
    await page.goto(`/?frame=1&state=releasing&viewer=${viewer}`);
    await expect(page.getByRole("list",{name:"Trade progress"})).toHaveCount(0);
    const pair=page.locator(".trade-exchange");
    await expect(pair).toHaveAttribute("data-scene","release");
    await page.getByRole("button",{name:"Simulate Bitcoin arrival"}).click();
    await expect(pair).toHaveAttribute("data-scene","complete");
    const offset=()=>pair.evaluate(row=>{
      const center=(el:Element)=>{const r=el.getBoundingClientRect();return r.x+r.width/2;};
      return center(row.querySelector(".exchange-bitcoin")!)-center(row);
    });
    expect((await offset())*(viewer==="buyer"?-1:1)).toBeGreaterThan(4);
    await pair.evaluate(row=>row.getAnimations({subtree:true}).forEach(animation=>animation.finish()));
    const recipient=pair.locator(".identity-portrait").nth(viewer==="buyer"?0:1);
    const bounds=(await recipient.boundingBox())!,mark=(await pair.locator(".exchange-bitcoin").boundingBox())!;
    const distance=(mark.x+mark.width/2-bounds.x-bounds.width/2)*(viewer==="buyer"?1:-1);
    expect(distance).toBeGreaterThan(bounds.width/4);
    expect(distance).toBeLessThan(bounds.width/2);
  }
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.reload();
  await page.getByRole("button",{name:"Simulate Bitcoin arrival"}).click();
  const receipt=page.locator('.trade-exchange[data-scene="complete"]');
  expect(await receipt.evaluate(row=>row.getAnimations({subtree:true}).length)).toBe(0);
});

test("early returns distinguish the deposit to collect from compensation already paid",async({page})=>{
  await page.goto("/?frame=1&state=early-cancelled&maker=buyer&viewer=seller");
  await page.getByText("Deposits and platform fees",{exact:true}).click();
  await expect(page.getByText("Deposit to collect",{exact:true}).locator("..")).toContainText("5,000 sats");
  await expect(page.getByText("Deposit returned",{exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"Return my 105,000 sats",exact:true}).click();
  await page.getByRole("dialog").getByRole("button",{name:"Return my funds"}).click();
  const receipt=page.locator(".trade-actions .receipt");
  await expect(receipt).toContainText("107,500 sats");
  await expect(receipt).toContainText("includes 2,500 sats in compensation");
});

test("an approved ruling is not actionable again and the receipt matches the reviewed payment",async({page})=>{
  await page.goto("/?frame=1&state=adjudicating&maker=seller&viewer=buyer");
  await expect(page.getByRole("heading",{name:"Approved ruling"})).toBeVisible();
  await expect(page.getByRole("button",{name:"Approve dispute payment"})).toHaveCount(0);
  await page.goto("/?frame=1&state=ruling-seller&maker=buyer&viewer=seller");
  await page.getByRole("button",{name:"Approve dispute payment"}).click();
  const review=page.getByRole("dialog");
  await expect(review).toContainText("110,000 sats");
  await review.getByRole("button",{name:"Confirm dispute payment"}).click();
  const receipt=page.locator(".trade-actions .receipt");
  await expect(receipt.getByText("You received",{exact:true}).locator("..")).toContainText("110,000 sats");
  await expect(receipt.getByText("Buyer received",{exact:true}).locator("..")).toContainText("0 sats");
  await expect(page.getByText("Platform dispute fee",{exact:true})).toHaveCount(1);
});

test("private arbiter messages keep the formal statement separate on a small phone",async({page})=>{
  await page.setViewportSize({width:320,height:740});
  await page.goto("/?frame=1&state=disputed&maker=buyer&viewer=seller");
  const dispute=page.getByRole("region",{name:"Dispute",exact:true});
  await expect(dispute.locator(".statement-time")).toContainText("23h 42m left");
  await expect(dispute.locator(".statement-time")).toContainText("risk losing the settlement");
  const chat=dispute.getByRole("region",{name:"Arbiter chat"});
  const statement=dispute.getByLabel("Statement for the platform");
  await expect(statement).toBeInViewport();
  expect((await statement.boundingBox())!.y).toBeLessThan((await chat.boundingBox())!.y);
  await expect(chat).toContainText("don’t count as your statement");
  await expect(chat).not.toContainText("close the app");
  const field=chat.getByLabel("Message the arbiter"),submit=chat.getByRole("button",{name:"Send message"});
  await field.fill("€".repeat(667));
  await expect(submit).toBeDisabled();
  await expect(field).toHaveAttribute("aria-invalid","true");
  await field.fill("I checked the transfer at noon.");
  await chat.locator("summary").click();
  await expect(field).toHaveCount(0);
  await statement.fill("Formal statement draft");
  await chat.locator("summary").click();
  await expect(field).toHaveValue("I checked the transfer at noon.");
  await field.press("Control+Enter");
  await expect(chat.getByRole("log")).toContainText("I checked the transfer at noon.");
  await expect(field).toHaveValue("");
  await expect(statement).toHaveValue("Formal statement draft");
  await expect(dispute.getByText("Statement received",{exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test("the deadline closes statements while a ruling closes the private conversation",async({page})=>{
  await page.goto("/?frame=1&state=disputed&scenario=stale&maker=seller&viewer=buyer");
  await expect(page.locator(".statement-time")).toContainText("Passed");
  await expect(page.locator(".statement-time")).toContainText("can rule without your statement");
  await expect(page.getByLabel("Statement for the platform")).toHaveCount(0);
  await expect(page.getByLabel("Message the arbiter")).toBeVisible();
  const chat=page.getByRole("region",{name:"Arbiter chat"});
  for(const scenario of ["loaded","stale"]){
    await page.goto(`/?frame=1&state=evidence-shared&scenario=${scenario}&maker=seller&viewer=buyer`);
    await expect(page.getByRole("heading",{name:"Statement received"})).toBeVisible();
    await expect(page.locator(".statement-time")).toHaveCount(0);
    await expect(page.locator(".statement-receipt")).toContainText(scenario==="stale"?"can now rule":"both statements arrive");
    await expect(chat).toContainText("concise and to the point");
    await expect(chat).toContainText("close the app while you wait");
    await expect(chat).not.toContainText("don’t count as your statement");
  }
  for(const state of ["ruling-buyer","ruling-seller","adjudicating","resolved"]){
    await page.goto(`/?frame=1&state=${state}&maker=seller&viewer=buyer`);
    await expect(chat.getByRole("log")).toContainText("What time");
    await expect(chat).toContainText("Read-only");
    await expect(chat).not.toContainText("close the app");
    await expect(chat.getByRole("textbox")).toHaveCount(0);
  }
});

test("maker approval lists every payment window and pausing replaces the public step",async({page})=>{
  await page.setViewportSize({width:320,height:740});
  await page.goto("/?frame=1&surface=offers&count=0");
  await page.getByRole("button",{name:"Create offer",exact:true}).first().click();
  const dialog=page.getByRole("dialog");
  const next=()=>dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await next();
  await dialog.getByLabel("Amount (USD)",{exact:true}).fill("100");
  for(const method of ["Wise","Revolut"]){
    await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
    await dialog.getByLabel("Search payment methods").fill(method);
    await dialog.getByRole("option",{name:method,exact:true}).click();
  }
  await next();
  await next();
  await next();
  await expect(dialog.getByRole("button",{name:"Save draft",exact:true})).toBeVisible();
  await dialog.getByRole("button",{name:"Review deposit",exact:true}).click();
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","draft");
  const summary=dialog.getByLabel("Offer to publish",{exact:true});
  await expect(summary).toContainText("$100.00 USD");
  await expect(summary.locator("dt")).toHaveText(["Buy Bitcoin for","Wise","Revolut"]);
  await expect(summary.locator("dd")).toHaveText(["$100.00 USD","6h","6h"]);
  expect(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
  await dialog.getByRole("button",{name:"Lock 5,000 sats to escrow"}).click();
  const step=page.locator('.progress-rail [aria-current="step"]');
  await expect(step).toHaveText("Public");
  await page.getByRole("button",{name:"Pause offer",exact:true}).click();
  await expect(step).toHaveText("Paused");
  await page.getByRole("button",{name:"Resume offer",exact:true}).click();
  await expect(step).toHaveText("Public");
});

test("matched chat distinguishes waiting, confirmation and a missed funding window",async({page})=>{
  await page.goto("/?frame=1&state=outcome-unknown&maker=seller&viewer=seller");
  const chat=page.getByRole("region",{name:"Chat",exact:true});
  await expect(chat).not.toContainText("Lock the bitcoin principal before you can chat.");
  await expect(page.getByLabel("Message",{exact:true})).toHaveCount(0);
  await expect(page.locator("#trade-next-action")).toContainText("Your funds are still reserved.");
  await expect(page.getByRole("button",{name:/^Lock /})).toHaveCount(0);
  await page.goto("/?frame=1&state=maker-absent&maker=seller&viewer=buyer");
  await expect(chat).toContainText("No payment is due.");
  await expect(chat).not.toContainText("The seller can reply");
  await expect(page.getByRole("button",{name:/^I've sent /})).toHaveCount(0);
});
