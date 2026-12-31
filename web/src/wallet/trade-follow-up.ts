import type {Trade} from "../protocol";
import {checkpointTrade,details,type TradeDetails} from "../trade/model";
import {followUpFor,pairingStep,retentionFor,syncOwner} from "../trade/follow-up";
import {hasPendingPayoutCommand} from "../trade/storage";
import type {BackupStatus} from "./backup-status";
import {RecoveryOutbox} from "./recovery-outbox";
import type {RecoveryReplicas} from "./recovery";
import {queueRecovery,type SavedRecord} from "./recovery-store";
import {FinancialBusy,PairingObservationPending,TradeFundsUnavailable,WalletPaymentPending,type TradeActionRequest,type TradeProgress,type WalletState} from "./types";

const covers=(result:Trade,latest:Trade)=>result.id===latest.id&&BigInt(result.revision)>=BigInt(latest.revision);
const nextRetry=(failures:number)=>Date.now()+Math.min(500*2**failures,60000);

// A check can fail before its first update, or after advancing the trade.
// Only progress emitted by that check can move its failure past the input.
export function failedTradeProgress(trade:Trade,progress:TradeProgress|undefined,error?:string,blocked?:TradeProgress["blocked"]):TradeProgress{
  const revision=progress?.trade?.revision??progress?.revision;
  const live=progress?.pending&&progress.id===trade.id&&revision&&BigInt(revision)>=BigInt(trade.revision)?progress:undefined;
  return {id:trade.id,revision:live?revision:trade.revision,phase:live?.trade?.state??live?.phase??trade.state,
    stage:live?.stage??"Checking your trade",funding:live?.funding,pending:false,error,blocked};
}

