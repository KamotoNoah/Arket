import assert from "node:assert/strict";
import {setImmediate} from "node:timers/promises";
import {test} from "node:test";
import {POLICY,type Trade} from "../protocol";
import {marketListings} from "./listings";
import {marketReads} from "./market-reads";
import {DEFAULT_ECONOMICS} from "./terms";

function offer(revision:string,id="offer"):Trade{
  return {id,revision,state:"listed",policy_id:POLICY,listing_display:{methods:["cash-deposit"]}} as Trade;
}
const changed=(revision:string,id="offer")=>({kind:"listing_changed" as const,trade_id:id,revision});
const removed=(revision:string,id="offer")=>({kind:"listing_removed" as const,trade_id:id,revision});

function holdListing(){
  let resolve!:(trade:Trade)=>void,reject!:(error:Error)=>void;
  const promise=new Promise<Trade>((yes,no)=>{resolve=yes;reject=no;});
  return {promise,resolve,reject};
}

function fixture(){
  let saved:string|null=null;
  const storage={getItem:()=>saved,setItem:(_key:string,value:string)=>{saved=value;}};
  function open(){
    let rows:Trade[]=[],selected:Trade|undefined,warning="";
    let reads:ReturnType<typeof marketReads>|undefined;
    const book=marketListings({
      storage:()=>storage,
      publish:value=>{rows=value;},
      select:update=>{selected=update(selected);},
    });
    book.restore();
    function connect(load:(id:string)=>Promise<Trade|undefined>=async()=>assert.fail("unexpected listing read"),retry=false){
      reads?.close();
      warning="";
      reads=marketReads({current:()=>true,failed:error=>{
        if(error instanceof assert.AssertionError)throw error;
        return {retry};
      },warnings:value=>{warning=value.publicError;}});
      return book.connect(reads,load);
    }
    return {connect,available:book.available,get rows(){return rows;},get selected(){return selected;},
      get warning(){return warning;},select:(row:Trade)=>{selected=row;}};
  }
  return {open,storage};
}

test("a public offer arriving before its maker receipt never replaces the open draft",()=>{
  const view=fixture().open(),book=view.connect(),listed=offer("3");
  const draft:Trade={...offer("2"),state:"draft",details:"private terms",listing_display:undefined};
  view.select(draft);
  book.snapshot([listed]);
  assert.equal(view.available(listed.id),true);
  assert.equal(view.selected,draft);
  book.page([offer("4")]);
  assert.equal(view.selected,draft);
  view.select(listed);
  book.page([offer("5")]);
  assert.equal(view.selected?.revision,"5");
});

test("a pause beats a held snapshot, delayed pages and equal revisions, including on offline reopen",()=>{
  const {open}=fixture(),view=open(),listed=offer("2");
  view.connect().snapshot([listed]);
  assert.equal(view.available(listed.id),true);
  const next=view.connect();
  next.observe({...listed,state:"paused",revision:"3"});
  assert.deepEqual(open().rows,[]);
  next.snapshot([listed]);
  next.page([listed,offer("3")]);
  next.observe({...listed,details:"signed terms"});
  assert.deepEqual(view.rows,[]);
  assert.equal(view.available(listed.id),false);
  assert.deepEqual(open().rows,[]);

  const resumed=offer("4");
  next.changed({...changed("4"),listing:resumed});
  next.changed(removed("3"));
  assert.deepEqual(view.rows,[resumed]);
  const offline=open();
  assert.deepEqual(offline.rows,[resumed]);
  assert.equal(offline.available(listed.id),false);
  next.changed(removed("4"));
  assert.deepEqual(open().rows,[]);
});

test("newer listings survive a replacement first page and preserve same-revision selected terms",async()=>{
  const {open}=fixture(),view=open();
  const first=offer("2","a"),old=offer("2","b"),selected={...first,details:"signed terms"};
  const initial=view.connect(async()=>selected);
  initial.snapshot([first,old]);
  initial.page([offer("2","previous-page")]);
  view.select(first);
  await initial.open(first,()=>true);
  assert.equal(view.selected,selected);
  assert.equal(view.rows[0],first);
  assert.deepEqual(open().rows[0],first);
  const next=view.connect(async()=>selected),newer=offer("3","b"),fresh=offer("3","c");
  for(const listing of [newer,fresh])next.changed({...changed(listing.revision,listing.id),listing});
  await next.snapshot([first,old],first);
  assert.equal(view.selected,selected);
  assert.deepEqual(view.rows,[first,newer,fresh]);
  assert.deepEqual(open().rows.map(row=>row.id+row.revision).sort(),["a2","b3","c3"]);
  const updated=offer("3","a");
  next.changed({...changed("3","a"),listing:updated});
  assert.equal(view.selected,updated);
  await next.open(first,()=>true);
  assert.equal(view.selected,updated);
});

