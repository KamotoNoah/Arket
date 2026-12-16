import {useEffect,useLayoutEffect,useMemo,useState} from "react";
import type {Trade} from "../protocol";
import {FinancialBusy,type WalletState} from "../wallet/types";
import {syncOwner} from "./follow-up";
import {closedTrade} from "./view";
import {participantRole} from "./lifecycle";

type SyncFailure={id:string;revision:string;error:Error};

// A coordinator revision can satisfy a newer read. A local wake or a completed
// recovery asks for another pass even when the coordinator row did not change.
export function useTradeSync({wallet,trade,actor,state,working,pending,onTrade}:{
  wallet:Pick<typeof import("../wallet/client").wallet,"tradeAction">;
  trade:Trade;
  actor:string;
  state:WalletState;
  working:boolean;
  pending:boolean;
  onTrade:(trade:Trade)=>void;
}){
  const [failure,setFailure]=useState<SyncFailure>();
  const [tick,retry]=useState(0);
  const work=useMemo(()=>({
    active:false,running:false,attempt:0,
    timer:undefined as ReturnType<typeof setTimeout>|undefined,
    wake:state.tradeSync?.wake,recovery:state.recoveryRevision,
    requested:undefined as bigint|undefined,
    repeat:false,
  }),[trade.id,actor,state.sessionActor]);

  useLayoutEffect(()=>{
    work.active=true;
    return ()=>{work.active=false;clearTimeout(work.timer);};
  },[work]);

  useEffect(()=>{
    const signal=state.tradeSync;
    const woke=signal?.id===trade.id && signal.wake!==work.wake;
    if(!woke && state.recoveryRevision===work.recovery)return;
    if(woke)work.wake=signal.wake;
    work.recovery=state.recoveryRevision;
    if(work.running)work.repeat=true;
    else retry(n=>n+1);
  },[work,state.tradeSync,state.recoveryRevision]);

  // Progress emitted by this check cannot invalidate its own reply or
  // bypass a failed check's backoff.
  const role=participantRole(trade,actor);
  const ready=role && !closedTrade(trade,actor) && syncOwner(trade,role)==="room" && !working && (!pending||work.running);
  useEffect(()=>{
    clearTimeout(work.timer);
    if(!ready){work.requested=undefined;work.repeat=false;return;}
    if(work.running){
      work.requested=BigInt(trade.revision);
      return;
    }
    work.running=true;
    work.requested=undefined;
    work.repeat=false;
    void wallet.tradeAction({trade,action:"sync"}).then(({trade:reply})=>{
      if(!work.active)return;
      work.attempt=0;
      if(reply){
        if(closedTrade(reply,actor)){
          work.requested=undefined;
          work.repeat=false;
        }else if(work.requested!==undefined && BigInt(reply.revision)>=work.requested)work.requested=undefined;
        onTrade(reply);
      }
      setFailure(undefined);
    }).catch(error=>{
      if(!work.active)return;
      if(error instanceof FinancialBusy){work.attempt=0;setFailure(undefined);return;}
      const cause=error instanceof Error?error:new Error("This trade is saved. Try loading it again.");
      setFailure({id:trade.id,revision:trade.revision,error:cause});
      if(!/invalid: event too large|banned:/.test(cause.message))
        work.timer=setTimeout(()=>retry(n=>n+1),Math.min(500*2**work.attempt++,60000));
    }).finally(()=>{
      work.running=false;
      if(work.active && (work.repeat||work.requested!==undefined))retry(n=>n+1);
    });
  },[work,ready,trade.revision,trade.state,tick]);

  const error=failure?.id===trade.id && failure.revision===trade.revision?failure.error:undefined;
  return {error,setCheckError:setFailure};
}
