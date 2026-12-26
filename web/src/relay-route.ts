import { nativeTor } from "./tor-capability";
import { onionTransport, pinnedOnion } from "./release";
import { onionHost, onionWebSocket } from "./relay-url";
import { OnionSocket, type RelayPurpose } from "./onion-socket";
import { AbstractSimplePool } from "nostr-tools/pool";
import type { AbstractRelay } from "nostr-tools/abstract-relay";
import { verifyEvent } from "nostr-tools/pure";
import { normalizeURL } from "nostr-tools/utils";

export const onionRelayRoundTrip = 15000;

// Key by relay instance, since the coordinator and authenticated backups may
// intentionally use separate sockets to the same URL.
const sockets = new WeakMap<AbstractRelay,OnionSocket>();
export function sendRelayFrame(relay:AbstractRelay, text:string, signal?:AbortSignal) {
  return sockets.get(relay)?.write(text,signal) ?? relay.send(text);
}

export class WalletRelayPool extends AbstractSimplePool {
  private retired = new WeakSet<object>();

  constructor(purpose: RelayPurpose = "coordinator", socket = WebSocket) {
    super({
      verifyEvent, maxWaitForConnection:3000, enablePing:false, enableReconnect:false,
      websocketImplementation: nativeTor ? new Proxy(socket, {
        construct: (target, args) => {
          const address = args[0];
          if (new URL(address).protocol === "wss:") return Reflect.construct(target,args);
          // nostr-tools registers the normalized relay before dialing it.
          const relay = this.relays.get(address);
          if (!relay) throw new Error("Missing onion relay.");
          const connection = new OnionSocket(address,purpose);
          sockets.set(relay,connection);
          return connection;
        },
      }) : socket,
    });
  }

  override async ensureRelay(url: string, options?: Parameters<AbstractSimplePool["ensureRelay"]>[1]) {
    // Apply the same verified store selection to live and saved addresses.
    const selected = pinnedOnion ? onionTransport(new URL(url)) : undefined;
    if (pinnedOnion && !selected) throw new Error("No onion route is configured for this relay.");
    const address = normalizeURL(selected?.href ?? url);
    const route = new URL(address);
    const onion = onionHost(route.hostname);
    if (onion) {
      // Saved backup addresses survive a switch to Direct. Block both WS and
      // WSS before constructing a socket, including during background retries.
      const origin = globalThis.location;
      if (!nativeTor && !onionHost(origin?.hostname ?? ""))
        throw new Error("This onion relay requires Tor mode.");
      const sameOnionSite = origin?.protocol === "http:" && origin.host === route.host;
      if (route.protocol === "ws:" && !sameOnionSite && !selected && !(nativeTor && onionWebSocket(route)))
        throw new Error("This onion relay requires Tor mode in the installed app.");
    }
    if (onion || pinnedOnion) {
      options = { ...options, connectionTimeout: Math.max(options?.connectionTimeout ?? 0, 20000) };
    }

    const existing = this.relays.get(address);
    const attempt = super.ensureRelay(address, options);
    const pending = this.relays.get(address);
    if (pending && pending !== existing) {
      // nostr-tools 2.24.1 can arm idle cleanup while unwinding a dead
      // subscription. A stale close must never evict a replacement socket.
      pending.onclose = () => {
        pending.idleTimeout = 0;
        if (this.relays.get(address) === pending) this.relays.delete(address);
      };
    }
    try {
      const relay = await attempt;
      if (onion || pinnedOnion) relay.publishTimeout = onionRelayRoundTrip;
      return relay;
    } catch (error) {
      // The library drops a timed-out connection without closing its socket.
      if (pending && !this.retired.has(pending)) {
        this.retired.add(pending);
        pending.close();
      }
      throw error;
    }
  }
}