export function retainTradeFeedback(previous:WalletState["tradeFeedback"],progress:TradeProgress):NonNullable<WalletState["tradeFeedback"]>{
  const {trade,...feedback}=progress,prior=previous?.[progress.id];
  const revision=trade?.revision??feedback.revision;
  if(previous&&prior?.revision&&revision&&BigInt(revision)<BigInt(prior.revision))return previous;
  // SDK callbacks may carry only a stage. Keep the most recent verified
  // revision without retaining the trade payload or resetting the action.
  feedback.revision=revision??prior?.revision;
  feedback.phase=trade?.state??feedback.phase??(prior?.pending?prior.phase:undefined);
  if(prior?.pending&&!feedback.intent)feedback.intent=prior.intent;
  // A refused standing admission can restart preparation inside the same
  // approval. Keep the locking step until the replacement deposit is ready.
  if(previous&&prior?.pending&&feedback.pending&&prior.intent==="publish"&&feedback.intent==="publish"&&
    prior.milestone==="prepared"&&!feedback.milestone&&feedback.revision===prior.revision)return previous;
  if(previous&&prior?.pending&&feedback.pending&&feedback.intent===prior.intent&&
    feedback.revision===prior.revision&&feedback.phase===prior.phase&&!!feedback.funding===!!prior.funding&&
    feedback.takeRecovery===prior.takeRecovery&&feedback.stage===prior.stage&&feedback.error===prior.error&&
    feedback.milestone===prior.milestone&&feedback.depositID===prior.depositID&&feedback.blocked===prior.blocked)return previous;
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
  pendingInstructions?:(id:string)=>boolean;
  pendingPairing?:(trade:Trade,actor:string)=>boolean;
  role:(trade:Trade)=>Trade["maker_role"]|undefined;
  checkRenewal?:(id:string,generation:string)=>Promise<Trade>;
  completed?:(trade:Trade,stage?:string)=>void;
  failed:(trade:Trade,error:unknown,failures:number,progress?:TradeProgress)=>void;
  syncReady?:(id:string)=>void;
}){
  const pending=new Map<string,{trade:Trade;failures:number;retryAt:number}>();
  // A direct trade read can be the first and only observation in a session.
  // Share the local lookup and first passive attempt across duplicate reads.
  type ReceiptCheck={trade:Trade;work:Promise<void>;finish?:()=>void};
  const checks=new Map<string,ReceiptCheck>();
  function checkReceipts(trade:Trade,actor:string){
    const id=trade.id;
    const pairedMaker=actor===trade.maker&&!!trade.details&&!!details(trade).makerBondPaired;
    const check:ReceiptCheck={trade,work:hasPendingPayoutCommand(id,actor,pairedMaker).then(found=>{
      // The buyer may have advanced past matched before the maker reopened.
      // A closed maker can have a submit and no local completion command.
      if(checks.get(id)!==check||!found&&!options.pendingPairing?.(check.trade,actor))return;
      pending.set(id,{trade:check.trade,failures:0,retryAt:0});
      // A one-shot client closes the worker after the reply. Give the first
      // attempt time to finish, without waiting for backoff or a busy wallet.
      if(options.busy())return;
      return new Promise<void>(resolve=>{
        const timeout=setTimeout(resolve,10_000);
        check.finish=()=>{clearTimeout(timeout);resolve();};
        wake();
      });
    }).finally(()=>{
      if(checks.get(id)===check)checks.delete(id);
    })};
    checks.set(id,check);
    return check.work;
  }
  // Live events normally rearm each replacement immediately. Keep only a
  // deadline and identity for the case where a batch completes without a hint.
  // Authenticated active snapshots rebuild this list on unlock and reconnect.
  const watches=new Map<string,{generation:string;revision:bigint;at:number;delay:number}>();
  function trackRenewal(trade:Trade,watch:ReturnType<typeof followUpFor>["watch"]){
    if(!options.checkRenewal)return;
    const prior=watches.get(trade.id),revision=BigInt(trade.revision);
    if(prior&&prior.revision>=revision)return;
    if(!watch){watches.delete(trade.id);return;}
    // Leave the coordinator's once-a-minute monitor time to finish its batch.
    watches.set(trade.id,{generation:watch.generation,revision,at:Math.max(watch.at,Date.now())+120000,delay:120000});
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
      if(BigInt(latest.revision)===watch.revision&&followUpFor(latest,options.role(latest)).action!=="renew_escrow")return;
      schedule(latest);
      return;
    }
  }
  let deferred:string|undefined;
  let queued=false,closed=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let active:{trade:Trade;progress?:TradeProgress}|undefined;

  // A payout or pairing can report its final stage inside sync. Publish that
  // stage with the checked result, once the latest observation is known.
  // Saved Take recovery reports its own outcome independently of follow-up.
  function acceptProgress(progress:TradeProgress){
    if(closed||progress.trade&&progress.trade.id!==progress.id)return false;
    const latest=pending.get(progress.id)?.trade;
    const revision=progress.trade?.revision??progress.revision;
    if(latest&&revision&&BigInt(revision)<BigInt(latest.revision))return false;
    if(!active||active.trade.id!==progress.id)return true;
    active.progress=progress;
    return progress.pending||!!progress.takeRecovery;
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
        active={trade};
        let result:Trade;
        try{
          result=await options.sync(trade);
          if(closed)return;
          if(!covers(result,item.trade)){
            // Keep a newer observation's schedule. An older receipt returned
            // for the current check needs backoff to avoid a tight retry loop.
            if(item.trade===trade)item.retryAt=nextRetry(item.failures++);
            return;
          }
          active.trade=result;
          const follow=followUpFor(result,options.role(result));
          trackRenewal(result,follow.watch);
          if((follow.action||options.pendingInstructions?.(result.id))&&BigInt(result.revision)>BigInt(trade.revision)){
            item.trade=result;
            item.retryAt=follow.retryAt;
            item.failures=0;
          }else{
            pending.delete(trade.id);
          }
        }catch(error){
          if(closed||item.trade!==trade||error instanceof FinancialBusy)return;
          item.retryAt=error instanceof TradeFundsUnavailable||error instanceof WalletPaymentPending
            ? Infinity : nextRetry(item.failures++);
          // At the cutoff the taker can resume the exact admitted pairing.
          // Wake once there even if a pre-cutoff read was still in flight.
          if(error instanceof PairingObservationPending){
            const deadline=(details(error.trade).fundingDeadline??0)*1000;
            if(deadline>started)item.retryAt=Math.min(item.retryAt,Math.max(Date.now()+500,deadline));
          }
          // A failing trade waits for its own deadline while others can run.
          options.failed(trade,error,item.failures,active.progress);
          return;
        }
        const completion=active.progress;
        if(!completion?.takeRecovery)
          options.completed?.(result,!completion?.pending&&completion?.trade?.revision===result.revision?completion.stage:undefined);
      }finally{
        // A newer observation during sync still needs its own attempt unless
        // the result already covered it.
        const check=active&&checks.get(active.trade.id);
        if(active&&check&&covers(active.trade,check.trade))check.finish?.();
        active=undefined;
        queued=false;
        wake();
      }
    });
  }

  function schedule(trade:Trade,source:"details"|"start"|"existing"="start"){
    if(closed)return;
    const old=pending.get(trade.id),watch=watches.get(trade.id),check=checks.get(trade.id);
    // An earlier match reply can outlive the work queue and reach a renewed escrow.
    if(old&&BigInt(trade.revision)<=BigInt(old.trade.revision)||watch&&BigInt(trade.revision)<watch.revision||
       check&&BigInt(trade.revision)<=BigInt(check.trade.revision))return check?.work;
    const role=options.role(trade);
    if(!role)return;
    const follow=followUpFor(trade,role);
    trackRenewal(trade,follow.watch);
    if(check)check.trade=trade;
    if(old){
      // Both sides still say "matched" when the paired output arrives.
      // Backoff for an absent output must not delay the buyer's next approval.
      if(!old.failures||old.retryAt===Infinity||old.trade.state!==trade.state||
        follow.pairing==="approve"&&(!old.trade.details||pairingStep(old.trade,details(old.trade))!=="approve")){
        old.retryAt=follow.retryAt;
        old.failures=0;
      }
      old.trade=trade;
    }else{
      const note=trade.details&&trade.state!=="matched"&&trade.state!=="listed"&&options.pendingInstructions?.(trade.id);
      if(!note&&(source==="existing"||!follow.start)){
        if(options.checkRenewal)wake();
        if(check)return check.work;
        const actor=role===trade.maker_role?trade.maker:trade.taker;
        if(source==="details"&&trade.details&&actor)return checkReceipts(trade,actor);
        return;
      }
      // Active work already reconciles receipts under wallet admission.
      checks.delete(trade.id);
      pending.set(trade.id,{trade,failures:0,retryAt:follow.retryAt});
    }
    wake();
    return check?.work;
  }

  function defer(trade:Trade):never{
    const role=options.role(trade);
    if(role&&syncOwner(trade,role)==="worker")schedule(trade);
    else if(!closed)deferred=trade.id;
    throw new FinancialBusy("Waiting for the current wallet operation before verifying this trade. Saved work is unchanged.");
  }

  return {
    observe:(trade:Trade)=>schedule(trade,"details"),
    pendingTrade:(id:string)=>pending.get(id)?.trade,
    acceptProgress,
    // Act on an approval receipt without waiting for a projection round trip.
    // A payment report can still need the buyer's initial joint payout.
    update:(trade:Trade,action?:TradeActionRequest["action"])=>schedule(trade,
      action==="release"||action==="refund"||action==="withdraw"||action==="paid"?"start":"existing"),
    defer,
    wake,
    close(){
      closed=true;active=undefined;deferred=undefined;clearTimeout(timer);
      pending.clear();watches.clear();
      for(const check of checks.values())check.finish?.();
      checks.clear();
    },
  };
}

