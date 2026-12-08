import {ARKET_RUMOR_KIND, matchesRumor, rumorTags} from "../arket-rumor";
import { getPublicKey, verifyEvent, type Event } from "nostr-tools/pure";
import { createRumor, createSeal, createWrap } from "nostr-tools/nip59";
import { decrypt, getConversationKey } from "nostr-tools/nip44";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "../protocol";
import { MAX_RECOVERY_BYTES, MAX_RECOVERY_EVENT_BYTES } from "./recovery";
import type { BitcoinDisputeDelivery } from "./bitcoin-dispute";

// The narrow Nostr transport for authenticated dispute deliveries. The pinned
// library's standard NIP-59 constructors build complete rumors and gift wraps
// (with randomized timestamps); the inner delivery's arbiter signature remains
// the authority and the outer wrap only transports ciphertext. Incoming event
// bytes are bounded before any clone, signature check or decryption. Public
// tags carry routing alone; nothing here signs or broadcasts financial
// material, discovers keys or adds a second messaging framework.
const SEAL_KIND = 13, WRAP_KIND = 1059;
export const DELIVERY_CHUNK_CHARS = 16000;
export const MAX_DELIVERY_CHUNKS = 96;
export const MAX_DELIVERY_BYTES = MAX_RECOVERY_BYTES - 1024;
// Pending assemblies are bounded by aggregate ciphertext bytes — the actual
// memory cost — with a high group-count sanity cap. Reaching a bound is
// backpressure for the newcomer, never silent eviction of a delivery that is
// still arriving: the caller re-reads it later instead of losing chunks.
export const MAX_PENDING_BYTES = MAX_DELIVERY_BYTES;
const MAX_PENDING_GROUPS = 256;
const MAX_REJECTED_GROUPS = 32;
const eventBytes = (event: Event) => new TextEncoder().encode(JSON.stringify(event)).length;

// Group identity uses only fields the delivery's own signature binds, so
// reassembly cannot mix packages and a duplicate lands on the same group.
export function deliveryGroupID(delivery: Pick<BitcoinDisputeDelivery, "trade" | "generation" | "ruling" | "recipient" | "digest">) {
  return hex(sha256(new TextEncoder().encode(`arket.delivery.v1\u0000${delivery.trade}\u0000${delivery.generation}\u0000${delivery.ruling}\u0000${delivery.recipient}\u0000${delivery.digest}`)));
}

// One gift wrap per bounded chunk, built with the pinned NIP-59 constructors:
// a complete unsigned rumor (id + sender identity), a seal signed by the
// pinned arbiter, and a fresh-key gift wrap whose public tags carry only the
// recipient routing key. The exact wrapped events persist before publishing.
export function wrapDisputeDelivery(delivery: BitcoinDisputeDelivery, arbiterSecret: Uint8Array, recipientChat: string): Event[] {
  if (!/^[0-9a-f]{64}$/.test(recipientChat)) throw new Error("Dispute delivery needs the recipient's chat key.");
  const plaintext = JSON.stringify(delivery);
  if (plaintext.length > MAX_DELIVERY_CHUNKS * DELIVERY_CHUNK_CHARS)
    throw new Error("This dispute delivery is too large for relay delivery. Use the encrypted file.");
  const group = deliveryGroupID(delivery), count = Math.max(1, Math.ceil(plaintext.length / DELIVERY_CHUNK_CHARS));
  const wraps: Event[] = [];
  for (let index = 0; index < count; index++) {
    const text = plaintext.slice(index * DELIVERY_CHUNK_CHARS, (index + 1) * DELIVERY_CHUNK_CHARS);
    const rumor = createRumor({
      kind: ARKET_RUMOR_KIND, tags: rumorTags("dispute"),
      content: JSON.stringify({ g: group, i: index, n: count, t: text }),
    }, arbiterSecret);
    const seal = createSeal(rumor, arbiterSecret, recipientChat);
    const wrap = createWrap(seal, recipientChat);
    if (eventBytes(wrap) > MAX_RECOVERY_EVENT_BYTES)
      throw new Error("Dispute delivery exceeds the relay event limit.");
    wraps.push(wrap);
  }
  return wraps;
}

