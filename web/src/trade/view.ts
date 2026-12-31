import type {Trade} from "../protocol";
import type {WalletState} from "../wallet/types";
import type {LockedOutput,TradeDetails} from "./model";
import {participantRole,readTradeDetails} from "./lifecycle";

// Display only: missing observed contributions identify the waiting party;
// this grants neither funding admission nor authority to pay/release.
export function fundingWaiting(trade:Pick<Trade,"maker_role">,locks:ReadonlyArray<Pick<LockedOutput,"role">>,paired=true):string{
 const locked=new Set(locks.map(lock=>lock.role));
 const buyerBond=trade.maker_role==="buyer"?"maker_bond":"taker_bond";
 const sellerBond=trade.maker_role==="seller"?"maker_bond":"taker_bond";
 const needsBuyer=!locked.has(buyerBond);
 const needsSellerBond=!locked.has(sellerBond);
 const needsPrincipal=needsSellerBond||trade.maker_role==="seller"&&!paired;
 if(needsBuyer&&(needsPrincipal||needsSellerBond))return "Waiting for both traders to lock the remaining funds.";
 if(needsBuyer)return "Waiting for the buyer to lock their refundable deposit.";
 if(needsPrincipal&&needsSellerBond)return "Waiting for the seller to lock the Bitcoin and their refundable deposit.";
 if(needsPrincipal)return "Waiting for the seller to lock the Bitcoin.";
 return paired?"Waiting for the buyer’s payout approval.":"Waiting for the maker to secure the offer deposit.";
}

export function closedTrade(trade:Pick<Trade,"state">&Partial<Pick<Trade,"maker"|"taker"|"details">>,actor?:string,parsed?:Pick<TradeDetails,"outcome"|"earlyCancellation">){
 if(["completed","withdrawn","refunded","resolved"].includes(trade.state))return true;
 if(trade.state!=="refunding"||!actor||actor!==trade.maker&&actor!==trade.taker||(!trade.details&&!parsed))return false;
 try{
  const d=parsed??JSON.parse(trade.details!) as TradeDetails;
  return d.outcome==="early_refund"&&!!d.earlyCancellation?.returns[actor]?.observed;
 }catch{return false;}
}
const labels:Record<Trade["state"],string>={
 draft:"Offer draft",listed:"Open offer",paused:"Paused",matched:"Deposits pending",funded:"Escrow funded",payment_sent:"Payment sent",
 releasing:"Releasing Bitcoin",completed:"Completed",withdrawing:"Returning your deposit",withdrawn:"Withdrawn",
 cancelling:"Cancellation requested",refunding:"Returning locked funds",refunded:"Cancelled",disputed:"Dispute open",
 adjudicating:"Settling dispute",resolved:"Dispute settled",
};
export const tradeStatus=(trade:Trade,actor?:string,parsed?:Pick<TradeDetails,"outcome"|"earlyCancellation"|"expiryReturn"|"payout">)=>{
 const label=labels[trade.state];
 if(trade.state!=="withdrawing"&&trade.state!=="refunding"&&trade.state!=="funded")return label;
 if(!parsed&&trade.details){
  try{parsed=JSON.parse(trade.details);}catch{return label;}
 }
 if(!parsed)return label;
 // Summary rows and newly funded joint trades can lack a buyer payout.
 if(trade.state==="funded")return parsed.payout?"Ready for payment":label;
 if(trade.state==="withdrawing"){
  const claim=parsed.expiryReturn;
  return claim?.timelockRetryAt&&!claim.observed?"Waiting for Bitcoin block time":label;
 }
 const early=parsed.earlyCancellation;
 if(!closedTrade(trade,actor,parsed))return actor&&early?.returns[actor]?.swept?"Approve a batch return":label;
 if(!early)return "Cancelled";
 const opener=early.consent?.command.actor;
 const waiting=early.makerTimeout?!early.penalty?.observed:opener&&!early.returns[opener]?.observed;
 return waiting?"Funds returned · compensation pending":"Cancelled";
};
export const statusTone=(trade:Pick<Trade,"state">)=>trade.state==="matched"?"caution":["funded","completed","withdrawn"].includes(trade.state)?"positive":["payment_sent","releasing","withdrawing"].includes(trade.state)?"accent":"neutral";
export const estimatedTrade=(trade:Pick<Trade,"state">)=>trade.state==="draft"||trade.state==="listed"||trade.state==="paused";
export function tradeTitle(trade?:Trade,actor?:string){
 if(!trade)return "Bitcoin trade";
 if(closedTrade(trade,actor))return "Trade receipt";
 return trade.state==="listed"&&actor!==trade.maker?trade.maker_role==="buyer"?"Sell Bitcoin":"Buy Bitcoin":activityAction(trade,actor);
}
export function tradePeople(trade:Pick<Trade,"details">,actor?:string,parsed?:Pick<TradeDetails,"maker"|"taker">){
 if(!trade.details&&!parsed)return {};
 try{
  const {maker,taker}=parsed??JSON.parse(trade.details!) as TradeDetails;
  const own=maker.actor===actor?maker:taker?.actor===actor?taker:undefined;
  return {own,peer:own?.actor===maker.actor?taker:maker,maker};
 }catch{return {};}
}
export function activityAction(trade:Trade,actor?:string){
 const role=participantRole(trade,actor);
 return role==="buyer"?"Buy Bitcoin":role==="seller"?"Sell Bitcoin":"Bitcoin trade";
}

