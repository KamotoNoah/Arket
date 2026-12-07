import type {Trade} from "../protocol";
import {needsEscrowRenewal,type TradeDetails} from "./model";
import {hasPayoutPreparation} from "./lifecycle";
import {closedTrade,mergeTrades} from "./view";

export type TradeRead = "listing" | "detail" | "recipient";
export type ListingVersion = {revision:bigint; listed:boolean};

// Account-scoped revision completeness, listing tombstones, and coalesced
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
  }>();
  const listingVersions=new Map<string,ListingVersion>();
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
    if(kind==="listing")return (listingVersions.get(id)?.revision??-1n)>=minimum;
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
      const wasMatched=progress.matched;
      progress.revision=revision;
      progress.matched=trade.state==="matched";
      progress.recoverable=trade.state==="releasing"||progress.matched||wasMatched||needsEscrowRenewal(trade,d)||closedTrade(trade,undefined,d)||trade.state==="adjudicating"||hasPayoutPreparation(d);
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

  function acceptListingVersion(id:string,revision:bigint,listed:boolean){
    const known=listingVersions.get(id);
    if(known&&(known.revision>revision||known.revision===revision&&!known.listed&&listed))return false;
    if(!known||known.revision!==revision||known.listed!==listed)listingVersions.set(id,{revision,listed});
    return true;
  }

  function snapshotListingVersions(){
    return new Map(listingVersions);
  }

  function acceptListings(incoming:Trade[]){
    return incoming.filter(trade=>acceptListingVersion(trade.id,BigInt(trade.revision),true));
  }

  function mergeAcceptedListings(current:Trade[],incoming:Trade[],accepted:Trade[],beforeSnapshot?:ReadonlyMap<string,ListingVersion>){
    if(beforeSnapshot){
      const retained=new Set(incoming.map(trade=>trade.id));
      for(const [id,version] of listingVersions)
        if(version.listed&&version!==beforeSnapshot.get(id))retained.add(id);
      return mergeTrades(current.filter(trade=>retained.has(trade.id)),accepted);
    }
    return accepted.length?mergeTrades(current,accepted):current;
  }

  return {
    hasRevision,
    rememberDetails,
    rememberRecipientSummary,
    acceptListingVersion,
    acceptListings,
    snapshotListingVersions,
    mergeAcceptedListings,
    listingAvailable:(id:string)=>listingVersions.get(id)?.listed!==false,
    clear(){
      loadedDetails.clear();
      listingVersions.clear();
    },
  };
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
