import { SimplePool } from "nostr-tools/pool";
import { normalizeURL } from "nostr-tools/utils";

export const onionHost = (host: string) => /^[a-z2-7]{56}\.onion$/.test(host);
export const onionWebSocket = (url: URL) => url.protocol === "ws:" && onionHost(url.hostname);
export const onionRelayRoundTrip = 15000;

// The Linux shell sets this flag only after applying its own Tor proxy.
// The wallet passes the same capability to its dedicated worker by name.
export const nativeOnionWebSocket = import.meta.env?.MODE === "native" &&
  ((globalThis as { arketTorOnions?: true }).arketTorOnions === true ||
    (typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope &&
      self.name === "arket-wallet-tor-onion"));

// An address saved in Tor mode can remain in a wallet opened in Direct mode.
// Stop before constructing a socket, including on background backup retries.
export class WalletRelayPool extends SimplePool {
  override async ensureRelay(url: string, options?: Parameters<SimplePool["ensureRelay"]>[1]) {
    const route = new URL(normalizeURL(url));
    const origin = globalThis.location;
    const sameOnionSite = origin?.protocol === "http:" && origin.host === route.host;
    if (!onionHost(route.hostname)) return super.ensureRelay(url, options);
    if (onionWebSocket(route) && !nativeOnionWebSocket && !sameOnionSite)
      throw new Error("This onion relay requires Tor mode in the Linux app.");
    // Android reaches onion services over WSS. Both transports need time to
    // establish the Tor circuit, including a fresh circuit after reconnect.
    const relay = await super.ensureRelay(url, {
      ...options, connectionTimeout: Math.max(options?.connectionTimeout ?? 0, 20000),
    });
    relay.publishTimeout = onionRelayRoundTrip;
    return relay;
  }
}
