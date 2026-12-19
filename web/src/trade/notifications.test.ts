import assert from "node:assert/strict";
import {test} from "node:test";
import {notificationKind,tradeNotifications} from "./notifications";
import {presentTradeUpdate,type TradeUpdate} from "./update-view";

function event(seq:string,action:string,state:string,changes:Partial<TradeUpdate>={}):TradeUpdate{
  return {seq,action,state,trade_id:"one",source:"peer",viewer_role:"seller",occurred_at:"2026-01-01T00:00:00Z",...changes};
}
const message=(seq:string)=>event(seq,"chat","funded");
const report=(seq:string)=>event(seq,"paid","payment_sent");
const watch=()=>{const alerts=tradeNotifications();alerts.start("10");return alerts;};

test("dispute updates identify the unilateral exit while ordinary releases keep their currency label",()=>{
  assert.equal(presentTradeUpdate(event("11","bitcoin","adjudicating")).title,"Unilateral exit approved");
  assert.equal(presentTradeUpdate(event("12","handoff_bitcoin","adjudicating")).title,"Coordinator received the approved unilateral exit payout");
  assert.equal(presentTradeUpdate(event("13","release","releasing")).title,"Bitcoin release started");
});

test("platform updates distinguish an invitation or selection from a confirmed return",()=>{
  const update=(action:string,state:string)=>event("12",action,state,{source:"platform"});
  const invitation=update("open_bitcoin","disputed");
  assert.equal(notificationKind(invitation),"exit_available");
  assert.equal(notificationKind({...invitation,source:"peer"}),undefined);
  assert.equal(notificationKind({...invitation,state:"resolved"}),undefined);
  assert.deepEqual(presentTradeUpdate(invitation),{title:"A unilateral exit is available for review",attention:true});
  assert.equal(presentTradeUpdate(event("13","accept_ruling","disputed")).title,"Unilateral exit selected for this ruling");
  for (const action of ["withdraw","review"])
    assert.equal(presentTradeUpdate(update(action,"withdrawn")).title,"Offer deposit returned");
  assert.equal(presentTradeUpdate(update("withdraw","paused")).attention,true);
  assert.equal(presentTradeUpdate(update("maker_penalty","refunded")).title,"Cancellation payments confirmed");
  assert.equal(presentTradeUpdate(update("review","disputed")).attention,true);
});

test("only useful transitions for this participant are eligible",()=>{
  const kind=(action:string,state:string,changes:Partial<TradeUpdate>={})=>notificationKind(event("11",action,state,changes));
  assert.equal(kind("match","matched"),"accepted");
  assert.equal(kind("match","matched",{source:"you"}),undefined);
  assert.equal(kind("chat","matched"),"message");
  assert.equal(kind("chat","funded",{source:"you"}),undefined);
  assert.equal(kind("payout","funded",{source:"you",viewer_role:"buyer"}),"ready");
  assert.equal(kind("payout","funded"),undefined);
  assert.equal(kind("paid","payment_sent"),"reported");
  assert.equal(kind("paid","payment_sent",{viewer_role:"buyer",source:"you"}),undefined);
  assert.equal(kind("decline","payment_sent"),"declined");
  assert.equal(kind("cancel","cancelling"),"cancel");
  assert.equal(kind("cancel_early","refunding"),"cancelled");
  assert.equal(kind("dispute","disputed"),"dispute");
  assert.equal(kind("ruling","disputed",{source:"platform"}),"ruling");
  assert.equal(kind("escrow_follow_up","funded",{source:"platform"}),"follow_up");
  assert.equal(kind("complete","completed",{viewer_role:"buyer"}),"completed");
  assert.equal(kind("complete","resolved"),"resolved");
  for(const state of ["matched","refunding","withdrawn","completed"])assert.equal(kind("complete",state),undefined);
  for(const action of ["publish","lock","funding","pair_bond","draft","review","prepared","standing","admin","other"])
    assert.equal(kind(action,"matched"),undefined);
});

test("reconnects retain the session baseline and late grants deduplicate per trade",()=>{
  const alerts=tradeNotifications();
  const baseline="9007199254740992";
  assert.equal(alerts.ingest([message("1")],true),undefined);
  alerts.start(baseline);
  assert.equal(alerts.ingest([message(baseline)],true),undefined);
  assert.equal(alerts.ingest([message("9007199254740994")],false),undefined);
  alerts.start("9007199254740997");
  assert.equal(alerts.ingest([message("9007199254740994")],true),undefined);
  const missed={...report("9007199254740993"),trade_id:"two"};
  assert.deepEqual(alerts.ingest([missed],true),{event:missed,kind:"reported"});
  alerts.foreground();
  assert.equal(alerts.ingest([missed],true),undefined);
});

test("chat bursts stay quiet and an incoming payment report still gets through",()=>{
  const alerts=watch();
  assert.deepEqual(alerts.ingest([message("11"),message("12")],true,0),{kind:"message",event:message("12")});
  assert.equal(alerts.ingest([message("13")],true,1),undefined);
  assert.equal(alerts.ingest([message("14")],true,120_000),undefined);
  const paid=report("15");
  assert.deepEqual(alerts.ingest([paid,event("16","chat","payment_sent")],true,120_001),{kind:"reported",event:paid});
  alerts.foreground();
  assert.equal(alerts.ingest([event("17","chat","payment_sent")],true,120_002),undefined);
});

test("superseded requests disappear, and several trades share one alert without a portrait",()=>{
  const alerts=watch();
  const cancel=event("11","cancel","cancelling"),withdraw=event("12","retract","funded");
  assert.equal(alerts.ingest([cancel,withdraw],true,0),undefined);
  assert.deepEqual(alerts.ingest([{...cancel,seq:"13"}],true,1),{kind:"cancel",event:{...cancel,seq:"13"}});
  assert.equal(alerts.ingest([{...withdraw,seq:"14"}],true,2),"clear");
  assert.equal(alerts.ingest([{...cancel,seq:"15"}],true,3),undefined);
  assert.deepEqual(alerts.ingest([report("16"),{...report("17"),trade_id:"two"}],true,4),{kind:"multiple"});
  assert.equal(alerts.ingest([{...report("18"),trade_id:"three"}],true,5),undefined);
});

test("only platform replies in a dispute generate arbiter alerts and bursts stay quiet",()=>{
  const reply=event("11","case_reply","disputed",{source:"platform"});
  assert.equal(notificationKind({...reply,source:"peer"}),undefined);
  assert.equal(notificationKind({...reply,state:"resolved"}),undefined);
  assert.deepEqual(presentTradeUpdate(reply),{title:"The arbiter replied to you",attention:true});
  const alerts=watch();
  assert.deepEqual(alerts.ingest([reply],true,0),{kind:"case_reply",event:reply});
  assert.equal(alerts.ingest([{...reply,seq:"12"}],true,1000),undefined);
});
