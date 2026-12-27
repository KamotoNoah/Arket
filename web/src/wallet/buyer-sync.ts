import type {Trade} from "../protocol";
import {pairingStep} from "../trade/follow-up";
import {details,roleOf,verifyTradeConsent,type TradeDetails} from "../trade/model";

// A confirmed one-shot sync has no persistent worker following new revisions.
// Wait outside the financial queue and re-enter normal admission at most once.
export async function syncThroughPairing(trade:Trade,actor:string,before:TradeDetails,options:{
  current:()=>boolean;
  sync:(trade:Trade)=>Promise<Trade>;
  observe:(pending:Trade)=>Promise<Trade>;
}){
  const initial=pairingStep(trade,before);
  const first=await options.sync(trade);
  if((initial!=="pair"&&initial!=="observe")||roleOf(trade,actor)!=="buyer")return first;

  // A buyer-maker's first sync may itself supply the pairing consent.
  const pending=first===trade?before:details(first);
  const approved=before.pairingConsent?.signature??pending.pairingConsent?.signature;
  function check(next:Trade,d:TradeDetails,previous:Trade){
    if(!options.current()||next.id!==trade.id||roleOf(next,actor)!=="buyer"||BigInt(next.revision)<BigInt(previous.revision)||
      d.generation!==before.generation||d.takerConsent?.signature!==before.takerConsent?.signature||
      (approved&&approved!==d.pairingConsent?.signature))throw new Error("Trade changed. Review it again.");
    if(next!==previous)verifyTradeConsent(next,d);
    return pairingStep(next,d);
  }
  let latest=first,step=check(first,pending,trade);
  if(step==="observe"){
    latest=await options.observe(first);
    step=check(latest,details(latest),first);
  }
  if(step!=="approve"||!approved)return latest;
  const result=await options.sync(latest);
  check(result,details(result),latest);
  return result;
}
