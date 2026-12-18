import assert from "node:assert/strict";
import {setImmediate} from "node:timers/promises";
import {test} from "node:test";
import type {Trade} from "../protocol";
import type {TradeUpdate} from "./update-view";
import {ownedTrades} from "./owned-trades";
import {marketReads,privateTradeReads} from "./market-reads";

const unexpectedRecipient=async()=>assert.fail("Unexpected recipient check.");

function hold() {
  let release!: () => void;
  const promise=new Promise<void>(resolve=>{release=resolve;});
  return {promise,release};
}

test("equal hints join a held detail read; only the newest uncovered revision follows",async()=>{
  const held=hold(),loads:bigint[]=[];
  let loaded=0n;
  const reads=marketReads({current:()=>true,failed:error=>{throw error;}});
  const request=(revision:bigint)=>reads.refresh("detail:a",{revision,satisfied:()=>loaded>=revision,load:async()=>{
    loads.push(revision);
    if(revision===1n)await held.promise;
    loaded=revision;
  }});
  const first=request(1n);
  await Promise.resolve();
  for(let i=0;i<20;i++)assert.equal(request(1n),first);
  assert.equal(request(3n),first);
  assert.equal(request(2n),first);
  held.release();await first;
  await request(3n);
  assert.deepEqual(loads,[1n,3n]);
  reads.close();
});

test("a late failure cannot retry or update a replaced observer",async()=>{
  const held=hold();
  let current=true,failures=0;
  const reads=marketReads({current:()=>current,failed:()=>{failures++;return {retry:true};}});
  const read=reads.refresh("detail:a",{satisfied:()=>false,load:async()=>{await held.promise;throw new Error("offline");}});
  await Promise.resolve();
  current=false;
  held.release();await read;
  assert.equal(failures,0);
  reads.close();
});

test("warnings stay with their own read even when several read failures have the same message",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const warnings:{publicError:string;privateError:string}[]=[];
  const grantRetry=new Error("Grant retry");
  const reads=marketReads({
    current:()=>true,
    failed:error=>({retry:error===grantRetry,silent:error===grantRetry}),
    warnings:state=>warnings.push(state),
  });
  let calls=0;
  const fail=(key:string,warning?:"public"|"silent",error=new Error("Access denied"))=>reads.refresh(key,{
    warning,satisfied:()=>false,load:async()=>{calls++;throw error;},
  });
  const succeed=(key:string)=>reads.refresh(key,{satisfied:()=>false,load:async()=>{}});
  await fail("listing:a","public");
  await fail("detail:a");
  await fail("recipient:b");
  t.mock.timers.tick(5_000);await setImmediate();
  assert.equal(calls,3);
  assert.deepEqual(warnings.at(-1),{publicError:"Access denied",privateError:"Access denied"});
  await succeed("detail:a");
  await succeed("listing:a");
  await fail("updates:a","silent",new Error("Unavailable updates"));
  await fail("recent",undefined,grantRetry);
  await succeed("recent");
  assert.deepEqual(warnings.at(-1),{publicError:"",privateError:"Access denied"});
  await succeed("recipient:b");
  assert.deepEqual(warnings.at(-1),{publicError:"",privateError:""});
  reads.close();
});

test("recovering a saved trade leaves the listing warning throughout its next retry",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const warnings:{publicError:string;privateError:string}[]=[];
  const pass=marketReads({current:()=>true,failed:()=>({retry:true}),warnings:state=>warnings.push(state)});
  const held=hold();
  let listings=0,details=0;
  await pass.refresh("listing:a",{warning:"public",satisfied:()=>false,load:async()=>{
    if(++listings===1)throw Error("Offer unavailable");
    await held.promise;
  }});
  await pass.refresh("detail:b",{satisfied:()=>false,load:async()=>{
    if(++details===1)throw Error("Trade unavailable");
  }});
  t.mock.timers.tick(500);await setImmediate();
  assert.equal(details,2);
  assert.equal(listings,2);
  assert.deepEqual(warnings.at(-1),{publicError:"Offer unavailable",privateError:""});
  held.release();await setImmediate();
  assert.deepEqual(warnings.at(-1),{publicError:"",privateError:""});
  pass.close();
});

