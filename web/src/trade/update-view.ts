import type {TradeReminder} from "./attention";
import type {components} from "../api.gen";

export type TradeUpdate = components["schemas"]["TradeUpdate"];
export type TradeDestination = TradeUpdate | {trade_id:string};
export type TradeCue=TradeUpdate|TradeReminder;
export type TradeUpdatePage = { updates:TradeUpdate[]; next?:string; cursor?:string };

const titles = {
  draft:"Offer draft saved",
  discard:"Offer draft discarded",
  publish:"Your offer is live",
  pause:"Your offer is paused",
  resume:"Your offer is live again",
  match:"You accepted an offer",
  pair_bond:"Securing trade funds",
  funding:"Funding started",
  activate_sale:"Sale funding approved",
  payout:"Trade ready for payment",
  paid:"You reported payment",
  release:"Bitcoin release started",
  withdraw:"Offer closed. Deposit return started",
  cancel_early:"Trade cancelled. Returns are pending",
  return_cancelled:"Cancellation return started",
  cancel:"You asked to cancel",
  decline:"Cancellation request declined",
  retract:"Cancellation request withdrawn",
  refund:"Cancellation agreed. Return started",
  prepared:"Settlement prepared",
  complete:"Trade payment confirmed",
  chat:"Message sent",
  dispute:"Dispute opened",
  replace_payout: "Buyer payout approved",
  renew_escrow: "Escrow update approved",
  evidence:"Dispute statement saved",
  accept_ruling:"Ruling approved. Settlement started",
  bitcoin:"Unilateral exit approved",
  handoff_bitcoin:"Coordinator received the approved unilateral exit payout",
  review:"Trade reviewed",
  ruling:"The platform signed a ruling",
  standing:"Trade updated",
  admin:"Bitcoin settlement progress updated",
} satisfies Record<components["schemas"]["TradeCommand"]["action"],string>;

const confirmed:Record<string,string> = {
  matched:"Trade funding updated",
  completed:"Bitcoin released",
  withdrawn:"Offer deposit returned",
  refunding:"Cancellation return updated",
  refunded:"Cancellation payments confirmed",
  resolved:"Dispute payment confirmed",
};

// A taker's own completion can also retire a failed pairing. Only a peer's
// completion asks the buyer to verify escrow. The payment window opens later.
export function buyerEscrowCheck(event:TradeUpdate){
  return event.action==="complete"&&event.state==="matched"&&event.source==="peer"&&event.viewer_role==="buyer";
}

export function confirmedReturn({action,state,source}:TradeUpdate){
  if(state==="refunding")return source==="platform"&&action==="contribution_returned";
  if(state!=="refunded"&&state!=="withdrawn")return false;
  return action==="complete"||source==="platform"&&(action==="review"||
    action==="withdraw"&&state==="withdrawn"||action==="maker_penalty"&&state==="refunded");
}

export function presentTradeUpdate(event:TradeCue){
  if("kind" in event)return {title:{
    funding_due:"Funding deadline soon. Check your trade.",
    statement_due:"Time is running out to submit your dispute statement.",
    payment_due:"Your payment window is ending soon.",
    recover:"Your locked funds are ready to return.",
    offer_due:"Your offer is ending soon.",
    escrow_due:"Check your escrow before it expires.",
  }[event.kind],attention:true};
  const {action,source,state}=event, other=source==="peer";
  let title=Object.hasOwn(titles,action)?titles[action as keyof typeof titles]:"Trade updated";
  let attention=confirmedReturn(event);
  switch(action){
    case "publish":
      if(state==="paused"){title="Offer wasn’t published. Your deposit is still locked.";attention=true;}
      break;
    case "match":
      if(state==="funded")title="Offer accepted. The payment window is open.";
      else if(other)title="Your offer was accepted";
      attention=other;
      break;
    case "fund_manually":
      if(source==="platform"&&state==="matched"&&event.viewer_role==="seller"){title="Fund your sale manually";attention=true;}
      break;
    case "paid":
      if(other)title="The buyer reported payment";
      attention=other;
      break;
    case "case_reply":
      if(source==="platform"&&state==="disputed"){title="The arbiter replied to you";attention=true;}
      break;
    case "chat":
      if(other)title="New message in your trade";
      attention=other;
      break;
    case "cancel":
      if(other)title="The other trader asked to cancel";
      attention=other;
      break;
    case "open_bitcoin":
      title="A unilateral exit is available for review";
      attention=true;
      break;
    case "accept_ruling":
      if(state==="disputed")title="Unilateral exit selected for this ruling";
      break;
    case "withdraw":
      if(state==="withdrawn")title=confirmed.withdrawn;
      if(state==="paused"){title="Offer paused. Check your deposit return.";attention=true;}
      break;
    case "maker_penalty":
      title=state==="refunded"?confirmed.refunded:"Cancellation payment updated";
      break;
    case "contribution_returned":
      if(attention)title="Your funds have returned. Compensation settles separately.";
      break;
    case "return_follow_up":
      if(source==="platform"&&state==="refunding"){title="Approve a batch return of your funds";attention=true;}
      break;
    case "review":
      if(state==="disputed"){title="Escrow renewed. Review your dispute.";attention=true;}
      else if(Object.hasOwn(confirmed,state))title=confirmed[state];
      break;
    case "complete":
      title=Object.hasOwn(confirmed,state)?confirmed[state]:title;
      if(state==="refunding")title=other?"The other trader’s cancellation payment was confirmed":"Your cancellation payment was confirmed";
      if(buyerEscrowCheck(event)){title="Open your trade to verify escrow";attention=true;}
      if(state==="completed"||state==="resolved")attention=true;
      break;
    case "escrow_follow_up":
      title=state==="disputed"||state==="adjudicating"?"Open Arket to keep your disputed trade protected.":"Payment still unresolved. Open the trade to get help.";
      attention=true;
      break;
    case "payout":
    case "ruling":
      attention=true;
      break;
    case "cancel_early":
    case "decline":
    case "refund":
    case "dispute":
      attention=other;
      break;
  }
  return {title,attention};
}

export function newerSequence(a:string,b:string){
  return BigInt(a)>BigInt(b);
}
