import type {Trade} from "../protocol";
import {checkpointTrade,details,needsEscrowRenewal,type TradeDetails} from "../trade/model";
import {hasPayoutPreparation} from "../trade/lifecycle";
import {closedTrade} from "../trade/view";
import type {BackupStatus} from "./backup-status";
import {RecoveryOutbox} from "./recovery-outbox";
import type {RecoveryReplicas} from "./recovery";
import {queueRecovery,type SavedRecord} from "./recovery-store";
import {FinancialBusy,TradeFundsUnavailable,WalletPaymentPending,type WalletState} from "./types";

export function retainTradeFeedback(previous:WalletState["tradeFeedback"],progress:NonNullable<WalletState["tradeProgress"]>):NonNullable<WalletState["tradeFeedback"]>{
  const {trade:_,...feedback}=progress;
  const entries=Object.entries(previous??{}).filter(([id])=>id!==feedback.id);
  // Trade records own verified milestones. Never evict live feedback to keep recent terminal text.
  return Object.fromEntries([...entries.filter(([,value])=>value.pending),...entries.filter(([,value])=>!value.pending).slice(-15),[feedback.id,feedback]]);
}

// Follows matched trades and escrow needing a new renewal permission for one unlocked worker.
// Execution uses the existing wallet queue; authority stays in tradeSession.
export function tradeFollowUp(options:{
  busy:()=>boolean;
  syncBusy?:()=>boolean;
  enqueue:(work:()=>Promise<void>)=>void;
  sync:(trade:Trade)=>Promise<Trade>;
  failed:(trade:Trade,error:unknown,failures:number)=>void;
  syncReady?:(id:string)=>void;
}){
  const pending=new Map<string,{trade:Trade;failures:number;retryAt:number}>();
  let deferred:string|undefined;
  let queued=false,closed=false;
  let timer:ReturnType<typeof setTimeout>|undefined;

  function wake(){
    if(closed)return;
    if(deferred&&!(options.syncBusy??options.busy)()){
      const id=deferred;
      deferred=undefined;
      options.syncReady?.(id);
    }
    if(queued)return;
    clearTimeout(timer);timer=undefined;
    if(options.busy())return;
    let next=Infinity;
    for(const entry of pending.values())next=Math.min(next,entry.retryAt);
    const delay=next-Date.now();
    if(delay>0){
      if(next!==Infinity)timer=setTimeout(wake,delay);
      return;
    }
    queued=true;
    options.enqueue(async()=>{
      try{
        if(closed||options.busy())return;
        const item=[...pending.values()].find(entry=>entry.retryAt<=Date.now());
        if(!item)return;
        const trade=item.trade;
        try{
          const result=await options.sync(trade);
          if(closed)return;
          if(result.state==="matched"&&BigInt(result.revision)>BigInt(trade.revision)){
            observe(result);
            item.failures=0;
          }else if(item.trade===trade||BigInt(item.trade.revision)<=BigInt(result.revision)){
            pending.delete(trade.id);
          }
        }catch(error){
          if(closed||item.trade!==trade||error instanceof FinancialBusy)return;
          item.retryAt=error instanceof TradeFundsUnavailable||error instanceof WalletPaymentPending
            ? Infinity : Date.now()+Math.min(500*2**item.failures++,60000);
          // A failing trade waits for its own deadline while others can run.
          options.failed(trade,error,item.failures);
        }
      }finally{
        queued=false;
        wake();
      }
    });
  }

  function observe(trade:Trade,existingOnly=false){
    if(closed)return;
    const old=pending.get(trade.id);
    if(old){
      if(BigInt(trade.revision)<=BigInt(old.trade.revision))return;
      if(old.retryAt===Infinity||old.trade.state!==trade.state){old.retryAt=0;old.failures=0;}
      old.trade=trade;
    }else{
      if(existingOnly||trade.state!=="matched"&&trade.state!=="releasing"&&!needsEscrowRenewal(trade))return;
      pending.set(trade.id,{trade,failures:0,retryAt:0});
    }
    wake();
  }

  function defer(trade:Trade):never{
    if(trade.state==="matched")observe(trade);
    else if(!closed)deferred=trade.id;
    throw new FinancialBusy("Waiting for the current wallet operation before verifying this trade. Saved work is unchanged.");
  }

  return {
    observe,
    update:(trade:Trade)=>observe(trade,true),
    defer,
    wake,
    close(){closed=true;deferred=undefined;clearTimeout(timer);pending.clear();},
  };
}

const readDetails=(trade:Trade):TradeDetails=>typeof trade.details==="string"?details(trade):trade.details as unknown as TradeDetails;

export async function retainTradeContext(
  trade:Trade,
  accountID:string,
  recoveryKey:Uint8Array,
  guard:()=>void,
  onRetained?:(tradeID:string)=>Promise<void>,
  project:(trade:Trade)=>Trade=checkpointTrade,
){
  if(!readDetails(trade).ruling)return;
  await queueRecovery(accountID,recoveryKey,`trade-context:${trade.id}`,{kind:"trade-context",trade:project(trade)},false,guard);
  guard();
  await onRetained?.(trade.id);
}

