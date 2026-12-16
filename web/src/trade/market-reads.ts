import type {Trade} from "../protocol";
import type {TradeDetails} from "./model";
import type {TradeDestination} from "./update-view";
import {hasPayoutPreparation,escrowRenewalAt,needsEscrowRenewal} from "./lifecycle";
import {closedTrade} from "./view";

type TradeRead = "detail" | "recipient";

// Account-scoped private trade completeness and coalesced
// worker observation notifications. Summaries never satisfy detail reads.
export function marketCompleteness(options:{
  notifyWorker:(trade:Trade)=>Promise<unknown>;
  opened?:(id:string)=>void;
  cacheWorker?:(trades:Trade[])=>Promise<unknown>;
}){
  const loadedDetails=new Map<string,{
    revision:bigint;
    recipientRevision?:bigint;
    recoverable?:boolean;
    notification?:{revision:bigint};
    matched?:boolean;
    renewal?:boolean;
  }>();
  // Full details join the device's encrypted display cache in one batch per
  // change; a failed cache write costs discovery work next time, nothing else.
  const pendingCache=new Map<string,Trade>();
  let cacheQueued=false;
  function cacheDetails(trade:Trade){
    if(!options.cacheWorker)return;
    pendingCache.set(trade.id,trade);
    if(cacheQueued)return;
    cacheQueued=true;
    queueMicrotask(()=>{
      cacheQueued=false;
      const batch=[...pendingCache.values()];pendingCache.clear();
      void options.cacheWorker!(batch).catch(()=>{});
    });
  }

  function hasRevision(kind:TradeRead,id:string,minimum=0n){
    const loaded=loadedDetails.get(id);
    return ((kind==="detail"?loaded?.revision:loaded?.recipientRevision)??-1n)>=minimum;
  }

  function rememberDetails(trade:Trade){
    const revision=BigInt(trade.revision),previous=loadedDetails.get(trade.id);
    if(!trade.details||revision<(previous?.revision??-1n))return;
    const progress=previous??{revision};
    if(!previous||revision>previous.revision){
      const d=JSON.parse(trade.details) as TradeDetails;
      cacheDetails(trade);
      const wasMatched=progress.matched,wasRenewing=progress.renewal;
      progress.revision=revision;
      progress.matched=trade.state==="matched";
      progress.renewal=escrowRenewalAt(trade,d)!==undefined;
      progress.recoverable=trade.state==="releasing"||progress.matched||wasMatched||progress.renewal||wasRenewing||needsEscrowRenewal(trade,d)||closedTrade(trade,undefined,d)||trade.state==="adjudicating"||hasPayoutPreparation(d);
      loadedDetails.set(trade.id,progress);
      options.opened?.(trade.id);
    }
    if(progress.recoverable&&(progress.notification?.revision??-1n)<revision){
      // This records in-flight/accepted delivery to this worker, never a
      // durable commit. Rejection reopens notification; the worker owns retries.
      const notification={revision};progress.notification=notification;
      void options.notifyWorker(trade).catch(()=>{
        if(loadedDetails.get(trade.id)===progress&&progress.notification===notification)progress.notification=undefined;
      });
    }
  }

  function rememberRecipientSummary(id:string,revision:bigint){
    const progress=loadedDetails.get(id)??{revision:-1n};
    progress.recipientRevision=revision;
    loadedDetails.set(id,progress);
  }

  return {
    hasRevision,
    rememberDetails,
    rememberRecipientSummary,
    clear(){
      loadedDetails.clear();
    },
  };
}

type DetailTarget = {revision: bigint} | {eventSequence: bigint; unchangedState?: string};

// The cursor includes every private change. Only trade_changed advances
// event_seq on the trade. The other three actions share chat_changed on the wire.
export function tradeUpdateTarget(action:string){
  switch(action){
    case "chat":return "chat";
    case "case_reply":return "case";
    case "escrow_follow_up":return "reminder";
    default:return "details";
  }
}

