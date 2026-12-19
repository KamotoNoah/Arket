import type {Trade} from "../protocol";
import {currencyInfo,expiredOffer,minorText,paymentMethod,validPaymentMethods} from "../trade/catalog";
import {matchesPaymentFilter,paymentPolicyID} from "../trade/payment-id";
import {readTradeDetails} from "../trade/lifecycle";
import type {TelegramRule} from "../wallet/telegram";
import copy from "./telegram-messages.json" with {type:"json"};

// The lab holds full trades. Project only the fields in the coordinator's public listing.
function display(trade:Trade):Trade["listing_display"]{
  if(trade.listing_display)return trade.listing_display;
  try{
    const {minimumFiat,premiumBps,publicUntil,paymentOptions}=readTradeDetails(trade);
    return {minimumFiat,premiumBps,publicUntil,methods:paymentOptions.map(option=>option.method)};
  }catch{return;}
}

const validMinor=(value:string)=>/^[1-9]\d{0,9}$/.test(value)&&Number(value)<=1_000_000_000;
const validBps=(value:number)=>Number.isInteger(value)&&value>=-9999&&value<=99900;

export function telegramOffer(trade:Trade,rules:TelegramRule[],now:number):string|undefined{
  const side=trade.maker_role==="seller"?"buy":trade.maker_role==="buyer"?"sell":undefined;
  const currency=trade.fiat_currency;
  if(trade.state!=="listed"||!side||!currencyInfo(currency)||!rules.length||rules.length>8)return;
  const view=display(trade);
  if(!view||!validPaymentMethods(view.methods)||expiredOffer(trade,now,view))return;
  const low=view.minimumFiat??trade.fiat_minor,high=trade.maximum_fiat_minor??trade.fiat_minor,bps=view.premiumBps??0;
  if(!validMinor(low)||!validMinor(high)||Number(low)>Number(high)||!validBps(bps))return;

  // A taker may choose any amount in the overlap, including a single shared endpoint.
  const matches=rules.some(rule=>{
    const min=rule.minMinor||"1",max=rule.maxMinor||"1000000000";
    return (rule.side==="either"||rule.side===side)&&(!rule.currency||rule.currency===currency)&&
      (!rule.method||view.methods.some(id=>matchesPaymentFilter(id,rule.method)))&&
      (rule.minBps===undefined||validBps(rule.minBps)&&rule.minBps<=bps)&&
      (rule.maxBps===undefined||validBps(rule.maxBps)&&rule.maxBps>=bps)&&
      (rule.currency||!rule.minMinor&&!rule.maxMinor)&&validMinor(min)&&validMinor(max)&&
      Number(min)<=Number(max)&&Number(min)<=Number(high)&&Number(max)>=Number(low);
  });
  if(!matches)return;
  const amount=minorText(low,currency)+(low===high?"":"–"+minorText(high,currency));
  const premium=bps===0?copy.market:copy.premium.replace("{percent}",(bps>0?"+":"")+(bps/100).toFixed(2));
  // Keep free-form labels inside Arket. Several custom options share one alert label.
  const methods=[...new Set(view.methods.map(paymentPolicyID))].map(id=>paymentMethod(id)!.name);
  return copy.offer.replace("{side}",side==="buy"?"Buy":"Sell").replace("{amount}",amount)
    .replace("{currency}",currency).replace("{premium}",premium)
    .replace("{methods}",methods.join(", ")).replace("{id}",trade.id.slice(-6));
}
