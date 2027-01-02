import {arkadeLnurl} from "@arkade-os/lnurl-client/arkade";
import type {Wallet} from "@arkade-os/sdk";
import {createLnurlClient,type AddressListEntry,type AmountObject,type PaymentQuote} from "@arkade-os/lnurl-client";
import {lightningRange} from "./lnurl-payer";
import {lightningInvoice} from "./invoice";
import {WalletRefusal} from "./types";

import {NETWORK} from "../deployment";

const baseUrl=NETWORK==="mainnet"?"https://lnurl.arkade.sh":"https://lnurl.mutinynet.arkade.sh";
const domain=NETWORK==="mainnet"?"arkade.money":"lnurl.mutinynet.arkade.sh";
function receiverClient(signal:AbortSignal,readOnly=false){
  return createLnurlClient({baseUrl,fetchImpl:(input,init)=>{
    if(readOnly && (init?.method??"GET")!=="GET")throw new Error("Open Receive to update your Lightning address.");
    const origin=new URL(input).origin;
    if(origin!==baseUrl&&origin!==`https://${domain}`)throw new Error("Unexpected Lightning receiver host.");
    return fetch(input,{...init,signal:AbortSignal.any([signal,AbortSignal.timeout(30000),...(init?.signal?[init.signal]:[])]),
      redirect:"error",credentials:"omit",referrerPolicy:"no-referrer"});
  }});
}

export type ReceiverLink={url:string;invalidate:()=>void};
// An offline deposit address applies only to a Bitcoin QR chosen explicitly.
type LnurlWallet=Pick<Wallet,"identity"|"getAddress"|"ownBoardingAddress">;

// One binding per unlocked wallet. Fixed invoices reuse the registration,
// never the invoice, amount, payment request or quote.
export function receiverLinks(lifetime:AbortSignal){
  let cached:ReturnType<typeof bind>|undefined;
  function bind(wallet:LnurlWallet,arkadeAddress:string,boardingAddress:string){
    const at=Date.now();
    let rows:AddressListEntry[]|undefined;
    let warm:Promise<ReceiverLink|undefined>|undefined,link:Promise<ReceiverLink>|undefined;
    async function lookup(readOnly:boolean){
      const signal=AbortSignal.any([lifetime,AbortSignal.timeout(readOnly?10000:30000)]);
      const client=receiverClient(signal,readOnly),list=client.listAddresses;
      client.listAddresses=async token=>{
        // Reuse a recent list for explicit repair, never a cached absence.
        const recent=rows;
        rows=undefined;
        if(recent?.some(row=>row.domain.toLowerCase()===domain&&row.status==="active")&&Date.now()-at<120_000)return recent;
        const addresses=await list(token);
        if(readOnly)rows=addresses;
        return addresses;
      };
      const facade=arkadeLnurl({identity:wallet.identity,arkadeAddress,boardingAddress,baseUrl,domain,client});
      let receiver=await facade.owned({refresh:true,signal});
      rows=undefined;
      if(!receiver){
        if(readOnly)throw new Error("No active receiver.");
        const capabilities=await facade.capabilities();
        if(capabilities.requireApiKey||!capabilities.allocationModes.includes("session"))
          throw new WalletRefusal("Arkade Money could not register a Lightning receiver for this wallet.");
        receiver=await facade.claim({nameless:true},{signal});
      }
      // A network lookup may cross an address rotation. Cache hits already
      // checked the local addresses and need no second trip to storage.
      const ark=await wallet.getAddress(),btc=wallet.ownBoardingAddress();
      lifetime.throwIfAborted();
      if(ark!==arkadeAddress||btc!==boardingAddress)throw new Error("Wallet address changed.");
      return {url:receiver.lnurl,invalidate(){if(cached===entry)cached=undefined;}};
    }
    const entry={wallet,arkadeAddress,boardingAddress,at,
      warm(){return warm??=lookup(true).catch(()=>undefined);},
      get(){
        link??=Promise.resolve(warm).then(url=>url??lookup(false)).catch(error=>{link=undefined;throw error;});
        return link;
      },
    };
    return entry;
  }
  return async (wallet:LnurlWallet)=>{
    const ark=await wallet.getAddress(),bitcoin=wallet.ownBoardingAddress();
    lifetime.throwIfAborted();
    const now=Date.now();
    if(!cached||cached.wallet!==wallet||cached.arkadeAddress!==ark||cached.boardingAddress!==bitcoin||
       now<cached.at||now-cached.at>=15*60_000)cached=bind(wallet,ark,bitcoin);
    return cached;
  };
}

// A fixed invoice sets the gross amount. Only show a net quote for that invoice,
// in whole sats, without rounding a provider's millisats or assuming a zero fee.
export function quotedReceiveAmount(gross:number,quote?:Partial<PaymentQuote>,invoiceExpiry=0){
  function wholeSats(value?:AmountObject){
    if(!value||typeof value.amount!=="string"||!/^\d{1,19}$/.test(value.amount))return;
    const raw=value.amount;
    if(value.unit==="sat")return Number(raw);
    if(value.unit==="msat"&&raw.endsWith("000"))return Number(raw.slice(0,-3));
  }
  if(quote?.expiresAt!==undefined&&!(Date.parse(quote.expiresAt)>=invoiceExpiry*1000))return;
  if(quote?.payment!==undefined&&wholeSats(quote.payment)!==gross)return;
  const net=wholeSats(quote?.receive);
  if(net!==undefined&&Number.isSafeInteger(net)&&net>0&&net<=gross)return net;
}

export async function createReceiverInvoice(link:ReceiverLink,amount:number,signal:AbortSignal){
  const client=receiverClient(signal);
  const request=await client.resolve(link.url).catch(error=>{link.invalidate();throw error;});
  const {min,max,option}=lightningRange(request);
  if(amount<min||amount>max)throw new WalletRefusal(`Choose a Lightning amount between ${min} and ${max} sats.`);
  const result=await client.requestInvoice(request,{amountSat:amount,paymentOption:option});
  if(result.kind!=="bolt11"||(result.paymentOption&&result.paymentOption!==option))throw new Error("Unexpected Lightning route.");
  const facts=lightningInvoice(result.pr);
  if(facts.amountSats!==amount||facts.expiresAt*1000<=Date.now())throw new Error("Invalid invoice amount or expiry.");
  return {id:"lnurl:"+facts.paymentHash,invoice:result.pr,expiresAt:facts.expiresAt,
    expectedAmount:quotedReceiveAmount(amount,result.paymentQuote,facts.expiresAt),
    verify:result.verify?()=>client.pollVerify(result.verify!,{expect:{pr:result.pr},signal,intervalMs:5000,timeoutMs:Math.max(1,facts.expiresAt*1000-Date.now())}):undefined};
}
