import assert from "node:assert/strict";
import {test} from "node:test";
import {POLICY,type Trade} from "../protocol";
import {marketListings} from "./listings";
import {DEFAULT_ECONOMICS} from "./terms";

function offer(revision:string,id="offer"):Trade{
  return {id,revision,state:"listed",policy_id:POLICY,listing_display:{methods:["cash"]}} as Trade;
}

function fixture(){
  let saved:string|null=null;
  const storage={getItem:()=>saved,setItem:(_key:string,value:string)=>{saved=value;}};
  function open(){
    let rows:Trade[]=[],selected:Trade|undefined;
    const book=marketListings({
      storage:()=>storage,
      publish:value=>{rows=value;},
      select:update=>{selected=update(selected);},
    });
    book.restore();
    return {book,get rows(){return rows;},get selected(){return selected;},select:(row:Trade)=>{selected=row;}};
  }
  return {open,storage};
}

test("a pause beats a held snapshot, delayed pages and equal revisions, including on offline reopen",()=>{
  const {open}=fixture(),view=open(),{book}=view;
  const listed=offer("2");
  book.snapshot()([listed]);
  assert.equal(book.available(listed.id),true);
  const held=book.snapshot();
  book.observe({...listed,state:"paused",revision:"3"});
  assert.deepEqual(open().rows,[]);
  held([listed]);
  book.page([listed,offer("3")]);
  book.observe({...listed,details:"signed terms"});
  assert.deepEqual(view.rows,[]);
  assert.equal(book.available(listed.id),false);
  assert.deepEqual(open().rows,[]);

  const resumed=offer("4");
  book.applyChange({kind:"listing_changed",trade_id:listed.id,revision:"4",listing:resumed});
  book.remove(listed.id,"3");
  assert.deepEqual(view.rows,[resumed]);
  const offline=open();
  assert.deepEqual(offline.rows,[resumed]);
  assert.equal(offline.book.available(listed.id),false);
  assert.equal(offline.book.hasRevision(listed.id,4n),false);
  book.applyChange({kind:"listing_removed",trade_id:listed.id,revision:"4"});
  assert.deepEqual(open().rows,[]);
});

test("newer listings survive a replacement first page and preserve same-revision selected terms",()=>{
  const {open}=fixture(),view=open(),{book}=view;
  const first=offer("2","a"),old=offer("2","b");
  book.snapshot()([first,old]);
  book.page([offer("2","previous-page")]);
  const selected={...first,details:"signed terms"};
  view.select(first);
  book.opened(first,selected);
  assert.equal(view.selected,selected);
  assert.equal(view.rows[0],first);
  assert.deepEqual(open().rows[0],first);
  const held=book.snapshot();
  const newer=offer("3","b"),fresh=offer("3","c");
  for(const listing of [newer,fresh])
    book.applyChange({kind:"listing_changed",trade_id:listing.id,revision:listing.revision,listing});
  held([first,old]);
  assert.equal(view.selected,selected);
  assert.deepEqual(view.rows,[first,newer,fresh]);
  assert.deepEqual(open().rows.map(row=>row.id+row.revision).sort(),["a2","b3","c3"]);
  const updated=offer("3","a");
  book.applyChange({kind:"listing_changed",trade_id:"a",revision:"3",listing:updated});
  assert.equal(view.selected,updated);
  book.opened(first,selected);
  assert.equal(view.selected,updated);
});

test("a resumed offer retains revision 62 through a delayed snapshot, page, stream removal and detail read",()=>{
  const {open}=fixture(),view=open(),{book}=view;
  const original=offer("60"),resumed=offer("62"),full={...resumed,details:"signed terms"};
  book.snapshot()([original]);
  view.select(original);
  const held=book.snapshot();
  book.observe({...original,state:"paused",revision:"61"});
  book.observe(full);
  assert.deepEqual(open().rows,[]);
  book.applyChange({kind:"listing_changed",trade_id:"offer",revision:"62",listing:resumed});
  book.page([original]);
  book.applyChange({kind:"listing_removed",trade_id:"offer",revision:"61"});
  held([original]);
  book.opened(original,{...original,details:"superseded terms"});
  assert.equal(view.selected,full);
  assert.equal(view.rows[0],full);
  assert.equal(book.available("offer"),true);
  const offline=open();
  assert.deepEqual(offline.rows,[resumed]);
  assert.equal(offline.book.available("offer"),false);
  assert.equal(offline.book.hasRevision("offer",62n),false);
});