test("a failed detail without automatic retry clears only when its promised revision is covered",async()=>{
  const warnings:string[]=[];
  const pass=marketReads({current:()=>true,failed:()=>({retry:false}),warnings:state=>warnings.push(state.privateError)});
  const projection=ownedTrades({publish:()=>{},notifyWorker:async()=>{}});
  const reads=privateTradeReads({pass,projection,previous:[],checkRecipient:unexpectedRecipient,load:async()=>{throw Error("Unavailable");}});
  await reads.observe("a",9n);
  reads.publish(row("a","8"));
  await reads.observe("a",8n);
  reads.page("history",[{...row("a","9"),details:undefined}]);
  assert.deepEqual(warnings,["Unavailable"]);
  reads.page("recent",[row("a","9")]);
  assert.deepEqual(warnings,["Unavailable",""]);
  pass.close();
});

test("recipient checks cannot cover details and only rejected worker notifications reopen",async()=>{
  const notified:string[]=[],opened:string[]=[];
  let failNext=true;
  const projection=ownedTrades({
    publish:()=>{},
    notifyWorker:async trade=>{
      notified.push(trade.id+":"+trade.revision);
      if(failNext){failNext=false;throw new Error("rejected");}
    },
    opened:id=>opened.push(id),
  });
  projection.recipientChecked("trade-1",5n);
  assert.equal(projection.hasRevision("recipient","trade-1",5n),true);
  assert.equal(projection.hasRevision("detail","trade-1",5n),false);

  const detail={id:"trade-1",revision:"5",state:"completed",details:"{}"} as Trade;
  projection.apply("detail",[detail]);
  assert.equal(projection.hasRevision("detail","trade-1",5n),true);
  assert.deepEqual(opened,["trade-1"]);
  await setImmediate();
  // Rejection reopens notification for the same revision without another read.
  projection.retry("trade-1");
  await setImmediate();
  projection.retry("trade-1");
  await setImmediate();
  assert.deepEqual(notified,["trade-1:5","trade-1:5"]);
});

test("restoring a funded trade schedules the worker once per revision and stops it when renewal becomes ineligible",()=>{
  const notifications:string[]=[];
  const projection=ownedTrades({publish:()=>{},notifyWorker:async t=>{notifications.push(t.revision);}});
  const current={id:"trade",state:"funded",revision:"4",details:JSON.stringify({
    locks:[{},{}],paymentReadyAt:1,readinessRenewal:{},escrowExpiresAt:1000,
  })} as Trade;
  projection.apply("active",[current]);
  projection.apply("active",[current]);
  projection.apply("detail",[{...current,revision:"5",state:"payment_sent"}]);
  projection.apply("detail",[{...current,revision:"6",state:"disputed",details:'{"executor":"seller"}'}]);
  projection.apply("detail",[{...current,revision:"7",state:"disputed",details:'{"executor":"seller"}'}]);
  assert.deepEqual(notifications,["4","5","6"]);
});

function update(action:string,state:string):TradeUpdate{
  return {trade_id:"a",action,state,seq:"15",source:action==="chat"?"peer":"platform",viewer_role:"seller",occurred_at:"2026-01-01T00:00:00Z"};
}

test("chat, arbitrator replies and escrow follow-ups open without advancing the trade sequence",async()=>{
  for(const action of ["chat","case_reply","escrow_follow_up"]){
    const trade={id:"a",revision:"4",state:action==="case_reply"?"disputed":"funded",details:"{}",event_seq:"12"} as Trade;
    const event=update(action,trade.state);
    for(const known of [[],[{...trade,details:undefined}],[row("a","3")],[trade]]){
      let calls=0;
      const {reads,pass}=observer(known,async id=>{assert.equal(id,trade.id);calls++;return trade;});
      assert.equal(await reads.open(event),trade);
      assert.equal(calls,known[0]===trade?0:1);
      pass.close();
    }
  }
});

