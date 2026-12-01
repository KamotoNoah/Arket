import { test } from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { encrypt, getConversationKey } from "nostr-tools/nip44";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "../protocol";
import {
  DELIVERY_CHUNK_CHARS, DeliveryAssembly, assembleDelivery, deliveryGroupID,
  unwrapDeliveryWrap, wrapDisputeDelivery,
} from "./relay-delivery";
import type { BitcoinDisputeDelivery } from "./bitcoin-dispute";

// The pure delivery adapter: the pinned library's NIP-59 constructors around
// the already self-authenticating dispute delivery. Genuine reorder, boundary
// and rejection coverage — no relay, wallet or store.
const arbiter = generateSecretKey(), arbiterPub = getPublicKey(arbiter);
const recipient = generateSecretKey(), recipientPub = getPublicKey(recipient);
const stranger = generateSecretKey();
const digest = hex(sha256(new TextEncoder().encode("package")));
const delivery = (over: Partial<BitcoinDisputeDelivery> = {}): BitcoinDisputeDelivery => ({
  format: "arket.bitcoin-dispute-delivery.v1", trade: crypto.randomUUID(),
  generation: "g1", ruling: "r1", recipient: recipientPub, digest, ciphers: ["x"], signature: "f".repeat(128), ...over,
});
const multiChunk = () => {
  const value = delivery();
  value.ciphers = Array.from({ length: 5 }, (_, index) => "y".repeat(9000) + index);
  return value;
};
// A genuine Fisher-Yates shuffle: every permutation can occur.
const shuffled = <T>(items: T[]) => {
  const array = [...items];
  for (let index = array.length - 1; index > 0; index--) {
    const swap = Math.floor(Math.random() * (index + 1));
    [array[index], array[swap]] = [array[swap]!, array[index]!];
  }
  return array;
};

test("wrap and unwrap round-trips one authenticated chunk with complete rumors", () => {
  const value = delivery();
  const wraps = wrapDisputeDelivery(value, arbiter, recipientPub);
  assert.equal(wraps.length, 1);
  const chunk = unwrapDeliveryWrap(wraps[0]!, recipient, arbiterPub);
  assert.ok(chunk);
  assert.equal(chunk!.index, 0);
  assert.equal(chunk!.count, 1);
  assert.equal(assembleDelivery(deliveryGroupID(value), new Map([[0, chunk!]]))?.digest, digest);
  // The pinned constructors produced a complete rumor with sender identity.
  const wrap = wraps[0]!;
  assert.equal(wrap.kind, 1059);
  assert.deepEqual(wrap.tags.filter(tag => tag[0] !== "nonce").map(tag => tag[0]), ["p"]);
  assert.ok(wrap.created_at <= Math.floor(Date.now() / 1000)); // Randomized past timestamp.
});

test("a wrap never decrypts for another recipient or seal author", () => {
  const wrap = wrapDisputeDelivery(delivery(), arbiter, recipientPub)[0]!;
  assert.equal(unwrapDeliveryWrap(wrap, stranger, arbiterPub), undefined);
  assert.equal(unwrapDeliveryWrap(wrap, recipient, getPublicKey(stranger)), undefined);
});

test("a foreign wrap with a valid signature but a wrong seal cannot arrive", () => {
  const impostor = wrapDisputeDelivery(delivery(), stranger, recipientPub)[0]!;
  assert.equal(unwrapDeliveryWrap(impostor, recipient, arbiterPub), undefined);
});

test("tampered wrap signatures are rejected before any decryption", () => {
  const wrap = { ...wrapDisputeDelivery(delivery(), arbiter, recipientPub)[0]! };
  wrap.sig = "0".repeat(128);
  assert.equal(unwrapDeliveryWrap(wrap as never, recipient, arbiterPub), undefined);
});

test("oversized deliveries refuse wrapping instead of exceeding event limits", () => {
  const huge = delivery();
  huge.ciphers = ["a".repeat(100 * DELIVERY_CHUNK_CHARS)];
  assert.throws(() => wrapDisputeDelivery(huge, arbiter, recipientPub), /too large for relay delivery/);
  const many = delivery();
  many.ciphers = Array.from({ length: 97 }, () => "a");
  for (const wrap of wrapDisputeDelivery(many, arbiter, recipientPub))
    assert.ok(new TextEncoder().encode(JSON.stringify(wrap)).length <= 48 * 1024);
});

test("review: oversized incoming events are refused before verification or decryption", () => {
  // A valid fresh envelope with a large non-ciphertext tag: the byte bound
  // must reject it before clone, signature check or NIP-44 work.
  const rumor = { kind: 14, created_at: 1, tags: [], content: JSON.stringify({ g: "a".repeat(64), i: 0, n: 1, t: "x" }) };
  const seal = finalizeEvent({ kind: 13, created_at: 1, tags: [], content: encrypt(JSON.stringify(rumor), getConversationKey(arbiter, recipientPub)) }, arbiter);
  const ephemeral = generateSecretKey();
  const huge = finalizeEvent({
    kind: 1059, created_at: 1, tags: [["p", recipientPub], ["padding", "q".repeat(60000)]],
    content: encrypt(JSON.stringify(seal), getConversationKey(ephemeral, recipientPub)),
  }, ephemeral);
  const bytes = new TextEncoder().encode(JSON.stringify(huge)).length;
  assert.ok(bytes > 48 * 1024);
  assert.equal(unwrapDeliveryWrap(huge, recipient, arbiterPub), undefined);
});

