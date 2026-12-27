import type {Trade} from "../web/src/protocol";
import {request} from "../web/src/trade/client";
import {roleOf,verifyTradeConsent} from "../web/src/trade/model";
import {newerSequence,presentTradeUpdate,type TradeUpdatePage} from "../web/src/trade/update-view";
import {wallet} from "../web/src/wallet/client";

// The shared watcher replays gaps from a market cursor. The caller keeps
// only the private sequence, which also advances for chat and case replies.
async function head(id:string){
  const {updates,cursor}=await request<TradeUpdatePage>("changes",{heads:[id]});
  const event=updates[0];
  if(!event)throw Error("No private updates for this trade. Check the trade ID and selected wallet.");
  if(updates.length!==1||event.trade_id!==id||!cursor||!/^[1-9][0-9]{0,17}$/.test(cursor)||
    !/^[1-9][0-9]{0,17}$/.test(event.seq)||newerSequence(event.seq,cursor))
    throw Error("Invalid trade update cursor.");
  return {event,cursor};
}

export async function listenForTrade(id:string,cursor:string,seconds:number,{signal,afterRevision}:{signal?:AbortSignal;afterRevision?:string}){
  signal?.throwIfAborted();
  await new Promise<void>((resolve,reject)=>{
    const cancel=()=>finish(signal?.reason);
    const stop=wallet.watchMarket(cursor,change=>{
      if(change.trade_id!==id)return;
      if(change.kind==="trade_changed"&&(afterRevision===undefined||newerSequence(change.revision,afterRevision)))finish();
      if(change.kind==="chat_changed"&&afterRevision===undefined)finish();
    },error=>{if(error)finish(error);});
    const timer=setTimeout(finish,seconds*1000);
    signal?.addEventListener("abort",cancel,{once:true});
    function finish(error?:unknown){
      clearTimeout(timer);stop();signal?.removeEventListener("abort",cancel);
      if(error)reject(error);else resolve();
    }
  });
}

export async function waitForTrade({id,after,timeout}:Record<string,string>,session:string,signal:AbortSignal){
  await wallet.prepareMarketplace();
  signal.throwIfAborted();
  await request("authenticate",{public_key:session});
  signal.throwIfAborted();
  const actor=await wallet.authorizeTrade(id,session);
  signal.throwIfAborted();
  const initial=await head(id);
  const baseline=after??initial.event.seq;
  if(newerSequence(baseline,initial.event.seq))throw Error("Cursor is ahead of this trade. Use its last cursor or 0.");
  let {event}=initial;
  if(baseline===event.seq){
    await listenForTrade(id,initial.cursor,Number(timeout??25),{signal});
    // A missed relay hint must not turn an already committed change into
    // an idle result. Check once on timeout as well as on wake.
    signal.throwIfAborted();
    ({event}=await head(id));
    if(newerSequence(baseline,event.seq))throw Error("Trade update cursor moved backwards.");
  }
  // A notification is never an approval. Verify the participant view and
  // return only metadata. In particular, do not run tradeObserved or sync.
  signal.throwIfAborted();
  const trade=await request<Trade>("trade",{id});
  signal.throwIfAborted();
  if(trade.id!==id)throw Error("Trade identifier mismatch.");
  verifyTradeConsent(trade);
  // A trade transition may have committed between the head and detail
  // reads. Never report an idle timeout alongside a newer revision.
  if(trade.event_seq&&newerSequence(trade.event_seq,event.seq)){
    ({event}=await head(id));
    signal.throwIfAborted();
  }
  if(!trade.event_seq||newerSequence(trade.event_seq,event.seq)||event.state!==trade.state)
    throw Error("Trade changed while checking the update. Wait again with the same cursor.");
  const role=roleOf(trade,actor);
  if(!role||role!==event.viewer_role)throw Error("This wallet is not a participant.");
  const changed=event.seq!==baseline;
  return {id,role,state:trade.state,revision:trade.revision,changed,cursor:event.seq,
    ...(changed?{update:{action:event.action,source:event.source,...presentTradeUpdate(event)}}:{})};
}