test("a payment report opens on the first tap when authenticated details overtake the read",async()=>{
  const before={...row("a","4","funded"),event_seq:"12"};
  const paid={...row("a","5","payment_sent"),event_seq:"15"};
  for(const attempt of [1,2])for(const failed of [false,true]){
    const held=hold();
    let calls=0;
    const {reads,pass}=observer([before],async()=>{
      if(++calls<attempt)return before;
      await held.promise;
      if(failed)throw Error("Offline");
      return before;
    });
    const opening=reads.open(update("paid","payment_sent"));
    await setImmediate();
    reads.publish(paid);
    held.release();
    assert.equal(await opening,paid);
    assert.equal(calls,attempt);
    pass.close();
  }
});

test("a payment report fills the active snapshot's missing sequence without repeating trade follow-up",async()=>{
  const paid={...row("a","5","payment_sent"),details:JSON.stringify({
    locks:[{},{}],paymentReadyAt:1,readinessRenewal:{},escrowExpiresAt:1000,
  })};
  const event=update("paid","payment_sent"),notified:string[]=[];
  const pass=marketReads({current:()=>true,failed:error=>{throw error;}});
  const projection=ownedTrades({publish:()=>{},notifyWorker:async trade=>{notified.push(trade.revision);}});
  let calls=0;
  const reads=privateTradeReads({pass,projection,previous:[],checkRecipient:unexpectedRecipient,load:async()=>{
    calls++;
    return {...paid,event_seq:event.seq,event_at:event.occurred_at};
  }});
  reads.page("active",[paid]);
  const opened=await reads.open(event);
  assert.equal(opened.event_seq,event.seq);
  assert.equal(opened.event_at,event.occurred_at);
  assert.equal(await reads.open(event),opened);
  assert.equal(calls,1);
  assert.deepEqual(notified,["5"]);
  pass.close();
});

test("a sequence from conflicting details cannot certify the active snapshot",async()=>{
  const active=row("a","5","funded");
  for(const conflict of [{state:"payment_sent" as const},{details:'{"generation":"other"}'}]){
    const {reads,projection,pass}=observer([active],async()=>({...active,...conflict,event_seq:"15"}));
    await assert.rejects(reads.open(update("paid","payment_sent")),/still loading/);
    assert.equal(projection.get("a"),active);
    pass.close();
  }
});

test("a cached row, summary or recipient check cannot open a payment report after a failed read",async()=>{
  const paid={...row("a","5","payment_sent"),event_seq:"15"};
  for(const source of ["cache","summary","recipient"]){
    const held=hold();
    const {reads,projection,pass}=observer([],async()=>{await held.promise;throw Error("Offline");});
    const opening=reads.open(update("paid","payment_sent"));
    if(source==="cache")projection.apply("cache",[paid]);
    if(source==="summary")reads.page("history",[{...paid,details:undefined}]);
    if(source==="recipient")projection.recipientChecked("a",5n);
    held.release();
    await assert.rejects(opening,/Offline/);
    pass.close();
  }
});

test("a replaced observer cannot open an update covered by its replacement",async()=>{
  const held=hold(),paid={...row("a","5","payment_sent"),event_seq:"15"};
  const {reads,projection,pass}=observer([],async()=>{await held.promise;return paid;});
  const opening=reads.open(update("paid","payment_sent"));
  pass.close();
  projection.apply("active",[paid]);
  held.release();
  await assert.rejects(opening,/Wallet session changed/);
});

test("a payment report cannot open stale details even after retry",async()=>{
  const known={...row("a","4","payment_sent"),event_seq:"12"};
  let calls=0;
  const {reads,pass}=observer([known],async()=>{calls++;return known;});
  await assert.rejects(reads.open(update("paid","payment_sent")),/still loading/);
  assert.equal(calls,2);
  pass.close();
});

