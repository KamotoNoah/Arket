import { nativeOnionWebSocket, nativeTor } from "./tor-capability";
import { SimplePool } from "nostr-tools/pool";
import { normalizeURL } from "nostr-tools/utils";

export const onionHost = (host: string) => /\.onion\.?$/.test(host);
export const onionWebSocket = (url: URL) => url.protocol === "ws:" && /^[a-z2-7]{56}\.onion$/.test(url.hostname);
export const onionRelayRoundTrip = 15000;

export class WalletRelayPool extends SimplePool {
  private retired = new WeakSet<object>();

  override async ensureRelay(url: string, options?: Parameters<SimplePool["ensureRelay"]>[1]) {
    const address = normalizeURL(url);
    const route = new URL(address);
    const onion = onionHost(route.hostname);
    if (onion) {
      // Saved backup addresses survive a switch to Direct. Block both WS and
      // WSS before constructing a socket, including during background retries.
      const origin = globalThis.location;
      if (!nativeTor && !onionHost(origin?.hostname ?? ""))
        throw new Error("This onion relay requires Tor mode.");
      const sameOnionSite = origin?.protocol === "http:" && origin.host === route.host;
      if (route.protocol === "ws:" && !nativeOnionWebSocket && !sameOnionSite)
        throw new Error("This onion relay requires Tor mode in the Linux app.");
      options = { ...options, connectionTimeout: Math.max(options?.connectionTimeout ?? 0, 20000) };
    }

    // nostr-tools 2.24.1 drops a timed-out relay without closing its socket.
    // Close the original attempt once, even if callers shared the handshake.
    const attempt = super.ensureRelay(address, options);
    const pending = this.relays.get(address);
    try {
      const relay = await attempt;
      if (onion) relay.publishTimeout = onionRelayRoundTrip;
      return relay;
    } catch (error) {
      if (pending && !this.retired.has(pending)) {
        this.retired.add(pending);
        pending.onclose = null; // A newer connection may own the pool entry.
        pending.close();
      }
      throw error;
    }
  }
}
