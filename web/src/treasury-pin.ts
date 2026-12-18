// Shared by the browser and native packagers. The coordinator additionally
// decodes the extended public key and checks its network and account depth.
export function validateTreasuryPin(network: "mainnet" | "mutinynet", value: unknown) {
  if (value === undefined) return;
  const branch = typeof value === "string" &&
    /^tr\(\[[0-9a-f]{8}\/86'\/([01])'\/0'\](xpub|tpub)[1-9A-HJ-NP-Za-km-z]+\/0\/\*\)$/.exec(value);
  const [coin, prefix] = network === "mainnet" ? ["0", "xpub"] : ["1", "tpub"];
  if (!branch || branch[1] !== coin || branch[2] !== prefix)
    throw new Error("Invalid public treasury descriptor for the selected network.");
}
