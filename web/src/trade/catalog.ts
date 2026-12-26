import {TradeValidationError} from "../protocol";
import {customPaymentName} from "./payment-id";
import {takeAmountIssue,validEconomics,type TradeEconomics} from "./terms";
import catalog from "../../../server/internal/market/catalog.json" with {type:"json"};
export const currencies=catalog.currencies;
export const paymentMethods=catalog.methods;
const currenciesByCode=new Map(currencies.map(currency=>[currency.code,currency]));
export const currencyInfo=(code:string)=>currenciesByCode.get(code);
type PaymentMethodEntry=(typeof paymentMethods)[number];
const methodsByID=new Map(paymentMethods.map(method=>[method.id,method]));
export function paymentMethod(id:string){
 const named=customPaymentName(id);
 return named?{...methodsByID.get("custom")!,id,name:`Custom · ${named}`}:methodsByID.get(id);
}
export const isCryptoPayment=(id:string)=>paymentMethod(id)?.kind==="crypto";
// Retired IDs are read only when displaying or verifying previously saved terms.
export const paymentMethodLabel=(id:string)=>id==="cash"?"In-person payment (retired)":paymentMethod(id)?.name??id;
export function currencyAsset(code:string){
 const asset=currencyInfo(code)?.asset;
 return asset?`/assets/currencies/${asset}.svg`:undefined;
}
export function paymentMethodAsset({asset}:PaymentMethodEntry){
 if(typeof asset==="string")return `/assets/payment-methods/${asset}.svg`;
 return currencyAsset(asset.currency);
}
const names=new Intl.DisplayNames(["en"],{type:"currency"});
export const currencyName=(code:string)=>code==="BTC"?"Bitcoin":code==="XAU"?"Gold · troy ounce":code==="IRT"?"Iranian toman":names.of(code)??code;

// Fiat rendering uses integer minor units throughout.
const currencySymbols:Record<string,string>={USD:"$",EUR:"€",GBP:"£",JPY:"¥",BTC:"₿"};
export const fiat = (minor: string,currency="USD") => {
  const digits=currencyInfo(currency)?.decimals;
  if(digits===undefined)throw new Error("Unsupported currency.");
  const n=BigInt(minor),unit=10n**BigInt(digits);
  const symbol=currencySymbols[currency]??"";
  return `${symbol}${(n/unit).toLocaleString("en-US")}${digits?"."+(n%unit).toString().padStart(digits,"0"):""}`;
};

export function paymentAmount(minor:string,currency:string){
  const amount=fiat(minor,currency);
  return currencySymbols[currency]?amount:`${amount} ${currency}`;
}

export function currencyMinor(value:string,code:string):string {
 const currency=currencyInfo(code);
 if(!currency)throw new Error("Choose a supported currency.");
 const precision=currency.decimals;
 if(!new RegExp(`^(0|[1-9][0-9]{0,10})(?:\\.[0-9]{1,${Math.max(1,precision)}})?$`).test(value)||precision===0&&value.includes("."))
  throw new Error(`Enter ${code} with ${precision?`up to ${precision} decimal places`:"no decimal places"}.`);
 const [whole,fraction=""]=value.split("."),minor=BigInt(whole)*10n**BigInt(precision)+BigInt(fraction.padEnd(precision,"0")||"0");
 const minimum=1n,maximum=1_000_000_000n;
 if(minor<minimum||minor>maximum)
  throw new Error(`Enter a payment amount between ${minorText(minimum.toString(),code)} and ${minorText(maximum.toString(),code)} ${code}.`);
 return minor.toString();
}
export function minorText(minor:string,code:string) {
 const digits=currencyInfo(code)?.decimals;
 if(digits===undefined)throw new Error("Unsupported currency.");
 const n=BigInt(minor),unit=10n**BigInt(digits);
 return `${n/unit}${digits?"."+(n%unit).toString().padStart(digits,"0"):""}`;
}
export type ExchangeRate=import("../api.gen").components["schemas"]["ExchangeRate"];
export const CONTRACT_DESCRIPTION_LIMIT = 1000;
export const trimContractDescription=(text:string)=>text.replace(/^[ \t\n]+|[ \t\n]+$/g,"");
export function validContractDescription(text: unknown): text is string {
  return typeof text === "string" && !/[\u0000\r\uD800-\uDFFF]/u.test(text) &&
    text === trimContractDescription(text) &&
    Array.from(text).length <= CONTRACT_DESCRIPTION_LIMIT;
}

