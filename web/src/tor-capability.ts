// Installed shells signal that their proxy is active. The page gives the
// dedicated wallet worker the same capability at construction.
const shell = globalThis as { arketTorRoute?: true; arketTorOnions?: true };
const worker = typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope;
export const nativeTor = import.meta.env?.MODE === "native" &&
  (worker ? self.name === "arket-wallet-tor" || self.name === "arket-wallet-tor-onion" : shell.arketTorRoute === true);
export const nativeOnionWebSocket = nativeTor &&
  (worker ? self.name === "arket-wallet-tor-onion" : shell.arketTorOnions === true);