export type DeliveryChunk = { group: string; index: number; count: number; text: string };

// Unwrap one gift wrap for its routed recipient. Event bytes are checked
// before anything is cloned or verified; the seal must be signed by the
// pinned arbiter before its rumor is read. Decryption failure is a mismatch,
// not an error. The library's unwrap helper alone is not sender
// authentication — that stays explicit here.
export function unwrapDeliveryWrap(wrap: Event, chatSecret: Uint8Array, arbiter: string): DeliveryChunk | undefined {
  if (eventBytes(wrap) > MAX_RECOVERY_EVENT_BYTES) return undefined;
  if (wrap.kind !== WRAP_KIND || !verifyEvent(JSON.parse(JSON.stringify(wrap)))) return undefined;
  const tags = wrap.tags.filter(tag => tag[0] === "p");
  if (tags.length !== 1 || tags[0][1] !== getPublicKey(chatSecret)) return undefined;
  let sealText: string;
  try { sealText = decrypt(wrap.content, getConversationKey(chatSecret, wrap.pubkey)); } catch { return undefined; }
  let seal: Event;
  try { seal = JSON.parse(sealText); } catch { return undefined; }
  if (seal?.kind !== SEAL_KIND || seal.pubkey !== arbiter || seal.tags.length ||
    !verifyEvent(JSON.parse(JSON.stringify(seal)))) return undefined;
  let rumorText: string;
  try { rumorText = decrypt(seal.content, getConversationKey(chatSecret, seal.pubkey)); } catch { return undefined; }
  let rumor: Event;
  try { rumor = JSON.parse(rumorText); if (!matchesRumor(rumor, arbiter, "dispute")) return undefined; } catch { return undefined; }
  if (typeof rumor.content !== "string") return undefined;
  let chunk: { g?: unknown; i?: unknown; n?: unknown; t?: unknown };
  try { chunk = JSON.parse(rumor.content); } catch { return undefined; }
  const { g, i, n, t } = chunk;
  if (typeof g !== "string" || !/^[0-9a-f]{64}$/.test(g) ||
    !Number.isSafeInteger(i) || !Number.isSafeInteger(n) ||
    (i as number) < 0 || (n as number) < 1 || (i as number) >= (n as number) || (n as number) > MAX_DELIVERY_CHUNKS ||
    typeof t !== "string" || t.length < 1 || t.length > DELIVERY_CHUNK_CHARS ||
    (i as number) < (n as number) - 1 && t.length !== DELIVERY_CHUNK_CHARS) return undefined;
  return { group: g, index: i as number, count: n as number, text: t };
}

// Assemble a complete group into the authenticated delivery. Any arrival
// order works: the index set must be exactly 0..count-1 with one announced
// count, and the assembled JSON must restate the same group.
export function assembleDelivery(group: string, chunks: Map<number, DeliveryChunk>): BitcoinDisputeDelivery | undefined {
  if (!chunks.size) return undefined;
  const first = [...chunks.values()][0]!;
  // The complete index set 0..count-1 with one announced count, regardless of
  // arrival order; assembly then reads by index.
  const indexes = [...chunks.keys()].sort((a, b) => a - b);
  if (first.count !== chunks.size || indexes.some((index, position) => index !== position)) return undefined;
  let plaintext = "";
  for (let index = 0; index < first.count; index++) plaintext += chunks.get(index)!.text;
  if (plaintext.length > MAX_DELIVERY_BYTES) return undefined;
  let delivery: BitcoinDisputeDelivery;
  try { delivery = JSON.parse(plaintext); } catch { return undefined; }
  if (deliveryGroupID(delivery) !== group) return undefined;
  return delivery;
}

