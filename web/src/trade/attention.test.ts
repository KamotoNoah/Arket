import {test} from "node:test";
import assert from "node:assert/strict";
import type {Trade} from "../protocol";
import {CHAIN} from "../deployment";
import {prioritizeTrades} from "./attention";
import {noticeTag,noticeTarget} from "./notice-target";
import {tradeNotifications} from "./notifications";
import {missingSats} from "./funding-request";
import {closedTrade,tradeStatus} from "./view";

const funding=(start=1000)=>({
  maker:{actor:"maker"},taker:{actor:"taker"},matchedAt:start,matchProof:{matchedAt:start},directFunding:{fundingWindow:600},
  fundingDeadline:start+600,takerConsent:{},locks:[{role:"maker_bond"},{role:"taker_bond"}],
});
const payment={paymentReadyAt:1100,deadline:4700,timingProof:{readyAt:1100,deadline:4700}};
const row=(id:string,state:Trade["state"],details:object,maker_role:Trade["maker_role"]="seller")=>({
  id,state,maker:"maker",taker:"taker",maker_role,revision:"1",details:JSON.stringify(details),
} as Trade);
const own=()=>"maker";
test("Home ranks personal deadlines and actions before waiting, including the sixth trade",()=>{
 const waiting=Array.from({length:6},(_,i)=>row(String(i),"funded",payment));
 const input=[...waiting,row("refund","refunding",{...funding(),outcome:"early_refund",earlyCancellation:{returns:{taker:{}}}}),
   row("report","payment_sent",{...payment,paymentReport:{}}),row("later","matched",funding(1100)),row("first","matched",funding())];
 const {trades,priorities,next}=prioritizeTrades(input,own,1240);
 assert.deepEqual(trades.map(t=>t.id),["first","later","report","refund","0","1","2","3","4","5"]);
 assert.equal(priorities.get("report")?.label,"Check payment");
 assert.equal(priorities.get("refund")?.label,"Recover funds");
 assert.equal(next,1480);
 assert.equal(input[0].id,"0");
});
test("funding alerts follow the maker clock and switch to taker recovery at the exact deadline",()=>{
 for(const role of ["buyer","seller"] as const){
  const rows=[row("trade","matched",funding(),role)];
  const taker=()=>"taker";
  assert.equal(prioritizeTrades(rows,own,1479).reminders.length,0);
  assert.equal(prioritizeTrades(rows,own,1480).reminders[0].kind,"funding_due");
  assert.equal(prioritizeTrades(rows,taker,1599).next,1600);
  assert.equal(prioritizeTrades(rows,taker,1599).reminders.length,0);
  assert.equal(prioritizeTrades(rows,own,1600).reminders.length,0);
  assert.equal(prioritizeTrades(rows,taker,1600).reminders[0].kind,"recover");
  assert.equal(prioritizeTrades(rows,()=>"visitor",1500).reminders.length,0);
 }
 for(const stale of [{outcome:"pairing"},{funding:{maker:{}}},{makerBondPaired:true},{paymentReadyAt:1000},{locks:[]},{fundingDeadline:1005},{matchProof:null}]){
   const rows=[row("trade","matched",{...funding(),...stale})];
   assert.equal(prioritizeTrades(rows,own,1500).reminders.length,0);
   assert.equal(prioritizeTrades(rows,()=>"taker",1600).reminders.length,0);
 }
});
test("only a funded buyer with the current payment clock receives a reminder",()=>{
 const rows=[row("trade","funded",payment,"buyer")];
 assert.equal(prioritizeTrades(rows,own,3979).next,3980);
 const due=prioritizeTrades(rows,own,3980);
 assert.equal(due.next,4700);
 assert.equal(due.reminders[0].kind,"payment_due");
 assert.equal(prioritizeTrades(rows,()=>"taker",3980).reminders.length,0);
 assert.equal(prioritizeTrades(rows,own,4700).reminders.length,0);
 const migrating={...payment,...funding(),makerBondPaired:true,operator:CHAIN.retiredSigners[0].slice(2)};
 const during=prioritizeTrades([row("trade","funded",migrating,"buyer")],own,4000);
 assert.equal(during.reminders.length,0);
 assert.equal(during.priorities.get("trade")?.label,"Check escrow");
 const renewed={...migrating,locks:migrating.locks.map(lock=>({...lock,signer:CHAIN.signer.slice(2)}))};
 assert.equal(prioritizeTrades([row("trade","funded",renewed,"buyer")],own,4000).reminders[0].kind,"payment_due");
 for(const changed of [{paymentReport:{}},{cancellation:{}},{dispute:{}},{deadline:4750},{timingProof:null}]){
  assert.equal(prioritizeTrades([row("trade","funded",{...payment,...changed},"buyer")],own,4000).reminders.length,0);
 }
 const alerts=tradeNotifications();
 alerts.start("1");
 assert.deepEqual(alerts.ingest(due.reminders,true,100,due.reminders),{kind:"payment_due",event:due.reminders[0]});
 assert.equal(alerts.ingest([],true,200,[]),"clear");
});
test("an observed no-show return moves only the taker to Activity while the bond is pending",()=>{
 const trade=row("id","refunding",{outcome:"early_refund",earlyCancellation:{makerTimeout:true,returns:{taker:{observed:"yes"}}}});
 assert.equal(closedTrade(trade,"taker"),true);
 assert.equal(tradeStatus(trade,"taker"),"Funds returned · compensation pending");
 assert.equal(closedTrade(trade,"maker"),false);
 assert.equal(prioritizeTrades([trade],own,2000).reminders.length,0);
});
test("notice tags are unique, scoped to a known trade and contain no IDs",()=>{
 const id="trade-one",first=noticeTag(id);
 assert.match(first,/^[a-f0-9]{64}$/);
 assert.notEqual(first,noticeTag(id));
 assert.equal(noticeTarget(first,[{id:"other"},{id}]),id);
 for(const tag of [first,id,"inbox","",first+"00"])assert.equal(noticeTarget(tag,[{id:"other"}]),undefined);
});
test("only the shortfall against spendable funds is requested",()=>{
 assert.equal(missingSats(129633n,"10000"),119633n);
 assert.equal(missingSats(5000n,"5000"),0n);
 assert.equal(missingSats(5000n,"7500"),0n);
 assert.equal(missingSats(5000n,undefined),0n);
});

