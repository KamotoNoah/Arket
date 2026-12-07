import type {components} from "../api.gen";
import type {TradeDetails} from "../trade/model";
import {coverageWindow, ESCROW_RESERVE} from "../trade/payment-timing";
import {escrowCoverage, MIN_PUBLIC_DURATION} from "../trade/terms";
import {MAX_ARK_INPUTS} from "./psbt";
import {PublishRefusal, TradeFundsUnavailable} from "./types";

type FundingInput = {txid:string; vout:number; value:number; expiresAt?:Date};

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
    if(allowRenewal && !coverage.coversWindow && coverage.coins.length){
      const threshold=window+publicSeconds;
      const points=new Set<string>();
      for(const coin of coverage.coins){
        if(coin.expiresAt!.getTime()<now+threshold*1000)points.add(`${coin.txid}:${coin.vout}`);
      }
      return {points,threshold};
    }
    const {coins:preferred,longestListing:maximum,coversWindow}=coverage;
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
    let coins=preferred;
    if(coins.length>50){
      const minimumExpiry=now+(window+publicSeconds)*1000;
      coins=fresh.filter(coin=>(coin.expiresAt?.getTime()??0)>=minimumExpiry)
        .sort((a,b)=>b.value-a.value).slice(0,MAX_ARK_INPUTS);
      let total=0;
      const last=coins.findIndex(coin=>(total+=coin.value)>=amount);
      if(last<0)throw new TradeFundsUnavailable("This contribution needs too many wallet inputs. Renew your Ark funds in Wallet and try again.");
      coins=coins.slice(0,last+1);
    }
    const change=coins.reduce((sum,coin)=>sum+coin.value,0)-amount;
    if(change>0&&change<minimumChange){
      const eligible=fresh.filter(coin=>(coin.expiresAt?.getTime()??0)>=now+(window+publicSeconds)*1000);
      const exact=eligible.find(coin=>coin.value===amount);
      if(exact)return {coins:[exact]};
      const largest=eligible.sort((a,b)=>b.value-a.value).slice(0,MAX_ARK_INPUTS);
      let total=0;
      const last=largest.findIndex(coin=>{
        total+=coin.value;
        return total===amount||total>=amount+minimumChange;
      });
      if(last<0)throw new TradeFundsUnavailable("These wallet inputs would leave too little change. Add funds or choose a different trade amount.");
      coins=largest.slice(0,last+1);
    }
    return {coins};
  };
}