test("a resumed offer retains revision 62 through a delayed snapshot, page, stream removal and detail read",async()=>{
  const {open}=fixture(),view=open();
  const original=offer("60"),resumed=offer("62"),full={...resumed,details:"signed terms"};
  view.connect().snapshot([original]);
  view.select(original);
  const next=view.connect(async()=>({...original,details:"superseded terms"}));
  next.observe({...original,state:"paused",revision:"61"});
  next.observe(full);
  assert.deepEqual(open().rows,[]);
  next.changed({...changed("62"),listing:resumed});
  next.page([original]);
  next.changed(removed("61"));
  next.snapshot([original]);
  await next.open(original,()=>true);
  assert.equal(view.selected,full);
  assert.equal(view.rows[0],full);
  assert.equal(view.available("offer"),true);
  const offline=open();
  assert.deepEqual(offline.rows,[resumed]);
  assert.equal(offline.available("offer"),false);
});

test("superseded snapshots and late signed terms cannot reopen a removed or switched selection",async()=>{
  const {open}=fixture(),view=open(),previous=view.connect();
  const first=offer("2","a"),other=offer("2","b");
  let reply={...first,details:"late terms"};
  const next=view.connect(async()=>reply);
  next.snapshot([first,other]);
  previous.snapshot([offer("99","a")]);
  assert.deepEqual(view.rows,[first,other]);
  assert.deepEqual(open().rows,[first,other]);
  view.select(first);
  const opening=next.open(first,()=>view.selected===first);
  view.select(other);
  await opening;
  assert.equal(view.selected,other);
  reply={...other,details:"late terms"};
  const held=next.open(other,()=>true);
  next.changed(removed("3","b"));
  await held;
  assert.equal(view.selected,other);
  assert.equal(view.available("b"),false);
  assert.deepEqual(open().rows,[first]);
  await assert.rejects(next.open(first,()=>true),/Offer changed/);
  reply={...offer("1","a"),details:"stale"};
  await assert.rejects(next.open(first,()=>true),/Offer changed/);
});

test("only public summaries enter the bounded cache, even when private replies arrive first",()=>{
  const {open,storage}=fixture(),view=open(),book=view.connect();
  const rows=Array.from({length:50},(_,i)=>offer("2","row-"+i));
  book.snapshot(rows);
  const publication=offer("3","new");
  book.observe(publication);
  book.observe({...offer("3","row-1"),details:"private"});
  assert.equal(open().rows.some(t=>t.id===publication.id||t.id==="row-1"),false);
  book.changed({...changed("3","new"),listing:publication});
  book.changed({...changed("4","newer"),listing:offer("4","newer")});
  const offline=open();
  assert.equal(offline.rows.length,50);
  assert.deepEqual(offline.rows.slice(0,2).map(row=>row.id),["new","newer"]);
  const ineligible=[{...offer("5","full"),details:"private"},{...offer("5","taken"),taker:"taker"},
    {...offer("5","recipient"),recipient_recovery:{generation:"generation",recipients:{}}},
    {...offer("5","extra"),privateNote:"do not store"},
    {...offer("5","nested"),listing_display:{methods:["cash-deposit"],privateNote:"do not store"}},
    {...offer("5","economics"),economics:{...DEFAULT_ECONOMICS,privateNote:"do not store"}},
    {...offer("5","other"),policy_id:"unknown"}];
  view.connect().snapshot([...ineligible,publication]);
  assert.deepEqual(JSON.parse(storage.getItem()!),[publication]);
  storage.setItem("",JSON.stringify([...ineligible,publication]));
  assert.deepEqual(open().rows,[publication]);
});

