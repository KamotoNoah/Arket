// Build scripts and the pinned startup check run before loading the wallet.
export function parseRelayURL(value: unknown): URL {
  if (typeof value === "string" && /^wss?:\/\/[^/]/.test(value) && !/[\s\\?#]/.test(value)) {
    try {
      const url = new URL(value);
      if (url.hostname && !url.username && !url.password && url.port !== "0") return url;
    } catch { /* Report one error without disclosing the supplied URL. */ }
  }
  throw new Error("Invalid relay URL.");
}

// The relay pool folds repeated slashes and strips a trailing slash when
// choosing a socket. Aliases of that socket do not provide redundancy.
export function relayKey(url: URL): string {
  return url.origin + url.pathname.replace(/\/+/g, "/").replace(/\/$/, "");
}
