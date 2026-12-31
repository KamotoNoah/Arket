import {test} from "node:test";
import assert from "node:assert/strict";
import type {Trade} from "../protocol";
import {CHAIN} from "../deployment";
import {prioritizeTrades} from "./attention";
import {noticeTag,noticeTarget} from "./notice-target";
import {tradeNotifications} from "./notifications";
import {closedTrade,tradeStatus} from "./view";

const matchedAt=1_700_000_000, fundingWindow=7200;
const fundingEnd=matchedAt+fundingWindow, fundingWarning=fundingEnd-300;
const funding=(start=matchedAt)=>({
  maker:{actor:"maker"},taker:{actor:"taker"},matchedAt:start,matchProof:{matchedAt:start},directFunding:{fundingWindow},
  latestMatchAt:start+86400,fundingDeadline:start+fundingWindow,takerConsent:{},locks:[{role:"maker_bond"},{role:"taker_bond"}],
});
const readyAt=fundingEnd-500, deadline=readyAt+3600, paymentWarning=deadline-720;
const payment={paymentReadyAt:readyAt,deadline,timingProof:{readyAt,deadline}};
const row=(id:string,state:Trade["state"],details:object,maker_role:Trade["maker_role"]="seller")=>({
  id,state,maker:"maker",taker:"taker",maker_role,revision:"1",details:JSON.stringify(details),
} as Trade);
const own=()=>"maker";
test("a joint match keeps the payment clock while the buyer still needs to check escrow",()=>{
 const d={...payment,makerBondPaired:true,directFunding:{readyOnJoint:true},offlinePairing:{joint:true},
   takerConsent:{command:{action:"match",payload:JSON.stringify({take:{joint:{}}})}}};
 const {priorities,reminders}=prioritizeTrades([row("trade","funded",d,"buyer")],own,paymentWarning);
 assert.equal(priorities.get("trade")?.label,"Check escrow");
 assert.equal(reminders[0].until,deadline);
 assert.equal(prioritizeTrades([row("trade","funded",{...d,payout:{}},"buyer")],own,paymentWarning).priorities.get("trade")?.label,"Payment due");
});
test("Home ranks personal deadlines and actions before waiting, including the sixth trade",()=>{
 const waiting=Array.from({length:6},(_,i)=>row(String(i),"funded",payment));
 const input=[...waiting,row("refund","refunding",{...funding(),outcome:"early_refund",earlyCancellation:{returns:{taker:{}}}}),
   row("report","payment_sent",{...payment,paymentReport:{}}),row("later","matched",funding(matchedAt+100)),row("first","matched",funding())];
 const {trades,priorities,next}=prioritizeTrades(input,own,fundingWarning-60);
 assert.deepEqual(trades.map(t=>t.id),["first","later","report","refund","0","1","2","3","4","5"]);
 assert.equal(priorities.get("report")?.label,"Check payment");
 assert.equal(priorities.get("refund")?.label,"Recover funds");
 assert.equal(next,fundingWarning);
 assert.equal(input[0].id,"0");
});
test("funding alerts follow the maker clock and switch to taker recovery at the exact deadline",()=>{
 const pairing=prioritizeTrades([row("trade","matched",{...funding(),outcome:"pairing"})],own,fundingWarning);
 assert.deepEqual(pairing.priorities.get("trade"),{rank:5,label:"Lock approved"});
 assert.equal(pairing.reminders.length,0);
 for(const role of ["buyer","seller"] as const){
  const rows=[row("trade","matched",funding(),role)];
  const taker=()=>"taker";
  assert.equal(prioritizeTrades(rows,own,fundingWarning-1).reminders.length,0);
  assert.equal(prioritizeTrades(rows,own,fundingWarning).reminders[0].kind,"funding_due");
  assert.equal(prioritizeTrades(rows,taker,fundingEnd-1).next,fundingEnd);
  assert.equal(prioritizeTrades(rows,taker,fundingEnd-1).reminders.length,0);
  assert.equal(prioritizeTrades(rows,own,fundingEnd).reminders.length,0);
  assert.equal(prioritizeTrades(rows,taker,fundingEnd).reminders[0].kind,"recover");
  assert.equal(prioritizeTrades(rows,()=>"visitor",fundingWarning).reminders.length,0);
 }
 for(const stale of [
   {latestMatchAt:undefined},{directFunding:{fundingWindow:600},fundingDeadline:matchedAt+600},
   {outcome:"pairing"},{funding:{maker:{}}},{makerBondPaired:true},{paymentReadyAt:matchedAt},{locks:[]},{fundingDeadline:matchedAt+5},{matchProof:null},
 ]){
   const rows=[row("trade","matched",{...funding(),...stale})];
   assert.equal(prioritizeTrades(rows,own,matchedAt).deadlines.length,0);
   assert.equal(prioritizeTrades(rows,own,fundingWarning).reminders.length,0);
   assert.equal(prioritizeTrades(rows,()=>"taker",fundingEnd).reminders.length,0);
 }
});
test("only a funded buyer with the current payment clock receives a reminder",()=>{
 const rows=[row("trade","funded",payment,"buyer")];
 assert.equal(prioritizeTrades(rows,own,paymentWarning-1).next,paymentWarning);
 const due=prioritizeTrades(rows,own,paymentWarning);
 assert.equal(due.next,deadline);
 assert.equal(due.reminders[0].kind,"payment_due");
 assert.equal(prioritizeTrades(rows,()=>"taker",paymentWarning).reminders.length,0);
 assert.equal(prioritizeTrades(rows,own,deadline).reminders.length,0);
 const migrating={...payment,...funding(),makerBondPaired:true,operator:CHAIN.retiredSigners[0].slice(2)};
 const during=prioritizeTrades([row("trade","funded",migrating,"buyer")],own,paymentWarning+20);
 assert.equal(during.reminders.length,0);
 assert.equal(during.priorities.get("trade")?.label,"Check escrow");
 const renewed={...migrating,locks:migrating.locks.map(lock=>({...lock,signer:CHAIN.signer.slice(2)}))};
 assert.equal(prioritizeTrades([row("trade","funded",renewed,"buyer")],own,paymentWarning+20).reminders[0].kind,"payment_due");
 for(const changed of [{paymentReport:{}},{cancellation:{}},{dispute:{}},{deadline:deadline+50},{timingProof:null}]){
  assert.equal(prioritizeTrades([row("trade","funded",{...payment,...changed},"buyer")],own,paymentWarning+20).reminders.length,0);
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
test("only a swept automatic return needs the taker to approve a batch",()=>{
 for(const makerTimeout of [true,false]){
  const trade=(leg:object)=>row("id","refunding",{...funding(),outcome:"early_refund",earlyCancellation:{
   makerTimeout,consent:{command:{actor:makerTimeout?"taker":"maker"}},returns:{
    ...(!makerTimeout&&{maker:{}}),taker:{automatic:true,...leg},
   },
  }});
  const taker=()=>"taker";
  assert.equal(prioritizeTrades([trade({})],taker,2000).reminders.length,0);
  const swept=trade({swept:true});
  assert.equal(tradeStatus(swept,"taker"),"Approve a batch return");
  assert.equal(prioritizeTrades([swept],own,2000).reminders.length,0);
  assert.equal(prioritizeTrades([swept],taker,2000).reminders[0].kind,"recover");
  const returned=trade({observed:"yes"});
  assert.equal(prioritizeTrades([returned],taker,2000).reminders.length,0);
  assert.equal(tradeStatus(returned,"taker"),"Funds returned · compensation pending");
 }
});
test("notice tags are unique, scoped to a known trade and contain no IDs",()=>{
 const id="trade-one",first=noticeTag(id);
 assert.match(first,/^[a-f0-9]{64}$/);
 assert.notEqual(first,noticeTag(id));
 assert.equal(noticeTarget(first,["other",id]),id);
 for(const tag of [first,id,"inbox","",first+"00"])assert.equal(noticeTarget(tag,["other"]),undefined);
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
