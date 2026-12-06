import {arkadeLnurl,bootstrapReceiver,type LnurlWallet} from "@arkade-os/lnurl-client/arkade";
import {createLnurlClient} from "@arkade-os/lnurl-client";
import {lightningRange} from "./lnurl-payer";
import {lightningInvoice} from "./invoice";
import {WalletRefusal} from "./types";

import {NETWORK} from "../deployment";

const baseUrl=NETWORK==="mainnet"?"https://lnurl.arkade.sh":"https://lnurl.mutinynet.arkade.sh";
const domain=NETWORK==="mainnet"?"arkade.money":"lnurl.mutinynet.arkade.sh";
async function openReceiver(wallet:LnurlWallet,signal:AbortSignal){
  const client=createLnurlClient({baseUrl,fetchImpl:(input,init)=>{
    const origin=new URL(input).origin;
    if(origin!==baseUrl&&origin!==`https://${domain}`)throw new Error("Unexpected Lightning receiver host.");
    return fetch(input,{...init,signal:AbortSignal.any([signal,AbortSignal.timeout(30000),...(init?.signal?[init.signal]:[])]),
      redirect:"error",credentials:"omit",referrerPolicy:"no-referrer"});
  }});
  const facade=arkadeLnurl({wallet,baseUrl,domain,client});
  const bootstrap=await bootstrapReceiver(facade,{autoClaimNameless:true,refresh:true,signal});
  if(bootstrap.kind!=="ready")throw new WalletRefusal("Arkade Money could not register a Lightning receiver for this wallet.");
  return {client,receiver:bootstrap.receiver};
}
export async function receiverLnurl(wallet:LnurlWallet,signal:AbortSignal){
  return (await openReceiver(wallet,signal)).receiver.lnurl;
}
export async function createReceiverInvoice(wallet:LnurlWallet,amount:number,signal:AbortSignal){
  const {client,receiver}=await openReceiver(wallet,signal);
  const request=await receiver.payRequest();
  const {min,max,option}=lightningRange(request);
  if(amount<min||amount>max)throw new WalletRefusal(`Choose a Lightning amount between ${min} and ${max} sats.`);
  const result=await client.requestInvoice(request,{amountSat:amount,paymentOption:option});
  if(result.kind!=="bolt11"||(result.paymentOption&&result.paymentOption!==option))throw new Error("Unexpected Lightning route.");
  const facts=lightningInvoice(result.pr);
  if(facts.amountSats!==amount||facts.expiresAt*1000<=Date.now())throw new Error("Invalid invoice amount or expiry.");
  const net=result.paymentQuote?.receive;
  const expectedAmount=net?.unit==="msat"?Number(net.amount)/1000:undefined;
  return {id:"lnurl:"+facts.paymentHash,invoice:result.pr,expiresAt:facts.expiresAt,
    expectedAmount:expectedAmount!==undefined&&Number.isSafeInteger(expectedAmount)&&expectedAmount>0&&expectedAmount<=amount?expectedAmount:undefined,
    verify:result.verify?()=>client.pollVerify(result.verify!,{expect:{pr:result.pr},signal,intervalMs:5000,timeoutMs:Math.max(1,facts.expiresAt*1000-Date.now())}):undefined};
}
