// The Linux shell sets this flag only after applying its own Tor proxy.
// The wallet passes the same capability to its dedicated worker by name.
export const nativeOnionWebSocket = import.meta.env?.MODE === "native" &&
  ((globalThis as { arketTorOnions?: true }).arketTorOnions === true ||
    (typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope &&
      self.name === "arket-wallet-tor-onion"));