export type OfferTerms={economics?:TradeEconomics;paymentOptions:import("./payment-timing").PaymentOption[];contractDescription?:string;role:"buyer"|"seller";principal:string;minimum:string;fiat:string;minimumFiat:string;currency:string;publicDuration:number;appearance:string;rate:ExchangeRate;premiumBps?:number;swift?:import("./payment-timing").SWIFTProfile;reserve:number;fundingWindow:number;autoPairSellerMaxSats?:string};
function premiumFactor(premiumBps:number):bigint {
 if(!Number.isInteger(premiumBps)||premiumBps < -9999||premiumBps > 99900)throw new TradeValidationError("Choose a premium between -99.99% and 999%, with up to two decimal places.");
 return BigInt(10000+premiumBps);
}
export function parsePremium(value:string):number {
 if(!/^[+-]?\d{1,3}(?:\.\d{1,2})?$/.test(value))throw new Error("Enter a premium with up to two decimal places, such as 2.5 or -2.5.");
 const [whole,fraction=""]=value.replace(/^[+-]/,"").split(".");
 const bps=(Number(whole)*100+Number(fraction.padEnd(2,"0")))*(value.startsWith("-")?-1:1);
 premiumFactor(bps);return bps;
}
export function premiumLabel(premiumBps=0):string {
 premiumFactor(premiumBps);
 return premiumBps===0?"Market price":`${Math.abs(premiumBps)/100}% ${premiumBps>0?"above":"below"} market`;
}
export function premiumPercent(premiumBps=0):string {
 premiumFactor(premiumBps);
 return `${premiumBps>0?"+":""}${premiumBps/100}%`;
}
// Presentation only. Financial conversion below uses the unrounded rational.
export function exchangeRateLabel(quote:ExchangeRate,premiumBps=0):string {
 const [whole,fraction=""]=quote.rate.split("."),factor=premiumFactor(premiumBps);
 const raw=BigInt(whole+fraction)*factor,scale=10n**BigInt(fraction.length+4);
 const rounded=(raw+scale/2n)/scale;
 const price=rounded===0n?"< 1":`${raw%scale?"≈":"="} ${rounded.toLocaleString("en-US")}`;
 return `1 BTC ${price} ${quote.currency}`;
}
export function fiatForSats(sats:string,quote:Pick<ExchangeRate,"currency"|"rate">,premiumBps=0):string {
 const decimals=currencyInfo(quote.currency)?.decimals;
 if(decimals===undefined||!/^\d{1,18}(?:\.\d{1,12})?$/.test(quote.rate))throw new Error("Invalid exchange rate.");
 const [whole,fraction=""]=quote.rate.split("."),numerator=BigInt(whole+fraction)*BigInt(sats)*10n**BigInt(decimals)*premiumFactor(premiumBps),denominator=100_000_000n*10n**BigInt(fraction.length)*10000n;
 return minorText(((numerator+denominator-1n)/denominator).toString(),quote.currency);
}
export function satsForFiat(minor:string,quote:ExchangeRate,premiumBps=0):string {
 const decimals=currencyInfo(quote.currency)?.decimals;
 if(decimals===undefined||!/^\d{1,18}(?:\.\d{1,12})?$/.test(quote.rate)||!/^\d+$/.test(minor))throw new TradeValidationError("Invalid currency amount or exchange rate.");
 const [whole,fraction=""]=quote.rate.split("."),rate=BigInt(whole+fraction);
 if(rate<=0n)throw new TradeValidationError("Invalid exchange rate.");
 const numerator=BigInt(minor)*100_000_000n*10n**BigInt(fraction.length)*10000n,denominator=10n**BigInt(decimals)*rate*premiumFactor(premiumBps);
 return ((numerator+denominator-1n)/denominator).toString();
}

// The live quote is monotone in fiat minor units. Restrict the advertised
// interval to amounts with a legal principal and a spendable normal payout.
export function quotedOfferRange(low:string,high:string,rate:ExchangeRate,premium:number,makerBond:string,sellerMaker:boolean,economics?:TradeEconomics){
 if(!validEconomics(economics))return;
 const minimum=Number(low),maximum=Number(high);
 const bond=BigInt(makerBond);
 const issue=(minor:number)=>takeAmountIssue(BigInt(satsForFiat(String(minor),rate,premium)),bond,sellerMaker,economics);
 function firstWhere(predicate:(problem:ReturnType<typeof takeAmountIssue>)=>boolean){
   let a=minimum,b=maximum+1;
   while(a<b){const mid=Math.floor((a+b)/2);if(predicate(issue(mid)))b=mid;else a=mid+1;}
   return a;
 }
 const above=(problem:ReturnType<typeof takeAmountIssue>)=>problem!==undefined&&problem!=="belowMinimum";
 const first=issue(minimum)==="belowMinimum"?firstWhere(problem=>problem!=="belowMinimum"):minimum;
 const last=above(issue(maximum))?firstWhere(above)-1:maximum;
 return first<=last?{minimum:String(first),maximum:String(last)}:undefined;
}

function checkMethods(values:unknown,stored:boolean):values is string[]{
 if(!Array.isArray(values)||values.length<1||values.length>4)return false;
 // A bare category is a filter, never a selectable payment option.
 if(!values.every(id=>typeof id==="string"&&id!=="custom"&&(paymentMethod(id)||(stored&&id==="cash"))))return false;
 return new Set(values.map(id=>id.toLowerCase())).size===values.length;
}
export const validPaymentMethods=(values:unknown):values is string[]=>checkMethods(values,false);
export const validStoredPaymentMethods=(values:unknown):values is string[]=>checkMethods(values,true);
type DraftDisplay=Pick<import("./model").TradeDetails,"discardedAt"|"draftExpiresAt"|"rollover"|"locks"|"funding">;
export function draftReserved(d:DraftDisplay){
 return !!d.rollover||!!d.locks?.length||!!Object.keys(d.funding??{}).length;
}
export function inactiveDraft(trade:{state:string;details?:string},now=Date.now(),parsed?:DraftDisplay):boolean {
 if(trade.state!=="draft"||!trade.details)return false;
 const d=parsed??JSON.parse(trade.details) as DraftDisplay;
 return !!d.discardedAt||!!d.draftExpiresAt&&now>=d.draftExpiresAt*1000&&!draftReserved(d);
}
export function expiredOffer(trade:{state:string;details?:string;listing_display?:{publicUntil?:number}},now=Date.now(),parsed?:{publicUntil?:number}):boolean {
 if(!["listed","paused"].includes(trade.state))return false;
 const d=parsed??trade.listing_display??(trade.details?JSON.parse(trade.details):undefined);return !!d?.publicUntil&&now>=d.publicUntil*1000;
}
