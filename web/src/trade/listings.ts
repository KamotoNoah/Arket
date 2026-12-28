import {APP_STORAGE} from "../deployment";
import {POLICY,type Change,type Trade} from "../protocol";
import type {marketReads} from "./market-reads";
import type {TradeDetails} from "./model";
import {validEconomics} from "./terms";

const cacheKey=`${APP_STORAGE}.public-listings`;
const cacheSize=50;
type Version={revision:bigint;listed:boolean;pass:number};
export type ListingReads=ReturnType<ReturnType<typeof marketListings>["connect"]>;

// Match store.listingSummary. New fields on a Trade need an explicit
// decision before they can be written to unencrypted device storage.
const publicStrings=new Set<string>([
  "id","revision","state","maker_role","maker","principal_sats","minimum_sats","maximum_sats",
  "maximum_fiat_minor","fiat_currency","fiat_minor","policy_id","maker_bond_sats","taker_bond_sats",
  "maker_fee_sats","taker_fee_sats",
] satisfies (keyof Trade)[]);

function publicSummary(row:Trade){
  if(row?.policy_id!==POLICY||row.state!=="listed"||typeof row.id!=="string"||
    typeof row.revision!=="string"||!/^\d+$/.test(row.revision)||!validEconomics(row.economics))return false;
  const display=row.listing_display;
  if(display!==undefined){
    if(!Array.isArray(display?.methods)||display.methods.some(method=>typeof method!=="string"))return false;
    for(const [key,value] of Object.entries(display)){
      if(key==="methods"||value===undefined)continue;
      if((key==="appearance"||key==="minimumFiat")&&typeof value==="string")continue;
      if((key==="premiumBps"||key==="publicUntil")&&Number.isSafeInteger(value))continue;
      return false;
    }
  }
  return Object.entries(row).every(([key,value])=>value===undefined||key==="economics"||key==="listing_display"||
    key==="fixture"&&typeof value==="boolean"||publicStrings.has(key)&&typeof value==="string");
}

function coversListing(trade:Trade,id:string,revision:bigint){
  return trade?.id===id&&trade.state==="listed"&&typeof trade.revision==="string"&&
    /^\d+$/.test(trade.revision)&&BigInt(trade.revision)>=revision;
}

export function listingDisplay(d:Partial<TradeDetails>):NonNullable<Trade["listing_display"]>{
  return {minimumFiat:d.minimumFiat,premiumBps:d.premiumBps,publicUntil:d.publicUntil,
    methods:d.paymentOptions?.map(option=>option.method)??[],appearance:d.maker?.appearance};
}

// Keep the signed terms of an open offer when a public summary catches up.
function mergeListings(current:Trade[],incoming:Trade[]){
  const values=new Map(current.map(trade=>[trade.id,trade]));
  for(const trade of incoming){
    const previous=values.get(trade.id);
    if(!previous||BigInt(trade.revision)>BigInt(previous.revision)||
      trade.revision===previous.revision&&trade.state===previous.state&&(!previous.details||trade.details))
      values.set(trade.id,trade);
  }
  return [...values.values()].sort((a,b)=>a.id.localeCompare(b.id));
}