// The receiving session's bounded assembly buffer. Duplicate chunks coalesce;
// conflicting text under one authenticated group is refused without poisoning
// an unrelated (or later genuine) delivery, and pending groups and bytes stay
// bounded. A complete group leaves the buffer only when its caller commits.
export class DeliveryAssembly {
  private groups = new Map<string, { chunks: Map<number, DeliveryChunk>; capacity: number; count: number; trade?: string }>();
  private reserved = 0;
  private rejected: string[] = [];
  get reservedBytes() { return this.reserved; }
  add(chunk: DeliveryChunk, tradeID?: string): { ready?: BitcoinDisputeDelivery; pending?: true; backpressure?: true } {
    if (!Number.isSafeInteger(chunk.count) || chunk.count < 1 || chunk.count > MAX_DELIVERY_CHUNKS ||
      !Number.isSafeInteger(chunk.index) || chunk.index < 0 || chunk.index >= chunk.count ||
      !chunk.text.length || chunk.text.length > DELIVERY_CHUNK_CHARS ||
      chunk.index < chunk.count - 1 && chunk.text.length !== DELIVERY_CHUNK_CHARS) return {};
    if (this.rejected.includes(chunk.group)) return {};
    const entry = this.groups.get(chunk.group);
    if (entry && (entry.count !== chunk.count || tradeID && entry.trade && tradeID !== entry.trade)) return {};
    const existing = entry?.chunks.get(chunk.index);
    if (existing) {
      // Independently encrypted deliveries never share a group. Conflicting
      // text under one authenticated group cannot displace the buffered
      // chunk, and the completed group's identity check rejects any wrong
      // assembly — so a genuine retry is never poisoned.
      if (existing.text !== chunk.text) return {};
      return { pending: true };
    }
    // Reserve the complete validated upper bound before retaining any chunk.
    // Interleaved groups cannot consume each other's completion capacity.
    const group = entry ?? this.reserve(chunk);
    if (!group) return { backpressure: true }; // Group budget full: retry this event later.
    group.chunks.set(chunk.index, chunk);
    if (tradeID) group.trade = tradeID;
    if (group.chunks.size === chunk.count) {
      const delivery = assembleDelivery(chunk.group, group.chunks);
      if (!delivery) {
        this.commit(chunk.group);
        this.reject(chunk.group);
        return {};
      }
      // A complete group stays buffered: the caller commits it after its
      // admission succeeds, or retries it when context/storage recovers.
      return { ready: delivery };
    }
    return { pending: true };
  }
  // Commit removes an admitted delivery; its chunks cannot reassemble again.
  commit(group: string) {
    const entry = this.groups.get(group);
    if (entry) { this.reserved -= entry.capacity; this.groups.delete(group); }
  }
  private reject(group: string) {
    this.rejected.push(group);
    if (this.rejected.length > MAX_REJECTED_GROUPS) this.rejected.shift();
  }
  private reserve(chunk: DeliveryChunk): { chunks: Map<number, DeliveryChunk>; capacity: number; count: number; trade?: string } | undefined {
    const capacity = chunk.count * DELIVERY_CHUNK_CHARS;
    if (this.groups.size >= MAX_PENDING_GROUPS || this.reserved + capacity > MAX_PENDING_BYTES) return undefined;
    const entry = { chunks: new Map<number, DeliveryChunk>(), capacity, count: chunk.count };
    this.reserved += capacity;
    this.groups.set(chunk.group, entry);
    return entry;
  }
  groupFor(group: string) { return this.groups.get(group); }
  // Only complete groups are retryable: partial assemblies stay buffered
  // exactly as they are until their missing chunks arrive.
  completeGroups(tradeID?: string): Array<{ group: string; trade: string }> {
    return [...this.groups.entries()]
      .filter(([, entry]) => entry.count !== undefined && entry.chunks.size === entry.count && entry.trade)
      .map(([group, entry]) => ({ group, trade: entry.trade! }))
      .filter(({ trade }) => !tradeID || trade === tradeID);
  }
  pendingTrades(): string[] {
    return [...new Set([...this.groups.values()].flatMap(group => group.trade ? [group.trade] : []))];
  }
  pendingGroups(): Array<{ group: string; trade?: string }> {
    return [...this.groups.entries()].map(([group, entry]) => ({ group, trade: entry.trade }));
  }
  close() { this.groups.clear(); this.reserved = 0; this.rejected.length = 0; }
}

export class DisputeDeliveryStorageError extends Error {}
