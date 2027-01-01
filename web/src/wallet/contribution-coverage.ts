import {TradeValidationError} from "../protocol";
import type {TradeDetails} from "../trade/model";
import {makerBondMaturity} from "../trade/lifecycle";
import {coverageWindow,paymentWindowPolicy,selectedPayment} from "../trade/payment-timing";
import type {OfferTimingPolicy} from "../trade/offer-limits";
import {escrowCoverage} from "../trade/terms";
import {MAX_ARK_INPUTS} from "./psbt";
import {PublishRefusal, TradeFundsUnavailable} from "./types";

type FundingInput = {txid:string; vout:number; value:number; expiresAt?:Date};

// For grouped inputs and renewals, keep the longest-lived selection when legal.
function fundingInputs<T extends FundingInput>(preferred:T[], candidates:()=>T[], amount:number, minimumChange:number, limit:number){
  const validTotal=(total:number)=>total===amount||total>=amount+minimumChange;
  if(preferred.length<=Math.min(50,limit)&&validTotal(preferred.reduce((sum,coin)=>sum+coin.value,0)))return preferred;
  const coins=candidates();
  const exact=coins.find(coin=>coin.value===amount);
  if(exact)return [exact];
  const largest=coins.sort((a,b)=>b.value-a.value).slice(0,limit);
  let total=0;
  const last=largest.findIndex(coin=>validTotal(total+=coin.value));
  return last<0?undefined:largest.slice(0,last+1);
}

