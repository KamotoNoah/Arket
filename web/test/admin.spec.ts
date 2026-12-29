import {installSubmittedCase} from "./admin-case-fixture";
import {loginFixtureAdmin} from "./amber-fixture";
import {reviewRuling} from "../../scripts/live-browser";
import {CoordinatorChannel,channelSessionBytes,type ServiceConnection} from "../src/service";
import { test, expect } from "@playwright/test";
import {SingleKey,Transaction} from "@arkade-os/sdk";
import { boardingFixture } from "./boarding-fixture";
import { paymentCommandFixture, tradeCryptoFixture } from "./trade-fixture";
import { signTrade } from "../src/wallet/keys";
import { hex } from "../src/protocol";
import { uiCapture } from "./ui-review";
import {createPersona} from "../src/ui/animals/identity.mjs";

for (const width of [1440, 768, 390]) test(`admin dashboard: private access, dispute review and exact interrupted ruling at ${width}px`, async ({ browser }) => {
  test.setTimeout(90000);
  const network = await boardingFixture();
  const f = await tradeCryptoFixture("buyer", undefined, undefined, SingleKey.fromPrivateKey(network.arbiterKey.slice()));
  const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, reducedMotion: "reduce" });
  const page = await context.newPage(), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  try {
    await installSubmittedCase(network,f);
    await page.goto(network.adminURL);
    await expect(page.getByRole("heading", { name: "Administration", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Sign in with Amber" })).toBeVisible();
    await uiCapture(page, `admin/${width}`, "locked", true);
    await loginFixtureAdmin(page,network.arbiterKey);
    const caseButton = page.locator(".admin-trade-row").filter({ hasText: f.trade.id }).getByRole("button", { name: "Review case", exact: true });
    const search=page.getByRole("searchbox",{name:"Search",exact:true});
    await search.fill(f.trade.id);await search.press("Enter");await expect(caseButton).toBeVisible();
    await search.fill("no-such-trade");await search.press("Enter");
    await expect(page.getByText("No trades match these filters.",{exact:true})).toBeVisible();
    await expect(search).toBeFocused();
    await search.fill(f.trade.id);await search.press("Enter");await expect(caseButton).toBeVisible();
    await expect(search).toHaveValue(f.trade.id);
    await uiCapture(page, `admin/${width}`, "dispute-queue", true);
    await page.getByRole("tab", { name: "All trades", exact: true }).click();
    await expect(page.getByRole("heading", { name: "All trades", exact: true })).toBeVisible();
    await expect(caseButton).toBeVisible();
    await caseButton.click();
    await expect(page.getByRole("heading", { name: "Review the submissions", exact: true })).toBeVisible();
    const statements = page.locator(".evidence-statement");
    await expect(statements.filter({hasText:"I sent the agreed payment."})).toHaveText("I sent the agreed payment.\nPlease review the exact trade.");
    await expect(statements.filter({hasText:"The payment has not arrived."})).toBeVisible();
    await expect(page.getByRole("button", { name: "Review ruling", exact: true })).toBeDisabled();
    await uiCapture(page, `admin/${width}`, "case-evidence", true);
    await reviewRuling(page,{buyer:0,seller:90,arbiter:10},"either");
    const confirmation=page.getByRole("dialog",{name:/^(Confirm ruling|Review saved ruling)$/});
    await expect(confirmation).toContainText("This signs the decision");
    await uiCapture(page,`admin/${width}`,"ruling-confirmation",true);
    await confirmation.getByRole("button",{name:"Back",exact:true}).click();
    expect(network.serviceCalls.filter(call=>call.action==="ruling")).toHaveLength(0);
    await page.getByRole("button",{name:"Review ruling",exact:true}).click();
    await page.route("**/api/admin/ruling",async route=>{expect((await route.fetch()).ok()).toBeTruthy();await route.abort();},{times:1});
    await page.getByRole("button", { name: "Confirm ruling", exact: true }).click();
    await expect(confirmation.getByRole("button", { name: "Confirm ruling", exact: true })).toBeEnabled({timeout:30000});
    const originalRuling=JSON.parse((await network.trade(f.trade.id)).details!).ruling;
    await confirmation.getByRole("button",{name:"Confirm ruling",exact:true}).click();
    await expect(page.getByRole("heading",{name:"Exact ruling saved.",exact:true})).toBeVisible();
    expect(JSON.parse((await network.trade(f.trade.id)).details!).ruling.command.command_id).toBe(originalRuling.command.command_id);
    await expect(page.locator('.dispute-allocation').first()).toContainText("99,000 sats");
    await expect(page.locator('.dispute-allocation').first()).toContainText("11,000 sats");
    await uiCapture(page, `admin/${width}`, "ruling-saved", true);
    await page.getByRole("button", { name: "Back to dashboard", exact: true }).click();
    await page.getByRole("tab", { name: "Activity", exact: true }).click();
    const event=page.locator(".admin-event-row").filter({hasText:"Ruling issued"}).filter({hasText:f.trade.id});
    await expect(event).toHaveCount(1);await expect(event.getByRole("img",{name:"Platform",exact:true})).toBeVisible();await expect(event).toContainText("Platform");
    await expect(event.locator("time")).toHaveAttribute("datetime",/^\d{4}-/);
    await event.getByText("Action details",{exact:true}).click();
    await expect(event).toContainText(originalRuling.command.command_id);
    await event.getByRole("button",{name:"All actions by this actor",exact:true}).click();
    await expect(search).toHaveValue(hex(await f.arbiter.xOnlyPublicKey()));
    await expect(page.locator(".admin-event-row")).toHaveCount(1);
    const activityFilters=page.locator(".admin-search .disclosure");
    await activityFilters.locator("summary").click();
    await expect(activityFilters.locator('option[value="renew_escrow"]')).toHaveText("Escrow renewal approved");
    for (const action of ["discard","pause","resume","bitcoin","handoff_bitcoin","open_bitcoin","maker_penalty","escrow_follow_up","contribution_returned","return_follow_up"])
      await expect(activityFilters.locator(`option[value="${action}"]`)).toHaveCount(1);
    await expect(activityFilters.locator('option[value="archive"],option[value="lock"]')).toHaveCount(0);
    await page.getByLabel("Action",{exact:true}).selectOption("ruling");
    const today=await page.evaluate(()=>{const date=new Date();return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,"0")}-${String(date.getDate()).padStart(2,"0")}`;});
    await page.getByLabel("From date",{exact:true}).fill(today);await page.getByLabel("Through date",{exact:true}).fill(today);
    await page.getByRole("button",{name:"Apply filters",exact:true}).click();await expect(page.locator(".admin-event-row")).toHaveCount(1);
    await activityFilters.locator("summary").click();
    await uiCapture(page, `admin/${width}`, "activity", true);
    // Retired API paths are unavailable and cannot enter financial request logs.
    expect((await page.request.get(network.url + "/api/missing-sensitive?secret=do-not-record")).status()).toBe(404);
    const rejectedChannel=new CoordinatorChannel(await(await fetch(network.url+"/service.json")).json());
    try{await expect(rejectedChannel.call("rates",{currency:"INVALID"})).rejects.toThrow();}finally{rejectedChannel.close();}
    await page.getByRole("tab", { name: "Request logs", exact: true }).click();
    const filters=page.locator(".admin-search .disclosure");
    if(!await filters.evaluate(node=>(node as HTMLDetailsElement).open))await filters.locator("summary").click();
    await expect(filters.locator('option[value="archive"]')).toHaveText("Wallet archive");
    await expect(filters.locator('option[value="release"]')).toHaveText("Release");
    await expect(filters.locator('option[value="case_reply"]')).toHaveCount(0);
    await page.getByLabel("Show", { exact: true }).selectOption("errors");
    await page.getByLabel("Transport",{exact:true}).selectOption("NOSTR");
    await page.getByRole("button",{name:"Apply filters",exact:true}).click();
    await expect(page.getByText("400", { exact: true }).first()).toBeVisible();
    await expect(page.locator(".admin-board")).not.toContainText("missing-sensitive");
    await expect(page.locator(".admin-board")).not.toContainText("do-not-record");
    await uiCapture(page, `admin/${width}`, "request-logs", true);
    if(width===390){await page.setViewportSize({width:320,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await uiCapture(page,"admin/320","request-logs",true);}
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    await page.getByRole("button", { name: "Sign out of dashboard", exact: true }).click();
    await expect(page.locator(".evidence-statement")).toHaveCount(0);
    await expect(page.getByRole("tablist", { name: "Dashboard views" })).toHaveCount(0);
    expect(network.calls.submitArk + network.calls.finalizeArk + network.calls.bitcoin).toBe(0);
    expect(errors).toEqual([]);
  } finally { await context.close(); f.close(); await network.close(); }
});

for(const makerRole of ["buyer","seller"] as const)for(const width of [1440,390])test(`admin trade inspector: ${makerRole} maker, personas, escrows and exact references at ${width}px`,async({browser})=>{
 test.setTimeout(60000);
 const operator=SingleKey.fromRandomBytes(),network=await boardingFixture({operator}),f=await tradeCryptoFixture(makerRole,undefined,undefined,SingleKey.fromPrivateKey(network.arbiterKey.slice()),true,operator);
 const context=await browser.newContext({viewport:{width,height:width===390?844:900},reducedMotion:"reduce"});const page=await context.newPage();
 let financialCalls=0;const errors:string[]=[];page.on("pageerror",error=>errors.push(error.name));
 try{
  f.data.maker.appearance="ab".repeat(32);f.data.taker!.appearance="cd".repeat(32);
  const {signed}=await paymentCommandFixture(f);await network.installTrade(f.trade);
  const buyerActor=f.buyerMember.actor;
  const channel=new CoordinatorChannel(await(await context.request.get(network.url+"/service.json")).json() as ServiceConnection);
  const challenge=await channel.call<{nonce:string}>("challenge");
  const auth=await channel.call<{token:string}>("authenticate",{nonce:challenge.nonce,public_key:buyerActor,signature:signTrade(channelSessionBytes(challenge.nonce,buyerActor,channel.publicKey),f.buyer,f.trade.id)});channel.session=auth.token;
  await channel.call("command",signed);channel.close();
  network.serviceHook(async(request,phase)=>{if(phase==="request"&&["command","execute","arbiter"].includes(request.operation))financialCalls++;});
  await page.goto(network.adminURL);await loginFixtureAdmin(page,network.arbiterKey);
  await page.getByRole("tab",{name:"All trades",exact:true}).click();const search=page.getByRole("searchbox",{name:"Search",exact:true});await search.fill(f.trade.id);await search.press("Enter");
  const opener=page.getByRole("button",{name:`Trade ${f.trade.id.slice(-6)}`,exact:false});await opener.click();
  const inspector=page.getByRole("region",{name:"Trade inspector",exact:true});await expect(inspector.getByRole("heading",{name:`Trade ${f.trade.id.slice(-6)}`,exact:true})).toBeFocused();
  await expect(inspector.getByText("110,000 sats",{exact:true})).toBeVisible();
  const makerPersona=createPersona(f.data.maker.appearance),takerPersona=createPersona(f.data.taker!.appearance!);
  await expect(inspector.locator(".admin-inspector-people")).toContainText(makerPersona.name);await expect(inspector.locator(".admin-inspector-people")).toContainText(takerPersona.name);
  await uiCapture(page,`admin-inspector/${makerRole}-${width}`,"overview",true);
  await inspector.getByRole("button",{name:"About signed approvals",exact:true}).click();
  await expect(page.getByRole("tooltip")).toContainText("do not replace funding, quorum or settlement verification");
  await uiCapture(page,`admin-inspector/${makerRole}-${width}`,"signature-help",true);
  await page.keyboard.press("Escape");await expect(page.getByRole("tooltip")).toHaveCount(0);
  const outputs=inspector.locator(".admin-inspector-section").filter({has:page.getByRole("heading",{name:"Bonds & escrow outputs"})}).getByRole("article");
  await expect(outputs).toHaveCount(2);
  for(const role of ["buyer","seller"] as const){
   const lock=f.data.locks.find(item=>item.role===(makerRole===role?"maker_bond":"taker_bond"))!;
   const output=outputs.filter({hasText:role==="seller"?"Seller bond and sale Bitcoin":"Buyer bond"});
   await expect(output.getByText(role==="seller"?"105,000 sats":"5,000 sats",{exact:true})).toBeVisible();
   await expect(output).toContainText(lock.txid+":"+lock.vout);
  }
  const txid=Transaction.fromPSBT(Uint8Array.from(Buffer.from(f.early.signedArkTx,"base64"))).id;await expect(inspector).toContainText(txid);
  const signature=inspector.locator(".admin-inspector-record").filter({hasText:"Release authorized"});await expect(signature.getByText("Signature matches",{exact:true})).toBeVisible();await signature.getByText("Signature & exact references",{exact:true}).click();await expect(signature).toContainText(f.data.releaseConsent!.signature);
  await signature.scrollIntoViewIfNeeded();await uiCapture(page,`admin-inspector/${makerRole}-${width}`,"signature-details",true);
  const timeline=inspector.locator(".admin-inspector-section").filter({has:page.getByRole("heading",{name:"Trade timeline",exact:true})});
  await expect(timeline).toContainText("Payment reported");const buyerPersona=makerRole==="buyer"?makerPersona:takerPersona;await expect(timeline).toContainText(buyerPersona.name);await expect(timeline.locator("time")).toHaveAttribute("datetime",/^\d{4}-/);
  await timeline.scrollIntoViewIfNeeded();await uiCapture(page,`admin-inspector/${makerRole}-${width}`,"timeline",true);
  await inspector.getByRole("button",{name:"Back to dashboard",exact:true}).click();await expect(search).toHaveValue(f.trade.id);await expect(opener).toBeFocused();
  // A failed detail read has a scoped retry; it never hides another trade or
  // triggers provider effects. Locking removes the inspection immediately.
  await page.route("**/api/admin/query",route=>route.fulfill({status:503,body:"The detail read is unavailable."}),{times:1});
  await opener.click();await expect(inspector.getByRole("button",{name:"Try again",exact:true})).toBeVisible();await inspector.getByRole("button",{name:"Try again",exact:true}).click();await expect(inspector.getByText("110,000 sats",{exact:true})).toBeVisible();
  if(width===390){await page.setViewportSize({width:320,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);}
  if(width===390&&makerRole==="buyer"){
   // Keep the record indexable by PostgreSQL, but give the inspector an undecodable lock amount.
   const malformed={...f.trade,id:crypto.randomUUID(),details:JSON.stringify({locks:[{value:"unreadable"}]})};
   await network.installTrade(malformed,{fundOutputs:false});
   await inspector.getByRole("button",{name:"Back to dashboard",exact:true}).click();await search.fill(malformed.id);await search.press("Enter");await page.getByRole("button",{name:`Trade ${malformed.id.slice(-6)}`,exact:false}).click();
   await expect(inspector.getByText("Detailed financial records could not be decoded. The saved record is unchanged.",{exact:true})).toBeVisible();
   await expect(inspector.locator(".admin-inspector-summary > div").last()).toContainText("Not recorded");
  }
  await page.getByRole("button",{name:"Sign out of dashboard",exact:true}).click();await expect(inspector).toHaveCount(0);
  expect(financialCalls).toBe(0);expect(network.calls.submitArk+network.calls.finalizeArk+network.calls.bitcoin).toBe(0);expect(errors).toEqual([]);
 }finally{await context.close();f.close();await network.close();}
});

test("admin search keeps the latest selection, drafts and authenticated retry",async({browser})=>{
 const network=await boardingFixture(),f=await tradeCryptoFixture("buyer",undefined,undefined,SingleKey.fromPrivateKey(network.arbiterKey.slice()));
 const context=await browser.newContext();let release:()=>void=()=>{};
 try{
  await network.installTrade(f.trade);const page=await context.newPage();await page.goto(network.adminURL);
  await loginFixtureAdmin(page,network.arbiterKey);
  await page.getByRole("tab",{name:"All trades",exact:true}).click();
  const search=page.getByRole("searchbox",{name:"Search",exact:true});
  await search.fill(f.trade.id);await search.press("Enter");await expect(page.locator(".admin-trade-row")).toHaveCount(1);
  let held:()=>void=()=>{};const started=new Promise<void>(resolve=>held=resolve),wait=new Promise<void>(resolve=>release=resolve);
  let oldFinished!:()=>void;const oldReply=new Promise<void>(resolve=>oldFinished=resolve);
  await page.route("**/api/admin/query",async route=>{
    if(route.request().postDataJSON().search!=="held-old-query"){await route.continue();return}
    held();await wait;await route.fulfill({response:await route.fetch()});oldFinished();
  });
  await search.fill("held-old-query");await search.press("Enter");await started;
  await search.fill(f.trade.id);await search.press("Enter");await expect(page.locator(".admin-trade-row")).toHaveCount(1);
  release();await oldReply;await expect(page.locator(".admin-trade-row")).toHaveCount(1);await expect(search).toHaveValue(f.trade.id);await expect(search).toBeFocused();
  await page.route("**/api/admin/query",route=>route.fulfill({status:503,body:"The read is unavailable."}),{times:1});
  await search.press("Enter");await expect(page.getByRole("button",{name:"Try again",exact:true})).toBeVisible();await expect(search).toHaveValue(f.trade.id);
  await page.getByRole("button",{name:"Try again",exact:true}).click();await expect(page.locator(".admin-trade-row")).toHaveCount(1);
  await page.getByRole("button",{name:"View timeline",exact:true}).click();await expect(search).toHaveValue(f.trade.id);await expect(page.getByRole("tab",{name:"Activity",exact:true})).toHaveAttribute("aria-selected","true");
  await expect(page.getByText("No actions match these filters.",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Sign out of dashboard",exact:true}).click();await expect(page.getByRole("search")).toHaveCount(0);
  expect(network.calls.submitArk+network.calls.finalizeArk+network.calls.bitcoin).toBe(0);
 }finally{release();await context.close();f.close();await network.close();}
});
