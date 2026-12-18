import {currencyInfo,validPaymentMethods,validStoredPaymentMethods,parsePremium,currencyMinor} from "./catalog";
import {validListingDuration} from "./offer-limits";
import {validFundingWindow} from "./terms";
import {validPaymentDuration,type PaymentOption} from "./payment-timing";

// Editable local terms only. Quotes, personas and financial authority never
// belong to a template; current policy and a live rate validate its draft.
export type OfferPreset={paymentOptions:Pick<PaymentOption,"method"|"seconds">[];id:string;name:string;role:"buyer"|"seller";currency:string;publicDuration:number;range:boolean;minimum:string;maximum:string;premiumBps:number;fundingWindow:number};
export function validatePreset(value:OfferPreset,stored=false):OfferPreset{
 const validateMethods=stored?validStoredPaymentMethods:validPaymentMethods;
 if(!value||typeof value!=="object"||!/^[-a-zA-Z0-9]{1,64}$/.test(value.id)||typeof value.name!=="string"||!value.name.trim()||value.name.trim().length>64||!["buyer","seller"].includes(value.role)||!currencyInfo(value.currency)||!validListingDuration(value.publicDuration)||typeof value.range!=="boolean"||!Number.isInteger(value.premiumBps))throw new Error("Check the saved offer terms against the current options.");
 if(typeof value.minimum!=="string"||value.minimum.length>32||typeof value.maximum!=="string"||value.maximum.length>32)throw new Error("Check the saved offer amount.");
 if(!Array.isArray(value.paymentOptions)||!validateMethods(value.paymentOptions.map(o=>o?.method))||
    value.paymentOptions.some(option=>!validPaymentDuration(option)))throw new Error("Check the saved payment terms.");
 if(!validFundingWindow(value.fundingWindow))throw new Error("Check the saved funding window.");
 const min=BigInt(currencyMinor(value.minimum,value.currency)),max=BigInt(currencyMinor(value.range?value.maximum:value.minimum,value.currency));
 if(min<=0n||max<min||max>1000000000n)throw new Error("Check the saved offer amount.");
 parsePremium(String(value.premiumBps/100));
 return {paymentOptions:value.paymentOptions.map(({method,seconds})=>({method,seconds})),id:value.id,name:value.name.trim(),role:value.role,currency:value.currency,publicDuration:value.publicDuration,range:value.range,minimum:value.minimum,maximum:value.maximum,premiumBps:value.premiumBps,fundingWindow:value.fundingWindow};
}
export function validatePresets(values:OfferPreset[]):OfferPreset[]{
 if(!Array.isArray(values)||values.length>20||new Set(values.map(value=>value.id)).size!==values.length)throw new Error("Keep up to 20 uniquely named offer templates.");
 // A retired method in an old template must not block loading or deleting other templates.
 return values.map(value=>validatePreset(value,true));
}
