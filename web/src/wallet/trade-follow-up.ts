import type {Trade} from "../protocol";
import {checkpointTrade,details,type TradeDetails} from "../trade/model";
import {hasPayoutPreparation,escrowRenewalAt,needsEscrowRenewal,needsRenewedPayout} from "../trade/lifecycle";
import {closedTrade} from "../trade/view";
import type {BackupStatus} from "./backup-status";
import {RecoveryOutbox} from "./recovery-outbox";
import type {RecoveryReplicas} from "./recovery";
import {queueRecovery,type SavedRecord} from "./recovery-store";
import {FinancialBusy,PairingObservationPending,TradeFundsUnavailable,WalletPaymentPending,type WalletState} from "./types";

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
  role?:(trade:Trade)=>Trade["maker_role"]|undefined;
  checkRenewal?:(id:string,generation:string)=>Promise<Trade>;
  failed:(trade:Trade,error:unknown,failures:number)=>void;
  syncReady?:(id:string)=>void;
}){
  const pending=new Map<string,{trade:Trade;failures:number;retryAt:number}>();
  // Live events normally rearm each replacement immediately. Keep only a
  // deadline and identity for the case where a batch completes without a hint.
  // Authenticated active snapshots rebuild this list on unlock and reconnect.
  const watches=new Map<string,{generation:string;revision:bigint;at:number;delay:number}>();
  function trackRenewal(trade:Trade){
    if(!trade.details||!["disputed","funded","payment_sent","cancelling"].includes(trade.state)){
      watches.delete(trade.id);
      return false;
    }
    const d=details(trade);
    const follow=needsEscrowRenewal(trade,d)||needsRenewedPayout(trade,d)&&options.role?.(trade)==="buyer";
    if(!options.checkRenewal)return follow;
    const prior=watches.get(trade.id),revision=BigInt(trade.revision);
    if(prior&&prior.revision>=revision)return prior.revision===revision&&follow;
    const at=escrowRenewalAt(trade,d);
    if(at===undefined){watches.delete(trade.id);return follow;}
    // Leave the coordinator's once-a-minute monitor time to finish its batch.
    watches.set(trade.id,{generation:d.generation,revision,at:Math.max(at,Date.now())+120000,delay:120000});
    return follow;
  }
  async function checkDue(){
    if(!options.checkRenewal)return;
    for(const [id,watch] of watches){
      if(watch.at>Date.now())continue;
      // An unavailable provider or a fee must never trigger a wallet spend.
      // Retry just the authenticated read, backing off to at most once an hour.
      watch.at=Date.now()+watch.delay;
      watch.delay=Math.min(3600000,watch.delay*2);
      const latest=await options.checkRenewal(id,watch.generation).catch(()=>undefined);
      if(!latest||closed||watches.get(id)!==watch||latest.id!==id||BigInt(latest.revision)<watch.revision)return;
      // A long outage can consume the queue authorization without any
      // change to the trade revision. Recheck on this existing timer.
      if(BigInt(latest.revision)===watch.revision&&!needsEscrowRenewal(latest))return;
      observe(latest);
      return;
    }
  }
  let deferred:string|undefined;
  let queued=false,closed=false;
  let timer:ReturnType<typeof setTimeout>|undefined;

  // The maker submits completion as soon as the provider confirms pairing.
  // Give that event a chance to arrive before the taker sends a competing
  // completion. A newer state or the funding cutoff always wins the race.
  function pairingFallback(trade:Trade){
    if(trade.state!=="matched"||!trade.details)return 0;
    const role=options.role?.(trade);
    if(!role||role===trade.maker_role)return 0;
    const d=details(trade);
    if(d.outcome!=="pairing"||!d.pairingConsent||!d.fundingDeadline)return 0;
    return Math.min(Date.now()+2000,d.fundingDeadline*1000);
  }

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
    for(const watch of watches.values())next=Math.min(next,watch.at);
    const delay=next-Date.now();
    if(delay>0){
      if(next!==Infinity)timer=setTimeout(wake,Math.min(delay,2147483647));
      return;
    }
    queued=true;
    options.enqueue(async()=>{
      try{
        if(closed||options.busy())return;
        const item=[...pending.values()].find(entry=>entry.retryAt<=Date.now());
        if(!item){await checkDue();return;}
        const trade=item.trade,started=Date.now();
        try{
          const result=await options.sync(trade);
          if(closed)return;
          if(item.trade!==trade&&BigInt(item.trade.revision)>BigInt(result.revision))return;
          const renew=trackRenewal(result);
          if((result.state==="matched"||renew)&&BigInt(result.revision)>BigInt(trade.revision)){
            item.trade=result;
            item.retryAt=pairingFallback(result);
            item.failures=0;
          }else{
            pending.delete(trade.id);
          }
        }catch(error){
          if(closed||item.trade!==trade||error instanceof FinancialBusy)return;
          item.retryAt=error instanceof TradeFundsUnavailable||error instanceof WalletPaymentPending
            ? Infinity : Date.now()+Math.min(500*2**item.failures++,60000);
          // At the cutoff the taker can resume the exact admitted pairing.
          // Wake once there even if a pre-cutoff read was still in flight.
          if(error instanceof PairingObservationPending){
            const deadline=(details(error.trade).fundingDeadline??0)*1000;
            if(deadline>started)item.retryAt=Math.min(item.retryAt,Math.max(Date.now()+500,deadline));
          }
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
    const old=pending.get(trade.id),watch=watches.get(trade.id);
    // An earlier match reply can outlive the work queue and reach a renewed escrow.
    if(old&&BigInt(trade.revision)<=BigInt(old.trade.revision)||watch&&BigInt(trade.revision)<watch.revision)return;
    const renew=trackRenewal(trade);
    if(old){
      if(!old.failures||old.retryAt===Infinity||old.trade.state!==trade.state){
        old.retryAt=pairingFallback(trade);
        old.failures=0;
      }
      old.trade=trade;
    }else{
      if(existingOnly||trade.state!=="matched"&&trade.state!=="releasing"&&!renew){
        if(options.checkRenewal)wake();
        return;
      }
      pending.set(trade.id,{trade,failures:0,retryAt:pairingFallback(trade)});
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
    close(){closed=true;deferred=undefined;clearTimeout(timer);pending.clear();watches.clear();},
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
    claimedGeneration?:string;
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
            // Relisting reuses the trade ID. Finish an older claim before
            // accounting for the next generation, even if both are withdrawn.
            if(entry.claim?retryPending:!ended||entry.claimedGeneration===d.generation)return;
            const claim=entry.claim??=trade;
            await options.claim(claim);guard();
            entry.claimedGeneration=claim===trade?d.generation:readDetails(claim).generation;
            entry.claim=undefined;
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
          if(entry.context!==revision||entry.recovery!==revision||entry.claim)return;
          if(ended&&entry.claimedGeneration!==d.generation)continue;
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