test("a case reply joins an older read but opens the dispute or a later trade state",async()=>{
  const before={id:"a",revision:"4",event_seq:"12",state:"funded",details:"{}"} as Trade;
  const disputed={...before,revision:"5",state:"disputed" as const,event_seq:"14"};
  const resolved={...disputed,revision:"6",state:"resolved" as const,event_seq:"16"};
  const reply=update("case_reply","disputed");
  let calls=0;
  const {reads,pass}=observer([],async()=>++calls===1?before:disputed);
  const previous=reads.open({trade_id:"a"});
  const opening=reads.open(reply);
  assert.equal(await previous,before);
  assert.equal(await opening,disputed);
  reads.publish(resolved);
  assert.equal(await reads.open(reply),resolved);
  assert.equal(calls,2);
  pass.close();
});

test("room and notification share reads while checking independent freshness targets",async()=>{
  const held=hold();
  let calls=0;
  const pass=marketReads({current:()=>true,failed:error=>{throw error;}});
  const projection=ownedTrades({publish:()=>{},notifyWorker:async()=>{}});
  const results:string[]=[];
  const read=privateTradeReads({pass,projection,previous:[],checkRecipient:unexpectedRecipient,load:async id=>{
    const first=++calls===1;
    await held.promise;
    return {id,details:"{}",revision:first?"4":"5",event_seq:first?"12":"15"} as Trade;
  },accepted:trade=>results.push(trade.revision)});
  const room=read.observe("a",4n);
  await Promise.resolve();
  const notification=read.open(update("match","matched"));
  held.release();
  await Promise.all([room,notification]);
  assert.deepEqual(results,["4","5"]);
  assert.equal(calls,2);
  pass.close();
});

function row(id:string,revision="7",state:Trade["state"]="matched"){
  return {id,revision,state,details:"{}"} as Trade;
}

function observer(previous:Trade[],load:(id:string,kind:"detail"|"summary")=>Promise<Trade>,
  checkRecipient:(summary:Trade)=>Promise<boolean|undefined>=unexpectedRecipient){
  const projection=ownedTrades({publish:()=>{},notifyWorker:async()=>{}});
  projection.apply("active",previous);
  const warnings:string[]=[];
  const pass=marketReads({current:()=>true,
    failed:()=>({retry:true}),
    warnings:state=>warnings.push(state.privateError),
  });
  const reads=privateTradeReads({pass,projection,previous,load,checkRecipient});
  return {reads,projection,warnings,pass};
}

test("a peer event admits its exact detail once and falls back on a mismatched or missing row",async()=>{
  let loads=0;
  const {reads,projection,pass}=observer([],async id=>row(id,String(9+loads++)));
  try{
    await reads.changed("a",8n,row("a","8"));
    await reads.changed("a",8n,row("a","8"));
    assert.equal(loads,0);
    assert.equal(projection.get("a")?.revision,"8");
    await reads.changed("a",9n,row("other","9"));
    await reads.changed("a",10n,row("a","11"));
    await reads.changed("a",11n,summary("a","11"));
    await reads.changed("a",10n,row("a","10"));
    assert.equal(projection.get("other"),undefined);
    assert.equal(projection.get("a")?.revision,"11");
    assert.equal(loads,3);
  }finally{pass.close();}
});

test("a partial page verifies only supplied rows and omitted details can stay unchanged",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const previous=["first","next","recent","unchanged","finished","denied"].map(id=>row(id));
  const calls:string[]=[];
  const {reads,projection,warnings,pass}=observer(previous,async id=>{
    calls.push(id);return id==="finished"?row(id,"8","completed"):row(id);
  });
  const grants=reads.priority([]);
  grants.delete("denied");
  reads.page("active",[row("first")]);
  reads.page("more",[row("next")]);
  assert.deepEqual(reads.known(),{first:"7"});
  reads.page("recent",[row("recent")]);
  assert.deepEqual(await reads.reconcile(grants),[]);
  t.mock.timers.tick(10_000);await setImmediate();
  assert.deepEqual(calls,["unchanged","finished"]);
  assert.deepEqual(warnings,[]);
  assert.equal(projection.get("unchanged")?.revision,"7");
  assert.equal(projection.get("finished")?.state,"completed");
  pass.close();
});

