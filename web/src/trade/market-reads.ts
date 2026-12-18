import type {Trade} from "../protocol";
import type {ownedTrades} from "./owned-trades";
import type {TradeDestination} from "./update-view";
import {closedTrade} from "./view";

type DetailTarget = {revision: bigint} | {eventSequence: bigint; unchangedState?: string};
type TradeRead = "detail"|"summary";

function checkedTrade(trade:Trade,id:string,kind:TradeRead){
  if(trade?.id!==id||!!trade.details!==(kind==="detail")||
    typeof trade.revision!=="string"||!/^\d+$/.test(trade.revision))
    throw new Error(kind==="detail"?"Missing trade details.":"Trade update is still loading.");
  return trade;
}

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

function reached(trade: Trade, target?: DetailTarget) {
  if (!target) return true;
  return "revision" in target
    ? BigInt(trade.revision) >= target.revision
    : BigInt(trade.event_seq ?? 0) >= target.eventSequence ||
      (target.unchangedState !== undefined && trade.state === target.unchangedState);
}

// Coverage lasts for one authenticated pass. The projection survives a
// reconnect, but neither a prior request nor its cached result verifies a gap.
export function privateTradeReads({pass,projection,previous,load,checkRecipient,discovered,accepted}:{
  pass:ReturnType<typeof marketReads>;
  projection:ReturnType<typeof ownedTrades>;
  previous:readonly Trade[];
  load:(id:string,kind:TradeRead)=>Promise<Trade>;
  checkRecipient:(summary:Trade)=>Promise<boolean|undefined>;
  discovered?:(trade:Trade)=>void;
  accepted?:(trade:Trade)=>void;
}){
  const pending=new Map<string,Promise<Trade>>();
  const active=new Set<string>(),verified=new Set<string>();
  const toVerify=new Set(previous.filter(row=>!closedTrade(row)).map(row=>row.id));
  let known:Record<string,string>|undefined;

  function priority(pending:readonly string[],selected?:Trade){
    for(const id of pending)toVerify.add(id);
    const ids=new Set(pending);
    if(selected&&!closedTrade(selected)&&projection.ids.has(selected.id))ids.add(selected.id);
    for(const id of projection.ids){
      const hint=projection.hint(id);
      if(toVerify.has(id)||hint&&!closedTrade(hint))ids.add(id);
    }
    return ids;
  }

  function page(source:"active"|"more"|"history"|"recent",rows:Trade[]){
    if(!pass.current())return;
    projection.apply(source==="more"||source==="history"?"page":source,rows);
    // The first few grants can produce a provisional page. Once all grants
    // finish the replacement page supersedes it, including its omissions.
    if(source==="active")active.clear();
    for(const row of rows){
      if(source==="active"||source==="more")active.add(row.id);
      else if(row.details&&projection.hasRevision("detail",row.id,BigInt(row.revision)))verified.add(row.id);
      pass.checkCoverage("detail:"+row.id);
      pass.checkCoverage("recipient:"+row.id);
    }
    // The recent endpoint can omit details explicitly supplied by the active
    // snapshot. Never advertise a display cache or a membership hint.
    if(source==="active"){
      const supplied=rows.filter(row=>row.details&&projection.hasRevision("detail",row.id,BigInt(row.revision))).slice(0,50);
      known=supplied.length?Object.fromEntries(supplied.map(row=>[row.id,row.revision])):undefined;
    }
  }

  function publish(trade:Trade){
    if(!pass.current())return;
    if(projection.apply("detail",[trade]))accepted?.(trade);
    if(projection.hasRevision("detail",trade.id,BigInt(trade.revision)))verified.add(trade.id);
    pass.checkCoverage("detail:"+trade.id);
    pass.checkCoverage("recipient:"+trade.id);
  }

  function covered(id:string,revision=0n){
    return projection.hasRevision("detail",id,revision)&&(!toVerify.has(id)||active.has(id)||verified.has(id));
  }

  function read(id:string){
    const existing=pending.get(id);
    if(existing)return existing;
    const work=load(id,"detail").then(trade=>checkedTrade(trade,id,"detail")).finally(()=>pending.delete(id));
    pending.set(id,work);
    return work;
  }

  function admitted(id:string,target?:DetailTarget){
    if(!pass.current())throw new Error("Wallet session changed.");
    if(target&&"revision" in target)return covered(id,target.revision)?projection.get(id):undefined;
    const trade=projection.get(id);
    if(trade&&projection.hasRevision("detail",id)&&reached(trade,target))return trade;
  }

  // An action reply or snapshot can overtake a shared read. Check the admitted
  // row against this caller's target before retrying or reporting a failure.
  async function fresh(id:string,target?:DetailTarget){
    for(let attempt=0;attempt<2;attempt++){
      let trade:Trade;
      try{
        trade=await read(id);
      }catch(error){
        const current=admitted(id,target);
        if(current)return current;
        throw error;
      }
      if(reached(trade,target))publish(trade);
      const current=admitted(id,target);
      if(current)return current;
    }
    throw new Error("Trade update is still loading.");
  }

  function observe(id:string,revision:bigint,opened?:(trade:Trade)=>void){
    return pass.refresh("detail:"+id,{revision,satisfied:()=>covered(id,revision),load:async()=>{
      const trade=await fresh(id,{revision});
      if(pass.current())opened?.(trade);
    }});
  }

  function recipientCovered(id:string){
    return projection.hasRevision("recipient",id)||covered(id,projection.recipientTarget(id));
  }

  function recipient(id:string,revision=0n){
    if(!pass.current())return Promise.resolve();
    projection.expectRecipient(id,revision);
    const target=()=>projection.recipientTarget(id)??revision;
    const satisfied=()=>recipientCovered(id);
    return pass.refresh("recipient:"+id,{revision,satisfied,load:async()=>{
      const requested=target();
      const summary=checkedTrade(await load(id,"summary"),id,"summary");
      if(!pass.current())return;
      const received=BigInt(summary.revision);
      if(received<requested)throw new Error("Trade update is still loading.");
      // A newer change queued another read while this one was in flight.
      if(received<target()||covered(id,received))return;
      projection.expectRecipient(id,received);
      projection.recipientHint(summary);
      if(closedTrade(summary)){
        const required=await checkRecipient(summary);
        if(!pass.current()||received<target()||satisfied())return;
        if(typeof required!=="boolean")throw new Error("Recipient recovery could not be checked. Checking this saved trade again.");
        if(!required){
          projection.recipientChecked(id,received);
          return;
        }
      }
      // Details own their retries and coverage, including any pending
      // command. A successful summary alone never opens a room.
      await observe(id,received,trade=>{if(!closedTrade(trade))discovered?.(trade);});
    }});
  }

  function changed(id:string,revision:bigint,detail?:Trade){
    if(!pass.current())return Promise.resolve();
    const hint=projection.hint(id);
    const discovering=projection.recipientTarget(id)!==undefined||hint&&closedTrade(hint);
    if(discovering&&!toVerify.has(id)&&projection.ids.has(id)&&!projection.hasRevision("detail",id))
      return recipient(id,revision);
    // A participant detail carried by this authenticated event has the same
    // owner as a direct read. Keep discovery, retries and newer rows intact.
    if(detail?.id===id&&detail.revision===String(revision)&&detail.details&&!covered(id,revision)){
      publish(detail);
      if(covered(id,revision))return Promise.resolve();
    }
    if(projection.hasRevision("detail",id,revision))projection.retry(id);
    return observe(id,revision);
  }

  async function reconcile(granted:ReadonlySet<string>){
    // Both row count and byte limits can truncate a page. An omitted trade
    // needs a fresh check, but can legitimately have the same revision.
    const missing=[...toVerify].filter(id=>granted.has(id)&&!covered(id,projection.recipientTarget(id)));
    for(let offset=0;offset<missing.length&&pass.current();offset+=4){
      await Promise.all(missing.slice(offset,offset+4).map(id=>{
        const target=projection.recipientTarget(id)??0n;
        const prior=projection.hasRevision("detail",id,target)?projection.get(id):undefined;
        return observe(id,prior?BigInt(prior.revision):target);
      }));
    }
    // Failed detail reads keep their own retries. A recipient check cannot
    // prove a pending command or a previously open room has caught up.
    return [...projection.ids].filter(id=>!toVerify.has(id)&&!recipientCovered(id)&&
      (!active.has(id)||projection.recipientTarget(id)!==undefined));
  }

  async function open(event:TradeDestination){
    const id=event.trade_id;
    // A saved room can open from the display cache. A trade update needs
    // authenticated details at its sequence or the state of a non-trade change.
    const target="seq" in event?{
      eventSequence:BigInt(event.seq),
      unchangedState:tradeUpdateTarget(event.action)==="details"?undefined:event.state,
    }:undefined;
    const current=admitted(id,target);
    if(current)return current;
    if(!target){
      const saved=projection.get(id);
      if(saved)return saved;
    }
    return fresh(id,target);
  }
  return {priority,page,known:()=>known,reconcile,recipient,changed,observe,open,publish};
}