test("review: chunks reassemble in ANY arrival order, including reversed", () => {
  const value = multiChunk();
  const group = deliveryGroupID(value);
  const chunks = wrapDisputeDelivery(value, arbiter, recipientPub).map(wrap => unwrapDeliveryWrap(wrap, recipient, arbiterPub)!);
  assert.ok(chunks.length >= 3);
  const orders = {
    ordered: chunks,
    reversed: [...chunks].reverse(),
    shuffledOnce: shuffled(chunks),
    shuffledTwice: shuffled(chunks),
  };
  for (const [name, order] of Object.entries(orders)) {
    const assembly = new DeliveryAssembly();
    let ready: BitcoinDisputeDelivery | undefined;
    for (const chunk of order) { const added = assembly.add(chunk, "t"); if (added.ready) ready = added.ready; }
    assert.ok(ready, `${name} order must assemble`);
    assert.equal(deliveryGroupID(ready!), group);
    assert.equal(ready!.ciphers.length, 5);
  }
});

test("duplicates interleave with new chunks in any order", () => {
  const value = multiChunk();
  const chunks = wrapDisputeDelivery(value, arbiter, recipientPub).map(wrap => unwrapDeliveryWrap(wrap, recipient, arbiterPub)!);
  const assembly = new DeliveryAssembly();
  const interleaved = shuffled(chunks.flatMap(chunk => [chunk, chunk]));
  let ready: BitcoinDisputeDelivery | undefined;
  for (const chunk of interleaved) { const added = assembly.add(chunk, "t"); if (added.ready) ready = added.ready; }
  assert.ok(ready);
});

test("conflicting chunk text cannot displace a buffered delivery or poison it", () => {
  const group = "a".repeat(64);
  const first = { group, index: 0, count: 3, text: "x".repeat(DELIVERY_CHUNK_CHARS) };
  const conflicting = { group, index: 0, count: 3, text: "y".repeat(DELIVERY_CHUNK_CHARS) };
  const assembly = new DeliveryAssembly();
  assert.deepEqual(assembly.add(first, "t"), { pending: true });
  assert.deepEqual(assembly.add(conflicting, "t"), {}); // The newcomer is ignored.
  assert.deepEqual(assembly.add(first, "t"), { pending: true }); // The buffered chunk stands.
  assert.deepEqual(assembly.add({ group, index: 1, count: 3, text: "z".repeat(DELIVERY_CHUNK_CHARS) }, "t"), { pending: true });
  // A complete assembly whose bytes do not restate the announced group is
  // dropped once; it cannot reassemble from those chunks again.
  assert.ok(assembly.add({ group, index: 2, count: 3, text: "w".repeat(100) }, "t").pending === undefined);
});

test("a complete group stays buffered until its caller commits it", () => {
  const value = multiChunk();
  const group = deliveryGroupID(value);
  const chunks = wrapDisputeDelivery(value, arbiter, recipientPub).map(wrap => unwrapDeliveryWrap(wrap, recipient, arbiterPub)!);
  const assembly = new DeliveryAssembly();
  let ready: BitcoinDisputeDelivery | undefined;
  for (const chunk of shuffled(chunks)) { const added = assembly.add(chunk, "t"); if (added.ready) ready = added.ready; }
  assert.ok(ready);
  assert.ok(assembly.pendingTrades().includes("t")); // Still buffered: context has not arrived.
  const entry = assembly.groupFor(group);
  assert.ok(entry && assembleDelivery(group, entry.chunks)); // Retry reassembles it.
  assembly.commit(group);
  assert.equal(assembly.groupFor(group), undefined);
  assert.deepEqual(assembly.pendingTrades(), []);
});

test("group identity binds every authenticated routing field", () => {
  const base = delivery();
  const clone = JSON.parse(JSON.stringify(base)) as ReturnType<typeof delivery>;
  assert.equal(deliveryGroupID(base), deliveryGroupID(clone));
  assert.notEqual(deliveryGroupID(base), deliveryGroupID({ ...base, digest: "0".repeat(64) }));
  assert.notEqual(deliveryGroupID(base), deliveryGroupID({ ...base, recipient: getPublicKey(stranger) }));
  assert.notEqual(deliveryGroupID(base), deliveryGroupID({ ...base, trade: crypto.randomUUID() }));
});

test("a seal event outside the standard shape is refused", () => {
  // Hand-built wrap whose seal carries public tags: routing must stay private.
  const rumor = { kind: 14, created_at: 1, tags: [], content: JSON.stringify({ g: "a".repeat(64), i: 0, n: 1, t: "x" }) };
  const taggedSeal = finalizeEvent({ kind: 13, created_at: 1, tags: [["e", "leak"]], content: encrypt(JSON.stringify(rumor), getConversationKey(arbiter, recipientPub)) }, arbiter);
  const ephemeral = generateSecretKey();
  const wrap = finalizeEvent({ kind: 1059, created_at: 1, tags: [["p", recipientPub]], content: encrypt(JSON.stringify(taggedSeal), getConversationKey(ephemeral, recipientPub)) }, ephemeral);
  assert.equal(unwrapDeliveryWrap(wrap, recipient, arbiterPub), undefined);
});
