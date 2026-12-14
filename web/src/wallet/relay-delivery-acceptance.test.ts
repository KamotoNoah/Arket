import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "../protocol";
import { IDBObjectStore } from "fake-indexeddb";
import { RecoveryReplicas } from "./recovery";
import { wrapDisputeDelivery } from "./relay-delivery";
import { enqueueDisputeDelivery, closeOperatorDelivery, resumeOperatorDelivery } from "./operator-delivery";
import { localRecovery, pendingReplication,saveRecoveryBundle } from "./recovery-store";
import { relayFixture } from "../../test/relay-fixture";
import type { BitcoinDisputeDelivery } from "./bitcoin-dispute";

// The review's reproduced failures, replayed as genuine regression units:
// paged offline catch-up, every known recipient, atomic operator preparation
// with its pinned route, lost acknowledgements and race-free canonical
// admission. Local relays and throwaway stores only.
await import(new URL("../../public/wasm_exec.js", import.meta.url).href);
const runtime = globalThis as typeof globalThis & { Go: new () => { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): Promise<void> } };
const go = new runtime.Go();
void go.run((await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm", import.meta.url)), go.importObject)).instance);

const arbiter = generateSecretKey();
const recipient = generateSecretKey(), recipientPub = getPublicKey(recipient);
const deliveryFor = (over: Partial<BitcoinDisputeDelivery> = {}): BitcoinDisputeDelivery => ({
  format: "arket.bitcoin-dispute-delivery.v1", trade: crypto.randomUUID(),
  generation: "g", ruling: "r", recipient: recipientPub, digest: hex(sha256(crypto.getRandomValues(new Uint8Array(32)))),
  ciphers: ["x"], signature: "b".repeat(128), ...over,
});
const settle = async () => new Promise(resolve => setTimeout(resolve, 120));
// One throwaway operator store per test: fake-indexeddb otherwise retains the
// previous test's delivery records inside one process.
const clearOperatorStore = async () => {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("arket.v3.mutinynet:arket-local-v1.recovery:operator-deliveries");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error("Could not reset the operator delivery store."));
    request.onblocked = () => reject(new Error("The operator delivery store is blocked."));
  });
};

test("operator reopen reaches a later saved route while earlier delivery acknowledgements remain lost",async()=>{
 const a=await relayFixture(),b=await relayFixture(),c=await relayFixture(),d=await relayFixture();
 a.loseAcks=b.loseAcks=true;await clearOperatorStore();
 const first=wrapDisputeDelivery(deliveryFor({ciphers:["x".repeat(100000)]}),arbiter,recipientPub);
 const later=wrapDisputeDelivery(deliveryFor(),arbiter,recipientPub);
 assert.ok(first.length>4);
 const rows=[...first.map(event=>({entity:`delivery:a:${event.id}`,event,digest:"a".repeat(64),pending:1 as const,background:1 as const,route:[a.url,b.url]})),
  ...later.map(event=>({entity:`delivery:z:${event.id}`,event,digest:"b".repeat(64),pending:1 as const,background:1 as const,route:[c.url,d.url]}))];
 try{
  await saveRecoveryBundle("operator-deliveries",rows);await resumeOperatorDelivery();
  for(let i=0;i<100&&!later.every(event=>c.records.has(event.id)&&d.records.has(event.id));i++)await settle();
  assert.ok(later.every(event=>c.records.has(event.id)&&d.records.has(event.id)),"saved routes beyond the first four records must resume");
  const retained=await localRecovery("operator-deliveries");
  for(const row of rows)assert.equal(JSON.stringify(retained.find(saved=>saved.entity===row.entity)?.event),JSON.stringify(row.event));
  assert.ok(retained.filter(row=>row.entity.startsWith("delivery:a:")).every(row=>row.pending===1));
 }finally{closeOperatorDelivery();await a.close();await b.close();await c.close();await d.close();}
});

