import {currencyInfo,validPaymentMethods,parsePremium,currencyMinor} from "./catalog";
import {MIN_WINDOW,validFundingWindow} from "./terms";

// Editable local terms only. Quotes, personas and financial authority never
// belong to a template; current policy and a live rate validate its draft.
export type OfferPreset={id:string;name:string;role:"buyer"|"seller";currency:string;methods:string[];publicDuration:number;range:boolean;minimum:string;maximum:string;premiumBps:number;window:number;fundingWindow?:number;instantWindow?:number};
export function validatePreset(value:OfferPreset):OfferPreset{
 if(!value||typeof value!=="object"||!/^[-a-zA-Z0-9]{1,64}$/.test(value.id)||typeof value.name!=="string"||!value.name.trim()||value.name.trim().length>64||!["buyer","seller"].includes(value.role)||!currencyInfo(value.currency)||!validPaymentMethods(value.methods)||!Number.isInteger(value.publicDuration/60)||value.publicDuration<600||value.publicDuration>86400||typeof value.range!=="boolean"||!Number.isInteger(value.premiumBps)||!Number.isInteger(value.window/3600)||value.window<MIN_WINDOW||value.window>604800)throw new Error("Check the saved offer terms against the current options.");
 if(typeof value.minimum!=="string"||value.minimum.length>32||typeof value.maximum!=="string"||value.maximum.length>32)throw new Error("Check the saved offer amount.");
 if(value.fundingWindow!==undefined&&!validFundingWindow(value.fundingWindow))throw new Error("Check the saved funding window.");
 const min=BigInt(currencyMinor(value.minimum,value.currency)),max=BigInt(currencyMinor(value.range?value.maximum:value.minimum,value.currency));
 if(min<=0n||max<min||max>1000000000n)throw new Error("Check the saved offer amount.");
 parsePremium(String(value.premiumBps/100));
 if(value.instantWindow!==undefined&&value.instantWindow!==14400&&value.instantWindow!==86400)throw new Error("Check the saved SEPA Instant window.");
 return {...(value.instantWindow!==undefined?{instantWindow:value.instantWindow}:{}),id:value.id,name:value.name.trim(),role:value.role,currency:value.currency,methods:value.methods,publicDuration:value.publicDuration,range:value.range,minimum:value.minimum,maximum:value.maximum,premiumBps:value.premiumBps,window:value.window,...(value.fundingWindow!==undefined?{fundingWindow:value.fundingWindow}:{})};
}
export function validatePresets(values:OfferPreset[]):OfferPreset[]{
 if(!Array.isArray(values)||values.length>20||new Set(values.map(value=>value.id)).size!==values.length)throw new Error("Keep up to 20 uniquely named offer templates.");
 return values.map(validatePreset);
}
