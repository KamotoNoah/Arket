import {VtxoScript} from "@arkade-os/sdk";
import {pairingTree,type PairingBinding} from "./offline-pairing-contract";
import {schnorr} from "@noble/curves/secp256k1.js";
import { escrowTree, offerTree } from "./contracts.gen";
import {DEFAULT_ECONOMICS,depositSats,validEconomics,lockRoles,contributionOwner,type LockRole,type TradeEconomics} from "../trade/terms";
import {TradeValidationError,hex,unhex} from "../protocol";

export type EscrowBinding = {
  economics?: TradeEconomics;
  paired?: true;
  pairing?: PairingBinding;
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

// Only share the public tree for an exact binding. The SDK exposes mutable
// byte arrays, so signing callers always get a fresh contract. Neither amounts
// nor evidence that an output actually exists belong in this cache.
const trees=new Map<string,ReturnType<typeof escrowTree>>();
export function clearEscrowTrees(){trees.clear();}
function contract(binding: EscrowBinding,reuse:boolean) {
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  if (!binding || typeof binding.tradeID!=="string" || !uuid.test(binding.tradeID) ||
    typeof binding.generation!=="string" || !uuid.test(binding.generation) ||
    !lockRoles.includes(binding.role) ||
    !["buyer","seller"].includes(binding.maker) || !["buyer","seller"].includes(binding.owner) ||
    binding.owner!==contributionOwner(binding.role,binding.maker) ||
    !Number.isSafeInteger(binding.delaySeconds) || binding.delaySeconds < 512 || binding.delaySeconds > 65535*512 || binding.delaySeconds%512)
    throw new Error("Recovery exit contract binding is incomplete.");
  const {keys,penaltyAt,paired} = binding, delay = { type: "seconds" as const, value: BigInt(binding.delaySeconds) };
  const unpaired=binding.role==="maker_bond"&&paired===undefined;
  if (unpaired) {
    if (penaltyAt===undefined || !Number.isSafeInteger(penaltyAt) || penaltyAt<500000000 || penaltyAt>0xffffffff)
      throw new TradeValidationError("Invalid publication bond timelock.");
  } else if (penaltyAt!==undefined || paired!==undefined && (paired!==true || binding.role!=="maker_bond"))
    throw new TradeValidationError("Unexpected escrow pairing or timelock.");
  const signers=[keys.buyer,keys.seller,keys.arbiter,keys.operator];
  const key=reuse&&signers.every(k=>typeof k==="string"&&k.length<=64)
    ?JSON.stringify([binding.tradeID,binding.generation,binding.role,binding.maker,binding.owner,binding.delaySeconds,paired,penaltyAt,binding.pairing,...signers]):undefined;
  const saved=key&&trees.get(key);
  if(saved)return saved;
  const operator=contractKey(keys.operator),arbiter=contractKey(keys.arbiter,keys.operator);
  let tree=unpaired
    ?offerTree(contractKey(keys[binding.maker],keys.arbiter,keys.operator),arbiter,operator,delay,BigInt(penaltyAt!))
    :escrowTree(contractKey(keys.buyer,keys.arbiter,keys.operator),contractKey(keys.seller,keys.buyer,keys.arbiter,keys.operator),arbiter,operator,delay);
  if(binding.pairing){
    if(!unpaired||(binding.pairing.maximum==="0")!==(binding.maker==="buyer")||binding.pairing.joint&&binding.maker!=="buyer")
      throw new TradeValidationError("Automatic funding does not match this deposit.");
    const sale=pairingTree(binding.pairing.owner,keys.arbiter,keys.operator,binding.delaySeconds,binding.pairing.joint);
    tree=new VtxoScript([...tree.scripts,sale.functionByName("fill")!.leafScript]);
  }
  if(key){
    if(trees.size===16)trees.delete(trees.keys().next().value!);
    trees.set(key,tree);
  }
  return tree;
}
export function escrowContract(binding:EscrowBinding){return contract(binding,false);}
export function escrowScript(binding:EscrowBinding){return hex(contract(binding,true).pkScript);}
export function escrowRecipient(binding:EscrowBinding,hrp:string){
  const tree=contract(binding,true);
  return {address:tree.address(hrp,unhex(binding.keys.operator)).encode(),tapTree:tree.encode()};
}

export function escrowOutput(request: EscrowExitRequest) {
  const { binding, txid, vout, value } = request, script = escrowScript(binding);
  if (!validEconomics(binding.economics)) throw new Error("Recovery exit has invalid trade terms.");
  const terms = binding.economics ?? DEFAULT_ECONOMICS;
  const includesSale=binding.owner==="seller"&&(binding.role==="taker_bond"||binding.paired);
  const bound = (sats:number) => Number(depositSats(BigInt(sats),terms))+(includesSale?sats:0);
  if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isInteger(vout) || vout<0 || vout>0xffffffff ||
    !Number.isSafeInteger(value) || value<bound(terms.minSats) || value>bound(terms.maxSats))
    throw new Error("Recovery exit output is outside the trade policy.");
  return script;
}
