// Build scripts and the pinned startup check run before loading the wallet.
export function parseRelayURL(value: unknown): URL {
  if (typeof value !== "string") throw new Error("Invalid relay URL.");
  const authority = /^wss?:\/\/([^/]+)/.exec(value)?.[1];
  if (authority && !authority.includes("@") && !authority.endsWith(":") &&
      !/[\s\x00-\x1f\x7f\\?#]|%(?![0-9a-f]{2})/i.test(value)) {
    try {
      const url = new URL(value);
      if (url.hostname && url.port !== "0") return url;
    } catch { /* Report one error without disclosing the supplied URL. */ }
  }
  throw new Error("Invalid relay URL.");
}

// The relay pool folds repeated slashes and strips a trailing slash when
// choosing a socket. Aliases of that socket do not provide redundancy.
export function relayKey(url: URL): string {
  return url.origin.replace(/\.(?=:|$)/, "") + url.pathname.replace(/\/+/g, "/").replace(/\/$/, "");
}

export const onionHost = (host: string) => /\.onion\.*$/.test(host);
// Keep the pre-install Node checks and the browser on the same v3 format.
// Node has built-in SHA3; the web build supplies its existing hash library.
export function validOnionHost(host: string, sha3: (data: Uint8Array) => Uint8Array): boolean {
  if (!/^[a-z2-7]{56}\.onion$/.test(host)) return false;
  const bytes = new Uint8Array(35);
  let buffer = 0, bits = 0, index = 0;
  for (const char of host.slice(0, 56)) {
    buffer = (buffer << 5) | "abcdefghijklmnopqrstuvwxyz234567".indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = buffer >>> bits;
    }
  }
  if (bytes[34] !== 3) return false;
  const prefix = new TextEncoder().encode(".onion checksum");
  const checksum = sha3(new Uint8Array([...prefix, ...bytes.subarray(0, 32), 3]));
  return bytes[32] === checksum[0] && bytes[33] === checksum[1];
}

// A twin belongs to relays[i]. It cannot create another recovery replica or
// turn a public WSS address into a fallback for an onion browser.
export function onionRelayURLs(relays: string[], twins: unknown, validHost: (host:string) => boolean): URL[] {
  if (twins === undefined) return [];
  const invalid = "The coordinator has invalid onion relay routes.";
  if (!Array.isArray(twins) || twins.length > 3 || twins.length > relays.length) throw new Error(invalid);
  for (const raw of relays) {
    if (raw === "/relay") continue;
    const direct = parseRelayURL(raw);
    if (direct.protocol !== "wss:" || onionHost(direct.hostname)) throw new Error(invalid);
  }
  const seen = new Set<string>();
  return twins.map(raw => {
    const url = parseRelayURL(raw);
    const key = relayKey(url);
    if (url.protocol !== "ws:" || !validHost(url.hostname) || url.href.length > 512 ||
        (raw !== url.href && raw + "/" !== url.href) || seen.has(key)) throw new Error(invalid);
    seen.add(key);
    return url;
  });
}
// Shared by the startup bridge and worker without loading the socket implementation.
export const onionWebSocket = (url: URL) =>
  url.protocol === "ws:" && /^[a-z2-7]{56}\.onion$/.test(url.hostname);
export const loopbackHost = (host: string) => /(?:^|\.)localhost\.?$|^127\.(?:\d+\.){2}\d+$|^\[::(?:1|ffff:7f[0-9a-f]{2}:[0-9a-f]+)\]$/.test(host);

// Packaging knows the public descriptor before it necessarily knows the
// browser origin. Startup also resolves /relay and checks the resulting socket.
export function webRelayURLs(
  {relays, expirationRelays}: {relays: unknown; expirationRelays?: unknown},
  {origin, local = false}: {origin?: string; local?: boolean} = {},
): URL[] {
  const invalid = "The coordinator has invalid relay routes.";
  if (!Array.isArray(relays) || !relays.length || relays.length > 3) throw new Error(invalid);
  if (expirationRelays !== undefined && (!Array.isArray(expirationRelays) ||
      expirationRelays.length > relays.length || new Set(expirationRelays).size !== expirationRelays.length ||
      expirationRelays.some(url => !relays.includes(url)))) throw new Error(invalid);
  const site = origin ? new URL(origin.replace(/^http/, "ws")) : undefined;
  const seen = new Set<string>();
  const urls: URL[] = [];
  for (const raw of relays) {
    const url = raw === "/relay" ? site && new URL(raw, site) : parseRelayURL(raw);
    const key = url ? relayKey(url) : "/relay";
    if (seen.has(key)) throw new Error(invalid);
    seen.add(key);
    if (!url) continue;
    if (url.protocol !== "wss:" && !(local && loopbackHost(url.hostname))) throw new Error(invalid);
    urls.push(url);
  }
  if (site && !urls.some(url => onionHost(url.hostname) === onionHost(site.hostname)))
    throw new Error("No coordinator relay is configured for this connection.");
  return urls;
}
