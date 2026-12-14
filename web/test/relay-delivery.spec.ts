import {loginFixtureAdmin} from "./amber-fixture";
import { test, expect, type Page } from "@playwright/test";
import { writeFile,rm } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "vite";
import type { Event } from "nostr-tools/pure";
import type { BitcoinDisputeDelivery } from "../src/wallet/bitcoin-dispute";
import type { Trade } from "../src/protocol";
import { bitcoinDisputeFixture } from "./bitcoin-dispute-fixture";
import { boardingFixture } from "./boarding-fixture";
import { relayFixture } from "./relay-fixture";
import {startExitVerifier,receiveArkAddress, confirmOffer,workerFaultScript, restoreWallet, unlockWallet, openSavedTrade, navigate, createWallet, connectWallet } from "./helpers";
import { uiCapture } from "./ui-review";

test.beforeAll(startExitVerifier);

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
    const request = indexedDB.open("arket.v3.mutinynet:arket-local-v1.recovery:operator-deliveries");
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
    if (name?.startsWith("arket.v3.mutinynet:arket-local-v1.recovery:"))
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
  const request = indexedDB.open("arket.v3.mutinynet:arket-local-v1.market-operations");
  const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction("members", "readwrite"); tx.objectStore("members").put(member); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); }); } finally { db.close(); }
}, member);
const retainedContext = (page: Page, tradeID: string) => expect.poll(async () => page.evaluate(async tradeID => {
  let found = false;
  for (const { name } of await indexedDB.databases())
    if (name?.startsWith("arket.v3.mutinynet:arket-local-v1.recovery:"))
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

type DisputeFixture = Awaited<ReturnType<typeof bitcoinDisputeFixture>>;
type OperatorDelivery = typeof import("../src/wallet/operator-delivery");

// Exercise the actual operator outbox and browser storage without exposing
// test controls or a file transfer workflow in the app.
async function installOperator(page: Page) {
  const nodeEnv = process.env.NODE_ENV;
  const bundle = await build({ configFile: false, logLevel: "silent", build: {
    write: false, target: "esnext", lib: { entry: resolve("web/src/wallet/operator-delivery.ts"), formats: ["es"] },
    rolldownOptions: { output: { codeSplitting: false } },
  } }).finally(() => { if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv; });
  const chunk = [bundle].flat().flatMap(output => "output" in output ? output.output : []).find(item => item.type === "chunk");
  if (!chunk || chunk.type !== "chunk") throw new Error("Missing operator delivery fixture.");
  await page.route("**/fixture-operator.js", route => route.fulfill({ contentType: "text/javascript", body: chunk.code }));
}

async function expectAutomaticDelivery(page: Page) {
  await expect(page.getByText("The buyer chose a unilateral exit. Waiting for the buyer to approve the fees.", {exact: true})).toBeVisible();
  await expect(page.locator('input[type=file][accept*="json"]')).toHaveCount(0);
  await expect(page.getByText(/package|payout file|download signed payment|save a copy \(advanced\)/i)).toHaveCount(0);
}

async function reviewExit(page: Page) {
  await page.getByRole("button", { name: "Review unilateral exit", exact: true }).click();
  await expectAutomaticDelivery(page);
}

async function operatorReview(page: Page, network: { url: string; arbiterKey: Uint8Array }, f: DisputeFixture) {
  await page.goto(network.url + "/#arbiter");
  const login=page.getByRole("button",{name:"Sign in with Amber",exact:true}),tradeID=page.getByLabel("Trade ID",{exact:true});
  await login.or(tradeID).first().waitFor();
  if(await login.isVisible())await loginFixtureAdmin(page,network.arbiterKey);
  await page.getByLabel("Trade ID", { exact: true }).fill(f.trade.id);
  await page.getByRole("button", { name: "Review submissions", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Exact ruling saved." })).toBeVisible({ timeout: 15000 });
  await expectAutomaticDelivery(page);
}

async function enqueueDelivery(page: Page, f: DisputeFixture, role: "buyer" | "seller") {
  return page.evaluate(async request => {
    const operator: OperatorDelivery = await import("/fixture-" + "operator.js");
    const route = await operator.advertisedRoute();
    const response = await fetch("/api/admin/delivery", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request),
    });
    if (!response.ok) throw new Error(await response.text());
    const {delivery, wraps}: {delivery: BitcoinDisputeDelivery; wraps: Event[]} = await response.json();
    const {events} = await operator.enqueueWrappedDelivery(delivery, () => wraps, request.trade, route);
    return { delivery, events };
  }, { trade: f.trade.id, revision: f.trade.revision, role, package: f.value, wrap: true });
}

const progress = (page: Page, trade: string) => page.evaluate(async id => {
  const operator: OperatorDelivery = await import("/fixture-" + "operator.js");
  return operator.deliveryProgress(id);
}, trade);

// Route direct deliveries through the same unlocked worker as relay arrivals.
const observeWallet = (page: Page) => page.addInitScript(() => {
  const Native = Worker;
  window.Worker = class extends Native {
    constructor(...args: ConstructorParameters<typeof Worker>) {
      super(...args);
      if (args[1]?.name === "arket-wallet") Object.assign(window, { recipientWorker: this });
    }
  };
});

function deliverDirectly(page: Page, trade: Trade, delivery: BitcoinDisputeDelivery) {
  return page.evaluate(command => new Promise<"saved" | "duplicate" | "rejected">(resolve => {
    const worker = (window as typeof window & {recipientWorker: Worker}).recipientWorker;
    const id = crypto.randomUUID();
    const receive = ({data}: MessageEvent) => {
      if (data.id !== id) return;
      worker.removeEventListener("message", receive);
      resolve(data.error ? "rejected" : data.result.bitcoinDispute ? "saved" : "duplicate");
    };
    worker.addEventListener("message", receive);
    worker.postMessage({ id, command });
  }), { method: "bitcoinDisputeDelivery", trade, delivery });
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
    await installOperator(page);
    await observeWallet(receiver);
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
    const seller = await enqueueDelivery(page, f, "seller");
    await expect.poll(() => progress(page, f.trade.id), { timeout: 30000 })
      .toEqual({ events: seller.events, pending: 0, replicas: 2 });
    for (const relay of [a, b]) {
      const stored = [...relay.records.values()].filter(event => event.kind === 1059);
      expect(stored).toHaveLength(seller.events);
      expect(seller.events).toBeGreaterThan(0);
      // Public routing metadata only: no trade ids, amounts or rulings leak.
      for (const event of stored)
        expect(event.tags.some(tag => (tag[1] ?? "").includes(f.trade.id))).toBe(false);
    }
    // The seller's wallet must ignore the delivery addressed to the buyer.
    const buyer = await enqueueDelivery(page, f, "buyer");
    await expect.poll(() => progress(page, f.trade.id), { timeout: 30000 })
      .toEqual({ events: seller.events + buyer.events, pending: 0, replicas: 2 });
    expect(buyer.delivery.recipient).not.toBe(seller.delivery.recipient);
    // Reopen the recipient while the coordinator stays blocked: plain
    // unlock — no configure, audit or market session — receives the stored
    // wraps and saves the canonical record in the background.
    await receiver.reload();
    await unlockWallet(receiver);
    const retained = [`bitcoin-outcome:${f.trade.id}:${seller.delivery.digest}`];
    await expect.poll(() => canonicalRecords(receiver), { timeout: 30000 }).toEqual(retained);
    await expect.poll(()=>b.auths.length).toBeGreaterThan(0);
    for(const auth of b.auths){
      expect(auth.event.pubkey).toBe(f.data.taker!.chat);
      expect(b.recipientReads.filter(read=>read.connection===auth.connection).every(read=>read.recipients.length===1&&read.recipients[0]===auth.event.pubkey)).toBe(true);
    }
    // Direct admission must still coalesce with the saved relay delivery
    // while the coordinator is blocked, and refuse the other recipient.
    expect(await deliverDirectly(receiver, f.trade, seller.delivery)).toBe("duplicate");
    expect(await deliverDirectly(receiver, f.trade, buyer.delivery)).toBe("rejected");
    expect(await canonicalRecords(receiver)).toEqual(retained);
    // With the coordinator available again, reopen the case.
    stopService();
    await receiver.reload();
    await unlockWallet(receiver);
    await openSavedTrade(receiver, f.trade.id);
    await reviewExit(receiver);
    expect(await canonicalRecords(receiver)).toEqual(retained);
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
    expect(await canonicalRecords(receiver)).toEqual(retained);
    expect(deliveryWrites()).toEqual(relayWrites);
    // Saving the canonical package also queues its ordinary encrypted backup.
    // Attribute that independent outbox work instead of calling it a resend.
    const background=[a,b].flatMap((relay,index)=>relay.writes.slice(writeOffsets[index]).map(id=>relay.records.get(id)?.kind));
    expect(background.every(kind=>kind===78)).toBe(true);
    console.info(JSON.stringify({fixture:"duplicate delivery with background backups",deliveryPublications:0,backgroundBackupPublications:background.length}));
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
    await installOperator(page);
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
    await expect(enqueueDelivery(page, f, "seller")).rejects.toThrow(/simulated interrupted persistence/);
    await expect.poll(() => operatorDeliveryRecords(page), { timeout: 15000 }).toEqual([]);
    expect(a.records.size + b.records.size).toBe(0);
    // The operator retries on a reopened review: the complete bundle commits.
    await page.reload();
    await operatorReview(page, network, f);
    // Both relays store the exact events and lose every OK reply. Withhold
    // readback too so a verified copy cannot finish the attempt before reload.
    a.loseAcks = b.loseAcks = true;
    a.hideRecords = b.hideRecords = true;
    const {events} = await enqueueDelivery(page, f, "seller");
    expect(events).toBeGreaterThan(0);
    const persisted = await operatorDeliveryRecords(page);
    expect(persisted).toHaveLength(events);
    const ids = persisted.map(name => name.split(":").at(-1)!).sort();
    await expect.poll(() => [a, b].map(relay => [...relay.records.keys()].sort()), { timeout: 10000 }).toEqual([ids, ids]);
    const stored = [a, b].map(relay => ids.map(id => relay.records.get(id)));
    expect(await progress(page, f.trade.id)).toEqual({events, pending: events, replicas: 2});
    // The acknowledgements recover on a reopened review; the same event ids
    // are resent from the pinned stored route.
    await page.reload();
    const writes = [a.writes.length, b.writes.length];
    a.loseAcks = b.loseAcks = false;
    a.hideRecords = b.hideRecords = false;
    await operatorReview(page, network, f);
    // Only opening the real review should wake a delivery queued earlier.
    await expect.poll(() => progress(page, f.trade.id), { timeout: 45000 }).toEqual({events, pending: 0, replicas: 2});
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
    await expect(taker.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","funded",{timeout:30000});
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
  const faultFile=network.webFile("worker-context-interruption.js");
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
    await reviewExit(page);
    expect(await canonicalRecords(page)).toEqual([`bitcoin-outcome:${f.trade.id}:${good.digest}`]);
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

test("relay delivery: direct and relay races admit exactly one canonical record", async ({ browser }) => {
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
    await observeWallet(page);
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
    await reviewExit(page);
    // The relay delivery of one races direct admission of the other.
    for (const wrap of wrapDisputeDelivery(first, arbiterSecret, chatKey)) a.publish(wrap);
    const result = await deliverDirectly(page, f.trade, second);
    expect(["saved", "rejected"]).toContain(result);
    const [winner, loser] = result === "saved" ? [second, first] : [first, second];
    const retained = [`bitcoin-outcome:${f.trade.id}:${winner.digest}`];
    await expect.poll(() => canonicalRecords(page), { timeout: 30000 }).toEqual(retained);
    expect(await deliverDirectly(page, f.trade, loser)).toBe("rejected");
    // Identical duplicates in parallel coalesce into the same pass.
    const [repeated] = await Promise.all([
      deliverDirectly(page, f.trade, winner),
      (async () => { for (const wrap of wrapDisputeDelivery(winner, arbiterSecret, chatKey)) b.publish(wrap); })(),
    ]);
    expect(repeated).toBe("duplicate");
    await page.waitForTimeout(2500);
    expect(await canonicalRecords(page)).toEqual(retained);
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