export function tradeEventTime(trade:Trade){
 const at=trade.event_at?Date.parse(trade.event_at):NaN;
 return Number.isFinite(at)?at:undefined;
}

// History pages are fetched by ID. Order only the loaded receipts, leaving
// the page cursor, active offers and attention queue untouched.
export function historyOrder(a:Trade,b:Trade){
 const first=tradeEventTime(a)??-Infinity,second=tradeEventTime(b)??-Infinity;
 if(first!==second)return second-first;
 const left=BigInt(a.event_seq??0),right=BigInt(b.event_seq??0);
 return left===right?0:left>right?-1:1;
}

// After a match, the next action replaces the publication tracker.
export function offerStage(trade:Trade){
 if(trade.state==="draft")return 0;
 if(trade.state==="listed"||trade.state==="paused")return 1;
}

export function currentFeedback(trade:Trade,wallet:Pick<WalletState,"tradeFeedback">,participant:boolean){
  const feedback=wallet.tradeFeedback?.[trade.id];
  if(!feedback)return;
  // A public removal can beat our private match. Keep the submitted take or
  // its return visible until the wallet resolves it, even on a newer listing.
  if(participant||!feedback.pending){
    if(feedback.revision?BigInt(feedback.revision)<BigInt(trade.revision):feedback.phase&&feedback.phase!==trade.state){
      // The draft reservation can reach the room before its writer reply.
      // Only the very same pending deposit can span this revision change.
      if(feedback.pending&&feedback.intent==="publish"&&trade.state==="draft"&&feedback.depositID&&
        trade.details&&readTradeDetails(trade).funding?.[trade.maker]?.operation===feedback.depositID)return feedback;
      return;
    }
  }
  // Stage-only callbacks can arrive after the receipt, with no phase or
  // with the receipt's own revision. The completed step cannot own the room.
  if(feedback.pending&&(
    feedback.intent==="secure"&&(trade.state==="funded"||trade.state==="payment_sent")||
    feedback.intent==="publish"&&trade.state==="listed"||
    feedback.intent==="match"&&participant
  ))return;
  return feedback;
}

// The same user action can span several provider calls and trade revisions.
export const tradeProgressText={
  offer:"Saving draft…",
  publish:"Checking your funds…",
  match:"Securing your trade…",
  secure:"Securing your trade…",
  release:"Sending Bitcoin to the buyer…",
  withdraw:"Returning your deposit…",
  refund:"Returning your funds…",
  return:"Returning your funds…",
  ruling:"Completing the dispute payment…",
};
