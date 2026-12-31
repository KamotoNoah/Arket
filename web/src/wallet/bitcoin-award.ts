import {deriveDescriptorLeafPubKey,getNetwork,parseHDDescriptor,type MnemonicIdentity} from "@arkade-os/sdk";
import {p2tr} from "@scure/btc-signer";
import {unhex} from "../protocol";

type Network="bitcoin"|"mutinynet";

// The Ark receiving contract already has a fresh BIP86 child for this
// trade. The Bitcoin award uses the same key without the Ark script tree.
export function tradeBitcoinAddress(payoutKey:string,network:Network){
  return p2tr(unhex(payoutKey),undefined,getNetwork(network)).address!;
}

// Keep the descriptor, account key and receive index out of public terms.
// Show a path only after matching the actual signed award to this wallet.
export async function bitcoinAwardPath(identity:MnemonicIdentity,descriptor:string|undefined,address:string,network:Network){
  const base=`86'/${network==="bitcoin"?0:1}'/0'`;
  const matches=(key:Uint8Array)=>p2tr(key,undefined,getNetwork(network)).address===address;
  const hd=descriptor&&parseHDDescriptor(descriptor);
  if(descriptor&&hd&&hd.basePath===base&&/^0\/\d+$/.test(hd.derivationPath)&&identity.ownsDescriptor(descriptor)&&
      matches(deriveDescriptorLeafPubKey(descriptor)))return `m/${base}/${hd.derivationPath}`;
  // Awards signed before per-trade destinations used the first address.
  if(matches(await identity.xOnlyPublicKey()))return `m/${base}/0/0`;
}
