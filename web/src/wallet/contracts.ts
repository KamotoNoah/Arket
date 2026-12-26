import {schnorr} from "@noble/curves/secp256k1.js";
import { escrowTree, offerTree } from "./contracts.gen";
import {DEFAULT_ECONOMICS,depositSats,validEconomics,lockRoles,contributionOwner,type LockRole,type TradeEconomics} from "../trade/terms";
import {TradeValidationError,hex,unhex} from "../protocol";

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

// An x-only key must name a curve point, even when the script encoder
// accepts arbitrary bytes. Compare the canonical encodings before decoding.
function contractKey(value:string,...assigned:string[]){
  if (typeof value!=="string" || !/^[0-9a-f]{64}$/.test(value) || assigned.includes(value))
    throw new TradeValidationError("Independent x-only keys required.");
  try { schnorr.utils.lift_x(BigInt("0x"+value)); }
  catch { throw new TradeValidationError("Invalid escrow signing key."); }
  return unhex(value);
}

export function escrowContract(binding: EscrowBinding) {
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  if (!binding || !uuid.test(binding.tradeID) || !uuid.test(binding.generation) ||
    !lockRoles.includes(binding.role) ||
    !["buyer","seller"].includes(binding.maker) || !["buyer","seller"].includes(binding.owner) ||
    binding.owner!==contributionOwner(binding.role,binding.maker) ||
    !Number.isSafeInteger(binding.delaySeconds) || binding.delaySeconds < 512 || binding.delaySeconds > 65535*512 || binding.delaySeconds%512)
    throw new Error("Recovery exit contract binding is incomplete.");
  const {keys,penaltyAt,paired} = binding, delay = { type: "seconds" as const, value: BigInt(binding.delaySeconds) };
  const operator=contractKey(keys.operator),arbiter=contractKey(keys.arbiter,keys.operator);
  if (binding.role === "maker_bond" && paired===undefined) {
    if (penaltyAt===undefined || !Number.isSafeInteger(penaltyAt) || penaltyAt<500000000 || penaltyAt>0xffffffff)
      throw new TradeValidationError("Invalid publication bond timelock.");
    return offerTree(contractKey(keys[binding.maker],keys.arbiter,keys.operator),arbiter,operator,delay,BigInt(penaltyAt));
  }
  if (penaltyAt!==undefined || paired!==undefined && (paired!==true || binding.role!=="maker_bond"))
    throw new TradeValidationError("Unexpected escrow pairing or timelock.");
  const buyer=contractKey(keys.buyer,keys.arbiter,keys.operator);
  const seller=contractKey(keys.seller,keys.buyer,keys.arbiter,keys.operator);
  return escrowTree(buyer,seller,arbiter,operator,delay);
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