const readDetails=(trade:Trade):TradeDetails=>typeof trade.details==="string"?details(trade):trade.details as unknown as TradeDetails;

export async function retainTradeContext(
  trade:Trade,
  accountID:string,
  recoveryKey:Uint8Array,
  guard:()=>void,
  project:(trade:Trade)=>Trade=checkpointTrade,
){
  if(!readDetails(trade).ruling)return;
  await queueRecovery(accountID,recoveryKey,`trade-context:${trade.id}`,{kind:"trade-context",trade:project(trade)},false,guard);
  guard();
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
    plan:NonNullable<ReturnType<typeof retentionFor>>;
    context?:bigint;
    contextFailed?:bigint;
    claimedGeneration?:string;
    recovery?:bigint;
    recoveryFailed?:bigint;
    claim?:Trade;
    work?:Promise<void>;
  }>();
  const completedObservationLimit=256;

  function observe(trade:Trade,parsed?:TradeDetails){
    if(closed)return;
    const revision=BigInt(trade.revision),previous=observedTrades.get(trade.id);
    if(previous&&previous.revision>=revision)return;
    if(!trade.details)return;
    const plan=retentionFor(trade,parsed??readDetails(trade),options.actor);
    if(!plan)return;
    if(!previous)observedTrades.set(trade.id,{trade,revision,plan});
    else{previous.trade=trade;previous.revision=revision;previous.plan=plan;}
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
        const {revision,plan:{ended,payout,generation}}=entry;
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
            if(entry.claim?retryPending:!ended||entry.claimedGeneration===generation)return;
            const claim=entry.claim??=trade;
            await options.claim(claim);guard();
            entry.claimedGeneration=claim===trade?generation:readDetails(claim).generation;
            entry.claim=undefined;
          })(),
          (async()=>{
            if(entry.recovery===revision||entry.recoveryFailed===revision&&retryPending)return;
            try{
              if(payout)await options.recover(trade);
              guard();entry.recovery=revision;entry.recoveryFailed=undefined;
            }catch(error){entry.recoveryFailed=revision;throw error;}
          })(),
        ]);
        guard();
        for(const result of results)if(result.status==="rejected")throw result.reason;
        if(entry.trade===trade){
          // A backoff-skipped part is still unfinished, never an acknowledgement.
          if(entry.context!==revision||entry.recovery!==revision||entry.claim)return;
          if(ended&&entry.claimedGeneration!==generation)continue;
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