test("cached hints and recipient checks never prove pending details, and a failed check retries",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const calls:string[]=[];
  const {reads,projection,warnings,pass}=observer([],async id=>{
    calls.push(id);
    if(calls.length===1)throw Error("busy");
    return row(id,"7","completed");
  });
  projection.apply("cache",[row("pending")]);
  projection.membership(["pending","other"],[row("pending","80","completed")]);
  projection.recipientChecked("pending",7n);
  const grants=reads.priority(["pending"]);
  reads.page("active",[]);
  assert.equal(reads.known(),undefined);
  assert.deepEqual(await reads.reconcile(grants),["other"]);
  assert.deepEqual(warnings,["busy"]);
  assert.equal(projection.hasRevision("detail","pending"),false);
  t.mock.timers.tick(500);await setImmediate();
  assert.deepEqual(calls,["pending","pending"]);
  assert.equal(warnings.at(-1),"");
  assert.equal(projection.get("pending")?.state,"completed");
  pass.close();
});

test("an omitted row's check and older duplicate hints cannot erase a real revision retry",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  let calls=0;
  const {reads,projection,warnings,pass}=observer([row("a")],async id=>row(id,++calls<=2?"7":"8"));
  await reads.observe("a",8n);
  assert.deepEqual(warnings,["Trade update is still loading."]);
  await reads.reconcile(new Set(["a"]));
  await reads.observe("a",7n);
  assert.equal(calls,2);
  t.mock.timers.tick(500);await setImmediate();
  assert.equal(calls,3);
  assert.equal(warnings.at(-1),"");
  assert.equal(projection.get("a")?.revision,"8");
  pass.close();
});

test("live changes during a reconnect check still require the promised revision",async()=>{
  const held=hold();
  let calls=0;
  const {reads,projection,warnings,pass}=observer([row("a")],async id=>{
    if(++calls===1){await held.promise;return row(id);}
    return row(id,"9","completed");
  });
  const reconnect=reads.reconcile(new Set(["a"]));
  await setImmediate();
  const next=reads.observe("a",8n),latest=reads.observe("a",9n);
  held.release();
  await Promise.all([reconnect,next,latest]);
  assert.equal(calls,2);
  assert.deepEqual(warnings,[]);
  assert.equal(projection.get("a")?.revision,"9");
  pass.close();
});

test("a summary cannot settle an omitted detail check, but a complete action reply can",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  let calls=0;
  const {reads,projection,warnings,pass}=observer([row("a")],async id=>{
    calls++;
    return {...row(id),details:undefined};
  });
  reads.page("history",[{...row("a"),details:undefined}]);
  await reads.reconcile(new Set(["a"]));
  assert.deepEqual(warnings,["Missing trade details."]);
  reads.publish(row("a","8","completed"));
  t.mock.timers.tick(500);await setImmediate();
  assert.equal(calls,1);
  assert.equal(projection.get("a")?.revision,"8");
  assert.equal(warnings.at(-1),"");
  pass.close();
});

test("a reconnect never joins a held detail read from the preceding pass",async()=>{
  const held=hold(),previous=[row("a")];
  const {reads,projection,pass}=observer(previous,async id=>{await held.promise;return row(id,"99");});
  const old=reads.observe("a",8n);
  await setImmediate();pass.close();
  const next=marketReads({current:()=>true,failed:error=>{throw error;}});
  const fresh=privateTradeReads({pass:next,projection,previous,checkRecipient:unexpectedRecipient,load:async id=>row(id,"8","completed")});
  await fresh.reconcile(new Set(["a"]));
  held.release();await old;
  assert.equal(projection.get("a")?.revision,"8");
  next.close();
});

function summary(id:string,revision:string){
  return {...row(id,revision,"completed"),details:undefined};
}

