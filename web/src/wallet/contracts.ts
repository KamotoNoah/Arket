import {
  CLTVMultisigTapscript,
  CSVMultisigTapscript,
  MultisigTapscript,
  VtxoScript,
  type RelativeTimelock,
} from "@arkade-os/sdk";

import {hex,unhex} from "../protocol";

// Policy composition only. Tree construction, scripts and signatures stay in the SDK.
// The delay/operator must come from a pinned, verified test-network configuration
// before these contracts can be funded. No live defaults are inferred here.
export function escrowScript(
  buyer: Uint8Array,
  seller: Uint8Array,
  arbiter: Uint8Array,
  operator: Uint8Array,
  delay: RelativeTimelock,
): VtxoScript {
  unique([buyer, seller, arbiter, operator]);
  const pairs = [
    [seller, arbiter],
    [buyer, arbiter],
    [buyer, seller],
  ];
  return new VtxoScript([
    ...pairs.map(
      (pair) =>
        MultisigTapscript.encode({ pubkeys: [...pair, operator] }).script,
    ),
    ...pairs.map(
      (pair) =>
        CSVMultisigTapscript.encode({ pubkeys: pair, timelock: delay }).script,
    ),
  ]);
}
export function makerBondScript(
  maker: Uint8Array,
  arbiter: Uint8Array,
  operator: Uint8Array,
  delay: RelativeTimelock,
  penaltyAt?: number,
): VtxoScript {
  unique([maker, arbiter, operator]);
  if(penaltyAt!==undefined&&(!Number.isSafeInteger(penaltyAt)||penaltyAt<500000000||penaltyAt>0xffffffff))throw new Error("Invalid publication bond timelock.");
  return new VtxoScript([
    MultisigTapscript.encode({ pubkeys: [maker, arbiter, operator] }).script,
    CSVMultisigTapscript.encode({ pubkeys: [maker, arbiter], timelock: delay })
      .script,
    ...(penaltyAt===undefined?[]:[CLTVMultisigTapscript.encode({pubkeys:[arbiter,operator],absoluteTimelock:BigInt(penaltyAt)}).script]),
  ]);
}
function unique(keys: Uint8Array[]) {
  if (
    keys.some((key) => key.length !== 32) ||
    new Set(keys.map((key) => Array.from(key).join(","))).size !== keys.length
  )
    throw new Error("Independent x-only keys required.");
}

export type EscrowBinding = {
  paired?: true;
  penaltyAt?: number;
  tradeID: string;
  generation: string;
  role: "maker_bond" | "taker_bond" | "principal";
  maker: "buyer" | "seller";
  owner: "buyer" | "seller";
  keys: Record<"buyer" | "seller" | "arbiter" | "operator", string>;
  delaySeconds: number;
};
export type EscrowExitRequest = { binding: EscrowBinding; txid: string; vout: number; value: number; holder?:string };

const bytes = (value: string) => {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("Recovery exit has an invalid participant key.");
  return unhex(value);
};
export function escrowContract(binding: EscrowBinding) {
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  if (!binding || !uuid.test(binding.tradeID) || !uuid.test(binding.generation) ||
    !["maker_bond","taker_bond","principal"].includes(binding.role) ||
    !["buyer","seller"].includes(binding.maker) || !["buyer","seller"].includes(binding.owner) ||
    binding.role==="maker_bond" && binding.owner!==binding.maker ||
    !Number.isSafeInteger(binding.delaySeconds) || binding.delaySeconds < 512 || binding.delaySeconds > 65535*512 || binding.delaySeconds%512)
    throw new Error("Recovery exit contract binding is incomplete.");
  const keys = binding.keys, delay = { type: "seconds" as const, value: BigInt(binding.delaySeconds) };
  return binding.role === "maker_bond" && !binding.paired
    ? makerBondScript(bytes(keys[binding.maker]),bytes(keys.arbiter),bytes(keys.operator),delay,binding.penaltyAt)
    : escrowScript(bytes(keys.buyer),bytes(keys.seller),bytes(keys.arbiter),bytes(keys.operator),delay);
}

export function escrowOutput(request: EscrowExitRequest) {
  const { binding, txid, vout, value } = request, script = hex(escrowContract(binding).pkScript);
  if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isInteger(vout) || vout<0 || vout>0xffffffff ||
    !Number.isSafeInteger(value) || (binding.role==="principal" ? value<22000 || value>5000000 : value<1100||value>250000))
    throw new Error("Recovery exit output is outside the trade policy.");
  return script;
}
