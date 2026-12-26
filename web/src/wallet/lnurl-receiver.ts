import {arkadeLnurl,type LnurlWallet} from "@arkade-os/lnurl-client/arkade";
import {createLnurlClient} from "@arkade-os/lnurl-client";
import {lightningRange} from "./lnurl-payer";
import {lightningInvoice} from "./invoice";
import {WalletRefusal} from "./types";

import {NETWORK} from "../deployment";

const baseUrl=NETWORK==="mainnet"?"https://lnurl.arkade.sh":"https://lnurl.mutinynet.arkade.sh";
const domain=NETWORK==="mainnet"?"arkade.money":"lnurl.mutinynet.arkade.sh";
function receiverClient(signal:AbortSignal){
  return createLnurlClient({baseUrl,fetchImpl:(input,init)=>{
    const origin=new URL(input).origin;
    if(origin!==baseUrl&&origin!==`https://${domain}`)throw new Error("Unexpected Lightning receiver host.");
    return fetch(input,{...init,signal:AbortSignal.any([signal,AbortSignal.timeout(30000),...(init?.signal?[init.signal]:[])]),
      redirect:"error",credentials:"omit",referrerPolicy:"no-referrer"});
  }});
}

// Fetch only the authenticated address list. No claims, signed updates or
// payment requests until Receive is opened. Failure leaves the normal path intact.
export function precheckReceiver(wallet:LnurlWallet,signal:AbortSignal){
  const facade=arkadeLnurl({wallet,baseUrl,domain,client:receiverClient(signal)});
  return {wallet,at:performance.now(),addresses:facade.addresses().catch(()=>undefined)};
}
type Precheck=ReturnType<typeof precheckReceiver>;
async function openReceiver(wallet:LnurlWallet,signal:AbortSignal,precheck?:Precheck){
  const client=receiverClient(signal);
  if(precheck?.wallet===wallet&&performance.now()-precheck.at<120000){
    const list=client.listAddresses;
    client.listAddresses=async token=>{
      const rows=await precheck.addresses;
      // Another device may have registered since unlock. Never claim from a cached absence.
      return rows?.some(row=>row.status==="active")?rows:list(token);
    };
  }
  const facade=arkadeLnurl({wallet,baseUrl,domain,client});
  // Existing receivers need a binding check, but never the domain's naming options.
  const receiver=await facade.owned({refresh:true,signal});
  if(receiver)return {client,receiver};
  const capabilities=await facade.capabilities();
  if(capabilities.requireApiKey||!capabilities.allocationModes.includes("session"))
    throw new WalletRefusal("Arkade Money could not register a Lightning receiver for this wallet.");
  return {client,receiver:await facade.claim({nameless:true},{signal})};
}
export async function receiverLnurl(wallet:LnurlWallet,signal:AbortSignal,precheck?:Precheck){
  return (await openReceiver(wallet,signal,precheck)).receiver.lnurl;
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