test("a stale or misdirected summary cannot reach the worker or retire the newest change",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const replies=[summary("a","70"),summary("other","71"),summary("a","72")];
  const checks:string[]=[];
  const {pass,projection,reads,warnings}=observer([],async (id,kind)=>{
    assert.equal(id,"a");
    assert.equal(kind,"summary");
    return replies.shift()!;
  },async trade=>{checks.push(trade.revision);return false;});
  projection.membership(["a"],[summary("a","69")]);
  await reads.changed("a",71n);
  await reads.changed("a",70n);
  await reads.recipient("a");
  assert.equal(replies.length,2);
  assert.equal(projection.hint("a")?.revision,"69");
  t.mock.timers.tick(500);await setImmediate();
  assert.equal(projection.hint("other"),undefined);
  assert.deepEqual(checks,[]);
  assert.deepEqual(warnings,["Trade update is still loading."]);
  t.mock.timers.tick(1000);await setImmediate();
  await reads.changed("a",72n);
  assert.deepEqual(checks,["72"]);
  assert.equal(warnings.at(-1),"");
  assert.equal(projection.hasRevision("recipient","a",72n),true);
  assert.equal(projection.hasRevision("detail","a"),false);
  pass.close();
});

test("new changes supersede a held discovery summary before any worker or detail read",async()=>{
  const held=hold(),loads:string[]=[],checks:string[]=[];
  const {pass,projection,reads,warnings}=observer([],async (id,kind)=>{
    loads.push(kind);
    if(loads.length===1){await held.promise;return summary(id,"70");}
    return kind==="summary"?summary(id,"74"):row(id,"74","completed");
  },async trade=>{checks.push(trade.revision);return true;});
  projection.membership(["a"],[]);
  const discovery=reads.recipient("a");
  await setImmediate();
  const changes=[71n,73n,72n].map(revision=>reads.changed("a",revision));
  held.release();await Promise.all([discovery,...changes]);
  assert.deepEqual(loads,["summary","summary","detail"]);
  assert.deepEqual(checks,["74"]);
  assert.deepEqual(warnings,[]);
  assert.equal(projection.hasRevision("detail","a",74n),true);
  pass.close();
});

test("an old worker reply cannot request details after a newer change",async()=>{
  const held=hold(),loads:string[]=[],checks:string[]=[];
  const {pass,projection,reads,warnings}=observer([],async (id,kind)=>{
    loads.push(kind);
    return summary(id,loads.length===1?"71":"72");
  },async trade=>{
    checks.push(trade.revision);
    if(trade.revision==="71"){await held.promise;return true;}
    return false;
  });
  projection.membership(["a"],[summary("a","70")]);
  const first=reads.changed("a",71n);
  await setImmediate();
  const next=reads.changed("a",72n);
  held.release();await Promise.all([first,next]);
  assert.deepEqual(loads,["summary","summary"]);
  assert.deepEqual(checks,["71","72"]);
  assert.equal(projection.hasRevision("recipient","a",72n),true);
  assert.deepEqual(warnings,[]);
  pass.close();
});

test("a reconnect retains an unfinished recipient revision and discards the previous worker reply",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const held=hold(),checks:string[]=[];
  const {pass,projection,reads}=observer([],async id=>summary(id,"71"),async()=>{
    await held.promise;return false;
  });
  projection.membership(["a"],[summary("a","70")]);
  projection.recipientChecked("a",70n);
  const old=reads.changed("a",71n);
  await setImmediate();pass.close();
  let summaries=0;
  const warnings:string[]=[];
  const next=marketReads({current:()=>true,failed:()=>({retry:true}),warnings:state=>warnings.push(state.privateError)});
  const fresh=privateTradeReads({pass:next,projection,previous:[],
    load:async id=>summary(id,++summaries===1?"70":"71"),checkRecipient:async trade=>{checks.push(trade.revision);return false;}});
  const unknown=await fresh.reconcile(new Set());
  assert.deepEqual(unknown,["a"]);
  await fresh.recipient(unknown[0]);
  held.release();await old;
  assert.deepEqual(checks,[]);
  assert.equal(projection.hasRevision("recipient","a",71n),false);
  fresh.publish(row("a","70","completed"));
  assert.deepEqual(warnings,["Trade update is still loading."]);
  fresh.page("recent",[row("a","71","completed")]);
  t.mock.timers.tick(500);await setImmediate();
  assert.deepEqual(checks,[]);
  assert.equal(summaries,1);
  assert.equal(warnings.at(-1),"");
  assert.deepEqual(await fresh.reconcile(new Set()),[]);
  next.close();
});
