import {loginFixtureAdmin} from "./amber-fixture";
import { test, expect, type Page } from "@playwright/test";
import { readFile,writeFile,rm } from "node:fs/promises";
import { bitcoinDisputeFixture } from "./bitcoin-dispute-fixture";
import { boardingFixture } from "./boarding-fixture";
import { relayFixture } from "./relay-fixture";
import {receiveArkAddress, confirmOffer,workerFaultScript, restoreWallet, unlockWallet, openSavedTrade, openDisclosure, navigate, createWallet, connectWallet } from "./helpers";
import { uiCapture } from "./ui-review";

await import(new URL("../public/wasm_exec.js", import.meta.url).href);
const runtime = globalThis as typeof globalThis & { Go: new () => { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): Promise<void> } };
const go = new runtime.Go();
void go.run((await WebAssembly.instantiate(await readFile(new URL("../public/exit-verify.wasm", import.meta.url)), go.importObject)).instance);

// The real browser → relay → browser path for encrypted dispute deliveries on
// isolated local relays, covering the review's reproduced failures: offline
// catch-up, a genuinely blocked coordinator after context recovery, delivery
// arriving before its trade context, atomic operator persistence with pinned
// routes and lost acknowledgements, race-free canonical admission, and
// payment independence. No broadcast, reservation release, provider read or
// payment gate appears anywhere in this flow.
const operatorDeliveryRecords = (page: Page) => page.evaluate(async () => {
  const names: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("arket.v2.recovery.mutinynet:arket-local-v1:operator-deliveries", 5);
    request.onsuccess = () => {
      const db = request.result;
      const all = db.transaction("records").objectStore("records").getAllKeys();
      all.onsuccess = () => { names.push(...(all.result as string[]).map(String)); db.close(); resolve(); };
      all.onerror = () => { db.close(); reject(all.error); };
    };
    request.onerror = () => reject(request.error);
  });
  return names;
});
const canonicalRecords = (page: Page) => page.evaluate(async () => {
  const found: string[] = [];
  for (const { name } of await indexedDB.databases())
    if (name?.startsWith("arket.v2.recovery.mutinynet:arket-local-v1:"))
      await new Promise<void>(resolve => {
        const request = indexedDB.open(name!);
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains("records")) { db.close(); resolve(); return; }
          const all = db.transaction("records").objectStore("records").getAllKeys();
          all.onsuccess = () => { for (const key of all.result as string[]) if (String(key).startsWith("bitcoin-outcome:")) found.push(String(key)); db.close(); resolve(); };
          all.onerror = () => { db.close(); resolve(); };
        };
        request.onerror = () => resolve();
      });
  return found;
});
const seedMember = (page: Page, member: unknown) => page.evaluate(async member => {
  const request = indexedDB.open("arket.v2.market-operations:mutinynet:arket-local-v1");
  const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction("members", "readwrite"); tx.objectStore("members").put(member); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); }); } finally { db.close(); }
}, member);
const retainedContext = (page: Page, tradeID: string) => expect.poll(async () => page.evaluate(async tradeID => {
  let found = false;
  for (const { name } of await indexedDB.databases())
    if (name?.startsWith("arket.v2.recovery.mutinynet:arket-local-v1:"))
      await new Promise<void>(resolve => {
        const request = indexedDB.open(name!);
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains("records")) { db.close(); resolve(); return; }
          const all = db.transaction("records").objectStore("records").getAllKeys();
          all.onsuccess = () => { if ((all.result as string[]).some(key => String(key) === `trade-context:${tradeID}`)) found = true; db.close(); resolve(); };
          all.onerror = () => { db.close(); resolve(); };
        };
        request.onerror = () => resolve();
      });
  return found;
}, tradeID), { timeout: 30000 }).toBe(true);

