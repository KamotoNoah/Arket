import { PORTRAIT_COUNT } from "./catalog.mjs";
import { bytesToHex } from "@noble/hashes/utils.js";

const PACK_SHA256 =
  "ccc788695caf010dbabb86d560c83e4e43e732400a3b46156688e619abb3a149";

function parsePack(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 12)
    throw new Error("The portrait pack is truncated.");
  const view = new DataView(buffer);
  if (
    new TextDecoder().decode(buffer.slice(0, 8)) !== "ARKID001" ||
    view.getUint16(10, true) !== 1
  )
    throw new Error("Unsupported portrait pack.");
  const count = view.getUint16(8, true),
    start = 12 + count * 8;
  if (count !== PORTRAIT_COUNT || start > buffer.byteLength)
    throw new Error("The portrait directory is invalid.");
  let previousEnd = start;
  return Array.from({ length: count }, (_, i) => {
    const offset = view.getUint32(12 + i * 8, true),
      length = view.getUint32(16 + i * 8, true);
    if (
      offset !== previousEnd ||
      length < 12 ||
      offset + length > buffer.byteLength
    )
      throw new Error("The portrait pack has invalid boundaries.");
    const image = new Uint8Array(buffer, offset, length);
    if (
      new TextDecoder().decode(image.slice(0, 4)) !== "RIFF" ||
      new TextDecoder().decode(image.slice(8, 12)) !== "WEBP"
    )
      throw new Error("A portrait is not WebP.");
    previousEnd = offset + length;
    if (i === count - 1 && previousEnd !== buffer.byteLength)
      throw new Error("The portrait pack has trailing data.");
    return image;
  });
}
function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
export function createPortraitLoader(url) {
  let pending;
  const cache = new Map();
  async function checked(buffer) {
    const hash = await crypto.subtle.digest("SHA-256", buffer);
    if (bytesToHex(new Uint8Array(hash)) !== PACK_SHA256)
      throw new Error("The portrait library does not match this artwork version.");
    return parsePack(buffer);
  }
  async function loadVerifiedPack() {
    let persisted, cacheKey;
    // Public art only: the key contains the pack URL/hash, never an identifier,
    // name, fingerprint or selected animal. Storage failure must not block art.
    if (globalThis.caches) {
      try {
        persisted = await caches.open("ark-animals-public-art-v1");
        const absolute = new URL(url, location.href);
        absolute.searchParams.set("sha256", PACK_SHA256);
        cacheKey = new Request(absolute.href);
        const saved = await persisted.match(cacheKey);
        if (saved) {
          try {
            if (!saved.ok) throw new Error("Invalid cached response");
            return await checked(await saved.arrayBuffer());
          } catch {
            await persisted.delete(cacheKey);
          }
        }
      } catch {
        persisted = undefined;
      }
    }
    const response = await fetch(url);
    if (!response.ok)
      throw new Error(
        `The portrait library could not load (${response.status}). Try again.`,
      );
    const buffer = await response.arrayBuffer();
    const images = await checked(buffer);
    if (persisted && cacheKey) {
      try {
        await persisted.put(
          cacheKey,
          new Response(buffer.slice(0), {
            headers: { "Content-Type": "application/octet-stream" },
          }),
        );
      } catch {
        /* Quota/private-mode failures leave the verified in-memory pack usable. */
      }
    }
    return images;
  }
  async function load() {
    if (!pending) {
      pending = Promise.resolve().then(loadVerifiedPack);
      const current = pending;
      current.catch(() => {
        if (pending === current) pending = undefined;
      });
    }
    return pending;
  }
  return async (index) => {
    if (!Number.isInteger(index) || index < 0 || index >= PORTRAIT_COUNT)
      throw new Error("Unknown portrait.");
    if (cache.has(index)) return cache.get(index);
    const bytes = (await load())[index];
    const encoded = bytesToBase64(bytes);
    cache.set(index, encoded);
    return encoded;
  };
}