test("offline rows do not seed revision checks, and storage failures leave live updates usable",async()=>{
  const {open,storage}=fixture();
  storage.setItem("",JSON.stringify([offer("99")]));
  const view=open();
  let calls=0;
  const book=view.connect(async()=>{calls++;return offer("2");});
  await book.changed(changed("2"));
  assert.equal(calls,1);
  book.snapshot([offer("2")]);
  assert.deepEqual(view.rows,[offer("2")]);
  storage.setItem=()=>{throw new Error("full");};
  book.changed(removed("3"));
  assert.deepEqual(view.rows,[]);
  assert.equal(view.available("offer"),false);
  storage.getItem=()=>{throw new Error("disabled");};
  const fresh=open();
  assert.deepEqual(fresh.rows,[]);
  fresh.connect().snapshot([offer("2")]);
  assert.deepEqual(fresh.rows,[offer("2")]);
});

test("a read-only row can paint the offline book but cannot supply a complete change",async()=>{
  const {open}=fixture(),view=open();
  const {listing_display,...summary}=offer("3");
  const row={...summary,fixture:true};
  view.connect().snapshot([row]);
  const offline=open();
  assert.deepEqual(offline.rows,[row]);
  assert.equal(offline.available(row.id),false);
  const live={...summary,listing_display};
  let calls=0;
  const book=offline.connect(async()=>{calls++;return live;});
  await book.changed({...changed("3"),listing:row});
  assert.equal(calls,1);
  book.snapshot([live]);
  assert.deepEqual(offline.rows,[live]);
});

test("selecting an offline listing never uses its unverified revision as a read target",async()=>{
  for(const onPage of [true,false]){
    const {open,storage}=fixture();
    storage.setItem("",JSON.stringify([offer("99")]));
    const view=open(),cached=view.rows[0],live=offer("2");
    view.select(cached);
    let calls=0;
    const book=view.connect(async()=>{calls++;return live;});
    await book.snapshot(onPage?[live]:[],cached);
    assert.equal(view.warning,"");
    assert.equal(calls,onPage?0:1);
    assert.deepEqual(view.selected,live);
    assert.deepEqual(view.rows,[live]);
  }
});

test("a removal clears a reconnect warning even after the first page dropped the row",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const view=fixture().open(),prior=offer("3");
  view.connect().snapshot([prior]);
  const calls:string[]=[];
  const book=view.connect(async id=>{calls.push(id);throw Error(id+" unavailable");},true);
  await book.snapshot([],prior);
  assert.deepEqual(calls,["offer"]);
  assert.equal(view.warning,"offer unavailable");
  assert.deepEqual(view.rows,[]);
  assert.equal(view.available("offer"),false);
  book.changed(removed("2"));
  assert.equal(view.warning,"offer unavailable");
  await book.changed(changed("4","other"));
  book.changed(removed("5"));
  assert.equal(view.warning,"other unavailable");
  book.changed(removed("4","other"));
  assert.equal(view.warning,"");
  t.mock.timers.tick(5_000);await setImmediate();
  assert.deepEqual(calls,["offer","other"]);
});

test("the same revision needs fresh evidence after reconnect, and a summary cannot open signed terms",async()=>{
  const view=fixture().open(),prior=offer("3");
  view.select(prior);
  view.connect().snapshot([prior]);
  let calls=0;
  const book=view.connect(async()=>{if(++calls===1)throw Error("Unavailable");return prior;});
  await book.snapshot([],prior);
  assert.equal(view.warning,"Unavailable");
  book.page([prior]);
  assert.equal(view.warning,"");
  assert.equal(view.available(prior.id),true);
  await assert.rejects(book.open(prior,()=>true),/Offer changed/);
  assert.equal(view.selected,prior);
  assert.equal(calls,2);
});

