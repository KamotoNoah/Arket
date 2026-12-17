import { nativeOnionWebSocket } from "./tor-capability";
import { SimplePool } from "nostr-tools/pool";
import { normalizeURL } from "nostr-tools/utils";

export const onionHost = (host: string) => /^[a-z2-7]{56}\.onion$/.test(host);
export const onionWebSocket = (url: URL) => url.protocol === "ws:" && onionHost(url.hostname);
export const onionRelayRoundTrip = 15000;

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
