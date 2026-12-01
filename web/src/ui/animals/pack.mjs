import { PORTRAIT_COUNT } from "./catalog.mjs";
import { PACK_SHA256 } from "./asset-version.mjs";

export function parsePack(buffer) {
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
export function createPortraitLoader(
  url,
  fetcher = fetch,
  expectedSha256 = PACK_SHA256,
  { cacheStorage = globalThis.caches } = {},
) {
  let pending;
  const cache = new Map();
  async function checked(buffer) {
    if (expectedSha256) {
      const hash = await crypto.subtle.digest("SHA-256", buffer);
      const hex = [...new Uint8Array(hash)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      if (hex !== expectedSha256)
        throw new Error(
          "The portrait library does not match this artwork version.",
        );
    }
    return parsePack(buffer);
  }
  async function loadVerifiedPack() {
    let persisted, cacheKey;
    // Public art only: the key contains the pack URL/hash, never an identifier,
    // name, fingerprint or selected animal. Storage failure must not block art.
    if (cacheStorage && expectedSha256) {
      try {
        persisted = await cacheStorage.open("ark-animals-public-art-v1");
        const absolute = new URL(
          url,
          globalThis.location?.href || "http://127.0.0.1/",
        );
        absolute.searchParams.set("sha256", expectedSha256);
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
    const response = await fetcher(url);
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
