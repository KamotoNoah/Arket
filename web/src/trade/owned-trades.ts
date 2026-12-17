import type {Trade} from "../protocol";
import type {TradeView} from "./storage";
import {followUpFor} from "./follow-up";
import {sameReviewTerms} from "./lifecycle";

type Source = "cache" | "active" | "page" | "recent" | "detail";
type Entry = {
  trade:Trade;
  confirmed:boolean;
  receivedAt?:number;
  tracking?:boolean;
  recoverable?:boolean;
  notified?:boolean;
};

// One projection per unlocked account. The row admitted for display also
// determines detail coverage, reminder eligibility and worker observation.
export function ownedTrades(options:{
  publish:(trades:Trade[])=>void;
  notifyWorker:(trade:Trade)=>Promise<unknown>;
  opened?:(id:string)=>void;
  cacheWorker?:(trades:Trade[])=>Promise<unknown>;
  saveViews?:(views:TradeView[])=>Promise<void>;
}){
  const rows=new Map<string,Entry>();
  const ids=new Set<string>();
  const hints=new Map<string,TradeView>();
  const recipients=new Map<string,{revision:bigint;checked:boolean}>();
  const pendingCache=new Map<string,Trade>();

  function cacheDetails(trade:Trade){
    if(!options.cacheWorker)return;
    if(!pendingCache.size)queueMicrotask(()=>{
      const batch=[...pendingCache.values()];pendingCache.clear();
      void options.cacheWorker!(batch).catch(()=>{});
    });
    pendingCache.set(trade.id,trade);
  }

  // Discovery hints only prioritize grants. They never establish completeness.
  function membership(known:string[],saved:TradeView[]){
    for(const id of known)ids.add(id);
    for(const view of saved){
      const prior=hints.get(view.id);
      if(!prior||BigInt(view.revision)>BigInt(prior.revision))hints.set(view.id,view);
    }
  }

  function remember(incoming:TradeView[]){
    const changed:TradeView[]=[];
    for(const {id,state,revision} of incoming){
      const previous=hints.get(id);
      if(previous&&(BigInt(previous.revision)>BigInt(revision)||previous.revision===revision&&previous.state===state))continue;
      const view={id,state,revision};
      hints.set(id,view);changed.push(view);
    }
    if(changed.length)void options.saveViews?.(changed).catch(()=>{});
  }

  function hasRevision(kind:"detail"|"recipient",id:string,minimum=0n){
    if(kind==="recipient"){
      const check=recipients.get(id);
      return !!check?.checked&&check.revision>=minimum;
    }
    const entry=rows.get(id);
    return !!entry?.confirmed&&BigInt(entry.trade.revision)>=minimum;
  }

  function confirmed(id:string,state:Trade["state"],revision?:string){
    const entry=rows.get(id);
    return !!entry?.confirmed&&entry.trade.state===state&&(!revision||entry.trade.revision===revision)&&
      entry.trade.revision===hints.get(id)?.revision;
  }

  function notify(entry:Entry){
    if(!entry.recoverable||entry.notified)return;
    // Rejection reopens only this row. A late rejection cannot affect a
    // newer revision or a replacement account. The worker owns durable retries.
    entry.notified=true;
    void options.notifyWorker(entry.trade).catch(()=>{entry.notified=false;});
  }

  function retry(id?:string){
    if(!id){for(const entry of rows.values())notify(entry);return;}
    const entry=rows.get(id);
    if(entry)notify(entry);
  }

  function admit(source:Source,trade:Trade,prior?:Entry):Entry|undefined{
    const confirmed=source!=="cache"&&!!trade.details;
    if(prior){
      if(source==="cache"&&prior.confirmed)return;
      const order=BigInt(trade.revision)-BigInt(prior.trade.revision);
      if(order<0n)return;
      if(order===0n){
        // Only authenticated details can correct a cached room. A fresh
        // active snapshot can also correct a conflicting display after audit.
        if(!confirmed)return;
        if(prior.confirmed&&(source!=="active"||prior.trade.state===trade.state))return;
      }
    }
    const entry:Entry={trade,confirmed,tracking:prior?.tracking};
    if(confirmed){
      const follow=followUpFor(trade);
      if(source==="recent"||source==="detail")entry.receivedAt=performance.now();
      entry.tracking=follow.track;
      entry.recoverable=follow.notify||prior?.tracking;
    }
    return entry;
  }

  function apply(source:Source,incoming:Trade[]){
    // Check the whole page before publishing or notifying the worker. A recent
    // snapshot may omit details already supplied by the active page.
    const accepted=new Map<string,Entry>();
    const retries:Entry[]=[];
    let sequences:[Entry,Trade][]|undefined;
    for(const trade of incoming){
      if(source==="recent"&&!trade.details&&!hasRevision("detail",trade.id,BigInt(trade.revision)))
        throw new Error("Missing recent trade details.");
      const prior=accepted.get(trade.id)??rows.get(trade.id);
      const next=admit(source,trade,prior);
      if(next)accepted.set(trade.id,next);
      else if(source==="detail"&&prior?.confirmed&&!prior.trade.event_seq&&trade.event_seq&&sameReviewTerms(prior.trade,trade))
        (sequences??=[]).push([prior,trade]);
      else if(source!=="cache"&&prior?.recoverable&&!prior.notified&&trade.revision===prior.trade.revision&&
        trade.state===prior.trade.state&&trade.details===prior.trade.details)retries.push(prior);
    }
    for(const entry of retries)if(!accepted.has(entry.trade.id))notify(entry);
    if(!accepted.size&&!sequences)return false;
    // Active snapshots omit the event sequence. Keep the admitted terms and
    // any in-flight worker notification when a detail read supplies it.
    if(sequences)for(const [entry,trade] of sequences)
      entry.trade={...entry.trade,event_seq:trade.event_seq,event_at:trade.event_at};
    for(const [id,entry] of accepted){
      rows.set(id,entry);
      if(source!=="cache")ids.add(id);
      if(entry.confirmed){
        cacheDetails(entry.trade);
        options.opened?.(id);
        notify(entry);
      }
    }
    if(source!=="cache")remember([...accepted.values()].map(entry=>entry.trade));
    options.publish([...rows.values()].map(entry=>entry.trade).sort((a,b)=>a.id.localeCompare(b.id)));
    return accepted.size>0;
  }

  // The selected row can also be a public offer or a cached room locator.
  // Resolve ties against the admitted private details on every open and render.
  function choose(selection:Trade){
    const entry=rows.get(selection.id);
    if(!entry||BigInt(selection.revision)>BigInt(entry.trade.revision))return selection;
    if(selection.revision===entry.trade.revision&&selection.state===entry.trade.state&&
      !entry.trade.details&&selection.details)return selection;
    return entry.trade;
  }

  return {
    apply,choose,hasRevision,confirmed,retry,membership,
    ids:ids as ReadonlySet<string>,
    hint:(id:string)=>hints.get(id),
    get:(id:string)=>rows.get(id)?.trade,
    receivedAt(trade:Trade){
      const entry=rows.get(trade.id);
      return entry?.trade===trade?entry.receivedAt??0:0;
    },
    recipientHint(summary:Trade){
      if(!hasRevision("detail",summary.id,BigInt(summary.revision)))remember([summary]);
    },
    // A change can advance the cursor before its summary or worker reply
    // arrives. Keep the promised revision across reconnects for this account.
    expectRecipient(id:string,revision:bigint){
      if((recipients.get(id)?.revision??-1n)<revision)recipients.set(id,{revision,checked:false});
    },
    recipientTarget:(id:string)=>recipients.get(id)?.revision,
    recipientChecked(id:string,revision:bigint){
      if((recipients.get(id)?.revision??-1n)<=revision)recipients.set(id,{revision,checked:true});
    },
  };
}
