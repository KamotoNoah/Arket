import assert from "node:assert/strict";
import {setImmediate} from "node:timers/promises";
import {test} from "node:test";
import type {Trade} from "../protocol";
import {marketCompleteness,marketReads,tradeDetailReads} from "./market-reads";

function hold() {
  let release!: () => void;
  const promise=new Promise<void>(resolve=>{release=resolve;});
  return {promise,release};
}

test("equal hints join a held detail read; only the newest uncovered revision follows",async()=>{
  const held=hold(),loads:bigint[]=[];
  let loaded=0n;
  const reads=marketReads({current:()=>true,failed:(_key,error)=>{throw error;},recovered:()=>{}});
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
  const reads=marketReads({current:()=>current,failed:()=>{failures++;return true;},recovered:()=>{}});
  const read=reads.refresh("detail:a",{satisfied:()=>false,load:async()=>{await held.promise;throw new Error("offline");}});
  await Promise.resolve();
  current=false;
  held.release();await read;
  assert.equal(failures,0);
  reads.close();
});

test("completeness distinguishes summaries from full details, enforces listing tombstones, and reopens rejected worker notifications",async()=>{
  const notified:string[]=[],opened:string[]=[];
  let failNext=true;
  const completeness=marketCompleteness({
    notifyWorker:async trade=>{
      notified.push(trade.id+":"+trade.revision);
      if(failNext){failNext=false;throw new Error("rejected");}
    },
    opened:id=>opened.push(id),
  });
  completeness.rememberRecipientSummary("trade-1",5n);
  assert.equal(completeness.hasRevision("recipient","trade-1",5n),true);
  assert.equal(completeness.hasRevision("detail","trade-1",5n),false);

  const detail={id:"trade-1",revision:"5",state:"completed",details:"{}"} as Trade;
  completeness.rememberDetails(detail);
  assert.equal(completeness.hasRevision("detail","trade-1",5n),true);
  assert.deepEqual(opened,["trade-1"]);
  await setImmediate();
  // Rejection reopens notification for the same revision without another read.
  completeness.rememberDetails(detail);
  await setImmediate();
  completeness.rememberDetails(detail);
  await setImmediate();
  assert.deepEqual(notified,["trade-1:5","trade-1:5"]);

  const listed={id:"offer-1",revision:"2",state:"listed"} as Trade;
  assert.equal(completeness.acceptListings([listed]).length,1);
  assert.equal(completeness.listingAvailable("offer-1"),true);
  // Pausing at revision 3 tombstones the listing; a delayed snapshot at rev 2 or 3 cannot relist it.
  assert.equal(completeness.acceptListingVersion("offer-1",3n,false),true);
  assert.equal(completeness.listingAvailable("offer-1"),false);
  assert.equal(completeness.acceptListings([listed,{...listed,revision:"3"}]).length,0);
  assert.equal(completeness.acceptListings([{...listed,revision:"4"}]).length,1);
  assert.equal(completeness.listingAvailable("offer-1"),true);
});

test("restoring a funded trade schedules the worker once per revision and stops it when renewal becomes ineligible",()=>{
  const notifications:string[]=[];
  const completeness=marketCompleteness({notifyWorker:async t=>{notifications.push(t.revision);}});
  const current={id:"trade",state:"funded",revision:"4",details:JSON.stringify({
    locks:[{},{}],paymentReadyAt:1,readinessRenewal:{},escrowExpiresAt:1000,
  })} as Trade;
  completeness.rememberDetails(current);
  completeness.rememberDetails(current);
  completeness.rememberDetails({...current,revision:"5",state:"payment_sent"});
  completeness.rememberDetails({...current,revision:"6",state:"disputed",details:'{"executor":"seller"}'});
  completeness.rememberDetails({...current,revision:"7",state:"disputed",details:'{"executor":"seller"}'});
  assert.deepEqual(notifications,["4","5","6"]);
});

test("room and notification share reads while checking independent freshness targets",async()=>{
  const held=hold();
  let calls=0;
  const read=tradeDetailReads(async()=>{
    const first=++calls===1;
    await held.promise;
    return {revision:first?"4":"5",event_seq:first?"12":"15"} as Trade;
  },()=>true);
  const pass=marketReads({current:()=>true,failed:(_,e)=>{throw e;},recovered:()=>{}});
  const complete=marketCompleteness({notifyWorker:async()=>{}});
  const results:string[]=[];
  const room=read.observe(pass,complete,()=>true,"a",4n,t=>results.push(t.revision));
  await Promise.resolve();
  const notification=read.open("a",undefined,"15",t=>results.push(t.revision));
  held.release();
  await Promise.all([room,notification]);
  assert.deepEqual(results,["4","5"]);
  assert.equal(calls,2);
  pass.close();
});