test("superseded snapshots and late signed terms cannot reopen a removed or switched selection",()=>{
  const {open}=fixture(),view=open(),{book}=view;
  const first=offer("2","a"),other=offer("2","b"),held=book.snapshot();
  book.snapshot()([first,other]);
  held([offer("99","a")]);
  assert.deepEqual(view.rows,[first,other]);
  assert.deepEqual(open().rows,[first,other]);
  view.select(other);
  book.opened(first,{...first,details:"late terms"});
  assert.equal(view.selected,other);
  book.remove("b","3");
  book.opened(other,{...other,details:"late terms"});
  assert.equal(view.selected,other);
  assert.equal(book.available("b"),false);
  assert.deepEqual(open().rows,[first]);
  assert.throws(()=>book.opened(first,other),/Offer changed/);
  assert.throws(()=>book.opened(first,offer("1","a")),/Offer changed/);
});

test("only public summaries enter the bounded cache, even when private replies arrive first",()=>{
  const {open,storage}=fixture(),view=open(),{book}=view;
  const rows=Array.from({length:50},(_,i)=>offer("2","row-"+i));
  book.snapshot()(rows);
  const publication=offer("3","new");
  book.observe(publication);
  book.observe({...offer("3","row-1"),details:"private"});
  assert.equal(open().rows.some(t=>t.id===publication.id||t.id==="row-1"),false);
  book.applyChange({kind:"listing_changed",trade_id:publication.id,revision:"3",listing:publication});
  book.applyChange({kind:"listing_changed",trade_id:"newer",revision:"4",listing:offer("4","newer")});
  const offline=open();
  assert.equal(offline.rows.length,50);
  assert.deepEqual(offline.rows.slice(0,2).map(row=>row.id),["new","newer"]);
  const ineligible=[{...offer("5","full"),details:"private"},{...offer("5","taken"),taker:"taker"},
    {...offer("5","recipient"),recipient_recovery:{generation:"generation",recipients:{}}},
    {...offer("5","extra"),privateNote:"do not store"},
    {...offer("5","nested"),listing_display:{methods:["cash"],privateNote:"do not store"}},
    {...offer("5","economics"),economics:{...DEFAULT_ECONOMICS,privateNote:"do not store"}},
    {...offer("5","other"),policy_id:"unknown"}];
  book.snapshot()([...ineligible,publication]);
  assert.deepEqual(JSON.parse(storage.getItem()!),[publication]);
  storage.setItem("",JSON.stringify([...ineligible,publication]));
  assert.deepEqual(open().rows,[publication]);
});

test("offline rows do not seed revision checks, and storage failures leave live updates usable",()=>{
  const {open,storage}=fixture();
  storage.setItem("",JSON.stringify([offer("99")]));
  const view=open(),{book}=view;
  assert.equal(book.applyChange({kind:"listing_changed",trade_id:"offer",revision:"2"}),false);
  book.snapshot()([offer("2")]);
  assert.deepEqual(view.rows,[offer("2")]);
  storage.setItem=()=>{throw new Error("full");};
  book.remove("offer","3");
  assert.deepEqual(view.rows,[]);
  assert.equal(book.available("offer"),false);
  storage.getItem=()=>{throw new Error("disabled");};
  const fresh=open();
  assert.deepEqual(fresh.rows,[]);
  fresh.book.snapshot()([offer("2")]);
  assert.deepEqual(fresh.rows,[offer("2")]);
});
