import {createLnurlClient,type PayRequest} from "@arkade-os/lnurl-client";
import {decode} from "light-bolt11-decoder";
import {sha256} from "@noble/hashes/sha2.js";
import {bytesToHex} from "@noble/hashes/utils.js";
import {lightningInvoice} from "./invoice";

export const payer=createLnurlClient({fetchImpl:(input,init)=>{
  const url=new URL(input);
  if(url.protocol!=="https:"||url.username||url.password)throw new Error("Use an HTTPS Lightning address.");
  return fetch(url,{...init,credentials:"omit",referrerPolicy:"no-referrer",redirect:"error",signal:AbortSignal.timeout(15000)});
}});

export function lightningRange(request:PayRequest){
  const option=request.paymentOptions?.find(row=>row.type==="lightning"&&!row.asset&&row.available!==false);
  if(request.paymentOptions&&!option)throw new Error("This recipient does not offer Lightning.");
  const min=Math.max(330,Math.ceil((option?.minSendable??request.minSendable)/1000));
  const max=Math.floor((option?.maxSendable??request.maxSendable)/1000);
  if(!Number.isSafeInteger(min)||!Number.isSafeInteger(max)||min>max)throw new Error("This recipient has no supported whole-sat amount.");
  return {min,max,option:option?.id};
}

export async function recipientInvoice(request:PayRequest,amount:number){
  const {min,max,option}=lightningRange(request);
  if(!Number.isSafeInteger(amount)||amount<min||amount>max)throw new Error("Amount outside the recipient’s range.");
  const reply=await payer.requestInvoice(request,{amountSat:amount,paymentOption:option});
  if(reply.kind!=="bolt11"||(reply.paymentOption!==undefined&&option!==undefined&&reply.paymentOption!==option)||
    lightningInvoice(reply.pr).amountSats!==amount)throw new Error("The invoice differs from the requested payment.");
  // The decoder supports BOLT11 tag 23 at runtime; its section union omits it.
  const sections:readonly {name:string;value?:unknown}[]=decode(reply.pr).sections;
  const commitment=sections.find(section=>section.name==="description_hash");
  if(commitment?.value!==bytesToHex(sha256(new TextEncoder().encode(request.metadata))))throw new Error("The invoice does not match the recipient metadata.");
  return reply.pr;
}
