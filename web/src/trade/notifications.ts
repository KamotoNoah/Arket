import type {TradeReminder} from "./attention";
import {buyerEscrowCheck,confirmedReturn,newerSequence,type TradeUpdate} from "./update-view";

// Chat, deposit pairing and financial actions can share a state. In particular,
// a declined cancellation can restore payment_sent without a new report.
export function notificationKind(event:TradeUpdate){
  if(buyerEscrowCheck(event))return "paired";
  if(confirmedReturn(event))return "returned";
  const {action,state,source,viewer_role}=event;
  const peer=source==="peer";
  switch(action){
    case "match":
      if(peer&&state==="funded"&&viewer_role==="buyer")return "ready";
      return peer&&state==="matched"?"accepted":undefined;
    case "fund_manually":return source==="platform"&&state==="matched"&&viewer_role==="seller"?"follow_up":undefined;
    case "chat":return peer&&["matched","funded","payment_sent","cancelling"].includes(state)?"message":undefined;
    // The buyer's own wallet can complete readiness automatically in the background.
    case "payout":return state==="funded"&&(viewer_role==="buyer"?source==="you":peer)?"ready":undefined;
    case "paid":return peer&&state==="payment_sent"&&viewer_role==="seller"?"reported":undefined;
    case "cancel":return peer&&state==="cancelling"?"cancel":undefined;
    case "decline":return peer&&["matched","funded","payment_sent"].includes(state)?"declined":undefined;
    case "cancel_early":
    case "refund":return peer&&state==="refunding"?"cancelled":undefined;
    case "dispute":return peer&&state==="disputed"?"dispute":undefined;
    case "case_reply":return source==="platform"&&state==="disputed"?"case_reply":undefined;
    case "open_bitcoin":return source==="platform"&&state==="disputed"?"exit_available":undefined;
    case "ruling":return source==="platform"&&state==="disputed"?"ruling":undefined;
    case "escrow_follow_up":return source==="platform"?"follow_up":undefined;
    case "return_follow_up":return source==="platform"&&state==="refunding"?"recover":undefined;
    case "review":return source==="platform"&&state==="disputed"?"follow_up":undefined;
    case "publish":
    case "withdraw":return state==="paused"?"follow_up":undefined;
    case "complete":
      if(state==="completed")return "completed";
      if(state==="resolved")return "resolved";
  }
}

type Kind=NonNullable<ReturnType<typeof notificationKind>>|TradeReminder["kind"];
const priority={
  paired:2,returned:2,
  message:1,case_reply:2,statement_due:4,accepted:2,completed:2,cancelled:2,resolved:2,declined:2,cancel:2,
  ready:3,reported:3,funding_due:4,payment_due:4,recover:4,dispute:4,ruling:4,exit_available:4,follow_up:4,offer_due:2,escrow_due:4,
} satisfies Record<Kind,number>;
type Single={kind:Kind;event:TradeUpdate|TradeReminder};
export type TradeNotice=Single|{kind:"multiple";event?:undefined};

// One instance per unlocked wallet. The first authenticated cursor remains
// the baseline across reconnects. Grants arrive independently, so a global
// high-water mark would drop updates for trades authorized later.
export function reminderKey(alert:TradeReminder){
  return [alert.trade_id,alert.kind,alert.at].join("/");
}
export function tradeNotifications(){
  let baseline:string|undefined;
  const seen=new Map<string,string>();
  // One burst per conversation while away. A trader message must never
  // silence the arbiter's private thread or a different trade.
  const quietThreads=new Set<string>();
  const sentAt=new Map<string,number>();
  let shown:TradeNotice|undefined;
  let lastAt=-Infinity;
  return {
    start(cursor:string){baseline??=cursor;},
    foreground(){quietThreads.clear();shown=undefined;},
    ingest(rows:readonly (TradeUpdate|TradeReminder)[],away:boolean,now=performance.now(),eligible?:readonly TradeReminder[]):TradeNotice|"clear"|undefined{
      if(baseline===undefined)return;
      const candidates=new Map<string,Single>();
      const posted=shown?.event;
      let superseded=!!(eligible&&posted&&"kind" in posted&&!eligible.some(value=>reminderKey(value)===reminderKey(posted)));
      for(const event of rows){
        const id=event.trade_id;
        if("seq" in event){
          if(!newerSequence(event.seq,seen.get(id)??baseline))continue;
          seen.set(id,event.seq);
        }
        if(!away)continue;
        // Keep a payment report over a following chat, but remove a withdrawn
        // request even when the withdrawal arrives in a separate batch.
        if(shown?.event?.trade_id===id&&shown.event.state!==event.state)superseded=true;
        const previous=candidates.get(id);
        if(previous&&previous.event.state!==event.state)candidates.delete(id);
        const kind="kind" in event?event.kind:notificationKind(event);
        if(!kind)continue;
        if(kind==="message"&&now-(sentAt.get(id)??-Infinity)<15_000)continue;
        if(kind==="message"||kind==="case_reply"||kind==="cancel"){
          const key=kind+"/"+id;
          if(quietThreads.has(key)||now-(sentAt.get(key)??-Infinity)<60_000)continue;
        }
        const current=candidates.get(id);
        if(!current||priority[kind]>=priority[current.kind])candidates.set(id,{kind,event});
      }
      if(superseded)shown=undefined;
      const first=candidates.values().next().value;
      if(!first)return superseded?"clear":undefined;
      const burst=now-lastAt<15_000?shown:undefined;
      if(burst?.kind==="multiple")return;
      const anotherTrade=burst&&burst.event.trade_id!==first.event.trade_id;
      if(candidates.size===1&&burst&&burst.event.trade_id===first.event.trade_id&&
        (burst.kind===first.kind||priority[burst.kind]>priority[first.kind]))return;
      // One OS slot. If several trades change together the tap opens the
      // whole inbox, with no single trader's portrait on a group alert.
      shown=candidates.size>1||anotherTrade?{kind:"multiple"}:first;
      lastAt=now;
      for(const {kind,event} of candidates.values()){
        sentAt.set(event.trade_id,now);
        if(kind==="message"||kind==="case_reply"||kind==="cancel"){
          const key=kind+"/"+event.trade_id;
          if(kind!=="cancel")quietThreads.add(key);
          sentAt.set(key,now);
        }
      }
      return shown;
    },
  };
}
