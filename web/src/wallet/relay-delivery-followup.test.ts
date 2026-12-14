import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import { readFile } from "node:fs/promises";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "../protocol";
import { RecoveryReplicas } from "./recovery";
import { DeliveryAssembly, deliveryGroupID, wrapDisputeDelivery, unwrapDeliveryWrap, MAX_PENDING_BYTES } from "./relay-delivery";
import { closeOperatorDelivery, enqueueDisputeDelivery, resumeOperatorDelivery } from "./operator-delivery";
import { localRecovery, saveRecoveryBundle } from "./recovery-store";
import { relayFixture } from "../../test/relay-fixture";
import type { BitcoinDisputeDelivery } from "./bitcoin-dispute";
import type { Event } from "nostr-tools/pure";

// The 2026-11-10 follow-up probes replayed as regression units: full-history
// catch-up under relay caps, per-delivery pinned routes, close-during-resume,
// and authentication before verification sharing. Local relays and throwaway
// stores only.
await import(new URL("../../public/wasm_exec.js", import.meta.url).href);
const runtime = globalThis as typeof globalThis & { Go: new () => { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): Promise<void> } };
const go = new runtime.Go();
void go.run((await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm", import.meta.url)), go.importObject)).instance);

const arbiter = generateSecretKey(), recipientPub = getPublicKey(generateSecretKey());
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const deliveryFor = (trade = crypto.randomUUID()) => ({
  format: "arket.bitcoin-dispute-delivery.v1" as const, trade, generation: "g", ruling: "r",
  recipient: recipientPub, digest: hex(sha256(crypto.getRandomValues(new Uint8Array(32)))),
  ciphers: ["x"], signature: "b".repeat(128),
} satisfies BitcoinDisputeDelivery);
const resetStores = () => { globalThis.indexedDB = new IDBFactory(); };
const tradeID = () => crypto.randomUUID() as `${string}-${string}-${string}-${string}-${string}`;
const clearOperatorStore = () => new Promise<void>((resolve, reject) => {
  const request = indexedDB.deleteDatabase("arket.v3.mutinynet:arket-local-v1.recovery:operator-deliveries");
  request.onsuccess = () => resolve();
  request.onerror = () => reject(request.error ?? new Error("Could not reset the operator delivery store."));
  request.onblocked = () => reject(new Error("The operator delivery store is blocked."));
});

// Distinct-timestamp stored wraps for catch-up probes.
const storedWraps = async (relay: Awaited<ReturnType<typeof relayFixture>>, total: number, now = Math.floor(Date.now() / 1000)) => {
  for (let index = 0; index < total; index++) {
    const base = wrapDisputeDelivery(deliveryFor(), arbiter, recipientPub)[0]!;
    const event = finalizeEvent({ ...base, created_at: now - index }, generateSecretKey());
    relay.records.set(event.id, event);
  }
};

test("follow-up: catch-up traverses every page below the request limit", async () => {
  for (const [stored, cap] of [[1800, 512], [201, 100], [1300, undefined]] as Array<readonly [number, number | undefined]>) {
    const a = await relayFixture(), b = await relayFixture();
    try {
      await storedWraps(a, stored);
      // Relay b holds the same events: overlapping relays must deduplicate.
      for (const event of a.records.values()) b.records.set(event.id, event as Event);
      if (cap) a.beforeRead = b.beforeRead = async filter => { filter.limit = Math.min(filter.limit!, cap); };
      const replicas = new RecoveryReplicas([a.url, b.url]);
      const seen = new Set<string>();
      let callbacks = 0, incomplete = 0;
      const stop = replicas.watchDeliveries([recipientPub], event => { callbacks++; seen.add(event.id); }, () => incomplete++);
      for (let attempt = 0; attempt < 200 && seen.size < (stored as number); attempt++) await wait(100);
      await wait(400);
      stop(); replicas.close();
      assert.equal(seen.size, stored as number, `stored=${stored} cap=${cap} received=${seen.size}`);
      assert.equal(callbacks, stored as number, `one callback per distinct event (got ${callbacks} for ${stored})`);
      assert.equal(incomplete, 0);
    } finally { await a.close(); await b.close(); }
  }
});

test("follow-up: equal timestamps beyond a relay page report incomplete, not success", async () => {
  const a = await relayFixture(), b = await relayFixture();
  try {
    const created = Math.floor(Date.now() / 1000);
    for (let index = 0; index < 300; index++) {
      const base = wrapDisputeDelivery(deliveryFor(), arbiter, recipientPub)[0]!;
      const event = finalizeEvent({ ...base, created_at: created }, generateSecretKey());
      a.records.set(event.id, event);
    }
    a.beforeRead = b.beforeRead = async filter => { filter.limit = Math.min(filter.limit!, 100); };
    const replicas = new RecoveryReplicas([a.url, b.url]);
    const seen = new Set<string>();
    let incomplete = 0;
    const stop = replicas.watchDeliveries([recipientPub], event => { seen.add(event.id); }, () => incomplete++);
    for (let attempt = 0; attempt < 60; attempt++) await wait(100);
    stop(); replicas.close();
    assert.equal(seen.size, 100, "exactly the relay's page is reachable");
    assert.ok(incomplete > 0, "a saturated timestamp boundary reports incomplete");
  } finally { await a.close(); await b.close(); }
});

test("follow-up: live arrivals during catch-up are preserved", async () => {
  const a = await relayFixture(), b = await relayFixture();
  try {
    await storedWraps(a, 300);
    a.beforeRead = b.beforeRead = async filter => { filter.limit = Math.min(filter.limit!, 100); await wait(300); };
    const replicas = new RecoveryReplicas([a.url, b.url]);
    const seen = new Set<string>();
    const stop = replicas.watchDeliveries([recipientPub], event => { seen.add(event.id); });
    await wait(150); // Catch-up is mid-read.
    const live = wrapDisputeDelivery(deliveryFor(), arbiter, recipientPub)[0]!;
    a.publish(live); b.publish(live);
    for (let attempt = 0; attempt < 150 && seen.size < 301; attempt++) await wait(100);
    stop(); replicas.close();
    assert.equal(seen.size, 301, "stored history plus the live arrival");
    assert.ok(seen.has(live.id));
  } finally { await a.close(); await b.close(); }
});

test("follow-up: each delivery publishes only on its own pinned route", async () => {
  resetStores();
  const a = await relayFixture(), b = await relayFixture(), c = await relayFixture(), d = await relayFixture();
  try {
    a.rejectWrites = b.rejectWrites = true;
    await enqueueDisputeDelivery(deliveryFor(), arbiter, recipientPub, "aaa-old", [a.url, b.url]);
    await wait(150);
    const previous = (await localRecovery("operator-deliveries")).map(record => record.event.id);
    assert.equal(previous.length, 1);
    closeOperatorDelivery();
    // A different case on a different route must not publish the old bytes.
    await enqueueDisputeDelivery(deliveryFor(), arbiter, recipientPub, "zzz-new", [c.url, d.url]);
    await wait(900);
    assert.equal(previous.filter(id => c.records.has(id) || d.records.has(id)).length, 0, "old events never reach the new route");
    const fresh = (await localRecovery("operator-deliveries")).find(record => record.entity.includes("zzz-new"));
    assert.ok(fresh, "the new case's own delivery persisted");
    assert.ok(c.records.has(fresh.event.id) && d.records.has(fresh.event.id), "the new delivery reached its own route");
    // The old route still owns the old bytes: accepting writes publishes them
    // there and only there.
    a.rejectWrites = b.rejectWrites = false;
    await resumeOperatorDelivery();
    for (let attempt = 0; attempt < 60 && !(a.records.has(previous[0]!) && b.records.has(previous[0]!)); attempt++) await wait(100);
    assert.ok(a.records.has(previous[0]!) && b.records.has(previous[0]!), "the old delivery resumes on its original route");
    assert.equal(c.writes.includes(previous[0]!) || d.writes.includes(previous[0]!), false);
  } finally { closeOperatorDelivery(); await a.close(); await b.close(); await c.close(); await d.close(); }
});

test("follow-up: close during a held resume read publishes nothing", async () => {
  resetStores();
  const e = await relayFixture(), f = await relayFixture();
  try {
    const event = wrapDisputeDelivery(deliveryFor(), arbiter, recipientPub)[0]!;
    await saveRecoveryBundle("operator-deliveries", [{ entity: `delivery:close:${event.id}`, event, digest: event.id, pending: 1, background: 1, route: [e.url, f.url] }]);
    // Close lands synchronously after entry, while the storage read is still
    // in flight: no transport may start from the closed session.
    const resumed = resumeOperatorDelivery();
    closeOperatorDelivery();
    await resumed;
    await wait(700);
    assert.equal(e.writes.length + f.writes.length, 0, "no transport starts after close");
  } finally { closeOperatorDelivery(); await e.close(); await f.close(); }
});

test("follow-up: concurrent enqueues of one package share its durable attempt", async () => {
  resetStores();
  await clearOperatorStore();
  const a = await relayFixture(), b = await relayFixture();
  try {
    const delivery = deliveryFor(), id = tradeID();
    const [first, second] = await Promise.all([
      enqueueDisputeDelivery(delivery, arbiter, recipientPub, id, [a.url, b.url]),
      enqueueDisputeDelivery(delivery, arbiter, recipientPub, id, [a.url, b.url]),
    ]);
    assert.equal(first.events, second.events);
    const records = await localRecovery("operator-deliveries");
    assert.equal(records.length, first.events, "exactly one durable attempt exists");
  } finally { closeOperatorDelivery(); await a.close(); await b.close(); }
});

test("follow-up: authentication precedes verification sharing", async () => {
  const { bitcoinDisputeFixture } = await import("../../test/bitcoin-dispute-fixture");
  const { sealBitcoinDispute, retainBitcoinDispute } = await import("./bitcoin-dispute");
  const f = await bitcoinDisputeFixture();
  try {
    const good = await sealBitcoinDispute(f.trade, f.value, f.arbiterSecret, "seller");
    const forged = { ...good, signature: "0".repeat(128) };
    let alone = "fulfilled";
    try { await retainBitcoinDispute(f.trade, forged, f.seller, () => {}); } catch { alone = "rejected"; }
    assert.equal(alone, "rejected");
    // The forged delivery must not ride the valid attempt's shared promise.
    const results = await Promise.allSettled([
      retainBitcoinDispute(f.trade, good, f.seller, () => {}),
      retainBitcoinDispute(f.trade, forged, f.seller, () => {}),
    ]);
    assert.equal(results[0]!.status, "fulfilled");
    assert.equal(results[1]!.status, "rejected", "forged same-digest arrivals are refused before coalescing");
    const rows = (await localRecovery(f.seller.accountID)).filter(row => row.entity.startsWith("bitcoin-outcome:"));
    assert.equal(rows.length, 1);
  } finally { f.close(); }
});

test("next-review: a relay sharing the newest page still walks its own older tail", async () => {
  const a = await relayFixture(), b = await relayFixture();
  try {
    const now = Math.floor(Date.now() / 1000);
    const secret = generateSecretKey();
    // Relay A holds the newest 100; relay B holds those and 101 older ones.
    for (let index = 0; index < 201; index++) {
      const event = finalizeEvent({ kind: 1059, created_at: now - index, tags: [["p", recipientPub]], content: `overlap-${index}` }, secret);
      b.records.set(event.id, event);
      if (index < 100) a.records.set(event.id, event);
    }
    a.beforeRead = b.beforeRead = async filter => { filter.limit = Math.min(filter.limit!, 100); };
    const replicas = new RecoveryReplicas([a.url, b.url]);
    const seen = new Set<string>();
    let incomplete = 0;
    const stop = replicas.watchDeliveries([recipientPub], event => { seen.add(event.id); }, () => incomplete++);
    for (let attempt = 0; attempt < 80 && seen.size < 201; attempt++) await wait(100);
    stop(); replicas.close();
    assert.equal(seen.size, 201, "relay B's unique older tail is reached");
    assert.equal(incomplete, 0);
  } finally { await a.close(); await b.close(); }
});

test("next-review: read failures consume a bounded attempt budget", async () => {
  // An always-unavailable relay: the subscription's own walk must stop, not
  // restart forever, and report incomplete through its callback.
  const replicas = new RecoveryReplicas(["ws://127.0.0.1:31001", "ws://127.0.0.1:31002"]);
  let attempts = 0, incomplete = 0;
  (replicas as unknown as { query: () => Promise<never> }).query = async () => { attempts++; throw new Error("fixture unavailable"); };
  const stop = replicas.watchDeliveries([recipientPub], () => {}, () => incomplete++);
  for (let attempt = 0; attempt < 80 && incomplete === 0; attempt++) await wait(100);
  await wait(400);
  stop(); replicas.close();
  assert.ok(attempts > 0 && attempts <= 12, `bounded attempts (got ${attempts})`);
  assert.ok(incomplete > 0, "an unavailable relay is reported incomplete");
});

test("next-review: reconnect resumes a historical walk over the relay's cap", async () => {
  const a = await relayFixture(), b = await relayFixture();
  try {
    const now = Math.floor(Date.now() / 1000), secret = generateSecretKey();
    a.beforeRead = b.beforeRead = async filter => { filter.limit = Math.min(filter.limit!, 100); };
    const initial = finalizeEvent({ kind: 1059, created_at: now + 100, tags: [["p", recipientPub]], content: "initial" }, secret);
    a.records.set(initial.id, initial); b.records.set(initial.id, initial);
    const replicas = new RecoveryReplicas([a.url, b.url]);
    const seen = new Set<string>();
    let incomplete = 0;
    const stop = replicas.watchDeliveries([recipientPub], event => { seen.add(event.id); }, () => incomplete++);
    await wait(500);
    // A gap: both sockets drop while 201 wraps accumulate beyond the cap.
    a.disconnect(); b.disconnect();
    for (let index = 0; index < 201; index++) {
      const event = finalizeEvent({ kind: 1059, created_at: now - index, tags: [["p", recipientPub]], content: `gap-${index}` }, secret);
      a.records.set(event.id, event); b.records.set(event.id, event);
    }
    for (let attempt = 0; attempt < 120 && seen.size < 202; attempt++) await wait(100);
    stop(); replicas.close();
    assert.equal(seen.size, 202, "the post-reconnect walk reaches the history missed during the gap");
  } finally { await a.close(); await b.close(); }
});

test("review: a reconnect during a running walk is served as one follow-up", async () => {
  const replicas = new RecoveryReplicas(["ws://127.0.0.1:31001", "ws://127.0.0.1:31002"]) as unknown as {
    relays: string[]; walkRelay: () => Promise<void>; hints: (f: unknown, e: unknown, g: unknown, onDisconnect: unknown, seen:unknown,onReady:(relay:string)=>void) => () => void;
    watchDeliveries: (keys: string[], onEvent: () => void) => () => void; close: () => void;
  };
  let calls = 0;
  const releases: Array<() => void> = [];
  let reconnect = () => {};
  replicas.walkRelay = async () => { calls++; await new Promise<void>(resolve => releases.push(resolve)); };
  replicas.hints = (_f, _e, _g, _disconnect,_seen,onReady) => {const relay=replicas.relays[0];onReady(relay);reconnect = ()=>onReady(relay); return () => {}; };
  const stop = replicas.watchDeliveries([recipientPub], () => {});
  await wait(10);
  const started = calls;
  reconnect(); reconnect(); // Two demands while the pass is still reading.
  releases.splice(0).forEach(release => release()); await wait(50);
  const afterFirst = calls;
  releases.splice(0).forEach(release => release()); await wait(50);
  stop(); replicas.close();
  assert.equal(started, 2);
  assert.equal(afterFirst, 3, "one retained follow-up only for the affected route");
  assert.equal(calls, 3, "no unbounded stacking or healthy-route reread");
});

test("review: a stopped walk delivers nothing from its in-flight read", async () => {
  const replicas = new RecoveryReplicas(["ws://127.0.0.1:31001", "ws://127.0.0.1:31002"]) as unknown as {
    relays: string[]; query: () => Promise<unknown[]>; walkRelay: (relay: string, keys: string[], emit: () => void, onIncomplete: () => void, aborted: () => boolean) => Promise<void>;
    close: () => void;
  };
  let aborted = false, callbacks = 0, release: (events: unknown[]) => void = () => {};
  replicas.query = () => new Promise(resolve => { release = resolve; });
  const pass = replicas.walkRelay(replicas.relays[0]!, [recipientPub], () => callbacks++, () => {}, () => aborted);
  await wait(10);
  aborted = true;
  release!([finalizeEvent({ kind: 1059, created_at: 1, tags: [["p", recipientPub]], content: "late" }, generateSecretKey())]);
  await pass;
  replicas.close();
  assert.equal(callbacks, 0, "ownership is rechecked after the awaited read");
});

test("review: a replacement subscriber receives stored history during its predecessor's reads", async () => {
  const a = await relayFixture(), b = await relayFixture();
  const event = finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [["p", recipientPub]], content: "replaced" }, generateSecretKey());
  const releases: Array<() => void> = [];
  const replicas = new RecoveryReplicas([a.url, b.url]);
  try {
    for (const relay of [a, b]) {
      relay.records.set(event.id, event);
      let reads = 0;
      relay.beforeRead = async () => { if (++reads === 2) await new Promise<void>(resolve => releases.push(resolve)); };
    }
    let first = 0, second = 0;
    const stopFirst = replicas.watchDeliveries([recipientPub], () => { first++; });
    for (let attempt = 0; attempt < 80 && (first === 0 || releases.length < 2); attempt++) await wait(20);
    stopFirst();
    const stopSecond = replicas.watchDeliveries([recipientPub], () => { second++; });
    await wait(200);
    releases.splice(0).forEach(release => release());
    await wait(600);
    stopSecond(); replicas.close();
    assert.ok(second >= 1, `the replacement subscriber receives the stored wrap (got ${second})`);
  } finally { releases.splice(0).forEach(release => release()); await a.close(); await b.close(); }
});

