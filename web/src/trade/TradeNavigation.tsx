import {chatDeadline} from "./payment-timing";
import {formatWindow,useProgressDelay} from "../ui/time";
import {ArrowLeft,Check,Clock3,Copy} from "lucide-react";
import {useEffect, useState} from "react";
import {copyPrivate} from "../installed";
import type {Trade} from "../protocol";
import {Button} from "../ui/controls";
import {tradeTitle,closedTrade,tradeStatus} from "./view";
import type {TradeDetails} from "./model";
import {readTradeDetails} from "./lifecycle";
import {fiat,paymentMethodLabel,premiumPercent} from "./catalog";
import type {ActionStep} from "./room-view";

export function TradeWorking({label="Trade action in progress",step}:{label?:string;step?:ActionStep}){
  if(step)return <div className="trade-steps" role="progressbar" aria-label={label}
    aria-valuemin={0} aria-valuemax={step.total} aria-valuenow={step.current-1} aria-valuetext={`Step ${step.current} of ${step.total}`}>
    {Array.from({length:step.total},(_,i)=><span key={i} className={i+1===step.current?"trade-working":i+1<step.current?"is-done":undefined}/>)}
  </div>;
  return <div className="trade-working" role="progressbar" aria-label={label}/>;
}

export function TradeOpening({offer}:{offer:boolean}){
  const delay=useProgressDelay(true,"opening");
  const label=offer?"Checking offer terms":"Opening trade";
  return <div className="trade-introduction">
    <div className="trade-action-feedback">
      <p className="loading-status" role="status">{label}…</p>
      {delay>=250&&<TradeWorking label={label}/>}
    </div>
  </div>;
}

export function ListingClock({end,now,label="Listed",compact=false}:{end?:number;now:number;label?:string;compact?:boolean}){
  if(!end)return null;
  if(now>=end*1000&&label!=="Draft")return <span className="listing-clock">Offer expired</span>;
  const minutes=Math.max(0,Math.ceil((end*1000-now)/60000));
  return <span className="listing-clock" role="timer" title={new Date(end*1000).toLocaleString()}>
    <Clock3 size={13} aria-hidden="true"/>{compact?<span className="sr-only">Listing time: </span>:`${label} · `}{minutes?`${formatWindow(minutes*60)} left`:"ended"}
  </span>;
}

export function DeadlineChip({state,terms,now}:{state:Trade["state"];terms:Pick<TradeDetails,"deadline"|"publicUntil"|"draftExpiresAt"|"paymentOptions"|"paymentMethod"|"paymentReadyAt">;now:number}) {
  if(["draft","listed","paused"].includes(state)){
    const end=state==="draft"?terms.draftExpiresAt:terms.publicUntil;
    return <ListingClock end={end} now={now} label={state==="draft"?"Draft":state==="paused"?"Listing window":"Listed"}/>;
  }
  const deadline=chatDeadline(terms)??0,window=deadline-(terms.paymentReadyAt??deadline);
  // When the two clocks differ, keep the payment deadline visible even
  // after chat closes. Neither timer restricts payment reports or release.
  if(!deadline||!["funded","payment_sent","cancelling"].includes(state))return null;
  const remaining=deadline*1000-now;
  const stamp=(at:number)=>new Date(at*1000).toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"short"});
  const stamped=stamp(deadline);
  const payment=terms.deadline&&terms.deadline!==deadline
    ? <small className="trade-payment-limit">Payment window {now>=terms.deadline*1000?"ended":"ends"} {stamp(terms.deadline)}</small>:null;
  if(Math.floor(now/1000)>=deadline)return <span className="trade-deadline is-expired" role="timer">
    <span>Chat closed ({stamped})</span>{payment}
  </span>;
  const minutes=Math.max(1,Math.ceil(remaining/60000));
  const urgency=minutes<=10?"is-urgent":window>0&&remaining<=window*500?"is-warn":"";
  return <span className={`trade-deadline ${urgency}`} role="timer">
    <span>Chat closes {stamped}</span>
    <small className="trade-time-left"><Clock3 size={14} aria-hidden="true"/>{formatWindow(minutes*60)} left</small>
    {payment}
  </span>;
}

