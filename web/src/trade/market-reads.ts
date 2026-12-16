import type {Trade} from "../protocol";
import type {ownedTrades} from "./owned-trades";
import type {TradeDestination} from "./update-view";
import {closedTrade} from "./view";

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
    const work = load(id).then(trade=>{
      if(trade.id!==id||!trade.details)throw new Error("Missing trade details.");
      return trade;
    }).finally(() => pending.delete(id));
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
export function privateTradeReads({pass,projection,previous,load,accepted}:{
  pass:ReturnType<typeof marketReads>;
  projection:ReturnType<typeof ownedTrades>;
  previous:readonly Trade[];
  load:(id:string)=>Promise<Trade>;
  accepted?:(trade:Trade)=>void;
}){
  const details=tradeDetailReads(load,pass.current);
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

  async function reconcile(granted:ReadonlySet<string>){
    // Both row count and byte limits can truncate a page. An omitted trade
    // needs a fresh check, but can legitimately have the same revision.
    const missing=[...toVerify].filter(id=>granted.has(id)&&!covered(id));
    for(let offset=0;offset<missing.length&&pass.current();offset+=4){
      await Promise.all(missing.slice(offset,offset+4).map(id=>{
        const prior=projection.hasRevision("detail",id)?projection.get(id):undefined;
        return observe(id,prior?BigInt(prior.revision):0n);
      }));
    }
    // Failed detail reads keep their own retries. A recipient check cannot
    // prove a pending command or a previously open room has caught up.
    return [...projection.ids].filter(id=>!active.has(id)&&!toVerify.has(id)&&
      !projection.hasRevision("detail",id)&&!projection.hasRevision("recipient",id));
  }

  function open(event:TradeDestination){
    const known=!("seq" in event)||projection.hasRevision("detail",event.trade_id)?projection.get(event.trade_id):undefined;
    return details.open(event,known,publish);
  }
  return {priority,page,known:()=>known,reconcile,observe,open,publish};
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
  const retries = new Map<string, { read: Read; delay: number; timer: ReturnType<typeof setTimeout> }>();
  let closed = false;
  const current = () => !closed && options.current();

  function refresh(key: string, read: Read): Promise<void> {
    if (!current()) return Promise.resolve();
    const retry = retries.get(key);
    // A reconnect check or an older duplicate hint must not cancel a retry
    // for a newer change the coordinator explicitly promised.
    if (retry?.read.revision !== undefined && read.revision !== undefined && read.revision < retry.read.revision && !retry.read.satisfied())
      return Promise.resolve();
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
          retries.set(key, { read: pass.next, delay: Math.min(delay * 2, 5000), timer });
        } else retries.delete(key);
      } finally {
        reads.delete(key);
      }
    });
    reads.set(key, pass);
    return pass.done;
  }
  return {
    current,refresh,
    close() {
      closed = true;
      for (const { timer } of retries.values()) clearTimeout(timer);
      retries.clear();
    },
  };
}
