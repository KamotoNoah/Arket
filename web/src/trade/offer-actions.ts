import {activeSignerAfter} from "../deployment";
import type {Trade} from "../protocol";
import {draftReserved,expiredOffer,inactiveDraft} from "./catalog";
import {readTradeDetails} from "./lifecycle";
import type {TradeDetails} from "./model";

export type AvailabilityState={
  action:"pause"|"resume"|"discard";
  pending:boolean;
  unknown?:boolean;
  retryRevision?:string;
  error?:string;
};

export type SavedAvailability={id:string;action:AvailabilityState["action"];revision:string};

// The revision belongs to the saved command. A newer trade can still need its receipt.
export function savedOfferChange(id:string,changes?:readonly SavedAvailability[]):AvailabilityState|undefined{
  const saved=changes?.find(change=>change.id===id);
  if(saved)return {action:saved.action,pending:false,unknown:true,retryRevision:saved.revision};
}

type Context={
  terms?:TradeDetails;
  now?:number;
  pending?:boolean;
  availability?:AvailabilityState;
};

// Project the maker's choices from recorded details. A public summary has
// neither the provider key nor the reservations needed to start an action.
// The wallet still verifies every command against its own current authority.
export function offerActions(trade:Trade,actor:string|undefined,{
  terms=trade.details?readTradeDetails(trade):undefined,now=Date.now(),pending=false,availability,
}:Context={}){
  const retired=!!terms&&!!activeSignerAfter(terms.operator);
  const expired=expiredOffer(trade,now,terms);
  const draftInactive=inactiveDraft(trade,now,terms);
  const pendingFunding=!!Object.keys(terms?.funding??{}).length;
  const retiredDraft=trade.state==="draft"&&retired&&!pendingFunding&&!pending;
  const maker=!!actor&&actor===trade.maker&&!!trade.details&&!!terms;
  // Only the original saved action can be retried, even if the offer has
  // since expired, changed state, or been taken by another trader.
  const saved=maker&&(availability?.pending||availability?.unknown)?availability:undefined;
  const free=maker&&!trade.taker&&!terms.taker&&!terms.rollover&&!pendingFunding&&!pending;
  const draft=free&&trade.state==="draft"&&!terms.outcome&&!draftInactive&&!draftReserved(terms)&&!saved;
  const open=free&&(trade.state==="listed"||trade.state==="paused")&&!terms.outcome;
  const returned=free&&trade.state==="withdrawn"&&terms.outcome==="withdrawal";
  const live=open&&!retired&&terms.publicUntil&&!expired;
  const renewable=(open||returned)&&!retired&&terms.publicUntil&&now>=terms.publicUntil*1000;
  return {
    retired,expired,draftInactive,retiredDraft,pendingFunding,
    publish:draft&&!retired,
    discard:draft,
    change:saved?.action??(live?trade.state==="paused"?"resume" as const:"pause" as const:undefined),
    withdraw:open?{disabled:!!saved,review:!expired}:undefined,
    renew:renewable?{disabled:!!saved,review:returned}:undefined,
  };
}