async function operatorReview(page: Page, network: { url: string; arbiterKey: Uint8Array }, f: Awaited<ReturnType<typeof bitcoinDisputeFixture>>) {
  await page.goto(network.url + "/#arbiter");
  const login=page.getByRole("button",{name:"Sign in with Amber",exact:true}),tradeID=page.getByLabel("Trade ID",{exact:true});
  await login.or(tradeID).first().waitFor();
  if(await login.isVisible())await loginFixtureAdmin(page,network.arbiterKey);
  await page.getByLabel("Trade ID", { exact: true }).fill(f.trade.id);
  await page.getByRole("button", { name: "Review submissions", exact: true }).click();
  await openDisclosure(page, "Bitcoin dispute package");
  await page.getByLabel("Signed Bitcoin dispute package", { exact: true }).setInputFiles({ name: "payout.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(f.value)) });
  await expect(page.getByText("The signatures and amounts match the ruling. Bitcoin payment is not confirmed.", { exact: true })).toBeVisible({ timeout: 15000 });
}

test("relay delivery: offline catch-up, blocked coordinator after context, both recipients, dedup", async ({ browser }) => {
  test.setTimeout(420000);
  const a = await relayFixture(), b = await relayFixture();
  b.requireAuth=true;
  const network = await boardingFixture({ recoveryRelays: [a.url, b.url] });
  const config = await network.configuration();
  const f = await bitcoinDisputeFixture("buyer", "buyer", undefined, 0, network.arbiterKey.slice(), 100000, false,
    { operator: network.info.signerPubkey.slice(2), feeAddress: config.feeAddress, checkpointScript: network.info.checkpointTapscript });
  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const recipientContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  try {
    const page = await adminContext.newPage(), receiver = await recipientContext.newPage();
    for (const target of [page, receiver]) target.on("pageerror", error => errors.push(error.name + ": " + error.message));
    f.trade.state = "adjudicating";
    const ruled=JSON.parse(f.trade.details!);
    f.trade.details=JSON.stringify({...ruled,bitcoinRecoveryRuling:ruled.ruling.command.command_id});
    await network.installTrade(f.trade, { fundOutputs: false });
    await receiver.goto(network.url);
    await restoreWallet(receiver, f.phrases.seller);
    await seedMember(receiver, f.sellerMember);
    await receiver.reload();
    await unlockWallet(receiver);
    await openSavedTrade(receiver, f.trade.id);
    await retainedContext(receiver, f.trade.id);

    // The coordinator becomes genuinely unavailable AFTER the authenticated
    // context is retained: delivery must complete without any API request.
    const stopService=network.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation!=="configuration"&&request.operation!=="admin"&&request.operation!=="arbiter")return false;});
    await operatorReview(page, network, f);
    await page.getByRole("button", { name: "Send seller package over relays", exact: true }).click();
    await expect(page.getByText(/All \d+ encrypted parts are stored on the delivery relays\./)).toBeVisible({ timeout: 30000 });
    for (const relay of [a, b]) {
      const stored = [...relay.records.values()].filter(event => event.kind === 1059);
      expect(stored.length).toBeGreaterThan(0);
      // Public routing metadata only: no trade ids, amounts or rulings leak.
      for (const event of stored)
        expect(event.tags.some(tag => (tag[1] ?? "").includes(f.trade.id))).toBe(false);
    }
    // The same operator review also delivers the buyer's package; this seller
    // wallet is not its recipient and nothing arrives for it.
    await page.getByRole("button", { name: "Send buyer package over relays", exact: true }).click();
    await expect(page.getByText(/All \d+ encrypted parts are stored on the delivery relays\./)).toBeVisible({ timeout: 30000 });
    // Reopen the recipient while the coordinator stays blocked: plain
    // unlock — no configure, audit or market session — receives the stored
    // wraps and saves the canonical record in the background.
    await receiver.reload();
    await unlockWallet(receiver);
    await expect.poll(() => canonicalRecords(receiver), { timeout: 30000 }).toHaveLength(1);
    await expect.poll(()=>b.auths.length).toBeGreaterThan(0);
    for(const auth of b.auths){
      expect(auth.event.pubkey).toBe(f.data.taker!.chat);
      expect(b.recipientReads.filter(read=>read.connection===auth.connection).every(read=>read.recipients.length===1&&read.recipients[0]===auth.event.pubkey)).toBe(true);
    }
    // With the coordinator available again, the case shows the saved state.
    stopService();
    await receiver.reload();
    await unlockWallet(receiver);
    await openSavedTrade(receiver, f.trade.id);
    await receiver.getByRole("button",{name:"Review onchain payout",exact:true}).click();
    await openDisclosure(receiver, "Bitcoin recovery package");
    await expect(receiver.getByText("Your wallet verified and saved the signed payment received from the platform.", { exact: true })).toBeVisible({ timeout: 30000 });
    await uiCapture(receiver, "relay-delivery/1440", "relay-saved", true);
    expect(network.calls.bitcoinBroadcast).toBe(0);
    expect(network.calls.submitArk).toBe(0);
    expect(network.calls.register).toBe(0);
    // Duplicates across both relays coalesce into the one canonical record.
    const deliveryWrites=()=>[a,b].map(relay=>relay.writes.filter(id=>relay.records.get(id)?.kind===1059));
    const relayWrites=deliveryWrites(),writeOffsets=[a.writes.length,b.writes.length];
    for (const relay of [a, b])
      for (const event of [...relay.records.values()].filter(event => event.kind === 1059))
        relay.publish(event);
    await receiver.waitForTimeout(3000);
    await expect(receiver.getByText("Your wallet verified and saved the signed payment received from the platform.", { exact: true })).toBeVisible();
    expect(deliveryWrites()).toEqual(relayWrites);
    // Saving the canonical package also queues its ordinary encrypted backup.
    // Attribute that independent outbox work instead of calling it a resend.
    const background=[a,b].flatMap((relay,index)=>relay.writes.slice(writeOffsets[index]).map(id=>relay.records.get(id)?.kind));
    expect(background.every(kind=>kind===78)).toBe(true);
    console.info(JSON.stringify({fixture:"duplicate delivery with background backups",deliveryPublications:0,backgroundBackupPublications:background.length}));
    // The blocked coordinator stays blocked: the file import still works and
    // coalesces with the relay delivery into the same canonical record.
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download seller package", exact: true }).click();
    const file = await download;
    const fileDelivery = JSON.parse((await readFile((await file.path())!)).toString());
    await receiver.getByLabel("Encrypted Bitcoin dispute package", { exact: true }).setInputFiles({ name: "delivery.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(fileDelivery)) });
    await expect(receiver.getByText("This exact package is already saved. Its signatures and reservations are preserved.", { exact: true })).toBeVisible();
    expect(await canonicalRecords(receiver)).toEqual([`bitcoin-outcome:${f.trade.id}:${fileDelivery.digest}`]);
    expect(errors).toEqual([]);
  } finally {
    await adminContext.close(); await recipientContext.close(); await f.close(); await network.close(); await a.close(); await b.close();
  }
});

test("relay delivery: sender interruption is atomic, lost acknowledgements resend the same bytes, reopen keeps the pinned route", async ({ browser }) => {
  test.setTimeout(300000);
  const a = await relayFixture(), b = await relayFixture();
  const network = await boardingFixture({ recoveryRelays: [a.url, b.url] });
  const config = await network.configuration();
  const f = await bitcoinDisputeFixture("buyer", "buyer", undefined, 0, network.arbiterKey.slice(), 100000, false,
    { operator: network.info.signerPubkey.slice(2), feeAddress: config.feeAddress, checkpointScript: network.info.checkpointTapscript });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  try {
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.name));
    f.trade.state = "adjudicating";
    const ruled=JSON.parse(f.trade.details!);
    f.trade.details=JSON.stringify({...ruled,bitcoinRecoveryRuling:ruled.ruling.command.command_id});
    await network.installTrade(f.trade, { fundOutputs: false });
    // An interruption INSIDE persistence: a store write fails mid-bundle. The
    // complete bundle commits or nothing does.
    await operatorReview(page, network, f);
    await page.evaluate(() => {
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, record: unknown, ...args: unknown[]) {
        if ((record as { entity?: string } | undefined)?.entity?.startsWith("delivery:"))
          throw new Error("simulated interrupted persistence");
        return (original as (this: IDBObjectStore, record: unknown, ...rest: unknown[]) => unknown).call(this, record, ...(args as never[]));
      } as typeof IDBObjectStore.prototype.put;
    });
    await page.getByRole("button", { name: "Send seller package over relays", exact: true }).click();
    await expect(page.getByText(/could not be started/).first()).toBeVisible({ timeout: 15000 });
    await expect.poll(() => operatorDeliveryRecords(page), { timeout: 15000 }).toEqual([]);
    expect(a.records.size + b.records.size).toBe(0);
    // The operator retries on a reopened review: the complete bundle commits.
    await page.reload();
    await operatorReview(page, network, f);
    // Both relays store the exact events and lose every OK reply. Withhold
    // readback too so a verified copy cannot finish the attempt before reload.
    a.loseAcks = b.loseAcks = true;
    a.hideRecords = b.hideRecords = true;
    await page.getByRole("button", { name: "Send seller package over relays", exact: true }).click();
    await expect.poll(async () => (await operatorDeliveryRecords(page)).filter(name => name.startsWith("delivery:")).length, { timeout: 20000 }).toBeGreaterThan(0);
    const persisted = await operatorDeliveryRecords(page);
    const ids = persisted.map(name => name.split(":").at(-1)!).sort();
    await expect.poll(() => [a, b].map(relay => [...relay.records.keys()].sort()), { timeout: 10000 }).toEqual([ids, ids]);
    const stored = [a, b].map(relay => ids.map(id => relay.records.get(id)));
    await expect(page.getByText(/Publishing (?:\d+ of )?\d+ encrypted parts/)).toBeVisible({ timeout: 20000 });
    // The acknowledgements recover on a reopened review; the same event ids
    // are resent from the pinned stored route.
    await page.reload();
    const writes = [a.writes.length, b.writes.length];
    a.loseAcks = b.loseAcks = false;
    a.hideRecords = b.hideRecords = false;
    await operatorReview(page, network, f);
    await expect(page.getByText(/All \d+ encrypted parts are stored on the delivery relays\./)).toBeVisible({ timeout: 45000 });
    expect(await operatorDeliveryRecords(page)).toEqual(persisted); // No second signing.
    expect([a, b].map((relay, index) => [...new Set(relay.writes.slice(writes[index]))].sort())).toEqual([ids, ids]);
    expect([a, b].map(relay => ids.map(id => relay.records.get(id)))).toEqual(stored);
    expect(errors).toEqual([]);
  } finally {
    await context.close(); await f.close(); await network.close(); await a.close(); await b.close();
  }
});

