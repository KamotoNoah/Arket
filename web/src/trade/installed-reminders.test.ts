import {test} from "node:test";
import assert from "node:assert/strict";
import {installedReminders,type LocalReminder} from "./installed-reminders";
import {noticeTarget} from "./notice-target";
import type {TradeReminder} from "./attention";

const row=(at=1500,id="private-trade-id"):TradeReminder=>({trade_id:id,state:"matched",kind:"funding_due",at,until:at+120});
test("replayed and invalid deadlines cannot duplicate or disable other alerts",async()=>{
  const calls:LocalReminder[][]=[];
  const plan=installedReminders(async events=>{calls.push(events);});
  await plan.update([row(),row(),row(1580),row(1500.5),{...row(1420),until:1419},{...row(1400),until:1480.5}],false,1200);
  assert.deepEqual(calls[0].map(v=>v.at),[1500,1580]);
  await plan.update([row(1580),row()],false,1250);
  assert.equal(calls.length,1);
});
test("a failed deadline cannot suppress a live reminder once it is due",async()=>{
  let first=true;
  const plan=installedReminders(async()=>{if(first){first=false;throw Error("offline");}});
  await plan.update([row()],false,900);
  await plan.update([row(),row(1700)],false,1501);
  assert.equal(plan.scheduled(row()),false);
  assert.equal(plan.scheduled(row(1700)),true);
});
test("a late acknowledgement after lock does not rearm the old wallet",async()=>{
  let done!:()=>void;
  const plan=installedReminders(()=>new Promise<void>(resolve=>{done=resolve;}));
  const pending=plan.update([row()],false,900);
  await Promise.resolve();
  plan.stop();
  done();
  await pending;
  assert.equal(plan.scheduled(row()),false);
});
test("scheduled deadlines are opaque, bounded, deduplicated and withdrawn with the trade",async()=>{
  const calls:LocalReminder[][]=[];
  const plan=installedReminders(async events=>{calls.push(events);});
  const many=Array.from({length:60},(_,n)=>row(1500+n,"trade-"+n));
  await plan.update(many,false,1200);
  assert.equal(calls.length,1);
  const [items]=calls;
  assert.equal(items.length,48);
  assert.equal(items.at(-1)?.at,1547);
  assert.equal(noticeTarget(items[0].tag,["trade-0"]),"trade-0");
  assert.equal(JSON.stringify(items).includes("trade-"),false);
  assert.equal(plan.scheduled(many[0]),true);
  assert.equal(plan.scheduled(many[55]),false);
  await plan.update([...many].reverse(),false,1300);
  assert.equal(calls.length,1);
  await plan.update([many[0]],true,1400);
  const [hidden]=calls.at(-1)!;
  assert.notEqual(hidden.tag,items[0].tag);
  assert.equal(noticeTarget(hidden.tag,["trade-0"]),"trade-0");
  assert.deepEqual(hidden,{...items[0],kind:"private",tag:hidden.tag});
  await plan.update([many[0]],true,1550);
  assert.equal(calls.length,2);
  await plan.update([many[0]],true,1620);
  assert.deepEqual(calls.at(-1),[]);
  assert.equal(plan.scheduled(many[0]),false);
});
test("a failed native request preserves live alerts and the next plan can recover",async()=>{
  let attempt=0;
  const plan=installedReminders(async()=>{if(++attempt===1)throw Error("permission unavailable");});
  await plan.update([row()],false,900);
  assert.equal(plan.scheduled(row()),false);
  await plan.update([row()],false,920);
  assert.equal(plan.scheduled(row()),true);
  await plan.update([row(1700)],false,930);
  assert.equal(plan.scheduled(row()),false);
  assert.equal(plan.scheduled(row(1700)),true);
});
test("a due alarm waiting for permission keeps its key when privacy changes",async()=>{
  const calls:LocalReminder[][]=[];
  const plan=installedReminders(async events=>{calls.push(events);});
  await plan.update([row()],false,1400);
  await plan.update([row()],true,1501);
  assert.deepEqual(calls[1],[{...calls[0][0],kind:"private"}]);
});
test("only the latest queued plan is submitted, never after it has stopped",async()=>{
  const calls:LocalReminder[][]=[];
  const plan=installedReminders(async events=>{calls.push(events);});
  void plan.update([row(1300)],false,900);
  await plan.update([row(1400)],false,900);
  assert.equal(calls.length,1);
  assert.equal(calls[0][0].at,1400);
  const late=plan.update([row(1500)],false,900);
  plan.stop();
  await late;
  assert.equal(calls.length,1);
});
test("taker recovery reminders expire even if the device never sees a new event",async()=>{
  let data:LocalReminder[]=[];
  const plan=installedReminders(async events=>{data=events;});
  const recovery:TradeReminder={...row(),kind:"recover",until:undefined};
  await plan.update([recovery],false,900);
  assert.equal(data[0].kind,"recover_due");
  assert.equal(data[0].until,recovery.at+86400);
  await plan.update([recovery],false,recovery.at+86400);
  assert.equal(data.length,0);
});
