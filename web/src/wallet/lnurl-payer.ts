import {createLnurlClient,type PayRequest} from "@arkade-os/lnurl-client";
import {decode} from "light-bolt11-decoder";
import {sha256} from "@noble/hashes/sha2.js";
import {bytesToHex} from "@noble/hashes/utils.js";
import {CHAIN} from "../deployment";
import {lightningInvoice} from "./invoice";

export const payer=createLnurlClient({fetchImpl:(input,init)=>{
  const url=new URL(input);
  if(url.protocol!=="https:"||url.username||url.password)throw new Error("Use an HTTPS Lightning address.");
  return fetch(url,{...init,credentials:"omit",referrerPolicy:"no-referrer",redirect:"error",signal:AbortSignal.timeout(15000)});
}});

function range(request:PayRequest,rail:"arkade"|"lightning"){
  const options=request.paymentOptions;
  const asset=`${rail==="arkade"?"arkade":"bolt11"}:${CHAIN.sdk}/slip44:${CHAIN.sdk==="bitcoin"?0:1}`;
  const option=options?.find(row=>row.type===rail&&row.asset===undefined&&row.available!==false&&
    (row.caip19Id===undefined||row.caip19Id===asset)&&
    (rail==="lightning"||row.unit===undefined&&row.provider===undefined));
  if(!option&&(options!==undefined||rail==="arkade"))return;
  if(option&&(typeof option.id!=="string"||!option.id||options!.filter(row=>row.id===option.id).length!==1))return;
  const min=Math.max(330,Math.ceil((option?.minSendable??request.minSendable)/1000));
  const max=Math.floor((option?.maxSendable??request.maxSendable)/1000);
  if(!Number.isSafeInteger(min)||!Number.isSafeInteger(max)||min>max)return;
  return {min,max,option:option?.id};
}

export function lightningRange(request:PayRequest){
  const limits=range(request,"lightning");
  if(!limits)throw new Error("This recipient does not offer Lightning.");
  return limits;
}

export function paymentRanges(request:PayRequest,allowArk:boolean){
  const ark=allowArk?range(request,"arkade"):undefined,lightning=range(request,"lightning");
  if(!ark&&!lightning)throw new Error("No compatible payment method.");
  return {ark,lightning};
}

async function callback(request:PayRequest,amount:number,rail:"arkade"|"lightning"){
  const limits=range(request,rail);
  if(!limits||!Number.isSafeInteger(amount)||amount<limits.min||amount>limits.max)throw new Error("Amount outside the recipient’s range.");
  const url=new URL(request.callback);
  if(url.hash||["amount","paymentOption","unit","receiveAmount","receiveUnit"].some(key=>url.searchParams.has(key)))
    throw new Error("Ambiguous payment request.");
  const reply=await payer.requestInvoice(request,{amountSat:amount,paymentOption:limits.option});
  return {reply,option:limits.option};
}

export async function recipientArk(request:PayRequest,amount:number){
  const {reply,option}=await callback(request,amount,"arkade");
  if(reply.kind!=="destination"||reply.paymentOption!==option||!reply.paymentDestination||
    reply.paymentDestinationTag!==undefined||reply.paymentQuote!==undefined||reply.provider!==undefined||
    reply.expiresAt!==undefined&&(!Number.isSafeInteger(reply.expiresAt)||reply.expiresAt*1000<=Date.now()))
    throw new Error("Invalid direct Ark payment.");
  // The wallet's existing destination parser checks the address, provider and
  // network, and binds any BIP21 amount to the sats entered by the sender.
  return {address:reply.paymentDestination,uri:reply.paymentURI,amount:String(amount),expiresAt:reply.expiresAt};
}

export async function recipientInvoice(request:PayRequest,amount:number){
  const {reply,option}=await callback(request,amount,"lightning");
  if(reply.kind!=="bolt11"||(reply.paymentOption!==undefined&&option!==undefined&&reply.paymentOption!==option)||
    lightningInvoice(reply.pr).amountSats!==amount)throw new Error("The invoice differs from the requested payment.");
  // The decoder supports BOLT11 tag 23 at runtime; its section union omits it.
  const sections:readonly {name:string;value?:unknown}[]=decode(reply.pr).sections;
  const commitment=sections.find(section=>section.name==="description_hash");
  if(commitment?.value!==bytesToHex(sha256(new TextEncoder().encode(request.metadata))))throw new Error("The invoice does not match the recipient metadata.");
  return reply.pr;
}