test("relay delivery: ordinary payments and trades work with every relay down", async ({ browser }) => {
  test.setTimeout(300000);
  const a = await relayFixture(), b = await relayFixture();
  const network = await boardingFixture({ recoveryRelays: [a.url, b.url] });
  // Every relay rejects writes and stays disconnected for the whole session:
  // delivery retries in the background and gates nothing.
  a.rejectWrites = b.rejectWrites = true;
  a.disconnect(); b.disconnect();
  const makerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const takerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  try {
    const maker = await makerContext.newPage(), taker = await takerContext.newPage();
    for (const page of [maker, taker]) page.on("pageerror", error => errors.push(error.name));
    for (const page of [maker, taker]) {
      await page.goto(network.url);
      await createWallet(page);
      await connectWallet(page);
      await page.getByRole("button", { name: "Receive", exact: true }).click();
      const address = receiveArkAddress((await page.locator("[data-receive-panel] [data-receive-code]").textContent())!);
      await page.keyboard.press("Escape");
      await network.fundVirtual((await import("@arkade-os/sdk")).ArkAddress.decode(address).pkScript, 400000, 1200);
      await expect(page.locator("[data-wallet-balance]")).toContainText("400,000", { timeout: 30000 });
    }
    const { prepareOfferReview, confirmTradeAction } = await import("../../scripts/live-browser");
    await navigate(maker, "Market");
    await maker.locator("header.page-title").getByRole("button", { name: "Create offer", exact: true }).click();
    await prepareOfferReview(maker, { role: "seller" });
    await confirmOffer(maker);
    const room = maker.locator("[data-trade-id]");
    await expect(room).toHaveAttribute("data-trade-state", "draft");
    const id = (await room.getAttribute("data-trade-id"))!;
    await maker.getByRole("button", { name: /^Lock 5,000 sats (and|&) publish offer$/ }).click();
    await maker.getByRole("dialog").getByRole("button", { name: /^Lock [\d,]+ sats to escrow$/ }).click();
    await expect(room).toHaveAttribute("data-trade-state", "listed", { timeout: 30000 });
    await navigate(taker, "Market");
    await taker.locator(`[data-offer-id="${id}"]`).click();
    await confirmTradeAction(taker, /^Lock [\d,]+ sats (and|&) (accept offer|take trade)$/);
    await expect(room).toHaveAttribute("data-locked-outputs", "2", { timeout: 30000 });
    await confirmTradeAction(maker, "Lock 100,000 sats");
    await expect(maker.getByRole("region", { name: "Chat", exact: true })).toBeVisible({ timeout: 30000 });
    await taker.getByRole("button", { name: /^I've sent / }).click();
    await taker.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
    await expect(room).toHaveAttribute("data-trade-state", "payment_sent", { timeout: 30000 });
    await confirmTradeAction(maker, "Release Bitcoin");
    await expect(room).toHaveAttribute("data-trade-state", "completed", { timeout: 60000 });
    // The same unlocked session also makes an ordinary Ark payment.
    await navigate(maker, "Home");
    await navigate(taker, "Home");
    await taker.getByRole("button", { name: "Receive", exact: true }).click();
    const takerAddress = receiveArkAddress((await taker.locator("[data-receive-panel] [data-receive-code]").textContent())!);
    await taker.keyboard.press("Escape");
    await maker.getByRole("button", { name: "Send", exact: false }).click();
    await maker.getByLabel("Recipient").fill(takerAddress);
    await maker.getByLabel("Amount in sats").fill("1000");
    await maker.getByRole("button", { name: "Review payment", exact: true }).click();
    await maker.getByRole("button", { name: "Send 1000 sats", exact: true }).click();
    await expect(maker.getByRole("heading", { name: "Bitcoin sent", exact: true })).toBeVisible({ timeout: 30000 });
    // Both relays rejected every write for the whole session; nothing was
    // stored on them, and neither payments nor trades waited on delivery.
    expect(a.records.size + b.records.size).toBe(0);
    expect(a.writes.length + b.writes.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  } finally {
    await makerContext.close(); await takerContext.close(); await network.close(); await a.close(); await b.close();
  }
});

for(const abortContext of [false,true])test(`relay delivery: arrival before context admits on uninterrupted context return; aborted context write ${abortContext}`, async ({ browser }) => {
  test.setTimeout(300000);
  const a = await relayFixture(), b = await relayFixture();
  const network = await boardingFixture({ recoveryRelays: [a.url, b.url] });
  const config = await network.configuration();
  const f = await bitcoinDisputeFixture("buyer", "buyer", undefined, 0, network.arbiterKey.slice(), 100000, false,
    { operator: network.info.signerPubkey.slice(2), feeAddress: config.feeAddress, checkpointScript: network.info.checkpointTapscript });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  const errors: string[] = [];
  let marketReads=0,readsAtAbort:number|undefined;
  const faultFile=new URL("../dist/worker-context-interruption.js",import.meta.url);
  network.serviceHook(async(request,phase)=>{if(phase==="request"&&["trade","snapshot","listing"].includes(request.operation))marketReads++;});
  if(abortContext){
    await context.exposeBinding("contextWriteAborted",()=>{readsAtAbort=marketReads;});
    await context.addInitScript(()=>{
      const NativeWorker=Worker;
      window.Worker=class extends NativeWorker{constructor(...args:ConstructorParameters<typeof Worker>){
        const script=new URL("/worker-context-interruption.js",location.origin);
        script.searchParams.set("entry",new URL(String(args[0]),location.href).href);
        super(script,args[1]);this.addEventListener("message",event=>{
          if(event.data?.contextWriteAborted)void (window as unknown as {contextWriteAborted:()=>Promise<void>}).contextWriteAborted();
        });
      }};
    });
    const fault=`{
 const put=IDBObjectStore.prototype.put;let aborted=false;
 IDBObjectStore.prototype.put=function(...args){
  const request=put.apply(this,args);
  if(!aborted&&this.name==="records"&&args[0]?.entity?.startsWith("trade-context:")){
   aborted=true;this.transaction.abort();self.postMessage({contextWriteAborted:true});
  }
  return request;
 };
}\n`;
    await writeFile(faultFile,workerFaultScript(fault));
  }
  const { deriveKeys, tradeIdentity } = await import("../src/wallet/keys");
  const { sealBitcoinDispute } = await import("../src/wallet/bitcoin-dispute");
  const { wrapDisputeDelivery } = await import("../src/wallet/relay-delivery");
  const arbiterSecret = network.arbiterKey.slice();
  const sellerKeys = deriveKeys(f.phrases.seller);
  const chatKey = tradeIdentity(sellerKeys, f.trade.id).chatPublicKey;
  try {
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.name));
    f.trade.state = "adjudicating";
    const ruled=JSON.parse(f.trade.details!);
    f.trade.details=JSON.stringify({...ruled,bitcoinRecoveryRuling:ruled.ruling.command.command_id});
    await network.installTrade(f.trade, { fundOutputs: false });
    // Delivery stays idle until the wallet sees the coordinator-opened case.
    // Trade reads stay blocked before unlock, so the ruled trade is never
    // observed and no context exists while the wraps arrive.
    const stopReads=network.serviceHook(async(request,phase)=>{if(phase==="request"&&["trade","snapshot","listing"].includes(request.operation)){await network.fulfillService(request,503,{code:"unavailable",message:"Fixture context unavailable."});return false;}});
    await page.goto(network.url);
    await restoreWallet(page, f.phrases.seller, true);
    await seedMember(page, f.sellerMember);
    await page.reload();
    await unlockWallet(page);
    await navigate(page, "Home");
    expect(a.reads.filter(filter => (filter as { kinds?: number[] }).kinds?.[0] === 1059)).toHaveLength(0);
    const good = await sealBitcoinDispute(f.trade, f.value, arbiterSecret, "seller");
    // A delivery sealed for the buyer's chat key never matches this wallet.
    const buyerChat = tradeIdentity(deriveKeys(f.phrases.buyer), f.trade.id).chatPublicKey;
    for (const wrap of wrapDisputeDelivery(good, arbiterSecret, buyerChat)) a.publish(wrap);
    // The same authenticated package addressed to another actor is refused.
    const wrongRecipient = await sealBitcoinDispute(f.trade, f.value, arbiterSecret, "buyer");
    for (const wrap of wrapDisputeDelivery(wrongRecipient, arbiterSecret, chatKey)) a.publish(wrap);
    // Tampered routing fields break the arbiter's signature.
    for (const tampered of [{ ...good, generation: "other" }, { ...good, digest: "0".repeat(64) }, { ...good, ruling: "1".repeat(64) }])
      for (const wrap of wrapDisputeDelivery(tampered, arbiterSecret, chatKey)) a.publish(wrap);
    // The genuine delivery arrives while its trade context does not exist yet:
    // the relay retains it until the wallet receives the opened case.
    for (const wrap of wrapDisputeDelivery(good, arbiterSecret, chatKey)) a.publish(wrap);
    await page.waitForTimeout(2500);
    expect(await canonicalRecords(page)).toEqual([]);
    // Context now arrives WITHOUT a lock/reopen: the market session observes
    // the ruled trade, retains its context, and the relay subscription catches up.
    stopReads();
    await navigate(page, "Market");
    await retainedContext(page, f.trade.id);
    await expect.poll(() => canonicalRecords(page), { timeout: 30000 }).toHaveLength(1);
    if(abortContext){
      expect(readsAtAbort).toBeDefined();
      expect(marketReads).toBe(readsAtAbort);
      expect(network.calls.submitArk+network.calls.finalizeArk).toBe(0);
      console.info(JSON.stringify({fixture:"context commit abort",canonicalPackages:1,marketReadsAfterAbort:marketReads-readsAtAbort!,arkSubmissions:network.calls.submitArk,bitcoinBroadcasts:network.calls.bitcoinBroadcast,reload:false}));
    }
    await openSavedTrade(page, f.trade.id);
    await page.getByRole("button",{name:"Review onchain payout",exact:true}).click();
    await openDisclosure(page, "Bitcoin recovery package");
    await expect(page.getByText("Your wallet verified and saved the signed payment received from the platform.", { exact: true })).toBeVisible();
    await uiCapture(page, "relay-delivery/390", "phone-saved", true);
    // One delivery subscription per relay and session, bounded.
    for (const relay of [a, b]) {
      const deliveryReads = relay.reads.filter(filter => (filter as { kinds?: number[] }).kinds?.[0] === 1059);
      expect(deliveryReads.length).toBeGreaterThan(0);
      expect(deliveryReads.length).toBeLessThanOrEqual(12);
    }
    expect(network.calls.bitcoinBroadcast).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    arbiterSecret.fill(0); sellerKeys.recovery.fill(0); sellerKeys.lifecycles.fill(0); sellerKeys.coordination.fill(0);
    await context.close(); await f.close(); await network.close(); await a.close(); await b.close();
    if(abortContext)await rm(faultFile,{force:true});
  }
});

test("relay delivery: file and relay races admit exactly one canonical record", async ({ browser }) => {
  test.setTimeout(300000);
  const a = await relayFixture(), b = await relayFixture();
  const network = await boardingFixture({ recoveryRelays: [a.url, b.url] });
  const config = await network.configuration();
  const f = await bitcoinDisputeFixture("buyer", "buyer", undefined, 0, network.arbiterKey.slice(), 100000, false,
    { operator: network.info.signerPubkey.slice(2), feeAddress: config.feeAddress, checkpointScript: network.info.checkpointTapscript });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  const { deriveKeys, tradeIdentity } = await import("../src/wallet/keys");
  const { sealBitcoinDispute } = await import("../src/wallet/bitcoin-dispute");
  const { wrapDisputeDelivery } = await import("../src/wallet/relay-delivery");
  const arbiterSecret = network.arbiterKey.slice();
  const chatKey = tradeIdentity(deriveKeys(f.phrases.seller), f.trade.id).chatPublicKey;
  try {
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.name));
    f.trade.state = "adjudicating";
    const ruled=JSON.parse(f.trade.details!);
    f.trade.details=JSON.stringify({...ruled,bitcoinRecoveryRuling:ruled.ruling.command.command_id});
    await network.installTrade(f.trade, { fundOutputs: false });
    await page.goto(network.url);
    await restoreWallet(page, f.phrases.seller);
    await seedMember(page, f.sellerMember);
    await page.reload();
    await unlockWallet(page);
    await openSavedTrade(page, f.trade.id);
    await retainedContext(page, f.trade.id);
    // Two independently valid packages for one trade (the review's counter
    // example: identical data with reversed serialization).
    const reversed = Object.fromEntries(Object.entries(f.value).reverse()) as typeof f.value;
    const first = await sealBitcoinDispute(f.trade, f.value, arbiterSecret, "seller");
    const second = await sealBitcoinDispute(f.trade, reversed, arbiterSecret, "seller");
    // The relay delivery of one races the file import of the other.
    for (const wrap of wrapDisputeDelivery(first, arbiterSecret, chatKey)) a.publish(wrap);
    await page.getByRole("button",{name:"Review onchain payout",exact:true}).click();
    await openDisclosure(page, "Bitcoin recovery package");
    const input = page.getByLabel("Encrypted Bitcoin dispute package", { exact: true });
    await input.setInputFiles({ name: "second.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(second)) });
    // Exactly one canonical record exists; the loser reports the retained
    // package instead of silently claiming it.
    await expect.poll(() => canonicalRecords(page), { timeout: 30000 }).toHaveLength(1);
    await expect(page.getByText(/saved automatically|already saved|could not be verified and saved/, { exact: false }).first()).toBeVisible();
    // Identical duplicates in parallel coalesce into the same pass.
    await Promise.all([
      input.setInputFiles({ name: "again.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(first)) }),
      (async () => { for (const wrap of wrapDisputeDelivery(first, arbiterSecret, chatKey)) b.publish(wrap); })(),
    ]);
    await page.waitForTimeout(2500);
    expect(await canonicalRecords(page)).toHaveLength(1);
    expect(network.calls.bitcoinBroadcast).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    arbiterSecret.fill(0);
    await context.close(); await f.close(); await network.close(); await a.close(); await b.close();
  }
});

test("relay delivery: receiver reconnects after a gap and keeps a live subscription across replica replacement", async ({ browser }) => {
  test.setTimeout(300000);
  const a = await relayFixture(), b = await relayFixture();
  const network = await boardingFixture({ recoveryRelays: [a.url, b.url] });
  const config = await network.configuration();
  const f = await bitcoinDisputeFixture("buyer", "buyer", undefined, 0, network.arbiterKey.slice(), 100000, false,
    { operator: network.info.signerPubkey.slice(2), feeAddress: config.feeAddress, checkpointScript: network.info.checkpointTapscript });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  const { deriveKeys, tradeIdentity } = await import("../src/wallet/keys");
  const { sealBitcoinDispute } = await import("../src/wallet/bitcoin-dispute");
  const { wrapDisputeDelivery } = await import("../src/wallet/relay-delivery");
  const arbiterSecret = network.arbiterKey.slice();
  const chatKey = tradeIdentity(deriveKeys(f.phrases.seller), f.trade.id).chatPublicKey;
  try {
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.name));
    f.trade.state = "adjudicating";
    const ruled=JSON.parse(f.trade.details!);
    f.trade.details=JSON.stringify({...ruled,bitcoinRecoveryRuling:ruled.ruling.command.command_id});
    await network.installTrade(f.trade, { fundOutputs: false });
    await page.goto(network.url);
    await restoreWallet(page, f.phrases.seller);
    await seedMember(page, f.sellerMember);
    await page.reload();
    await unlockWallet(page);
    await openSavedTrade(page, f.trade.id);
    await retainedContext(page, f.trade.id);
    const good = await sealBitcoinDispute(f.trade, f.value, arbiterSecret, "seller");
    // A real gap: both sockets drop. The wraps published meanwhile must be
    // reached by the reconnect's historical walk, not only by its live page.
    a.disconnect(); b.disconnect();
    for (const wrap of wrapDisputeDelivery(good, arbiterSecret, chatKey)) { a.records.set(wrap.id, wrap); b.records.set(wrap.id, wrap); }
    await expect.poll(() => canonicalRecords(page), { timeout: 60000 }).toHaveLength(1);
    // Lock/unlock actually replaces the replica/session owner at the same URLs.
    // An online hint only invalidates checkpoint continuity and must not be
    // mistaken for a request to reread healthy delivery history.
    const deliveryReads = () => a.reads.filter(filter => (filter as { kinds?: number[] }).kinds?.[0] === 1059).length;
    const before = deliveryReads();
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await unlockWallet(page);
    await expect.poll(deliveryReads, { timeout: 30000 }).toBeGreaterThan(before);
    await expect.poll(()=>canonicalRecords(page)).toHaveLength(1);
    expect(network.calls.bitcoinBroadcast).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    arbiterSecret.fill(0);
    await context.close(); await f.close(); await network.close(); await a.close(); await b.close();
  }
});
