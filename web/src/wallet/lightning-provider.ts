export function lightningProvider(value: unknown): "registry" | "satora" {
  if (value === undefined || value === "satora") return "satora";
  if (value === "registry") return "registry";
  throw new Error("VITE_ARKET_LIGHTNING_PROVIDER must be registry or satora.");
}

export const newLightningProvider = lightningProvider(import.meta.env?.VITE_ARKET_LIGHTNING_PROVIDER);

export function canStartWalletLightning(networkEnabled: boolean | undefined) {
  return networkEnabled === true;
}