// One projection per unlocked account. The public cache can paint the book
// while connecting, but never establishes a live revision or availability.
export function marketListings(options:{
  storage:()=>Pick<Storage,"getItem"|"setItem">;
  publish:(rows:Trade[])=>void;
  select:(update:(selected:Trade|undefined)=>Trade|undefined)=>void;
}){
  const versions=new Map<string,Version>();
  // A selected offline object can outlive the first live page. Its revision
  // must never outrank a coordinator response or become a read target.
  const offline=new WeakSet<Trade>();
  const minimum=(row:Trade)=>offline.has(row)?0n:BigInt(row.revision);
  let rows:Trade[]=[],cached:Trade[]=[];
  let pass=0,ready=false;

  function publish(){
    options.publish(ready?rows:mergeListings(cached,rows));
  }

  function restore(){
    try{
      const saved=JSON.parse(options.storage().getItem(cacheKey)??"null");
      if(Array.isArray(saved))cached=saved.filter(publicSummary).slice(0,cacheSize);
      for(const row of cached)offline.add(row);
    }catch{/* The book can open without storage. */}
    publish();
  }

  function save(next:Trade[]){
    if(next.length===cached.length&&next.every((row,index)=>cached[index]===row))return;
    cached=next;
    try{options.storage().setItem(cacheKey,JSON.stringify(cached));}catch{/* Display only. */}
  }

  // Rows survive reconnects. A read, its retry and its warning belong to
  // one observer pass and need evidence received during that same pass.
  function connect(reads:ReturnType<typeof marketReads>,load:(id:string)=>Promise<Trade|undefined>){
    const started=++pass;
    const current=()=>started===pass&&reads.current();
    const key=(id:string)=>"listing:"+id;
    const pending=new Map<string,Promise<Trade|undefined>>();

    function accept(id:string,revision:bigint,listed:boolean){
      const known=versions.get(id);
      // A removal wins a tie, including against a late listing read.
      if(known&&(known.revision>revision||known.revision===revision&&!known.listed&&listed))return false;
      // Even an unchanged row can be the first evidence after reconnect.
      // A removal counts before the row disappears, even on an empty page.
      versions.set(id,{revision,listed,pass});
      reads.checkCoverage(key(id));
      return true;
    }

    function remove(id:string,revision:bigint){
      if(!accept(id,revision,false))return;
      if(!rows.some(row=>row.id===id)&&!cached.some(row=>row.id===id))return;
      rows=rows.filter(row=>row.id!==id);
      save(cached.filter(row=>row.id!==id));
      publish();
    }

    function merge(incoming:Trade[],source:"snapshot"|"stream"|"page"|"trade"){
      const accepted=new Map<string,Trade>();
      for(const trade of incoming){
        if(trade.state==="listed"&&accept(trade.id,BigInt(trade.revision),true))accepted.set(trade.id,trade);
      }

      let previous=cached;
      if(source==="snapshot"){
        // A replacement first page drops old pages but preserves listings
        // published or resumed during this particular snapshot read.
        const ids=new Set(incoming.map(row=>row.id));
        const keep=(row:Trade)=>ids.has(row.id)||versions.get(row.id)?.pass===pass;
        rows=rows.filter(keep);
        previous=cached.filter(row=>ready?keep(row):versions.get(row.id)?.pass===pass&&!accepted.has(row.id));
        ready=true;
      }else if(!accepted.size)return;

      rows=mergeListings(rows,[...accepted.values()]);
      // Only the public first page and live summaries feed the offline book.
      // A private reply can invalidate a summary, never supply one.
      const summaries=new Map<string,Trade>();
      if(source==="snapshot"||source==="stream"){
        for(const row of accepted.values())if(publicSummary(row))summaries.set(row.id,row);
      }
      for(const row of previous){
        if(summaries.has(row.id))continue;
        const update=accepted.get(row.id);
        if(!update||ready&&update.revision===row.revision)summaries.set(row.id,row);
      }
      save([...summaries.values()].slice(0,cacheSize));
      publish();
      options.select(old=>{
        // A public listing hint can beat the maker's private receipt. Only
        // update an open listing here. A draft needs its signed trade details.
        if(old?.state!=="listed")return old;
        const update=accepted.get(old.id);
        if(!update)return old;
        if(offline.has(old))return update;
        if(old.revision===update.revision&&(old.details||!update.details))return old;
        return mergeListings([old],[update])[0];
      });
      return true;
    }

    function observe(trade:Trade){
      if(!current())return;
      if(trade.state==="listed")merge([trade],"trade");
      else remove(trade.id,BigInt(trade.revision));
    }

    // A refresh and an open can share the coordinator read. Only the open
    // needs signed details, and its error belongs to that selection alone.
    function read(id:string,revision:bigint){
      // A later selection must not join a request made before its revision.
      const target=id+":"+revision;
      const held=pending.get(target);
      if(held)return held;
      const work=load(id).finally(()=>pending.delete(target));
      pending.set(target,work);
      return work;
    }

    // The listing endpoint normally returns signed details without a display
    // summary. Keep the row reopenable without reusing an earlier selection.
    function publishRead(trade:Trade){
      const known=versions.get(trade.id);
      if(known?.pass===started&&known.listed&&known.revision===BigInt(trade.revision))return true;
      const {details,...row}=trade;
      if(!row.listing_display&&details)row.listing_display=listingDisplay(JSON.parse(details));
      if(!row.listing_display)throw new Error("Offer update is still loading.");
      return merge([row],"page");
    }

    function refresh(id:string,minimum:bigint){
      const prior=versions.get(id)?.revision??0n;
      const revision=prior>minimum?prior:minimum;
      const satisfied=()=>{
        const known=versions.get(id);
        return known?.pass===started&&known.revision>=revision;
      };
      return reads.refresh(key(id),{revision,warning:"public",satisfied,load:async()=>{
        const trade=await read(id,revision);
        if(!current())return;
        if(trade===undefined)return remove(id,revision);
        if(!coversListing(trade,id,revision))throw new Error("Offer update is still loading.");
        publishRead(trade);
      }});
    }

    function snapshot(rows:Trade[],selected?:Trade){
      if(!current())return;
      merge(rows,"snapshot");
      // The first page can omit an available offer. Its previous revision
      // sets a floor for the read, never proof that the offer is still live.
      if(selected?.state==="listed")return refresh(selected.id,minimum(selected));
    }

    function changed({kind,trade_id:id,revision,listing}:Change){
      if(!current())return;
      if(kind==="listing_removed")return remove(id,BigInt(revision));
      if(listing?.id!==id||listing.revision!==revision||!listing.listing_display||!publicSummary(listing))
        return refresh(id,BigInt(revision));
      if(versions.get(id)?.pass!==started||!cached.some(row=>row.id===id&&row.revision===revision))
        merge([listing],"stream");
    }

    async function open(summary:Trade,selected:()=>boolean){
      if(!current()||!selected())return;
      const {id}=summary,revision=minimum(summary);
      const full=await read(id,revision);
      if(!current()||!selected())return;
      if(full===undefined){
        remove(id,revision);
        throw new Error("Offer no longer available.");
      }
      if(!coversListing(full,id,revision)||!full.details)
        throw new Error("Offer changed. Open its latest listing.");
      if(!publishRead(full))return;
      options.select(old=>old?.id===id&&old.revision===full.revision&&!old.details?full:old);
    }

    return {current,snapshot,changed,observe,open,page:(rows:Trade[])=>{if(current())merge(rows,"page");}};
  }

  return {restore,connect,available:(id:string)=>{
    const version=versions.get(id);
    return ready&&version?.pass===pass&&version.listed;
  }};
}
