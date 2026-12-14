import {schnorr} from "@noble/curves/secp256k1.js";
import {sha256} from "@noble/hashes/sha2.js";
import {NETWORK,COORDINATOR,unhex} from "../protocol";
import {satsForFiat,type ExchangeRate} from "./catalog";

// Allow a minute for funding and match observation before the coordinator's 15-minute cutoff.
export const takeRateDeadline=(rate:ExchangeRate)=>Math.floor(Date.parse(rate.as_of)/1000)+14*60;
export const takeRateUsable=(rate:ExchangeRate|undefined,now=Date.now())=>
  !!rate&&now<takeRateDeadline(rate)*1000&&Date.parse(rate.as_of)<=now+120_000;

export function rateBytes(rate:ExchangeRate){return new TextEncoder().encode(JSON.stringify(["arket.rate.v1",NETWORK,COORDINATOR,rate.currency,rate.rate,rate.as_of,rate.source]));}
export function verifyRate(rate:ExchangeRate,authority:string,fresh=false,now=Date.now()) {
 const asOf=Date.parse(rate.as_of);
 // The source is signed. Retained trades can still carry the earlier source.
 const knownSource=rate.source==="market"||rate.source==="Yadio";
 if(!Number.isFinite(asOf)||!knownSource||!/^[0-9a-f]{128}$/.test(rate.signature)||!/^[0-9a-f]{64}$/.test(authority)||!schnorr.verify(unhex(rate.signature),sha256(rateBytes(rate)),unhex(authority))||fresh&&(now-asOf>15*60_000||asOf>now+120_000))throw new Error("Financial exchange rate expired or could not be verified. Update the rate and review again.");
 satsForFiat("1",rate);
}
