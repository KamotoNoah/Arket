import {reviewRuling} from "../../scripts/live-browser";
import {CoordinatorChannel,channelSessionBytes,type ServiceConnection} from "../src/service";
import { test, expect } from "@playwright/test";
import { SingleKey, ArkAddress, CSVMultisigTapscript, MultisigTapscript, VtxoScript } from "@arkade-os/sdk";
import { boardingFixture } from "./boarding-fixture";
import { tradeCryptoFixture } from "./trade-fixture";
import { signDisputeRefresh } from "../src/wallet/trade";
import { signTrade } from "../src/wallet/keys";
import { encryptEvidence, chatTranscriptDigest } from "../src/wallet/dispute";
import { binding, tradeCommandBytes, type TradeCommand } from "../src/trade/model";
import { NETWORK, COORDINATOR, hex } from "../src/protocol";
import { escrowContract } from "../src/wallet/contracts";
import { uiCapture } from "./ui-review";
import {createPersona} from "../src/ui/animals/identity.mjs";
import {Transaction} from "@arkade-os/sdk";

for (const width of [1440, 768, 390]) test(`admin dashboard: private access, dispute review and exact interrupted ruling at ${width}px`, async ({ browser }) => {
  test.setTimeout(90000);
  const network = await boardingFixture();
  const f = await tradeCryptoFixture("buyer", undefined, undefined, SingleKey.fromPrivateKey(network.arbiterKey.slice()));
  const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, reducedMotion: "reduce" });
  const page = await context.newPage(), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  try {
    f.data.operator = network.info.signerPubkey.slice(2);
    const operator = Uint8Array.from(f.data.operator.match(/../g)!, value => parseInt(value, 16));
    const address = (pubkey: Uint8Array) => {
      const script = new VtxoScript([CSVMultisigTapscript.encode({ pubkeys: [pubkey], timelock: { type: "seconds", value: 2048n } }).script,
        MultisigTapscript.encode({ pubkeys: [pubkey, operator] }).script]);
      return new ArkAddress(operator, script.pkScript.slice(2), "tark").encode();
    };
    f.data.maker.address = address(await f.buyer.bitcoin.xOnlyPublicKey());
    f.data.taker!.address = address(await f.seller.bitcoin.xOnlyPublicKey());
    f.data.feeAddress = address(await f.arbiter.xOnlyPublicKey());
    f.trade.details = JSON.stringify(f.data);
    for (const lock of f.data.locks) lock.script = hex(escrowContract(binding(f.trade, lock.role)).pkScript);
    f.trade.details = JSON.stringify(f.data);
    const refresh = await signDisputeRefresh(f.buyer, f.buyerMember, f.trade);
    const sign = (command: TradeCommand) => ({ command, signature: signTrade(tradeCommandBytes(command), f.buyer, f.trade.id) });
    const dispute: TradeCommand = { command_id: crypto.randomUUID(), actor: f.buyerMember.actor, action: "dispute", trade_id: f.trade.id,
      expected_revision: f.trade.revision, network: NETWORK, coordinator: COORDINATOR,
      payload: JSON.stringify({ generation: f.data.generation, previousState: "payment_sent", locks: f.data.locks, refresh }) };
    f.data.dispute = sign(dispute); f.data.outcome = "dispute";
    f.data.disputeTranscript = []; f.data.disputeTranscriptDigest = chatTranscriptDigest([]);
    delete f.data.payout; delete f.data.releaseConsent;
    f.trade.state = "disputed"; f.trade.details = JSON.stringify(f.data);
    const ciphers = encryptEvidence(f.buyer, f.trade, { statement: "I sent the agreed payment.\nPlease review the exact trade.", chatDisclosure: "none", messages: [] });
    const evidence = sign({ ...dispute, command_id: crypto.randomUUID(), action: "evidence", payload: JSON.stringify({ generation: f.data.generation,
      dispute: dispute.command_id, ciphers, chatDisclosure: "none", chatIDs: [] }) });
    f.data.evidence = { [f.buyerMember.actor]: evidence }; f.trade.details = JSON.stringify(f.data);
    await network.installTrade(f.trade);
    await page.goto(network.url + "/#admin");
    await expect(page.getByRole("heading", { name: "Administration", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Unlock administration" })).toBeVisible();
    await uiCapture(page, `admin/${width}`, "locked", true);
    await page.getByLabel("Platform key file").setInputFiles({ name: "test.key", mimeType: "application/octet-stream", buffer: Buffer.from(network.arbiterKey) });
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
    await expect(page.locator(".evidence-statement")).toHaveText("I sent the agreed payment.\nPlease review the exact trade.");
    await expect(page.getByRole("button", { name: "Review ruling", exact: true })).toBeDisabled();
    await uiCapture(page, `admin/${width}`, "case-evidence", true);
    await reviewRuling(page,{buyer:0,seller:90,arbiter:10},"either");
    const confirmation=page.getByRole("dialog",{name:/^(Confirm ruling|Review saved ruling)$/});
    await expect(confirmation).toContainText("This signs the decision");
    await uiCapture(page,`admin/${width}`,"ruling-confirmation",true);
    await confirmation.getByRole("button",{name:"Back",exact:true}).click();
    expect(network.serviceCalls.filter(call=>call.action==="ruling")).toHaveLength(0);
    await page.getByRole("button",{name:"Review ruling",exact:true}).click();
    const restoreReply=network.loseNextServiceReply();
    await page.getByRole("button", { name: "Confirm ruling", exact: true }).click();
    await expect(confirmation.getByRole("button", { name: "Confirm ruling", exact: true })).toBeEnabled({timeout:30000});
    // New component/key instance must recover the exact signed command from
    // local storage rather than preparing a different decision.
    await page.reload();
    await page.getByLabel("Platform key file").setInputFiles({ name: "test.key", mimeType: "application/octet-stream", buffer: Buffer.from(network.arbiterKey) });
    await caseButton.click();
    await expect(page.getByRole("heading",{name:"Exact ruling saved.",exact:true})).toBeVisible();
    await expect(page.locator('.dispute-allocation').first()).toContainText("99,000 sats");
    await expect(page.locator('.dispute-allocation').first()).toContainText("11,000 sats");
    const originalRuling=JSON.parse((await network.trade(f.trade.id)).details!).ruling;
    restoreReply();
    await expect.poll(()=>network.serviceCalls.filter(call=>call.operation==="receipt"&&call.command===originalRuling.command.command_id).length).toBe(1);
    await expect(page.getByRole("button",{name:"Back to dashboard",exact:true})).toBeEnabled();
    const savedRuling=await page.evaluate(async({id,revision})=>{
      const db=await new Promise<IDBDatabase>((resolve,reject)=>{const req=indexedDB.open("arket.v2.market-operations:mutinynet:arket-local-v1");req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
      try{return await new Promise<{status:string;signed:import("../src/trade/model").SignedTradeCommand}>((resolve,reject)=>{const read=db.transaction("commands").objectStore("commands").get(`arbiter:${id}:${revision}`);read.onsuccess=()=>resolve(read.result);read.onerror=()=>reject(read.error);});}finally{db.close();}
    },{id:f.trade.id,revision:originalRuling.command.expected_revision});
    expect(savedRuling.status).toBe("done");expect(savedRuling.signed.command.command_id).toBe(originalRuling.command.command_id);
    await uiCapture(page, `admin/${width}`, "ruling-saved", true);
    await page.getByRole("button", { name: "Back to dashboard", exact: true }).click();
    await page.getByRole("tab", { name: "Activity", exact: true }).click();
    const event=page.locator(".admin-event-row").filter({hasText:"Ruling issued"}).filter({hasText:f.trade.id});
    await expect(event).toHaveCount(1);await expect(event.getByRole("img",{name:"Platform",exact:true})).toBeVisible();await expect(event).toContainText("Platform");
    await expect(event.locator("time")).toHaveAttribute("datetime",/^\d{4}-/);
    await event.getByText("Action details",{exact:true}).click();
    await expect(event).toContainText(savedRuling.signed.command.command_id);
    await event.getByRole("button",{name:"All actions by this actor",exact:true}).click();
    await expect(search).toHaveValue(hex(await f.arbiter.xOnlyPublicKey()));
    await expect(page.locator(".admin-event-row")).toHaveCount(1);
    const activityFilters=page.locator(".admin-search .disclosure");
    await activityFilters.locator("summary").click();
    await expect(activityFilters.locator('option[value="renew_escrow"]')).toHaveText("Escrow renewal approved");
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
    await page.getByLabel("Show", { exact: true }).selectOption("errors");
    await page.getByLabel("Transport",{exact:true}).selectOption("NOSTR");
    await page.getByRole("button",{name:"Apply filters",exact:true}).click();
    await expect(page.getByText("400", { exact: true }).first()).toBeVisible();
    await expect(page.locator(".admin-board")).not.toContainText("missing-sensitive");
    await expect(page.locator(".admin-board")).not.toContainText("do-not-record");
    await uiCapture(page, `admin/${width}`, "request-logs", true);
    if(width===390){await page.setViewportSize({width:320,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await uiCapture(page,"admin/320","request-logs",true);}
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    await page.getByRole("button", { name: "Lock administration", exact: true }).click();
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
  f.trade.state="funded";f.data.maker.appearance="ab".repeat(32);f.data.taker!.appearance="cd".repeat(32);f.trade.details=JSON.stringify(f.data);await network.installTrade(f.trade);
  const buyerActor=f.buyerMember.actor;
  const channel=new CoordinatorChannel(await(await context.request.get(network.url+"/service.json")).json() as ServiceConnection);
  const challenge=await channel.call<{nonce:string}>("challenge");
  const auth=await channel.call<{token:string}>("authenticate",{nonce:challenge.nonce,public_key:buyerActor,signature:signTrade(channelSessionBytes(challenge.nonce,buyerActor,channel.publicKey),f.buyer,f.trade.id)});channel.session=auth.token;
  const paid:TradeCommand={command_id:crypto.randomUUID(),trade_id:f.trade.id,actor:buyerActor,action:"paid",expected_revision:f.trade.revision,network:NETWORK,coordinator:COORDINATOR,payload:"{}"};
  await channel.call("command",{command:paid,signature:signTrade(tradeCommandBytes(paid),f.buyer,f.trade.id)});channel.close();
  network.serviceHook(async(request,phase)=>{if(phase==="request"&&["command","execute","arbiter"].includes(request.operation))financialCalls++;});
  await page.goto(network.url+"/#admin");await page.getByLabel("Platform key file").setInputFiles({name:"fixture.key",mimeType:"application/octet-stream",buffer:Buffer.from(network.arbiterKey)});
  await page.getByRole("tab",{name:"All trades",exact:true}).click();const search=page.getByRole("searchbox",{name:"Search",exact:true});await search.fill(f.trade.id);await search.press("Enter");
  const opener=page.getByRole("button",{name:`Trade ${f.trade.id.slice(-6)}`,exact:false});await opener.click();
  const inspector=page.getByRole("region",{name:"Trade inspector",exact:true});await expect(inspector.getByRole("heading",{name:`Trade ${f.trade.id.slice(-6)}`,exact:true})).toBeFocused();
  await expect(inspector.getByText("110,000 sats",{exact:true})).toBeVisible();
  const makerPersona=await createPersona(f.data.maker.appearance),takerPersona=await createPersona(f.data.taker!.appearance!);
  await expect(inspector.locator(".admin-inspector-people")).toContainText(makerPersona.name);await expect(inspector.locator(".admin-inspector-people")).toContainText(takerPersona.name);
  await uiCapture(page,`admin-inspector/${makerRole}-${width}`,"overview",true);
  await inspector.getByRole("button",{name:"About signed approvals",exact:true}).click();
  await expect(page.getByRole("tooltip")).toContainText("do not replace funding, quorum or settlement verification");
  await uiCapture(page,`admin-inspector/${makerRole}-${width}`,"signature-help",true);
  await page.keyboard.press("Escape");await expect(page.getByRole("tooltip")).toHaveCount(0);
  await expect(inspector.getByText("Buyer bond",{exact:true})).toBeVisible();await expect(inspector.getByText("Seller bond",{exact:true})).toBeVisible();
  await expect(inspector).toContainText(f.data.locks[0].txid+":0");
  const txid=Transaction.fromPSBT(Uint8Array.from(Buffer.from(f.early.signedArkTx,"base64"))).id;await expect(inspector).toContainText(txid);
  const signature=inspector.locator(".admin-inspector-record").filter({hasText:"Release authorized"});await expect(signature.getByText("Signature matches",{exact:true})).toBeVisible();await signature.getByText("Signature & exact references",{exact:true}).click();await expect(signature).toContainText(f.data.releaseConsent!.signature);
  await signature.scrollIntoViewIfNeeded();await uiCapture(page,`admin-inspector/${makerRole}-${width}`,"signature-details",true);
  const timeline=inspector.locator(".admin-inspector-section").filter({has:page.getByRole("heading",{name:"Trade timeline",exact:true})});
  await expect(timeline).toContainText("Payment reported");const buyerPersona=makerRole==="buyer"?makerPersona:takerPersona;await expect(timeline).toContainText(buyerPersona.name);await expect(timeline.locator("time")).toHaveAttribute("datetime",/^\d{4}-/);
  await timeline.scrollIntoViewIfNeeded();await uiCapture(page,`admin-inspector/${makerRole}-${width}`,"timeline",true);
  await inspector.getByRole("button",{name:"Back to dashboard",exact:true}).click();await expect(search).toHaveValue(f.trade.id);await expect(opener).toBeFocused();
  // A failed detail read has a scoped retry; it never hides another trade or
  // triggers provider effects. Locking removes the inspection immediately.
  let fail=true;network.serviceHook(async(request,phase)=>{if(request.operation!=="admin"||phase!=="request")return;const query=JSON.parse(JSON.parse(request.payload).command.payload);if(query.view==="trade"&&fail){fail=false;await network.fulfillService(request,503,{code:"unavailable",message:"The detail read is unavailable."});return false;}});
  await opener.click();await expect(inspector.getByRole("button",{name:"Try again",exact:true})).toBeVisible();await inspector.getByRole("button",{name:"Try again",exact:true}).click();await expect(inspector.getByText("110,000 sats",{exact:true})).toBeVisible();
  if(width===390){await page.setViewportSize({width:320,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);}
  if(width===390&&makerRole==="buyer"){
   const malformed={...f.trade,id:crypto.randomUUID(),details:"unreadable saved terms"};await network.installTrade(malformed,{fundOutputs:false});
   await inspector.getByRole("button",{name:"Back to dashboard",exact:true}).click();await search.fill(malformed.id);await search.press("Enter");await page.getByRole("button",{name:`Trade ${malformed.id.slice(-6)}`,exact:false}).click();
   await expect(inspector.getByText("Detailed financial records could not be decoded. The saved record is unchanged.",{exact:true})).toBeVisible();
   await expect(inspector.locator(".admin-inspector-summary > div").last()).toContainText("Not recorded");
  }
  await page.getByRole("button",{name:"Lock administration",exact:true}).click();await expect(inspector).toHaveCount(0);
  expect(financialCalls).toBe(0);expect(network.calls.submitArk+network.calls.finalizeArk+network.calls.bitcoin).toBe(0);expect(errors).toEqual([]);
 }finally{await context.close();f.close();await network.close();}
});

test("admin search keeps the latest selection, drafts and authenticated retry",async({browser})=>{
 const network=await boardingFixture(),f=await tradeCryptoFixture("buyer",undefined,undefined,SingleKey.fromPrivateKey(network.arbiterKey.slice()));
 const context=await browser.newContext();let release:()=>void=()=>{};
 try{
  await network.installTrade(f.trade);const page=await context.newPage();await page.goto(network.url+"/#admin");
  await page.getByLabel("Platform key file").setInputFiles({name:"test.key",mimeType:"application/octet-stream",buffer:Buffer.from(network.arbiterKey)});
  await page.getByRole("tab",{name:"All trades",exact:true}).click();
  const search=page.getByRole("searchbox",{name:"Search",exact:true});
  await search.fill(f.trade.id);await search.press("Enter");await expect(page.locator(".admin-trade-row")).toHaveCount(1);
  let held:()=>void=()=>{};const started=new Promise<void>(resolve=>held=resolve),wait=new Promise<void>(resolve=>release=resolve);
  const stop=network.serviceHook(async(request,phase)=>{if(request.operation==="admin"&&phase==="request"&&JSON.parse(JSON.parse(request.payload).command.payload).search==="held-old-query"){held();await wait;}});
  await search.fill("held-old-query");await search.press("Enter");await started;
  await search.fill(f.trade.id);await search.press("Enter");await expect(page.locator(".admin-trade-row")).toHaveCount(1);
  let oldFinished!:()=>void;const oldReply=new Promise<void>(resolve=>oldFinished=resolve);network.serviceHook(async(request,phase)=>{if(request.operation==="admin"&&phase==="reply"&&JSON.parse(JSON.parse(request.payload).command.payload).search==="held-old-query")oldFinished();});
  release();await oldReply;await expect(page.locator(".admin-trade-row")).toHaveCount(1);await expect(search).toHaveValue(f.trade.id);await expect(search).toBeFocused();
  stop();let fail=true;network.serviceHook(async(request,phase)=>{if(fail&&request.operation==="admin"&&phase==="request"){fail=false;await network.fulfillService(request,503,{code:"unavailable",message:"The read is unavailable."});return false;}});
  await search.press("Enter");await expect(page.getByRole("button",{name:"Try again",exact:true})).toBeVisible();await expect(search).toHaveValue(f.trade.id);
  await page.getByRole("button",{name:"Try again",exact:true}).click();await expect(page.locator(".admin-trade-row")).toHaveCount(1);
  await page.getByRole("button",{name:"View timeline",exact:true}).click();await expect(search).toHaveValue(f.trade.id);await expect(page.getByRole("tab",{name:"Activity",exact:true})).toHaveAttribute("aria-selected","true");
  await expect(page.getByText("No actions match these filters.",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Lock administration",exact:true}).click();await expect(page.getByRole("search")).toHaveCount(0);
  expect(network.calls.submitArk+network.calls.finalizeArk+network.calls.bitcoin).toBe(0);
 }finally{release();await context.close();f.close();await network.close();}
});