test("only a currently published bonded offer schedules a private expiry reminder for the maker",()=>{
 const details={...funding(),publicUntil:10_000,publicDuration:9000,latestMatchAt:10_000};
 const offer=row("offer","listed",details);
 const queue=prioritizeTrades([offer],own,1001);
 assert.equal(queue.reminders.length,0);
 assert.equal(queue.next,8200);
 assert.deepEqual(queue.deadlines,[{kind:"offer_due",at:8200,until:10_000,state:"listed",trade_id:offer.id}]);
 assert.equal(prioritizeTrades([offer],own,8200).reminders.length,1);
 assert.equal(prioritizeTrades([offer],own,10_000).deadlines.length,0);
 assert.equal(prioritizeTrades([offer],()=>"taker",1001).deadlines.length,0);
 for(const change of [{outcome:{}},{locks:[]},{latestMatchAt:9000}]){
   assert.equal(prioritizeTrades([row("old","listed",{...details,...change})],own,1001).deadlines.length,0);
 }
});
test("a renewed escrow replaces its warning and a settled escrow cancels it",()=>{
 const details={...funding(),...payment,readinessRenewal:{},escrowExpiresAt:300_000};
 const plan=(changes:object)=>prioritizeTrades([row("escrow","funded",{...details,...changes})],own,1500).deadlines;
 assert.deepEqual(plan({}),[{kind:"escrow_due",at:213600,until:300000,trade_id:"escrow",state:"funded"}]);
 assert.equal(plan({escrowExpiresAt:500000})[0].at,413600);
 for(const change of [{released:true},{outcome:{}},{bitcoin:{}},{locks:[]},{preparation:{}}])assert.deepEqual(plan(change),[]);
});

test("only the trader who still owes a statement gets a two-hour reminder until the cutoff",()=>{
  const end=87400,details={dispute:{},statementDeadline:end,evidence:{taker:{}}};
  const active=[row("case","disputed",details)];
  const start=prioritizeTrades(active,own,1000);
  assert.equal(start.priorities.get("case")?.deadline,end);
  assert.equal(start.next,end-7200);
  assert.equal(start.reminders.length,0);
  const soon=prioritizeTrades(active,own,end-7200);
  assert.equal(soon.next,end);
  assert.equal(soon.reminders[0].kind,"statement_due");
  assert.equal(prioritizeTrades(active,()=>"taker",end-3600).deadlines.length,0);
  const expired=prioritizeTrades(active,own,end);
  assert.equal(expired.deadlines.length,0);
  assert.equal(expired.priorities.get("case")?.label,"Statement deadline passed");
  for(const override of [{statementDeadline:undefined},{priorRuling:{}},{ruling:{}}]){
    assert.equal(prioritizeTrades([row("case","disputed",{...details,...override})],own,end-1).deadlines.length,0);
  }
});
