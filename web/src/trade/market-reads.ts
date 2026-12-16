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

export function tradeDetailReads(load: (id: string) => Promise<Trade>, current: () => boolean) {
  const pending = new Map<string, Promise<Trade>>();

  function read(id: string) {
    const active = pending.get(id);
    if (active) return active;
    const work = load(id).then(trade=>checkedTrade(trade,id,"detail")).finally(() => pending.delete(id));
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

  return {open,fresh};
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
  const details=tradeDetailReads(id=>load(id,"detail"),pass.current);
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

  function observe(id:string,revision:bigint,opened?:(trade:Trade)=>void){
    const satisfied=()=>covered(id,revision);
    return pass.refresh("detail:"+id,{revision,satisfied,load:async()=>{
      try{
        const trade=await details.fresh(id,{revision});
        if(!pass.current())return;
        publish(trade);
        if(!satisfied())throw new Error("Trade update is still loading.");
        opened?.(trade);
      }catch(error){
        if(pass.current()&&!satisfied())throw error;
      }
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
      try{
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
      }catch(error){
        if(pass.current()&&!satisfied())throw error;
      }
    }});
  }

  function changed(id:string,revision:bigint){
    if(!pass.current())return Promise.resolve();
    const hint=projection.hint(id);
    const discovering=projection.recipientTarget(id)!==undefined||hint&&closedTrade(hint);
    if(discovering&&!toVerify.has(id)&&projection.ids.has(id)&&!projection.hasRevision("detail",id))
      return recipient(id,revision);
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

  function open(event:TradeDestination){
    const known=!("seq" in event)||projection.hasRevision("detail",event.trade_id)?projection.get(event.trade_id):undefined;
    return details.open(event,known,publish);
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
  type Read = { revision?: bigint; satisfied: () => boolean; load: () => Promise<void> };
  type Pass = { next: Read; dirty: boolean; done: Promise<void> };
  type Failure = { read: Read; message?: string; delay?: number; timer?: ReturnType<typeof setTimeout> };
  const reads = new Map<string, Pass>();
  const failures = new Map<string, Failure>();
  let closed = false;
  const current = () => !closed && options.current();

  function publishWarnings() {
    const offers = new Set<string>(), saved = new Set<string>();
    for (const [key, {message}] of failures) {
      if (message) (key.startsWith("listing:") ? offers : saved).add(message);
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
        do {
          pass.dirty = false;
          const selected = pass.next;
          if (current() && !selected.satisfied()) await selected.load();
          if (current()) recover(key);
        } while (pass.dirty && current());
      } catch (error) {
        if (!current()) return;
        const {retry, silent} = options.failed(error);
        const prior = failures.get(key);
        const failure: Failure = {read: pass.next};
        if (!silent && !key.startsWith("updates:"))
          failure.message = error instanceof Error && error.message || "Could not refresh this trade.";
        if (retry) {
          const delay = prior?.delay ?? 500;
          failure.timer = setTimeout(() => void refresh(key, pass.next), delay);
          failure.delay = Math.min(delay * 2, 5000);
        }
        if (retry || failure.message) failures.set(key, failure);
        else failures.delete(key);
        if (failure.message !== prior?.message) publishWarnings();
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