test("review: offline catch-up pages past a full page and equal timestamps", async () => {
  const a = await relayFixture(), b = await relayFixture();
  try {
    // 101 wraps for one recipient, ALL with the same timestamp: pagination
    // must not lose the boundary event or loop forever on a saturated second.
    const created = Math.floor(Date.now() / 1000);
    const { finalizeEvent } = await import("nostr-tools/pure");
    for (let index = 0; index < 101; index++) {
      const base = wrapDisputeDelivery(deliveryFor(), arbiter, recipientPub)[0]!;
      const event = finalizeEvent({ ...base, created_at: created }, generateSecretKey());
      a.records.set(event.id, event);
      b.records.set(event.id, event);
    }
    assert.equal(a.records.size, 101);
    const replicas = new RecoveryReplicas([a.url, b.url]);
    const received = new Set<string>();
    const stop = replicas.watchDeliveries([recipientPub], event => { received.add(event.id); });
    for (let attempt = 0; attempt < 100 && received.size < 101; attempt++) await settle();
    stop(); replicas.close();
    assert.equal(received.size, 101, `received ${received.size} of 101 stored wraps`);
  } finally { await a.close(); await b.close(); }
});

test("review: every known recipient is subscribed, beyond twenty", async () => {
  const a = await relayFixture(), second = await relayFixture();
  try {
    const keys: string[][] = [];
    for (let group = 0; group < 25; group++) {
      const chat = generateSecretKey();
      const wrap = wrapDisputeDelivery(deliveryFor(), arbiter, getPublicKey(chat))[0]!;
      a.records.set(wrap.id, wrap);
      keys.push([getPublicKey(chat), wrap.id]);
    }
    const replicas = new RecoveryReplicas([a.url, second.url]);
    const seen = new Set<string>();
    const stop = replicas.watchDeliveries(keys.map(([chat]) => chat!), event => { seen.add(event.id); });
    for (let attempt = 0; attempt < 50 && seen.size < 25; attempt++) await settle();
    stop(); replicas.close();
    assert.equal(seen.size, 25, "all twenty-five known recipients receive their wrap");
  } finally { await a.close(); await second.close(); }
});

test("review: operator preparation is atomic and retries its pinned route", async () => {
  const a = await relayFixture(), b = await relayFixture();
  a.rejectWrites = b.rejectWrites = true;
  // The original route is valid but unreachable: resume must keep retrying it
  // instead of fetching today's coordinator defaults.
  const unreachable = "ws://127.0.0.1:1";
  const originalRoute = [a.url, unreachable];
  let coordinatorFetches = 0;
  await clearOperatorStore();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    coordinatorFetches++;
    return Promise.reject(new Error("resume must not fetch coordinator defaults"));
  }) as typeof fetch;
  try {
    const delivery = deliveryFor({ ciphers: ["p".repeat(2 * 16000)] });
    const wraps = wrapDisputeDelivery(delivery, arbiter, recipientPub);
    assert.ok(wraps.length >= 2, "the pinned-route test needs a multi-chunk delivery");
    // Interrupted mid-bundle: the second store write fails.
    const originalPut = IDBObjectStore.prototype.put;
    let written = 0;
    const interrupting = function (this: IDBObjectStore, record: unknown, ...args: unknown[]) {
      if ((record as { entity?: string } | undefined)?.entity?.startsWith("delivery:") && ++written === 2)
        throw new Error("simulated interrupted second part");
      return (originalPut as (this: IDBObjectStore, record: unknown, ...args: unknown[]) => unknown).call(this, record, ...args);
    };
    IDBObjectStore.prototype.put = interrupting as typeof IDBObjectStore.prototype.put;
    let interrupted = false;
    try { await enqueueDisputeDelivery(delivery, arbiter, recipientPub, "trade-atomic", originalRoute); }
    catch { interrupted = true; }
    finally {
      IDBObjectStore.prototype.put = originalPut;
      closeOperatorDelivery();
    }
    assert.ok(interrupted);
    const records = await localRecovery("operator-deliveries");
    assert.equal(records.length, 0, "a partially prepared bundle never enters the outbox");
    // A genuine retry commits the complete bundle with its original route.
    const result = await enqueueDisputeDelivery(delivery, arbiter, recipientPub, "trade-atomic", originalRoute);
    assert.ok(!result.reused && result.events === wraps.length);
    const persisted = await localRecovery("operator-deliveries");
    assert.equal(persisted.length, wraps.length);
    for (const record of persisted) assert.deepEqual(record.route, originalRoute);
    // Resume after reopen uses the stored route without contacting relays on
    // today's defaults: the unreachable original must remain the route.
    await resumeOperatorDelivery();
    const pending = await pendingReplication("operator-deliveries");
    assert.equal(pending.length, wraps.length); // Still retrying the pinned route.
    closeOperatorDelivery();
  } finally { globalThis.fetch = realFetch; closeOperatorDelivery(); await a.close(); await b.close(); }
});

