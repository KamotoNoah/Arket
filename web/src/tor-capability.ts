// Installed shells signal that their proxy is active. The page gives the
// dedicated wallet worker the same capability at construction.
const shell = globalThis as { arketTorRoute?: true };
const worker = typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope;
export const nativeTor = import.meta.env?.MODE === "native" &&
  (worker ? self.name === "arket-wallet-tor" : shell.arketTorRoute === true);
