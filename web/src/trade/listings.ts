import {APP_STORAGE} from "../deployment";
import {POLICY,type Change,type Trade} from "../protocol";
import {validEconomics} from "./terms";

const cacheKey=`${APP_STORAGE}.public-listings`;
const cacheSize=50;
type Version={revision:bigint;listed:boolean;pass:number};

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
  let rows:Trade[]=[],cached:Trade[]=[];
  let pass=0,ready=false;

  function publish(){
    options.publish(ready?rows:mergeListings(cached,rows));
  }

  function restore(){
    try{
      const saved=JSON.parse(options.storage().getItem(cacheKey)??"null");
      if(Array.isArray(saved))cached=saved.filter(publicSummary).slice(0,cacheSize);
    }catch{/* The book can open without storage. */}
    publish();
  }

  function save(next:Trade[]){
    if(next.length===cached.length&&next.every((row,index)=>cached[index]===row))return;
    cached=next;
    try{options.storage().setItem(cacheKey,JSON.stringify(cached));}catch{/* Display only. */}
  }

  function accept(id:string,revision:bigint,listed:boolean){
    const known=versions.get(id);
    // A removal wins a tie, including against a late listing read.
    if(known&&(known.revision>revision||known.revision===revision&&!known.listed&&listed))return false;
    if(!known||known.revision!==revision||known.listed!==listed)versions.set(id,{revision,listed,pass});
    return true;
  }

  function remove(id:string,revision:string){
    if(!accept(id,BigInt(revision),false))return;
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
      const update=old&&accepted.get(old.id);
      if(!old||!update||old.revision===update.revision&&(old.details||!update.details))return old;
      return mergeListings([old],[update])[0];
    });
  }

  function snapshot(){
    const started=++pass;
    return (incoming:Trade[])=>{
      if(pass===started)merge(incoming,"snapshot");
    };
  }

  function observe(trade:Trade){
    if(trade.state==="listed")merge([trade],"trade");
    else remove(trade.id,trade.revision);
  }

  // Opening a summary enriches only the current selection. A later open
  // still reads the signed terms. A newer reply also supersedes the book.
  function opened(summary:Trade,full:Trade){
    const revision=BigInt(full.revision);
    if(full.id!==summary.id||full.state!=="listed"||revision<BigInt(summary.revision))
      throw new Error("Offer changed. Open its latest listing.");
    const known=versions.get(full.id);
    if(known&&known.revision<revision)return observe(full);
    if(known&&(!known.listed||known.revision>revision))return;
    options.select(old=>old?.id===summary.id&&old.revision===summary.revision&&!old.details?full:old);
  }

  function hasRevision(id:string,minimum:bigint){
    return (versions.get(id)?.revision??-1n)>=minimum;
  }

  // An incomplete change needs a listing read unless its revision is covered.
  function applyChange({kind,trade_id:id,revision,listing}:Change){
    if(kind==="listing_removed")remove(id,revision);
    else if(listing?.id===id&&listing.revision===revision&&listing.listing_display&&publicSummary(listing)){
      if(!ready||!cached.some(row=>row.id===id&&row.revision===revision))merge([listing],"stream");
    }else return hasRevision(id,BigInt(revision));
    return true;
  }

  return {restore,snapshot,page:(incoming:Trade[])=>merge(incoming,"page"),observe,opened,remove,applyChange,hasRevision,
    available:(id:string)=>ready&&versions.get(id)?.listed===true};
}