test("review: lost acknowledgements recover stored events and resend only the missing exact event", async () => {
  const a = await relayFixture(), b = await relayFixture();
  a.loseAcks = b.loseAcks = true; // Stored, but every OK reply is lost.
  await clearOperatorStore();
  try {
    const delivery = deliveryFor({ ciphers: ["p".repeat(2 * 16000)] });
    const result = await enqueueDisputeDelivery(delivery, arbiter, recipientPub, "trade-acks", [a.url, b.url]);
    assert.ok(result.events >= 2);
    // Both relays retain the exact persisted events although every
    // acknowledgement reply was lost (a suppressed reply, not a rejection).
    const persisted = (await localRecovery("operator-deliveries")).map(record => record.event);
    const started=performance.now();
    assert.equal(persisted.length, result.events);
    for (let attempt = 0; attempt < 200 && !persisted.every(event => a.records.has(event.id) && b.records.has(event.id)); attempt++) await settle();
    assert.ok(persisted.every(event => a.records.has(event.id) && b.records.has(event.id)));
    const allStoredMs=performance.now()-started;
    let pending = await pendingReplication("operator-deliveries");
    assert.equal(pending.length, persisted.length, "lost acknowledgements stay pending");
    // One stored event disappears before retry. Exact readback can acknowledge
    // the other copies without publishing again.
    const missing = persisted[0]!;
    a.records.delete(missing.id);
    const firstWrites = a.writes.length;
    const secondWrites = b.writes.length;
    a.loseAcks = b.loseAcks = false;
    for (let attempt = 0; attempt < 600; attempt++) {
      pending = await pendingReplication("operator-deliveries");
      if (!pending.length) break;
      await settle();
    }
    assert.equal((await pendingReplication("operator-deliveries")).length, 0);
    assert.deepEqual(a.writes.slice(firstWrites), [missing.id]);
    assert.equal(b.writes.length, secondWrites);
    for (const event of persisted) {
      const bytes = JSON.stringify(event);
      assert.ok(JSON.stringify(a.records.get(event.id)) === bytes, "first relay retained the original wire event");
      assert.ok(JSON.stringify(b.records.get(event.id)) === bytes, "second relay retained the original wire event");
    }
    console.info(JSON.stringify({fixture:"every ACK lost then recovered",records:persisted.length,allStoredMs:Math.round(allStoredMs),completionMs:Math.round(performance.now()-started),exactRetry:true}));
  } finally { closeOperatorDelivery(); await a.close(); await b.close(); }
});

test("review: competing valid packages admit exactly one canonical record", async () => {
  const { bitcoinDisputeFixture } = await import("../../test/bitcoin-dispute-fixture");
  const { sealBitcoinDispute, retainBitcoinDispute } = await import("./bitcoin-dispute");
  const f = await bitcoinDisputeFixture();
  try {
    // Identical package data with different JSON key order: independently
    // valid imports that must never both become canonical for one trade.
    const reversed: typeof f.value = Object.fromEntries(Object.entries(f.value).reverse()) as typeof f.value;
    const first = await sealBitcoinDispute(f.trade, f.value, f.arbiterSecret, "seller");
    const second = await sealBitcoinDispute(f.trade, reversed, f.arbiterSecret, "seller");
    const results = await Promise.allSettled([
      retainBitcoinDispute(f.trade, first, f.seller, () => {}),
      retainBitcoinDispute(f.trade, second, f.seller, () => {}),
    ]);
    const rows = (await localRecovery(f.seller.accountID)).filter(row => row.entity.startsWith("bitcoin-outcome:"));
    assert.equal(rows.length, 1, "exactly one canonical record survives the race");
    const settled = results.filter(result => result.status === "fulfilled");
    assert.equal(settled.length, 1, "one import wins; the other reports the retained package");
    // Identical in-flight work coalesces into the same pass.
    const [a, b] = await Promise.all([
      retainBitcoinDispute(f.trade, first, f.seller, () => {}),
      retainBitcoinDispute(f.trade, first, f.seller, () => {}),
    ]);
    assert.ok(a.duplicate && b.duplicate);
  } finally { f.close(); }
});

