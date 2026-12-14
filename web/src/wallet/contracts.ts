import type { RelativeTimelock, VtxoScript } from "@arkade-os/sdk";
import { escrowTree, offerTree } from "./contracts.gen";
import {DEFAULT_ECONOMICS,depositSats,validEconomics,lockRoles,contributionOwner,type LockRole,type TradeEconomics} from "../trade/terms";
import {hex,unhex} from "../protocol";

// Bind the compiled policy to the verified deployment and independent trade keys.
export function escrowScript(
  buyer: Uint8Array,
  seller: Uint8Array,
  arbiter: Uint8Array,
  operator: Uint8Array,
  delay: RelativeTimelock,
): VtxoScript {
  unique([buyer, seller, arbiter, operator]);
  return escrowTree(buyer, seller, arbiter, operator, delay);
}
export function makerBondScript(
  maker: Uint8Array,
  arbiter: Uint8Array,
  operator: Uint8Array,
  delay: RelativeTimelock,
  penaltyAt: number,
): VtxoScript {
  unique([maker, arbiter, operator]);
  if (!Number.isSafeInteger(penaltyAt) || penaltyAt < 500000000 || penaltyAt > 0xffffffff)
    throw new Error("Invalid publication bond timelock.");
  return offerTree(maker, arbiter, operator, delay, BigInt(penaltyAt));
}
function unique(keys: Uint8Array[]) {
  if (
    keys.some((key) => key.length !== 32) ||
    new Set(keys.map((key) => Array.from(key).join(","))).size !== keys.length
  )
    throw new Error("Independent x-only keys required.");
}

export type EscrowBinding = {
  economics?: TradeEconomics;
  paired?: true;
  penaltyAt?: number;
  tradeID: string;
  generation: string;
  role: LockRole;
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
    !lockRoles.includes(binding.role) ||
    !["buyer","seller"].includes(binding.maker) || !["buyer","seller"].includes(binding.owner) ||
    binding.owner!==contributionOwner(binding.role,binding.maker) ||
    !Number.isSafeInteger(binding.delaySeconds) || binding.delaySeconds < 512 || binding.delaySeconds > 65535*512 || binding.delaySeconds%512)
    throw new Error("Recovery exit contract binding is incomplete.");
  const keys = binding.keys, delay = { type: "seconds" as const, value: BigInt(binding.delaySeconds) };
  if (binding.role === "maker_bond" && !binding.paired) {
    if (binding.penaltyAt === undefined) throw new Error("Missing publication bond timelock.");
    return makerBondScript(bytes(keys[binding.maker]),bytes(keys.arbiter),bytes(keys.operator),delay,binding.penaltyAt);
  }
  return escrowScript(bytes(keys.buyer),bytes(keys.seller),bytes(keys.arbiter),bytes(keys.operator),delay);
}

export function escrowOutput(request: EscrowExitRequest) {
  const { binding, txid, vout, value } = request, script = hex(escrowContract(binding).pkScript);
  if (!validEconomics(binding.economics)) throw new Error("Recovery exit has invalid trade terms.");
  const terms = binding.economics ?? DEFAULT_ECONOMICS;
  const includesSale=binding.owner==="seller"&&(binding.role==="taker_bond"||binding.paired);
  const bound = (sats:number) => Number(depositSats(BigInt(sats),terms))+(includesSale?sats:0);
  if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isInteger(vout) || vout<0 || vout>0xffffffff ||
    !Number.isSafeInteger(value) || value<bound(terms.minSats) || value>bound(terms.maxSats))
    throw new Error("Recovery exit output is outside the trade policy.");
  return script;
}
