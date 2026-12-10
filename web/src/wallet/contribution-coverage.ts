import type {components} from "../api.gen";
import type {TradeDetails} from "../trade/model";
import {coverageWindow, ESCROW_RESERVE} from "../trade/payment-timing";
import {escrowCoverage, MIN_PUBLIC_DURATION} from "../trade/terms";
import {MAX_ARK_INPUTS} from "./psbt";
import {PublishRefusal, TradeFundsUnavailable} from "./types";

type FundingInput = {txid:string; vout:number; value:number; expiresAt?:Date};

// Prefer an exact input that covers the terms. Otherwise keep the longest-lived
// selection when its change is spendable.
function fundingInputs<T extends FundingInput>(preferred:T[], candidates:()=>T[], amount:number, minimumChange:number){
  const spendable=(total:number)=>total===amount||total>=amount+minimumChange;
  if(preferred.length<=50&&spendable(preferred.reduce((sum,coin)=>sum+coin.value,0)))return preferred;
  const coins=candidates();
  const exact=coins.find(coin=>coin.value===amount);
  if(exact)return [exact];
  const largest=coins.sort((a,b)=>b.value-a.value).slice(0,MAX_ARK_INPUTS);
  let total=0;
  const last=largest.findIndex(coin=>spendable(total+=coin.value));
  return last<0?undefined:largest.slice(0,last+1);
}

export function contributionCoverage(
  terms:TradeDetails, fixed:number, action:"publish"|"take"|"lock", amount:number,
  paymentWindows:readonly components["schemas"]["PaymentMethodPolicy"][],
) {
  if(fixed<=0)throw new Error("The trade payment window could not be verified.");
  const methods=action==="publish"?terms.paymentMethods:[terms.paymentMethod];
  const options=terms.paymentOptions?.filter(o=>methods.includes(o.method));
  if(!options||options.length!==methods.length)throw new Error("The signed payment options are missing.");
  const chatCoverage=coverageWindow(options,terms.reserve);
  const publicSeconds=action==="publish"?terms.publicDuration:0;
  return function assess<T extends FundingInput>(fresh:readonly T[], now:number, allowRenewal:boolean, minimumChange=0):
    {coins:T[]} | {points:Set<string>; threshold:number} {
    let shortfall=amount;
    for(const coin of fresh){
      shortfall-=coin.value;
      if(shortfall<=0)break;
    }
    if(shortfall>0){
      if(action==="publish")throw new PublishRefusal({kind:"balance",shortfall},
        `You need ${shortfall.toLocaleString()} more sats for this deposit.`);
      throw new TradeFundsUnavailable("There isn’t enough available Bitcoin to lock this trade amount. Check the balance in Wallet.");
    }
    const currentSecond=Math.floor(now/1000);
    const cutoff=action==="lock"?terms.fundingDeadline:action==="take"?terms.publicUntil:terms.draftExpiresAt;
    if(cutoff && currentSecond>=cutoff)throw new TradeFundsUnavailable("The offer or its funding window has ended.");
    const funding=action==="lock"?Math.max(0,(terms.fundingDeadline??currentSecond)-currentSecond):terms.directFunding?.fundingWindow??0;
    const window=chatCoverage+funding;
    const coverage=escrowCoverage(fresh,amount,window,now,publicSeconds);
    const {coins:preferred,longestListing:maximum,coversWindow}=coverage;
    const threshold=window+publicSeconds, requiredUntil=now+threshold*1000;
    if(coversWindow){
      const eligible=()=>fresh.filter(coin=>(coin.expiresAt?.getTime()??0)>=requiredUntil);
      const exact=fresh.find(coin=>coin.value===amount&&(coin.expiresAt?.getTime()??0)>=requiredUntil);
      if(exact)return {coins:[exact]};
      const coins=fundingInputs(preferred,eligible,amount,minimumChange);
      if(coins)return {coins};
    }
    if(allowRenewal&&preferred.length){
      const coins=fundingInputs(preferred,()=>fresh.filter(coin=>Number.isFinite(coin.expiresAt?.getTime())),amount,minimumChange);
      const points=new Set(coins?.filter(coin=>coin.expiresAt!.getTime()<requiredUntil).map(coin=>`${coin.txid}:${coin.vout}`));
      if(points.size)return {points,threshold};
    }
    if(!coversWindow){
      if(coverage.expiresAt===undefined){
        if(action==="publish")throw new PublishRefusal({kind:"wallet"},"Couldn’t check your deposit. Try again.");
        throw new TradeFundsUnavailable("Your wallet couldn’t verify when enough of your available Bitcoin expires. Refresh your wallet before trying again.");
      }
      if(action==="publish"){
        if(maximum>=MIN_PUBLIC_DURATION){
          const publicDuration=Math.floor(maximum/3600)*3600;
          throw new PublishRefusal({kind:"timing",suggestion:{publicDuration}},"Your deposit can cover a shorter listing.");
        }
        for(const publicDuration of new Set([publicSeconds,MIN_PUBLIC_DURATION])){
          const seconds=Math.floor(((coverage.expiresAt-now)/1000-(window-chatCoverage)-publicDuration-(terms.reserve??ESCROW_RESERVE))/3600)*3600;
          const adjusted=options.map(o=>({...o,seconds:Math.min(o.seconds,seconds)}));
          if(adjusted.some((o,i)=>{
            if(o.seconds===options[i].seconds)return false;
            const policy=paymentWindows.find(p=>p.method===o.method);
            return !policy||o.method==="swift"||o.seconds<policy.min||o.seconds>policy.ceil||policy.class!==o.class;
          }))continue;
          if(adjusted.some((o,i)=>o.seconds<options[i].seconds))
            throw new PublishRefusal({kind:"timing",suggestion:{publicDuration,paymentOptions:adjusted}},"Your deposit can cover shorter payment windows.");
        }
        throw new PublishRefusal({kind:"timing"},"Your deposit can’t cover these timers, even with a 3-hour listing. Adjust the timing or use different wallet funds.");
      }
      const dates=new Intl.DateTimeFormat(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"short"});
      throw new TradeFundsUnavailable(`Your deposit covers this trade until ${dates.format(coverage.expiresAt)}. These terms need coverage through ${dates.format(now+(window+publicSeconds)*1000)}, including dispute time. Use funds that expire later.`);
    }
    if(preferred.length>MAX_ARK_INPUTS)
      throw new TradeFundsUnavailable("This contribution needs too many wallet inputs. Renew your Ark funds in Wallet and try again.");
    throw new TradeFundsUnavailable("These wallet inputs would leave too little change. Add funds or choose a different trade amount.");
  };
}