export function contributionCoverage(
  terms:TradeDetails, fixed:number, action:"publish"|"take"|"lock", amount:number,
  policy:OfferTimingPolicy|undefined,
) {
  if(fixed<=0||terms.paymentOptions?.[0]?.seconds!==fixed)throw new TradeValidationError("The trade payment window could not be verified.");
  if(!makerBondMaturity(terms)||action==="lock"&&(!Number.isSafeInteger(terms.fundingDeadline)||
    terms.fundingDeadline!==terms.matchedAt!+terms.directFunding.fundingWindow))
    throw new TradeValidationError("The signed funding deadline could not be verified.");
  // Seller pairing spends the publication output at input zero.
  const limit=action==="lock"?MAX_ARK_INPUTS-1:MAX_ARK_INPUTS;
  const options=action==="publish"?terms.paymentOptions:[selectedPayment(terms)];
  const chatCoverage=coverageWindow(options,terms.reserve);
  const publicSeconds=action==="publish"?terms.publicDuration:0;
  return function assess<T extends FundingInput>(fresh:readonly T[], now:number, allowRenewal:boolean, minimumChange=0, dust=330):
    {coins:T[]} | {points:Set<string>; threshold:number} {
    const currentSecond=Math.floor(now/1000);
    const cutoff=action==="lock"?terms.fundingDeadline:action==="take"?terms.publicUntil:terms.draftExpiresAt;
    if(cutoff && currentSecond>=cutoff)throw new TradeFundsUnavailable("The offer or its funding window has ended.");
    const funding=action==="lock"?terms.fundingDeadline!-currentSecond:terms.directFunding.fundingWindow;
    // The deposit timeout is fixed at draft signing, even if publication is immediate.
    const draftTail=action==="publish"?terms.latestMatchAt-currentSecond-publicSeconds:0;
    const window=Math.max(chatCoverage,draftTail+terms.reserve)+funding;
    const threshold=window+publicSeconds, requiredUntil=now+threshold*1000;
    // Prefer exact value, then spendable change. A legal sub-dust remainder
    // can still fund the trade with a single checkpoint.
    const spendable=amount+Math.max(dust,minimumChange);
    let single:T|undefined,parked:T|undefined,shortfall=amount;
    for(const coin of fresh){
      shortfall-=coin.value;
      if(!coin.expiresAt||!(coin.expiresAt.getTime()>=requiredUntil))continue;
      if(coin.value===amount)return {coins:[coin]};
      if(coin.value>=spendable){
        if(!single||coin.expiresAt>single.expiresAt!)single=coin;
      }else if(coin.value>=amount+minimumChange&&(!parked||coin.expiresAt>parked.expiresAt!))parked=coin;
    }
    const selected=single??parked;
    if(selected)return {coins:[selected]};
    if(shortfall>0){
      if(action==="publish")throw new PublishRefusal({kind:"balance",shortfall},
        `You need ${shortfall.toLocaleString()} more sats for this deposit.`);
      throw new TradeFundsUnavailable("There isn’t enough available Bitcoin to lock this trade amount. Check the balance in Wallet.");
    }
    // Current listing limits only govern suggested edits, never a signed contribution.
    const coverage=escrowCoverage(fresh,amount,window,now,publicSeconds,policy?.offerLimits);
    const {coins:preferred,longestListing:maximum,coversWindow}=coverage;
    if(coversWindow){
      const eligible=()=>fresh.filter(coin=>(coin.expiresAt?.getTime()??0)>=requiredUntil);
      const coins=fundingInputs(preferred,eligible,amount,minimumChange,limit);
      if(coins)return {coins};
    }
    if(allowRenewal&&preferred.length){
      const coins=fundingInputs(preferred,()=>fresh.filter(coin=>Number.isFinite(coin.expiresAt?.getTime())),amount,minimumChange,limit);
      const points=new Set(coins?.filter(coin=>coin.expiresAt!.getTime()<requiredUntil).map(coin=>`${coin.txid}:${coin.vout}`));
      if(points.size)return {points,threshold};
    }
    if(!coversWindow){
      if(coverage.expiresAt===undefined){
        if(action==="publish")throw new PublishRefusal({kind:"wallet"},"Couldn’t check your deposit. Try again.");
        throw new TradeFundsUnavailable("Your wallet couldn’t verify when enough of your available Bitcoin expires. Refresh your wallet before trying again.");
      }
      if(action==="publish"){
        if(!policy)throw new PublishRefusal({kind:"timing"},"Refresh the market settings to adjust the offer timing.");
        const {offerLimits:limits,paymentWindows}=policy;
        if(maximum>=limits.minListing){
          // Leave time to review the suggestion. Short listings can have
          // minute-level bounds, even where no whole hour fits.
          const wholeHours=Math.floor(maximum/3600)*3600;
          const publicDuration=wholeHours>=limits.minListing?wholeHours:Math.max(limits.minListing,maximum-60);
          throw new PublishRefusal({kind:"timing",suggestion:{publicDuration}},"Your deposit can cover a shorter listing.");
        }
        for(const publicDuration of new Set([publicSeconds,limits.minListing])){
          const seconds=Math.floor(((coverage.expiresAt-now)/1000-funding-publicDuration-terms.reserve)/3600)*3600;
          if(seconds<draftTail)continue;
          const adjusted=options.map(o=>({...o,seconds:Math.min(o.seconds,seconds)}));
          if(adjusted.some((o,i)=>{
            if((o.chatSeconds??0)>seconds)return true;
            if(o.seconds===options[i].seconds)return false;
            const policy=paymentWindowPolicy(o.method,paymentWindows);
            return !policy||o.method==="swift"||o.seconds<policy.min||o.seconds>policy.ceil||policy.class!==o.class;
          }))continue;
          if(adjusted.some((o,i)=>o.seconds<options[i].seconds))
            throw new PublishRefusal({kind:"timing",suggestion:{publicDuration,paymentOptions:adjusted}},"Your deposit can cover shorter payment windows.");
        }
        throw new PublishRefusal({kind:"timing"},"Your deposit can’t cover these timers, even with the shortest listing. Adjust the timing or use different wallet funds.");
      }
      const dates=new Intl.DateTimeFormat(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"short"});
      throw new TradeFundsUnavailable(`Your deposit covers this trade until ${dates.format(coverage.expiresAt)}. These terms need coverage through ${dates.format(now+(window+publicSeconds)*1000)}, including dispute time. Use funds that expire later.`);
    }
    if(preferred.length>limit)
      throw new TradeFundsUnavailable("This contribution needs too many wallet inputs. Renew your Ark funds in Wallet and try again.");
    throw new TradeFundsUnavailable("These wallet inputs would leave too little change. Add funds or choose a different trade amount.");
  };
}
