import {decode} from "light-bolt11-decoder";
import type {InvoiceFacts} from "@arkade-os/swap";

import { NETWORK } from "../deployment";

export function lightningInvoice(raw:string):InvoiceFacts {
  if(typeof raw!=="string" || raw.length>12000) throw new Error("Invalid Lightning invoice.");
  const invoice=decode(raw);
  const values=invoice.sections;
  const network=values.find(section=>section.name==="coin_network");
  const amount=values.find(section=>section.name==="amount");
  const hash=values.find(section=>section.name==="payment_hash");
  const timestamp=values.find(section=>section.name==="timestamp");
  const expiry=values.find(section=>section.name==="expiry");
  if(network?.name!=="coin_network" || network.value?.bech32!==(NETWORK==="mainnet"?"bc":"tbs") ||
    amount?.name!=="amount" || !/^[1-9][0-9]*$/.test(amount.value) || BigInt(amount.value)%1000n ||
    hash?.name!=="payment_hash" || !/^[0-9a-f]{64}$/.test(hash.value) || timestamp?.name!=="timestamp")
    throw new Error("Use a Lightning invoice on your wallet’s network with a whole-sat amount.");
  const sats=Number(BigInt(amount.value)/1000n),expiresAt=timestamp.value+(expiry?.name==="expiry"?expiry.value:3600);
  if(!Number.isSafeInteger(sats) || sats<330 || sats>2_100_000_000_000_000 || !Number.isSafeInteger(expiresAt))
    throw new Error("Invalid Lightning invoice amount or expiry.");
  return {raw,paymentHash:hash.value,amountSats:sats,expiresAt};
}