// Unfinished post-observation retention (trade-context, Standing Claim, and
// recipient Payout preparation) belongs to one unlocked worker session. The
// RecoveryOutbox owns retry backoff and passes its retryPending state into flush.
export function tradeRetention(options:{
  capture:()=>()=>boolean;
  actor:(trade:Trade)=>string;
  retainContext:(trade:Trade,guard:()=>void)=>Promise<void>;
  claim:(trade:Trade)=>Promise<unknown>;
  recover:(trade:Trade)=>Promise<void>;
  wake?:()=>void;
  retry?:()=>void;
}){
  let closed=false;
  let retryWaiting=false;
  let attachedOutbox:RecoveryOutbox|undefined;
  const wake=()=>options.wake?options.wake():attachedOutbox?.wake();
  const scheduleRetry=()=>{
    retryWaiting=true;
    if(options.retry)options.retry();
    else attachedOutbox?.retry();
  };
  const observedTrades=new Map<string,{
    revision:bigint;
    trade?:Trade;
    context?:bigint;
    contextFailed?:bigint;
    standing?:boolean;
    standingFailed?:boolean;
    recovery?:bigint;
    recoveryFailed?:bigint;
    claim?:Trade;
    work?:Promise<void>;
  }>();
  const completedObservationLimit=256;

  function observe(trade:Trade){
    if(closed)return;
    const revision=BigInt(trade.revision),previous=observedTrades.get(trade.id);
    if(previous&&previous.revision>=revision)return;
    if(!trade.details)return;
    const d=readDetails(trade);
    if(!(closedTrade(trade,undefined,d)||d.ruling||hasPayoutPreparation(d)||trade.state==="refunding"&&closedTrade(trade,options.actor(trade),d)))return;
    if(!previous)observedTrades.set(trade.id,{trade,revision});
    else{previous.trade=trade;previous.revision=revision;}
    // Start local retention/outcome accounting immediately, even while the
    // outbox is publishing unrelated backups. Its existing backoff owns retry.
    void retain(trade.id).catch(()=>{});
    wake();
    return true;
  }

  function retain(id:string,retryPending=retryWaiting):Promise<void>{
    const entry=observedTrades.get(id);
    if(!entry?.trade)return Promise.resolve();
    if(entry.work)return entry.work;
    const current=options.capture();
    const guard=()=>{if(closed||!current())throw new Error("Wallet session changed.");};
    entry.work=Promise.resolve().then(async()=>{
      do{
        guard();const trade=entry.trade!;
        const d=readDetails(trade);
        const revision=BigInt(trade.revision),ended=closedTrade(trade,undefined,d)||trade.state==="refunding"&&closedTrade(trade,options.actor(trade),d);
        const results=await Promise.allSettled([
          (async()=>{
            if(entry.context===revision||entry.contextFailed===revision&&retryPending)return;
            try{
              await options.retainContext(trade,guard);guard();entry.context=revision;entry.contextFailed=undefined;wake();
            }catch(error){entry.contextFailed=revision;throw error;}
          })(),
          (async()=>{
            if(entry.standing||entry.standingFailed&&retryPending||!ended)return;
            // A newer display revision never replaces an unfinished exact claim.
            try{
              entry.claim??=trade;await options.claim(entry.claim);guard();entry.standing=true;entry.standingFailed=undefined;entry.claim=undefined;
            }catch(error){entry.standingFailed=true;throw error;}
          })(),
          (async()=>{
            if(entry.recovery===revision||entry.recoveryFailed===revision&&retryPending)return;
            try{
              if(hasPayoutPreparation(d))await options.recover(trade);
              guard();entry.recovery=revision;entry.recoveryFailed=undefined;
            }catch(error){entry.recoveryFailed=revision;throw error;}
          })(),
        ]);
        guard();
        for(const result of results)if(result.status==="rejected")throw result.reason;
        if(entry.trade===trade){
          // A backoff-skipped part is still unfinished, never an acknowledgement.
          if(entry.context!==revision||entry.recovery!==revision||!entry.standing&&ended)return;
          entry.trade=undefined;
          // Evict finished metadata only. Accepted unfinished work is never lost.
          const completed=[...observedTrades].filter(([,value])=>!value.trade);
          for(const [old] of completed.slice(0,-completedObservationLimit))observedTrades.delete(old);
          wake();
          return;
        }
      }while(true); // A newer observation arriving during this pass is retained.
    }).catch(error=>{
      if(!closed&&current())scheduleRetry();
      throw error;
    }).finally(()=>{entry.work=undefined;});
    return entry.work;
  }

  function flush(retryPending=false){
    retryWaiting=retryPending;
    let ready=true;
    for(const [id,entry] of observedTrades)if(entry.trade){
      ready=false;
      void retain(id,retryPending).catch(()=>{});
    }
    return ready;
  }

  function createOutbox(
    accountID:string,
    backups:RecoveryReplicas,
    handlers:{
      current:()=>boolean;
      changed:(acknowledged:readonly SavedRecord[])=>void;
      flushBackups?:()=>Promise<void>;
      status?:(status:BackupStatus)=>void;
    },
  ){
    const box=new RecoveryOutbox(
      accountID,
      backups,
      acknowledged=>{
        if(!handlers.current())return;
        handlers.changed(acknowledged);
      },
      async retryPending=>{
        if(!handlers.current())return;
        const retained=flush(retryPending);
        await handlers.flushBackups?.();
        return retained;
      },
      undefined,
      handlers.status?status=>{if(handlers.current())handlers.status!(status);}:undefined,
    );
    attachedOutbox=box;
    return box;
  }

  return {
    observe,
    retain,
    flush,
    createOutbox,
    entries:observedTrades,
    close(){closed=true;attachedOutbox=undefined;observedTrades.clear();},
  };
}