export function tradeDetailReads(load: (id: string) => Promise<Trade>, current: () => boolean) {
  const pending = new Map<string, Promise<Trade>>();

  function read(id: string) {
    const active = pending.get(id);
    if (active) return active;
    const work = load(id).finally(() => pending.delete(id));
    pending.set(id, work);
    return work;
  }

  function checkScope() {
    if (!current()) throw new Error("Wallet session changed.");
  }

  function reached(trade: Trade, target?: DetailTarget) {
    if (!target) return true;
    return "revision" in target
      ? BigInt(trade.revision) >= target.revision
      : BigInt(trade.event_seq ?? 0) >= target.eventSequence ||
        (target.unchangedState !== undefined && trade.state === target.unchangedState);
  }

  async function fresh(id: string, target?: DetailTarget) {
    checkScope();
    let trade = await read(id);
    checkScope();
    if (!reached(trade, target)) {
      trade = await read(id);
      checkScope();
      if (!reached(trade, target)) throw new Error("Trade update is still loading.");
    }
    return trade;
  }

  async function open(event:TradeDestination, known:Trade|undefined, apply:(trade:Trade)=>void){
    checkScope();
    // A reply may join a read started before the dispute. Accept the state
    // it refers to or a later trade change, even for a shared read.
    const target="seq" in event?{
      eventSequence:BigInt(event.seq),
      unchangedState:tradeUpdateTarget(event.action)==="details"?undefined:event.state,
    }:undefined;
    if(known&&(!target||known.details&&reached(known,target)))return known;
    const trade=await fresh(event.trade_id,target);
    checkScope();
    apply(trade);
    return trade;
  }

  function observe(pass:ReturnType<typeof marketReads>,complete:ReturnType<typeof marketCompleteness>,
    active:()=>boolean,id:string,revision:bigint|undefined,apply:(trade:Trade)=>void){
    const satisfied=()=>revision!==undefined&&complete.hasRevision("detail",id,revision);
    return pass.refresh("detail:"+id,{revision,satisfied,load:async()=>{
      try{
        const trade=await fresh(id,revision===undefined?undefined:{revision});
        if(active())apply(trade);
      }catch(error){
        if(active()&&!satisfied())throw error;
      }
    }});
  }
  return {open,observe};

}

// One observer pass owns revision-aware read admission and retry. Renderers
// publish results; the Channel still owns grants and the committed cursor.
export function marketReads(options: {
  current: () => boolean;
  failed: (key: string, error: unknown) => boolean;
  recovered: (key: string) => void;
}) {
  type Read = { revision?: bigint; satisfied: () => boolean; load: () => Promise<void> };
  type Pass = { next: Read; dirty: boolean; done: Promise<void> };
  const reads = new Map<string, Pass>();
  const retries = new Map<string, { delay: number; timer?: ReturnType<typeof setTimeout> }>();
  let closed = false;
  const current = () => !closed && options.current();

  function refresh(key: string, read: Read): Promise<void> {
    if (!current()) return Promise.resolve();
    const retry = retries.get(key);
    const recovered = () => {
      if (retries.delete(key)) options.recovered(key);
    };
    if (read.satisfied()) {
      clearTimeout(retry?.timer);
      recovered();
      return Promise.resolve();
    }
    const existing = reads.get(key);
    if (existing) {
      if (read.revision === undefined || existing.next.revision === undefined || read.revision > existing.next.revision) {
        existing.next = read;
        existing.dirty = true;
      }
      return existing.done;
    }
    clearTimeout(retry?.timer);
    const pass: Pass = { next: read, dirty: false, done: Promise.resolve() };
    pass.done = Promise.resolve().then(async () => {
      try {
        do {
          pass.dirty = false;
          const selected = pass.next;
          if (current() && !selected.satisfied()) await selected.load();
          if (current()) recovered();
        } while (pass.dirty && current());
      } catch (error) {
        if (!current()) return;
        if (options.failed(key, error)) {
          const delay = retries.get(key)?.delay ?? 500;
          const timer = setTimeout(() => void refresh(key, pass.next), delay);
          retries.set(key, { delay: Math.min(delay * 2, 5000), timer });
        } else retries.delete(key);
      } finally {
        reads.delete(key);
      }
    });
    reads.set(key, pass);
    return pass.done;
  }
  return {
    refresh,
    close() {
      closed = true;
      for (const { timer } of retries.values()) clearTimeout(timer);
      retries.clear();
    },
  };
}