test("review: nine interleaved two-part deliveries all complete", async () => {
  const assembly = new DeliveryAssembly();
  const groups = Array.from({ length: 9 }, (_, index) => {
    const value = deliveryFor();
    value.digest = index.toString(16).padStart(64, "0");
    value.ciphers = ["x".repeat(20000)];
    const text = JSON.stringify(value), group = deliveryGroupID(value);
    return [text.slice(0, 16000), text.slice(16000)].map((part, position) => ({ group, index: position, count: 2, text: part }));
  });
  let completed = 0;
  for (let part = 0; part < 2; part++)
    for (let index = 0; index < groups.length; index++) {
      const chunk = groups[index]![part]!;
      const added = assembly.add(chunk, `case-${index}`);
      if (added.ready) { completed++; assembly.commit(chunk.group); }
    }
  assert.equal(completed, 9, "every interleaved delivery is assembled, none evicted");
  assert.deepEqual(assembly.pendingGroups(), []);
});

test("large authenticated interleaved deliveries finish within reserved capacity after context/storage retry", async () => {
  const secret = generateSecretKey(), recipient = getPublicKey(secret);
  const assembly = new DeliveryAssembly(), saved = new Set<string>();
  const packages = Array.from({ length: 3 }, () => ({ ...deliveryFor(), recipient, ciphers: ["x".repeat(1_200_000)] }));
  const groups = packages.map(value => wrapDisputeDelivery(value, arbiter, recipient)
    .map(wrap => unwrapDeliveryWrap(wrap, secret, getPublicKey(arbiter))!));
  // Out of order, interleaved, together larger than the entire RAM budget.
  const order = groups.flatMap((_, i) => groups[0]!.map((__, j) => groups[j % groups.length]![(i + j * 7) % groups[0]!.length]!));
  let refused = 0, peak = 0, context = false, storageFails = true;
  const admit = (group: string) => {
    if (!context) return;
    if (storageFails) { storageFails = false; return; }
    saved.add(group); assembly.commit(group);
  };
  const feed = (chunk: typeof groups[number][number]) => {
    if (saved.has(chunk.group)) return;
    const result = assembly.add(chunk, "trade");
    if (result.backpressure) refused++;
    if (result.ready) admit(chunk.group);
    peak = Math.max(peak, assembly.reservedBytes);
    assert.ok(assembly.reservedBytes <= MAX_PENDING_BYTES);
  };
  order.forEach(feed);
  for (const chunks of groups) for (const chunk of chunks.slice().reverse()) feed(chunk);
  assert.equal(saved.size, 0, "complete packages wait for their actual prerequisite");
  assert.ok(refused > 0);
  const entry = assembly.pendingGroups()[0]!;
  const first = assembly.groupFor(entry.group)!;
  assert.deepEqual(assembly.add({ ...first.chunks.values().next().value!, count: first.count - 1 }, "trade"), {}, "conflicting counts cannot change a reservation");
  context = true;
  // Same owner retries retained groups and deferred relay bytes, no reload.
  for (let pass = 0; pass < 5 && saved.size < packages.length; pass++) {
    for (const { group } of assembly.completeGroups()) admit(group);
    for (const chunks of groups) chunks.slice().reverse().forEach(feed);
  }
  assert.equal(saved.size, packages.length, "every large package commits and frees its reserved capacity");
  assert.ok(peak <= MAX_PENDING_BYTES);
  assert.equal(assembly.reservedBytes, 0);
  assert.deepEqual(assembly.pendingGroups(), []);
});