test("large signed packages eventually reach canonical storage within the assembly bound",async()=>{
 const {bitcoinDisputeFixture}=await import("../../test/bitcoin-dispute-fixture");
 const {DisputeDeliveryStorageError,sealBitcoinDispute,retainBitcoinDispute}=await import("./bitcoin-dispute");
 const {tradeKeys}=await import("./keys");
 const {DeliveryAssembly,DELIVERY_CHUNK_CHARS,MAX_PENDING_BYTES,wrapDisputeDelivery,unwrapDeliveryWrap,assembleDelivery}=await import("./relay-delivery");
 const fixtures:Awaited<ReturnType<typeof bitcoinDisputeFixture>>[]=[];
 const originalPut=IDBObjectStore.prototype.put;
 let failStorage=true,context=false,refused=0,peak=0;
 const assembly=new DeliveryAssembly(),committed=new Set<string>();
 try{
  const groups:{f:typeof fixtures[number];chunks:import("./relay-delivery").DeliveryChunk[]}[]=[];
  // Compressed graph size varies with the funded outputs and the encrypted chunks.
  for(let capacity=0;capacity<=MAX_PENDING_BYTES;){
   const f=await bitcoinDisputeFixture("buyer","buyer",undefined,2200);
   fixtures.push(f);
   const delivery=await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"seller"),own=tradeKeys(f.seller,f.trade.id);
   try{groups.push({f,chunks:wrapDisputeDelivery(delivery,f.arbiterSecret,own.chatPublicKey).map(event=>unwrapDeliveryWrap(event,own.chat,f.data.arbiter)!) });}
   finally{own.chat.fill(0);own.persona.fill(0);}
   const count=groups.at(-1)!.chunks.length;
   assert.ok(count>0);
   capacity+=count*DELIVERY_CHUNK_CHARS;
  }
  IDBObjectStore.prototype.put=function(value,...args){
   if(failStorage&&(value as {entity?:string})?.entity?.startsWith("bitcoin-outcome:")){failStorage=false;this.transaction.abort();return undefined as unknown as IDBRequest;}
   return Reflect.apply(originalPut,this,[value,...args]);
  };
  const admit=async(group:typeof groups[number])=>{
   if(!context)return;
   const id=group.chunks[0]!.group,ready=assembly.groupFor(id);if(!ready)return;
   const delivery=assembleDelivery(id,ready.chunks);if(!delivery)return;
   try{await retainBitcoinDispute(group.f.trade,delivery,group.f.seller,()=>{});}
   catch(error){if(error instanceof DisputeDeliveryStorageError)return;throw error;}
   committed.add(id);assembly.commit(id);
  };
  const feed=async(group:typeof groups[number],index:number)=>{
   const chunk=group.chunks[index]!;if(committed.has(chunk.group))return;
   const result=assembly.add(chunk,group.f.trade.id);if(result.backpressure)refused++;
   peak=Math.max(peak,assembly.reservedBytes);assert.ok(assembly.reservedBytes<=MAX_PENDING_BYTES);
   if(result.ready)await admit(group);
  };
  for(let i=0;i<Math.max(...groups.map(g=>g.chunks.length));i++)for(const g of groups)if(i<g.chunks.length)await feed(g,g.chunks.length-1-i);
  assert.equal(committed.size,0);assert.ok(refused>0);context=true;
  for(let pass=0;pass<5&&committed.size<groups.length;pass++){
   for(const g of groups){await admit(g);for(let i=g.chunks.length-1;i>=0;i--)await feed(g,i);}
  }
  assert.equal(failStorage,false,"actual canonical IndexedDB write was interrupted");
  assert.equal(committed.size,groups.length);assert.equal(assembly.reservedBytes,0);
  for(const {f}of groups)assert.equal((await localRecovery(f.seller.accountID)).filter(r=>r.entity.startsWith("bitcoin-outcome:")).length,1);
  console.info(JSON.stringify({fixture:"signed large canonical deliveries",packages:groups.length,assemblyReservedPeak:peak,assemblyBound:MAX_PENDING_BYTES,heapMeasured:false}));
 }finally{IDBObjectStore.prototype.put=originalPut;for(const f of fixtures)f.close();}
});