test("a held reconnect read cannot clear a newer target, and a replacement observer ignores a late response",async()=>{
  const view=fixture().open(),prior=offer("3");
  view.connect().snapshot([prior]);
  const held=holdListing();
  let calls=0;
  const book=view.connect(async()=>++calls===1?held.promise:offer("4","wrong"));
  const pending=book.snapshot([],prior);
  await Promise.resolve();
  const newest=book.changed(changed("5"));
  held.reject(Error("Offline"));
  await Promise.all([pending,newest]);
  assert.equal(calls,2);
  assert.equal(view.warning,"Offer update is still loading.");
  await book.changed(changed("4"));
  book.page([offer("4")]);
  assert.equal(calls,2);
  assert.ok(view.warning);
  book.observe({...offer("5"),details:"exact"});
  assert.equal(view.warning,"");
  const late=holdListing();
  const old=view.connect(()=>late.promise);
  const delayed=old.snapshot([],prior);
  await Promise.resolve();
  view.connect().snapshot([offer("6")]);
  late.resolve(offer("99"));
  await delayed;
  assert.deepEqual(view.rows,[offer("6")]);
});

test("a single read can resolve both a reconnect gap and a selection, including disappearance",async()=>{
  for(const found of [true,false]){
    const view=fixture().open(),prior=offer("3"),full={...prior,details:"signed terms"};
    view.connect().snapshot([prior]);
    view.select(prior);
    let calls=0;
    const book=view.connect(async()=>{calls++;return found?full:undefined;});
    const pending=book.snapshot([],prior);
    const opening=book.open(prior,()=>true);
    if(found)await opening;
    else await assert.rejects(opening,/no longer available/);
    await pending;
    assert.equal(calls,1);
    assert.equal(view.available("offer"),found);
    assert.equal(view.selected,found?full:prior);
    assert.deepEqual(view.rows,found?[prior]:[]);
    assert.equal(view.warning,"");
  }
});

test("a shared refresh keeps only display fields when the user switches away, then reopens with fresh terms",async()=>{
  const view=fixture().open(),prior=offer("3"),other=offer("1","other"),held=holdListing();
  view.connect().snapshot([prior,other]);
  view.select(prior);
  const {listing_display,...row}=offer("4");
  const terms={paymentOptions:[{method:"cash-deposit"}],maker:{appearance:"blue"},minimumFiat:"800",publicUntil:120,premiumBps:12};
  const full={...row,details:JSON.stringify(terms)};
  let calls=0;
  const book=view.connect(async()=>++calls===1?held.promise:full);
  const refresh=book.snapshot([],prior),opening=book.open(prior,()=>view.selected===prior);
  view.select(other);
  held.resolve(full);
  await Promise.all([refresh,opening]);
  assert.equal(view.selected,other);
  assert.equal(calls,1);
  const summary=view.rows[0];
  assert.equal(summary.details,undefined);
  assert.deepEqual(summary.listing_display,{...listing_display,appearance:"blue",minimumFiat:"800",publicUntil:120,premiumBps:12});
  view.select(summary);
  await book.open(summary,()=>true);
  assert.equal(calls,2);
  assert.equal(view.selected,full);
  assert.equal(view.rows[0],summary);
});

test("opening a newer revision never joins an older selection's in-flight request",async()=>{
  const view=fixture().open(),first=offer("3"),latest=offer("4"),held=holdListing();
  const full={...latest,details:"latest terms"};
  let calls=0;
  const book=view.connect(async()=>++calls===1?held.promise:full);
  book.snapshot([first]);
  view.select(first);
  const older=book.open(first,()=>view.selected===first);
  book.changed({...changed("4"),listing:latest});
  const newer=book.open(latest,()=>view.selected===latest);
  held.resolve({...first,details:"earlier terms"});
  await Promise.all([older,newer]);
  assert.equal(calls,2);
  assert.equal(view.selected,full);
  assert.deepEqual(view.rows,[latest]);
});

test("fresh evidence during a retry prevents a late error from reviving the warning",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const view=fixture().open(),held=holdListing();
  let calls=0;
  const book=view.connect(async()=>{
    if(++calls===1)throw Error("Unavailable");
    return held.promise;
  },true);
  book.snapshot([]);
  await book.changed(changed("4"));
  assert.equal(view.warning,"Unavailable");
  t.mock.timers.tick(500);await setImmediate();
  assert.equal(calls,2);
  const listing=offer("5");
  book.changed({...changed("5"),listing});
  assert.equal(view.warning,"");
  held.reject(Error("Too late"));
  await setImmediate();
  t.mock.timers.tick(5000);await setImmediate();
  assert.equal(view.warning,"");
  assert.equal(calls,2);
  assert.deepEqual(view.rows,[listing]);
});
