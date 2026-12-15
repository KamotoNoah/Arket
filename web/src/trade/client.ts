import {satsForFiat,type ExchangeRate} from "./catalog";
import {validOfferLimits} from "./offer-limits";
import {validEconomics} from "./terms";
import {takeRateDeadline} from "./rates";
import { wallet } from "../wallet/client";
import {serviceTiming} from "../wallet/timings";
import {type ServiceOperation} from "../service";

export class RequestError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
// Safe display causes: never render provider bodies or private trade identifiers.
export function savedTradeFailure(error: unknown): string {
  if (error instanceof RequestError) {
    if (error.status === 404) return "The platform has no record of a saved trade. Keep its recovery records and use the original platform.";
    if (error.status === 401 || error.status === 403) return "Access to a saved trade could not be authorized. Reconnect to renew access.";
    if (error.status >= 500 || error.status === 429) return "The trade service is unavailable. Check trades again when it is available.";
  }
  if (error instanceof TypeError || error instanceof DOMException && ["TimeoutError", "AbortError", "NetworkError"].includes(error.name))
    return "The trade service could not be reached. Check your connection, then check trades again.";
  return "A saved trade could not be authenticated or loaded. Keep its records and review recovery details before trying again.";
}

export async function request<T>(operation:ServiceOperation,payload:unknown={}):Promise<T>{
 const started=performance.now(),response=await wallet.service(operation,payload);
 serviceTiming(response,performance.now()-started);
 const result=JSON.parse(response.payload);
 if(response.status>=400){throw new RequestError(response.status,result.message??"The platform request failed.");}
 return (response.status===204?undefined:result) as T;
}
export async function fetchRate(currency:string,signal:AbortSignal):Promise<ExchangeRate> {
 signal.throwIfAborted();const rate=await request<ExchangeRate>("rates",{currency}).catch(()=>{signal.throwIfAborted();throw new Error("Live rate unavailable for this currency. Try again or choose another currency.");});signal.throwIfAborted();
 if(rate.currency!==currency||!Number.isFinite(Date.parse(rate.as_of))||Date.now()-Date.parse(rate.as_of)>15*60_000||Date.parse(rate.as_of)>Date.now()+120_000)throw new Error("The exchange rate is stale. Try again.");
 satsForFiat("1",rate);return rate;
}

// Market and the listing opened from it can share one short-lived read.
// The room still verifies the signature and the worker checks it at funding.
export function marketRates(read=fetchRate){
 const rates=new Map<string,{until:number;value:Promise<ExchangeRate>}>();
 return async(currency:string,signal:AbortSignal,refresh=false)=>{
  signal.throwIfAborted();
  const now=Date.now();
  let entry=rates.get(currency);
  if(refresh||!entry||now>=entry.until){
   // The underlying service request is independent of either screen's lifetime.
   const value=read(currency,new AbortController().signal);
   const next={until:now+30_000,value};
   rates.set(currency,next);
   value.then(rate=>{next.until=Math.min(next.until,takeRateDeadline(rate)*1000);},
     ()=>{if(rates.get(currency)===next)rates.delete(currency);});
   entry=next;
  }
  const rate=await entry.value;
  signal.throwIfAborted();
  return rate;
 };
}

// Per-speed-class trade window policy published by the coordinator. The
// wizard uses the authenticated advertised policy; no local fallback.
type WalletNetwork=import("../api.gen").components["schemas"]["WalletNetwork"];
export type OfferTimingPolicy=Pick<WalletNetwork,"offerLimits"|"economics"|"escrowReserve"|"swiftProfiles"|"fundingWindows"> & {
 paymentWindows: NonNullable<WalletNetwork["paymentWindows"]>;
};
export async function fetchWindowPolicies():Promise<OfferTimingPolicy>{
 const config=await request<import("../api.gen").components["schemas"]["WalletNetwork"]>("configuration");
 if(!config.fundingWindows||!Array.isArray(config.paymentWindows))throw new Error("Trade window policy is unavailable.");
 if(!validOfferLimits(config.offerLimits)||!validEconomics(config.economics))throw new Error("Trade amounts and fees are unavailable.");
 return {offerLimits:config.offerLimits,economics:config.economics,fundingWindows:config.fundingWindows,paymentWindows:config.paymentWindows,escrowReserve:config.escrowReserve,swiftProfiles:config.swiftProfiles};
}
