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
  assert.equal(kind("match","funded",{viewer_role:"buyer"}),"ready");
  assert.equal(kind("match","funded",{source:"you"}),undefined);
  assert.equal(kind("replace_payout","funded",{source:"you",viewer_role:"buyer"}),undefined);
  assert.deepEqual(presentTradeUpdate(event("11","match","funded",{viewer_role:"buyer"})),
    {title:"Offer accepted. The payment window is open.",attention:true});
  assert.equal(kind("match","matched",{source:"you"}),undefined);
  assert.equal(kind("chat","matched"),"message");
  assert.equal(kind("chat","funded",{source:"you"}),undefined);
  assert.equal(kind("payout","funded",{source:"you",viewer_role:"buyer"}),"ready");
  assert.equal(kind("payout","funded"),"ready");
  assert.equal(kind("payout","funded",{source:"you"}),undefined);
  assert.equal(kind("payout","matched"),undefined);
  assert.equal(kind("paid","payment_sent"),"reported");
  assert.equal(kind("paid","payment_sent",{viewer_role:"buyer",source:"you"}),undefined);
  assert.equal(kind("decline","payment_sent"),"declined");
  assert.equal(kind("cancel","cancelling"),"cancel");
  assert.equal(kind("cancel_early","refunding"),"cancelled");
  assert.equal(kind("dispute","disputed"),"dispute");
  assert.equal(kind("ruling","disputed",{source:"platform"}),"ruling");
  assert.equal(kind("escrow_follow_up","funded",{source:"platform"}),"follow_up");
  assert.equal(kind("complete","completed",{viewer_role:"buyer"}),"completed");
  assert.equal(kind("complete","completed",{source:"you"}),"completed");
  assert.equal(kind("complete","resolved"),"resolved");
  for(const state of ["matched","refunding"])assert.equal(kind("complete",state),undefined);
  for(const action of ["publish","lock","funding","pair_bond","draft","review","prepared","standing","admin","other"])
    assert.equal(kind(action,"matched"),undefined);
});

test("a seller's observed pairing asks the buyer to reopen before payment readiness",()=>{
  const buyer={viewer_role:"buyer"} as const;
  const started=event("11","pair_bond","matched",buyer);
  const paired=event("12","complete","matched",buyer);
  const ready=event("13","payout","funded",{...buyer,source:"you"});
  const alerts=watch();
  assert.equal(alerts.ingest([started],true,0),undefined);
  assert.deepEqual(alerts.ingest([paired],true,1),{kind:"paired",event:paired});
  assert.equal(alerts.ingest([paired],true,2),undefined);
  assert.deepEqual(presentTradeUpdate(paired),{title:"Open your trade to verify escrow",attention:true});
  assert.deepEqual(alerts.ingest([ready],true,3),{kind:"ready",event:ready});
  assert.deepEqual(watch().ingest([started,paired,ready],true),{kind:"ready",event:ready});
  const retired=event("14","complete","matched",{...buyer,source:"you"});
  assert.equal(notificationKind(retired),undefined);
  assert.equal(presentTradeUpdate(retired).attention,false);
  assert.doesNotMatch(presentTradeUpdate(retired).title,/secured|payment/i);
});

test("only the seller sees the manual step when automatic funding loses a spend race",()=>{
  const manual=event("12","fund_manually","matched",{source:"platform"});
  assert.deepEqual(watch().ingest([event("11","match","matched"),manual],true),{kind:"follow_up",event:manual});
  assert.deepEqual(presentTradeUpdate(manual),{title:"Fund your sale manually",attention:true});
  for(const other of [{...manual,source:"peer" as const},{...manual,viewer_role:"buyer" as const},{...manual,state:"funded"}]){
    assert.equal(notificationKind(other),undefined);
    assert.equal(presentTradeUpdate(other).attention,false);
  }
});

test("return confirmations, failed returns and dispute reviews get attention but intermediate steps stay quiet",()=>{
  const platform={source:"platform"} as const;
  for(const [action,state] of [["complete","refunded"],["complete","withdrawn"],["review","refunded"],
    ["review","withdrawn"],["withdraw","withdrawn"],["maker_penalty","refunded"]]){
    const row=event("11",action,state,action==="complete"?{source:"you"}:platform);
    assert.equal(notificationKind(row),"returned");
    assert.equal(presentTradeUpdate(row).attention,true);
  }
  for(const [action,state] of [["publish","paused"],["withdraw","paused"],["review","disputed"]]){
    const row=event("12",action,state,platform);
    assert.equal(notificationKind(row),"follow_up");
    assert.equal(presentTradeUpdate(row).attention,true);
  }
  for(const [action,state] of [["complete","refunding"],["review","refunding"],["review","funded"],
    ["review","payment_sent"],["withdraw","withdrawing"],["maker_penalty","refunding"]]){
    const row=event("13",action,state,platform);
    assert.equal(notificationKind(row),undefined);
    assert.equal(presentTradeUpdate(row).attention,false);
  }
});

test("an automatic refund signals personal receipt or manual recovery before compensation settles",()=>{
  for(const [action,kind,title] of [
    ["contribution_returned","returned","Your funds have returned. Compensation settles separately."],
    ["return_follow_up","recover","Approve a batch return of your funds"],
  ]){
    const row=event("11",action,"refunding",{source:"platform"});
    assert.deepEqual(watch().ingest([row],true),{kind,event:row});
    assert.deepEqual(presentTradeUpdate(row),{title,attention:true});
    for(const other of [{...row,source:"peer" as const},{...row,state:"refunded"}]){
      assert.equal(notificationKind(other),undefined);
      assert.equal(presentTradeUpdate(other).attention,false);
    }
  }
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

test("chat suppression stays with its conversation while away",()=>{
  const first=message("11"),second={...message("12"),trade_id:"two"};
  const reply=event("13","case_reply","disputed",{source:"platform"});
  const alerts=watch();
  assert.deepEqual(alerts.ingest([first],true,0),{kind:"message",event:first});
  assert.deepEqual(alerts.ingest([second],true,1),{kind:"multiple"});
  assert.deepEqual(alerts.ingest([reply],true,16_000),{kind:"case_reply",event:reply});
  assert.equal(alerts.ingest([{...reply,seq:"14"}],true,16_001),undefined);
  const another=watch();
  another.ingest([first],true,0);
  assert.deepEqual(another.ingest([reply],true,1),{kind:"case_reply",event:reply});
  assert.deepEqual(another.ingest([second],true,16_000),{kind:"message",event:second});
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