export type MarketReadWarnings = { publicError: string; privateError: string };

// A failure belongs to its read for this observer pass, even when another
// attempt needs an explicit request. Only that read can clear its warning.
export function marketReads(options: {
  current: () => boolean;
  failed: (error: unknown) => { retry: boolean; silent?: boolean };
  warnings?: (warnings: MarketReadWarnings) => void;
}) {
  type Read = { revision?: bigint; warning?: "public"|"silent"; satisfied: () => boolean; load: () => Promise<void> };
  type Pass = { next: Read; dirty: boolean; done: Promise<void> };
  type Failure = { read: Read; message?: string; delay?: number; timer?: ReturnType<typeof setTimeout> };
  const reads = new Map<string, Pass>();
  const failures = new Map<string, Failure>();
  let closed = false;
  const current = () => !closed && options.current();

  function publishWarnings() {
    const offers = new Set<string>(), saved = new Set<string>();
    for (const {read,message} of failures.values()) {
      if (message) (read.warning==="public" ? offers : saved).add(message);
    }
    options.warnings?.({publicError: [...offers].join(" "), privateError: [...saved].join(" ")});
  }

  function recover(key: string) {
    const failure = failures.get(key);
    if (!failure) return;
    clearTimeout(failure.timer);
    failures.delete(key);
    if (failure.message) publishWarnings();
  }

  // A page, action reply or complete live change can cover the failed read
  // without another request, including when no retry timer was scheduled.
  function checkCoverage(key: string) {
    if (current() && failures.get(key)?.read.satisfied()) recover(key);
  }

  function fail(key: string, read: Read, error: unknown) {
    const {retry, silent} = options.failed(error);
    const prior = failures.get(key);
    const failure: Failure = {read};
    if (!silent && read.warning!=="silent")
      failure.message = error instanceof Error && error.message || "Could not refresh this trade.";
    if (retry) {
      const delay = prior?.delay ?? 500;
      failure.timer = setTimeout(() => void refresh(key, read), delay);
      failure.delay = Math.min(delay * 2, 5000);
    }
    if (retry || failure.message) failures.set(key, failure);
    else failures.delete(key);
    if (failure.message !== prior?.message) publishWarnings();
  }

  function refresh(key: string, read: Read): Promise<void> {
    if (!current()) return Promise.resolve();
    const previous = failures.get(key);
    // A reconnect check or an older duplicate hint must not cancel a retry
    // for a newer change the coordinator explicitly promised.
    if (previous?.read.revision !== undefined && read.revision !== undefined && read.revision < previous.read.revision && !previous.read.satisfied())
      return Promise.resolve();
    if (read.satisfied()) {
      recover(key);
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
    clearTimeout(previous?.timer);
    const pass: Pass = { next: read, dirty: false, done: Promise.resolve() };
    pass.done = Promise.resolve().then(async () => {
      try {
        while (current()) {
          pass.dirty = false;
          const selected = pass.next;
          if (selected.satisfied()) return recover(key);
          try { await selected.load(); }
          catch (error) {
            // A newer target needs its own attempt even if this error is
            // permanent. Evidence received during the read can cover it too.
            if (pass.dirty) continue;
            if (current() && !selected.satisfied()) return fail(key, selected, error);
          }
          if (current() && !pass.dirty) return recover(key);
        }
      } finally {
        reads.delete(key);
      }
    });
    reads.set(key, pass);
    return pass.done;
  }
  return {
    current,refresh,checkCoverage,
    close() {
      closed = true;
      for (const { timer } of failures.values()) clearTimeout(timer);
      failures.clear();
    },
  };
}
