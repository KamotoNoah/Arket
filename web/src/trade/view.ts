import type {Trade} from "../protocol";
import type {LockedOutput,TradeDetails} from "./model";
import {fullySecuredMatch,participantRole,sellerFunded} from "./lifecycle";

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
// UI preflight only; the locked coordinator transition still decides authority.
// Match its whole-second boundary and fail closed for missing current terms.
// The agreed payment-and-confirmation time has passed. This records elapsed
// time only: it proves neither payment nor nonpayment, so it never authorizes
// or forbids a settlement action by itself.
export function agreedTimePassed(trade:Pick<Trade,"details">,now=Date.now(),parsed?:Pick<TradeDetails,"deadline">) {
  const deadline=parsed?parsed.deadline:JSON.parse(trade.details??"{}").deadline;
  return Number.isSafeInteger(deadline)&&deadline!>0&&Math.floor(now/1000)>=deadline!;
}
const labels:Record<Trade["state"],string>={
 draft:"Offer draft",listed:"Open offer",paused:"Paused",matched:"Deposits pending",funded:"Ready for payment",payment_sent:"Payment sent",
 releasing:"Releasing Bitcoin",completed:"Completed",withdrawing:"Returning your deposit",withdrawn:"Withdrawn",
 cancelling:"Cancellation requested",refunding:"Returning locked funds",refunded:"Cancelled",disputed:"Dispute open",
 adjudicating:"Settling dispute",resolved:"Dispute settled",
};
export const tradeStatus=(trade:Trade,actor?:string,parsed?:Pick<TradeDetails,"outcome"|"earlyCancellation">)=>{
 if(trade.state!=="refunding"||!closedTrade(trade,actor,parsed))return labels[trade.state];
 const early=(parsed??JSON.parse(trade.details!)).earlyCancellation;
 return early?.makerTimeout&&!early.penalty?.observed?"Funds returned · compensation pending":"Cancelled";
};
export const statusTone=(trade:Pick<Trade,"state">)=>trade.state==="matched"?"caution":["funded","completed","withdrawn"].includes(trade.state)?"positive":["payment_sent","releasing","withdrawing"].includes(trade.state)?"accent":"neutral";
export const estimatedTrade=(trade:Pick<Trade,"state">)=>trade.state==="draft"||trade.state==="listed"||trade.state==="paused";
export const chatWritable=(trade:Pick<Trade,"state">)=>["funded","payment_sent","cancelling"].includes(trade.state);
export const chatReadable=(trade:Pick<Trade,"state">)=>chatWritable(trade)||["disputed","adjudicating"].includes(trade.state);
export function emptyTradeChat(state:Trade["state"],role:"buyer"|"seller",canWrite:boolean){
 if(!canWrite||state==="cancelling")return "No messages were exchanged.";
 if(state==="payment_sent")return role==="buyer"?"You reported the payment. Don’t pay again.":"Check your account for the full payment before releasing Bitcoin.";
 return role==="buyer"?"Agree with seller on where to send the payment":"Agree with buyer on where to send the payment";
}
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
export function mergeTrades(current:Trade[],incoming:Trade[],fresh=false){
 const values=new Map(current.map(trade=>[trade.id,trade]));
 for(const trade of incoming){
  const previous=values.get(trade.id);
  // A late page is a display snapshot, never permission to roll back an event
  // or replace already fetched details with a same-revision history summary.
  // A fresh active snapshot after audit/reconnect may correct conflicting
  // same-revision display state. It grants no financial authority.
  if(!previous||BigInt(trade.revision)>BigInt(previous.revision)||trade.revision===previous.revision&&(fresh&&trade.state!==previous.state||trade.state===previous.state&&(!previous.details||trade.details)))values.set(trade.id,trade);
 }
 return [...values.values()].sort((a,b)=>a.id.localeCompare(b.id));
}
export function activityAction(trade:Trade,actor?:string){
 const role=participantRole(trade,actor);
 return role==="buyer"?"Buy Bitcoin":role==="seller"?"Sell Bitcoin":"Bitcoin trade";
}

// Presentation follows the existing trade states; clicks grant no progress.
export function tradeStage(trade:Trade,chatReady=true):number{
 if(trade.state==="completed")return 5;
 if(trade.state==="releasing")return 4;
 if(trade.state==="funded")return chatReady?3:2;
 if(trade.state==="payment_sent")return 3;
 if(trade.state==="matched")return 2;
 if(trade.state==="listed"||trade.state==="paused")return 1;
 return 0;
}

// Shared by the product room and its lab. A readable conversation is not
// permission to report fiat or authority to send a command.
export function tradeRoomStatus(trade:Trade,d:TradeDetails,actor:string,visible:boolean,chatReady:boolean,evidenceSubmitted:boolean){
 const role=participantRole(trade,actor);
 const sellerSecured=role==="seller"&&fullySecuredMatch(trade,d);
 const matched=trade.state==="matched"&&!!d.taker&&!!role;
 const active=chatReadable(trade)||matched;
 return {role,sellerSecured,active,closed:closedTrade(trade,actor,d),canChat:chatWritable(trade)||matched&&(role==="buyer"||sellerFunded(trade,d)),
  chatView:visible&&active&&role&&!evidenceSubmitted&&!d.ruling?d.disputeTranscriptDigest??d.dispute?.command.command_id??"live":undefined,
  stage:sellerSecured&&chatReady?3:tradeStage(trade,chatReady),
  securing:!!role&&(trade.state==="matched"&&!sellerSecured||(trade.state==="funded"||sellerSecured)&&!chatReady)};
}

export function contributionProgress(roles:readonly LockedOutput["role"][],maker:Trade["maker_role"]){
 return maker==="buyer"&&roles.includes("taker_bond")?"Locking your Bitcoin and deposit":"Locking your deposit";
}
