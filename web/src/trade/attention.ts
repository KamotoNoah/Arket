import type {Trade} from "../protocol";
import {escrowRenewalAt,jointPaymentReady,makerFundingDeadline,participantRole,readTradeDetails,rotationTarget} from "./lifecycle";
import type {TradeDetails} from "./model";
import {tradeProgressText} from "./view";

export type TradeReminder={
  kind:"funding_due"|"payment_due"|"statement_due"|"recover"|"offer_due"|"escrow_due";
  trade_id:string;
  state:Trade["state"];
  at:number;
  until?:number;
};
export type Attention={rank:number;label:string;deadline?:number;reminder?:TradeReminder};

// Use the recorded clocks, including the selected payment method's actual
// window. A reminder is a reason to open the trade, never to sign or pay.
function warning(start:number,end:number,cap:number){
  return end-Math.min(cap,Math.ceil((end-start)/5));
}
const hour=new Intl.DateTimeFormat(undefined,{hour:"numeric",minute:"2-digit"});
function tradeAttention(trade:Trade,actor:string|undefined,now:number,d:TradeDetails):Attention|undefined{
  const role=participantRole(trade,actor);
  if(!actor||!role)return;
  // Never prompt the buyer to send money while the room asks them to wait.
  if((trade.state==="funded"||trade.state==="payment_sent")&&rotationTarget(d))
    return {rank:1,label:"Check escrow"};
  const row={trade_id:trade.id,state:trade.state};
  switch(trade.state){
    case "listed":{
      const end=d.publicUntil;
      if(actor!==trade.maker||!end||end<=now||!d.latestMatchAt||end>d.latestMatchAt||
        !d.publicDuration||d.locks?.[0]?.role!=="maker_bond"||d.outcome)return;
      const at=warning(end-d.publicDuration,end,1800);
      return {rank:5,label:"Offer live",reminder:{...row,kind:"offer_due",at,until:end}};
    }
    case "matched":{
      if(actor===trade.maker&&d.outcome==="pairing")return {rank:5,label:role==="seller"?"Lock approved":tradeProgressText.secure};
      const end=makerFundingDeadline(trade,d);
      if(!end||!d.matchedAt||d.matchProof?.matchedAt!==d.matchedAt||end<=d.matchedAt)return;
      if(actor===trade.taker){
        const reminder:TradeReminder={...row,kind:"recover",at:end};
        return now>=end?{rank:2,label:"Recover funds",reminder}:{rank:5,label:"Waiting for maker",reminder};
      }
      if(now>=end)return {rank:5,label:"Funding ended"};
      return {rank:0,label:role==="seller"?"Secure by "+hour.format(end*1000):"Securing deposit",deadline:end,
        reminder:{...row,kind:"funding_due",at:warning(d.matchedAt,end,300),until:end}};
    }
    case "funded":{
      if(role!=="buyer"||d.paymentReport||d.outcome||d.dispute||d.cancellation)return;
      const {paymentReadyAt:start,deadline:end,timingProof:proof}=d;
      if(!start||!end||end<=start||proof?.readyAt!==start||proof.deadline!==end)return;
      if(now>=end)return {rank:1,label:"Review payment"};
      const checking=!d.payout&&(d.readinessProof||jointPaymentReady(d));
      return {rank:1,label:checking?"Check escrow":"Payment due",deadline:end,
        reminder:{...row,kind:"payment_due",at:warning(start,end,900),until:end}};
    }
    case "payment_sent":
      if(role==="seller"&&d.paymentReport)return {rank:1,label:"Check payment",deadline:d.deadline};
      break;
    case "refunding":{
      const early=d.earlyCancellation,leg=early?.returns[actor];
      if(d.outcome==="early_refund"&&early&&(leg?leg.swept&&!leg.observed:!early.makerTimeout)&&
          d.locks.some(lock=>lock.role===(actor===trade.maker?"maker_bond":"taker_bond")))
        return {rank:2,label:"Recover funds",reminder:{...row,kind:"recover",at:0}};
      break;
    }
    case "cancelling":
      if(d.cancellation&&d.cancellation.command.actor!==actor)return {rank:3,label:"Review cancellation"};
      break;
    case "disputed":
      if(d.ruling&&!d.executor&&(d.approvers==="either"||d.approvers===role)&&
         (!d.priorRulingConsent||d.priorRulingConsent.command.actor===actor))return {rank:1,label:"Review ruling"};
      if(!d.ruling&&!d.priorRuling&&!d.evidence?.[actor]){
        const end=d.statementDeadline;
        if(!d.dispute||!end)return {rank:3,label:"Review dispute"};
        if(now>=end)return {rank:3,label:"Statement deadline passed"};
        return {rank:1,label:"Statement due",deadline:end,
          reminder:{...row,kind:"statement_due",at:end-7200,until:end}};
      }
  }
}

// Preserve the original stable order for ties. Only the closest future
// transition needs a timer, regardless of how many trades are waiting.
export function prioritizeTrades(active:Trade[],actorFor:(trade:Trade)=>string|undefined,now:number){
  const priorities=new Map<string,Attention>();
  const reminders:TradeReminder[]=[];
  const deadlines:TradeReminder[]=[];
  let next=Infinity;
  function record(alert:TradeReminder){
    if(!Number.isSafeInteger(alert.at)||alert.until!==undefined&&(!Number.isSafeInteger(alert.until)||alert.until<=now))return;
    if(alert.at>0)deadlines.push(alert);
    if(alert.at>now)next=Math.min(next,alert.at);
    else{
      reminders.push(alert);
      if(alert.until)next=Math.min(next,alert.until);
    }
  }
  for(const trade of active){
    if(!trade.details||!["listed","matched","funded","payment_sent","refunding","cancelling","disputed"].includes(trade.state))continue;
    const actor=actorFor(trade);
    if(!participantRole(trade,actor))continue;
    try{
      const d=readTradeDetails(trade);
      const item=tradeAttention(trade,actor,now,d);
      if(item&&trade.state!=="listed")priorities.set(trade.id,item);
      if(item?.reminder)record(item.reminder);
      // Give a pre-authorized renewal time to finish. Warn when the same
      // locks still have less than one day of their two-day window left.
      const opens=escrowRenewalAt(trade,d);
      if(opens!==undefined&&opens>0&&d.escrowExpiresAt)
        record({kind:"escrow_due",trade_id:trade.id,state:trade.state,at:d.escrowExpiresAt-86400,until:d.escrowExpiresAt});
    }catch{continue;}
  }
  const trades=priorities.size?active.slice().sort((left,right)=>{
    const a=priorities.get(left.id),b=priorities.get(right.id);
    return (a?.rank??5)-(b?.rank??5)||(a?.deadline??Infinity)-(b?.deadline??Infinity);
  }):active;
  return {trades,priorities,reminders,deadlines,next};
}