test("stock relay restores backups and imports a genuine dispute package without the coordinator",{skip:!process.env.ARKET_SERVICE_RELAYS},async()=>{
 const {bitcoinDisputeFixture}=await import("../../test/bitcoin-dispute-fixture");
 const {sealBitcoinDispute,retainBitcoinDispute}=await import("./bitcoin-dispute");
 const {tradeKeys}=await import("./keys");
 const {queueRecovery}=await import("./recovery-store");
 const {DeliveryAssembly,unwrapDeliveryWrap,assembleDelivery}=await import("./relay-delivery");
 const native=process.env.ARKET_SERVICE_RELAYS!.split(",")[0]!,secondary=await relayFixture();secondary.requireAuth=true;
 const f=await bitcoinDisputeFixture("buyer","buyer"),own=tradeKeys(f.seller,f.trade.id),route=[native,secondary.url];
 const replicas=new RecoveryReplicas(route,undefined,f.seller.recovery),assembly=new DeliveryAssembly();
 const originalFetch=globalThis.fetch;let fetches=0,stop:(()=>void)|undefined,received=0,imported=false,failed:unknown;
 await clearOperatorStore();
 try{
  const delivery=await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"seller");
  const backup=await queueRecovery(f.seller.accountID,f.seller.recovery,`trade-context:${f.trade.id}`,{kind:"trade-context",trade:f.trade});
  globalThis.fetch=async()=>{fetches++;throw Error("coordinator unavailable");};
  await replicas.checkpoint(backup.event,backup.parts);
  await enqueueDisputeDelivery(delivery,f.arbiterSecret,own.chatPublicKey,f.trade.id,route);
  // Catch up only after publication, through a new reader. The stock relay
  // never needs to rebroadcast its duplicate events for either outbox.
  stop=replicas.watchDeliveries([own.chatPublicKey],event=>{
   const chunk=unwrapDeliveryWrap(event,own.chat,f.data.arbiter);if(!chunk)return;
   received++;
   const result=assembly.add(chunk,f.trade.id);if(!result.ready)return;
   const group=assembly.groupFor(chunk.group),value=group&&assembleDelivery(chunk.group,group.chunks);if(!value)return;
   void Promise.all([retainBitcoinDispute(f.trade,value,f.seller,()=>{}),retainBitcoinDispute(f.trade,delivery,f.seller,()=>{})]).then(()=>{imported=true;assembly.commit(chunk.group);},error=>{failed=error;});
  },()=>{},async(recipient,event)=>{assert.equal(recipient,own.chatPublicKey);return finalizeEvent(event,own.chat);});
  for(let i=0;i<100&&!imported&&!failed;i++)await settle();
  if(failed)throw failed;assert.ok(imported);stop();stop=undefined;
  assert.ok(received>0);assert.equal(assembly.reservedBytes,0);
  assert.equal((await localRecovery(f.seller.accountID)).filter(record=>record.entity.startsWith("bitcoin-outcome:")).length,1);
  assert.ok(secondary.auths.length>0);assert.ok(secondary.auths.every(auth=>auth.event.pubkey===own.chatPublicKey));
  replicas.close();
  const reopened=new RecoveryReplicas(route,undefined,f.seller.recovery);
  try{
   const heads=await reopened.restore(f.seller.recovery);
   assert.equal((heads.get(`trade-context:${f.trade.id}`)!.record.payload.trade as {id:string}).id,f.trade.id);
  }finally{reopened.close();}
  assert.equal(fetches,0);assert.ok((await localRecovery("operator-deliveries")).every(record=>JSON.stringify(record.route)===JSON.stringify(route)));
 }finally{globalThis.fetch=originalFetch;stop?.();replicas.close();closeOperatorDelivery();own.chat.fill(0);own.persona.fill(0);f.close();await secondary.close();}
});