function TradeNumber({id,offline}:{id:string;offline?:boolean}) {
  const [result,setResult]=useState<"copied"|"failed">();
  useEffect(()=>{
    if(!result)return;
    const timer=setTimeout(()=>setResult(undefined),2000);
    return ()=>clearTimeout(timer);
  },[result]);
  async function copyID() {
    try { await copyPrivate(id); setResult("copied"); }
    catch { setResult("failed"); }
  }
  return <>
    <button type="button" className="trade-number" title={id} aria-label={`Copy trade ID ${id.slice(-6)}`} onClick={copyID}>
      <span>{offline?<span className="trade-offline">Offline · </span>:"Trade ID: "}{id.slice(-6)}</span>
      {result==="copied"?<Check aria-hidden="true"/>:<Copy aria-hidden="true"/>}
    </button>
    <span role="status" className={result==="failed"?"caption":"sr-only"}>{result==="copied"?"Trade ID copied":result==="failed"?"Copy failed":offline?"You’re offline. Showing saved records.":""}</span>
  </>;
}

// Before a match, paymentMethod is only the first option in the offer.
export function tradePaymentSummary(display:TradeDetails|Trade["listing_display"],selected?:string) {
  if(!display)return;
  if("paymentOptions" in display&&display.taker)return paymentMethodLabel(display.paymentMethod);
  const methods="paymentOptions" in display?display.paymentOptions.map(o=>o.method):display.methods;
  if(!methods?.length)return;
  if(selected&&methods.includes(selected))return paymentMethodLabel(selected);
  return methods.length===1?paymentMethodLabel(methods[0]):`${methods.length} payment methods`;
}

export type RoomNavigation={onBack:()=>void;backLabel:string;offline?:boolean};
export function TradeNavigation({trade,actor,onBack,backLabel,offline,take}:RoomNavigation&{
  trade?:Trade;actor?:string;
  // A restored take can be pending without a local quote. Never present the listing maximum as its amount.
  take?:{fiat?:string;method?:string}|null;
}) {
  const terms=trade?.details?readTradeDetails(trade):undefined;
  const display=terms??trade?.listing_display;
  // A matched trade keeps the advertised range in its signed terms. Only the
  // agreed payment belongs on the room heading and on the eventual receipt.
  const minimum = !take?.fiat && !trade?.taker && display?.minimumFiat;
  return <header className="detail-navigation">
    <div className="detail-heading">
      <Button variant="quiet" onClick={onBack} aria-label={backLabel} title={backLabel}><ArrowLeft aria-hidden="true"/></Button>
      <div className="detail-title">
        <h2>{tradeTitle(trade,actor).replace("Bitcoin","BTC")}{trade&&take!==null&&<span className="detail-amount">
          {minimum && minimum!==trade.maximum_fiat_minor ? `${fiat(minimum,trade.fiat_currency)}–` : ""}
          {fiat(take?.fiat ?? (trade.taker ? trade.fiat_minor : trade.maximum_fiat_minor ?? trade.fiat_minor), trade.fiat_currency)} {trade.fiat_currency}
        </span>}</h2>
        {display&&take!==null&&<p className="detail-payment-context">
          {tradePaymentSummary(display,take?.method)} · {premiumPercent(display.premiumBps)}
        </p>}
      </div>
    </div>
    <div className="detail-context">
      {trade&&<TradeNumber key={trade.id} id={trade.id} offline={offline}/>}
      {!display&&(!trade||!closedTrade(trade))&&<span className="status-label">{trade?tradeStatus(trade):"Review first"}</span>}
    </div>
  </header>;
}
