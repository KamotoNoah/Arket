import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { writeMember } from "../trade/storage";
import { bitcoinDisputeFixture } from "../../test/bitcoin-dispute-fixture";
import { DisputeDeliveries } from "./dispute-deliveries";
import { retainBitcoinDispute, sealBitcoinDispute, type BitcoinDisputeDelivery } from "./bitcoin-dispute";
import { deriveKeys, newPhrase, tradeIdentity, type WalletKeys } from "./keys";
import type { RecoveryReplicas } from "./recovery";
import { localRecovery, queueRecovery } from "./recovery-store";
import { wrapDisputeDelivery } from "./relay-delivery";

await import(new URL("../../public/wasm_exec.js", import.meta.url).href);
const runtime = globalThis as typeof globalThis & { Go: new () => { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): Promise<void> } };
const go = new runtime.Go();
void go.run((await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm", import.meta.url)), go.importObject)).instance);

function relay() {
  const subscriptions: Array<{
    keys: string[];
    receive: Parameters<RecoveryReplicas["watchDeliveries"]>[1];
    incomplete: (recipients?: string[]) => void;
    checked: (recipients?: string[]) => void;
    closed: boolean;
    wakes: number;
  }> = [];
  const watchDeliveries: RecoveryReplicas["watchDeliveries"] = (keys, receive, incomplete, _sign, checked) => {
    const subscription = { keys, receive, closed: false, wakes: 0,
      incomplete: (recipients = keys) => incomplete?.(recipients),
      checked: (recipients = keys) => checked?.(recipients) };
    subscriptions.push(subscription);
    return Object.assign(() => { subscription.closed = true; }, { resume() {}, wake() { subscription.wakes++; } });
  };
  return { relays: ["ws://127.0.0.1:31999"], watchDeliveries, subscriptions };
}

function recipient(keys = deriveKeys(newPhrase())) {
  const statuses: Array<{ trade: string; status: string | undefined; note?: string }> = [];
  const retained: boolean[] = [];
  const owner = new DisputeDeliveries(keys, () => true, (trade, status, note) => statuses.push({trade, status, note}),
    newRecord => retained.push(newRecord));
  return { owner, keys, statuses, retained };
}

async function membership(keys: WalletKeys, id = crypto.randomUUID(), arbiter = getPublicKey(generateSecretKey())) {
  const identity = tradeIdentity(keys, id);
  await writeMember({ id, protocol: "arket.market.v1", actor: identity.actor, coordinator: { network: "mutinynet", authority: arbiter } });
  return { id, chat: identity.chatPublicKey };
}

test("ordinary trades open no delivery subscriptions and only the invited trade is watched", async t => {
  const {owner, keys} = recipient();
  t.after(() => owner.close());
  for (let index = 0; index < 100; index++) await membership(keys);
  const relays = relay();
  const getAll = IDBObjectStore.prototype.getAll, getAllKeys = IDBObjectStore.prototype.getAllKeys;
  let membershipReads = 0, recordReads = 0;
  t.mock.method(IDBObjectStore.prototype, "getAll", function (this: IDBObjectStore, ...args: Parameters<typeof getAll>) {
    if (this.name === "members") membershipReads++;
    return getAll.apply(this, args);
  });
  t.mock.method(IDBObjectStore.prototype, "getAllKeys", function (this: IDBObjectStore, ...args: Parameters<typeof getAllKeys>) {
    if (this.name === "records") recordReads++;
    return getAllKeys.apply(this, args);
  });
  const first = owner.refresh(relays);
  await Promise.all([first, owner.refresh(relays), owner.refresh(relays)]);
  assert.equal(membershipReads, 0);
  assert.equal(recordReads, 0);
  assert.equal(relays.subscriptions.length, 0);
  const invited=await membership(keys);
  owner.include(invited.id);
  await owner.refresh(relays);
  assert.equal(recordReads, 1);
  assert.equal(relays.subscriptions.length, 1);
  assert.deepEqual(relays.subscriptions[0]!.keys,[invited.chat]);
});

test("replica replacement at identical URLs invalidates old callbacks and keeps one live subscription", async t => {
  const {owner, keys, statuses} = recipient();
  t.after(() => owner.close());
  const {id} = await membership(keys);
  owner.include(id);
  const first = relay(), next = relay();
  await owner.refresh(first);
  await owner.refresh(next);
  assert.equal(first.subscriptions[0]?.closed, true);
  assert.equal(next.subscriptions.length, 1);

  first.subscriptions[0]!.incomplete();
  assert.equal(statuses.length, 0);
  next.subscriptions[0]!.incomplete();
  assert.equal(statuses[0]?.status, "incomplete");
  owner.close();
  next.subscriptions[0]!.incomplete();
  assert.equal(statuses.length, 1);
});

test("closing during membership refresh leaves no subscription", async () => {
  const {owner, keys} = recipient();
  owner.include((await membership(keys)).id);
  const relays = relay();
  const pending = owner.refresh(relays);
  owner.close();
  await pending;
  assert.deepEqual(relays.subscriptions, []);
});

test("history gaps belong to the affected recipient and clear only after its current subscription catches up", async t => {
  const {owner, keys, statuses} = recipient();
  t.after(() => owner.close());
  const a = await membership(keys), b = await membership(keys);
  owner.include(a.id);
  owner.include(b.id);
  const first = relay(), replacement = relay();
  await owner.refresh(first);
  const old = first.subscriptions[0]!;
  old.incomplete([a.chat]);
  old.incomplete([a.chat]);
  old.checked([b.chat]);
  await owner.refresh(replacement);
  old.checked([a.chat]);
  assert.deepEqual(statuses.map(({trade, status}) => [trade, status]), [[a.id, "incomplete"]]);
  replacement.subscriptions[0]!.checked();
  assert.deepEqual(statuses.map(({trade, status}) => [trade, status]), [[a.id, "incomplete"], [a.id, undefined]]);
  assert.equal((await owner.state(a.id)).status, "none");
});

test("context saved between chunks preserves authenticated assembly and definitively rejects the invalid package", async t => {
  const f = await bitcoinDisputeFixture();
  t.after(() => f.close());
  const {owner, statuses} = recipient(f.seller), relays = relay();
  t.after(() => owner.close());
  await writeMember(f.sellerMember);
  owner.include(f.trade.id);
  await owner.refresh(relays);
  const {receive, wakes} = relays.subscriptions[0]!;
  assert.equal(wakes, 0);
  const delivery: BitcoinDisputeDelivery = { ...(await sealBitcoinDispute(f.trade, f.value, f.arbiterSecret, "seller")), ciphers: ["x".repeat(20000)] };
  const wraps = wrapDisputeDelivery(delivery, f.arbiterSecret, tradeIdentity(f.seller, f.trade.id).chatPublicKey);
  assert.equal(wraps.length, 2);
  receive(wraps[0]!);
  relays.subscriptions[0]!.incomplete();
  relays.subscriptions[0]!.checked();
  assert.equal(statuses.at(-1)?.status, "pending");
  assert.equal((await owner.state(f.trade.id)).status, "pending");
  await queueRecovery(f.seller.accountID, f.seller.recovery, `trade-context:${f.trade.id}`, {kind: "trade-context", trade: f.trade});
  await owner.retry(f.trade.id);
  assert.equal((await owner.state(f.trade.id)).status, "pending");
  receive(wraps[1]!);
  await owner.retry(f.trade.id);
  relays.subscriptions[0]!.incomplete();
  relays.subscriptions[0]!.checked();
  assert.equal(statuses.at(-1)?.status, "failed");
  assert.equal((await owner.state(f.trade.id)).status, "none");
  assert.equal(relays.subscriptions[0]!.wakes, 1);
});

test("a complete package waits for context, retries a storage failure and saves exactly once", async t => {
  const f = await bitcoinDisputeFixture();
  t.after(() => f.close());
  const {owner, statuses, retained} = recipient(f.seller), relays = relay();
  t.after(() => owner.close());
  await writeMember(f.sellerMember);
  owner.include(f.trade.id);
  await owner.refresh(relays);
  const delivery = await sealBitcoinDispute(f.trade, f.value, f.arbiterSecret, "seller");
  const chat = tradeIdentity(f.seller, f.trade.id).chatPublicKey;
  for (const wrap of wrapDisputeDelivery(delivery, f.arbiterSecret, chat)) relays.subscriptions[0]!.receive(wrap);
  await owner.retry(f.trade.id);
  assert.equal(statuses.at(-1)?.status, "pending");
  await queueRecovery(f.seller.accountID, f.seller.recovery, `trade-context:${f.trade.id}`, {kind: "trade-context", trade: f.trade});
  const original = IDBObjectStore.prototype.getAll;
  const fault = t.mock.method(IDBObjectStore.prototype, "getAll", function (this: IDBObjectStore, ...args: Parameters<typeof original>) {
    const request = original.apply(this, args);
    if (this.name === "records" && this.transaction.mode === "readwrite") this.transaction.abort();
    return request;
  });
  await owner.retry(f.trade.id);
  assert.equal(statuses.at(-1)?.status, "pending");
  assert.equal(retained.length, 0);
  fault.mock.restore();
  await Promise.all([owner.retry(f.trade.id), owner.retry(f.trade.id)]);
  await owner.retry(f.trade.id);
  assert.deepEqual(retained, [true]);
  assert.equal((await owner.state(f.trade.id)).status, "saved");
  relays.subscriptions[0]!.incomplete();
  relays.subscriptions[0]!.checked();
  assert.equal(statuses.at(-1)?.status, "saved");
  assert.equal((await localRecovery(f.seller.accountID)).filter(row => row.entity.startsWith("bitcoin-outcome:")).length, 1);
});

test("a different saved package makes a competing delivery definitive and frees its assembly", async t => {
  const f = await bitcoinDisputeFixture();
  t.after(() => f.close());
  const {owner, statuses, retained} = recipient(f.seller), relays = relay();
  t.after(() => owner.close());
  await writeMember(f.sellerMember);
  owner.include(f.trade.id);
  await queueRecovery(f.seller.accountID, f.seller.recovery, `trade-context:${f.trade.id}`, {kind: "trade-context", trade: f.trade});
  // The atomic store has a different canonical package for the trade.
  const entity = `bitcoin-outcome:${f.trade.id}:${"0".repeat(64)}`;
  await queueRecovery(f.seller.accountID, f.seller.recovery, entity, {kind: "bitcoin-dispute-delivery", package: f.value});
  await owner.refresh(relays);
  const delivery = await sealBitcoinDispute(f.trade, f.value, f.arbiterSecret, "seller");
  for (const wrap of wrapDisputeDelivery(delivery, f.arbiterSecret, tradeIdentity(f.seller, f.trade.id).chatPublicKey))
    relays.subscriptions[0]!.receive(wrap);
  await owner.retry(f.trade.id);
  assert.equal(statuses.at(-1)?.status, "failed");
  assert.match(statuses.at(-1)?.note ?? "", /different Bitcoin dispute package/);
  await owner.retry(f.trade.id);
  assert.equal(relays.subscriptions[0]!.wakes, 1);
  assert.deepEqual(retained, []);
  assert.deepEqual((await localRecovery(f.seller.accountID)).filter(row => row.entity.startsWith("bitcoin-outcome:")).map(row => row.entity), [entity]);
});

test("lock during the final storage read prevents a write or sharing its attempt with a new session", async t => {
  const f = await bitcoinDisputeFixture();
  t.after(() => f.close());
  const old = recipient(f.seller);
  const reopened = recipient(deriveKeys(f.phrases.seller));
  t.after(() => reopened.owner.close());
  await writeMember(f.sellerMember);
  const delivery = await sealBitcoinDispute(f.trade, f.value, f.arbiterSecret, "seller");
  let next: ReturnType<typeof retainBitcoinDispute> | undefined;
  const getAll = IDBObjectStore.prototype.getAll;
  t.mock.method(IDBObjectStore.prototype, "getAll", function (this: IDBObjectStore, ...args: Parameters<typeof getAll>) {
    const request = getAll.apply(this, args);
    if (!next && this.name === "records" && this.transaction.mode === "readwrite") {
      old.owner.close();
      next = retainBitcoinDispute(f.trade, delivery, reopened.keys, () => {});
      void next.catch(() => {}); // Observe the exact outcome after the stale attempt finishes.
    }
    return request;
  });
  await assert.rejects(old.owner.importFile(f.trade, delivery), /Wallet session changed/);
  assert.deepEqual(old.statuses, []);
  assert.ok(next);
  assert.ok((await next).summary, "the new session commits the package, so the old one did not");
  assert.equal((await localRecovery(f.seller.accountID)).length, 1);
  assert.equal((await reopened.owner.state(f.trade.id)).status, "saved");
});
