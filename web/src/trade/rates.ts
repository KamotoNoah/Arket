import {NETWORK,COORDINATOR} from "../protocol";
import {verifyAuthorityMessage} from "./signatures";
import {satsForFiat,type ExchangeRate} from "./catalog";

const rateLifetime=15*60_000, clockSkew=2*60_000;
export function freshRate(rate:ExchangeRate,now=Date.now()){
 const age=now-Date.parse(rate.as_of);
 return age>=-clockSkew && age<=rateLifetime;
}

// Reserve a minute for funding and match observation. The wallet works in whole seconds.
const takeDeadline=(observed:number)=>Math.floor((observed+rateLifetime-60_000)/1000);
export const takeRateDeadline=(rate:ExchangeRate)=>takeDeadline(Date.parse(rate.as_of));
export function takeRateUsable(rate:ExchangeRate|undefined,now=Date.now()){
 if(!rate)return false;
 const observed=Date.parse(rate.as_of);
 return observed<=now+clockSkew && now<takeDeadline(observed)*1000;
}

export function rateBytes(rate:ExchangeRate){return new TextEncoder().encode(JSON.stringify(["arket.rate.v1",NETWORK,COORDINATOR,rate.currency,rate.rate,rate.as_of,rate.source]));}
export function verifyRate(rate:ExchangeRate,authority:string,fresh=false,now=Date.now()) {
 const validTime=fresh?freshRate(rate,now):Number.isFinite(Date.parse(rate.as_of));
 if(!validTime||rate.source!=="market"||!verifyAuthorityMessage(authority,rate.signature,rateBytes(rate)))throw new Error("Financial exchange rate expired or could not be verified. Update the rate and review again.");
 satsForFiat("1",rate);
}
