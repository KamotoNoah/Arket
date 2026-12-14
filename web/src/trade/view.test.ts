import {test} from "node:test";
import assert from "node:assert/strict";
import {activityAction,closedTrade,mergeTrades,tradeStatus,tradeStage,fundingWaiting,agreedTimePassed,emptyTradeChat,estimatedTrade,chatReadable,chatWritable,tradeTitle,tradePeople,contributionProgress} from "./view";
import {POLICY,type Trade} from "../protocol";

const trade=(id:string,revision:string,state:Trade["state"]="matched",details?:string):Trade=>({
 id,revision,state,maker_role:"seller",maker:"maker",taker:"taker",principal_sats:"100000",fiat_currency:"USD",fiat_minor:"10000",
 policy_id:POLICY,maker_bond_sats:"10000",taker_bond_sats:"10000",maker_fee_sats:"500",taker_fee_sats:"1000",fixture:false,details,
});
test("the agreed time passing is an elapsed-time projection, not an execution gate",()=>{
 const t={details:JSON.stringify({deadline:1000})};
 assert.equal(agreedTimePassed(t,999_999),false);
 assert.equal(agreedTimePassed(t,1_000_000),true);
 // Past the agreed second the projection reports elapsed time; it never
 // forbids reporting a payment or the seller's release.
 assert.equal(agreedTimePassed(t,1_001_000),true);
 // Not started (no authenticated readiness clock) is not elapsed time.
 for(const deadline of [undefined,null,0,-1,"1000",1000.5])
  assert.equal(agreedTimePassed({details:JSON.stringify({deadline})},999_999),false);
 assert.equal(agreedTimePassed({}),false);
});
test("late history pages cannot roll back a trade or erase exact loaded details",()=>{
 const current=trade("a","9007199254740993","completed","saved signed detail");
 const merged=mergeTrades([current],[trade("a","9007199254740992","funded"),trade("b","1","refunded")]);
 assert.equal(merged[0],current);assert.equal(merged.length,2);
 assert.equal(mergeTrades(merged,[trade("a",current.revision,"completed")])[0],current);
 assert.equal(mergeTrades(merged,[trade("a",current.revision,"funded","inconsistent snapshot")])[0],current);
 const corrected=trade("a",current.revision,"payment_sent","fresh coordinator display");
 assert.equal(mergeTrades(merged,[corrected],true)[0],corrected);
 assert.equal(mergeTrades([current],[trade("a","1","funded")],true)[0],current);
 assert.equal(mergeTrades([current],[trade("a",current.revision,"completed")],true)[0],current);
 const newer=trade("a","9007199254740994","completed","new exact detail");
 assert.equal(mergeTrades(merged,[newer])[0],newer);
 assert.equal(mergeTrades([trade("b","1","refunded")],[trade("b","1","refunded"),current]).length,2);
});
test("history classification and participant-facing actions preserve both maker roles",()=>{
 for(const maker of ["buyer","seller"] as const){
  const t={...trade("a","1"),maker_role:maker};
  assert.equal(activityAction(t,"maker"),maker==="buyer"?"Buy Bitcoin":"Sell Bitcoin");
  assert.equal(activityAction(t,"taker"),maker==="buyer"?"Sell Bitcoin":"Buy Bitcoin");
  assert.equal(activityAction(t,"stranger"),"Bitcoin trade");
  assert.equal(activityAction({...t,taker:undefined}),"Bitcoin trade");
 }
 for(const state of ["completed","withdrawn","refunded","resolved"] as const)assert.equal(closedTrade(trade("a","1",state)),true);
 for(const state of ["draft","matched","funded","payment_sent","cancelling","refunding","disputed","adjudicating"] as const)assert.equal(closedTrade(trade("a","1",state)),false);
 assert.equal(tradeStatus(trade("a","1","payment_sent")),"Payment sent");
 assert.equal(tradeStatus({...trade("a","1"),fixture:true}),"Deposits pending");
});

test("normal progress follows observed trade state; exceptional outcomes do not imply fiat payment",()=>{
 assert.equal(tradeStage(trade("a","1","draft")),0);
 assert.equal(tradeStage(trade("a","1","listed")),1);
 assert.equal(tradeStage(trade("a","1","paused")),1);
 assert.equal(tradeStage(trade("a","1","matched")),2);
 for(const state of ["funded","payment_sent"] as const)assert.equal(tradeStage(trade("a","1",state)),3);
 assert.equal(tradeStage(trade("a","1","releasing")),4);
 assert.equal(tradeStage(trade("a","1","completed")),5);
 for(const state of ["withdrawing","withdrawn","cancelling","refunding","refunded","disputed","adjudicating","resolved"] as const)
  assert.equal(tradeStage(trade("a","1",state)),0);
});

test("a confirmed independent cancellation goes to that participant's history only",()=>{
 const d={outcome:"early_refund",earlyCancellation:{returns:{maker:{observed:"exact-return"}}}};
 const value=trade("a","9","refunding",JSON.stringify(d));
 assert.equal(closedTrade(value),false,"the shared trade still retains the offline peer's return");
 assert.equal(closedTrade(value,"maker"),true);
 assert.equal(closedTrade(value,"taker"),false);
 assert.equal(closedTrade(value,"visitor"),false);
 assert.equal(tradeStatus(value,"maker"),"Cancelled");
 assert.equal(tradeStatus(value,"taker"),"Returning locked funds");
 assert.equal(tradeTitle(value,"maker"),"Trade receipt");
 for(const details of ["{",JSON.stringify({...d,outcome:"refund"}),JSON.stringify({...d,earlyCancellation:{returns:{maker:{}}}})])
  assert.equal(closedTrade({...value,details},"maker"),false);
});

test("room, navigation and history share people, estimates and chat phases without granting authority",()=>{
 const maker={actor:"maker",key:"",chat:"",address:""},taker={...maker,actor:"taker"};
 for(const maker_role of ["buyer","seller"] as const){
  const listed={...trade("a","1","listed"),maker_role};
  assert.equal(tradeTitle(listed,"maker"),maker_role==="buyer"?"Buy Bitcoin":"Sell Bitcoin");
  assert.equal(tradeTitle(listed,"visitor"),maker_role==="buyer"?"Sell Bitcoin":"Buy Bitcoin");
  assert.deepEqual(tradePeople({...listed,details:JSON.stringify({maker,taker})},"taker"),{own:taker,peer:maker,maker});
 }
 for(const state of ["draft","listed","paused","matched","funded","payment_sent","releasing","completed","withdrawing","withdrawn","cancelling","refunding","refunded","disputed","adjudicating","resolved"] as const){
  const value=trade("a","1",state);
  assert.equal(estimatedTrade(value),["draft","listed","paused"].includes(state));
  assert.equal(chatWritable(value),["funded","payment_sent","cancelling"].includes(state));
  assert.equal(chatReadable(value),["funded","payment_sent","cancelling","disputed","adjudicating"].includes(state));
  if(closedTrade(value))assert.equal(tradeTitle(value,"maker"),"Trade receipt");
 }
 assert.deepEqual(tradePeople(trade("a","1")),{});
});

test("funding waits name the missing contribution for either maker role",()=>{
 for(const maker_role of ["buyer","seller"] as const){
  const buyer={role:maker_role==="buyer"?"maker_bond":"taker_bond"} as const;
  const seller={role:maker_role==="seller"?"maker_bond":"taker_bond"} as const;
  assert.equal(fundingWaiting({maker_role},[seller]),"Waiting for the buyer to lock their refundable deposit.");
  assert.equal(fundingWaiting({maker_role},[buyer]),"Waiting for the seller to lock the Bitcoin and their refundable deposit.");
  assert.equal(fundingWaiting({maker_role},[]),"Waiting for both traders to lock the remaining funds.");
  assert.equal(fundingWaiting({maker_role},[buyer,seller]),"Waiting for the buyer’s payout approval.");
  assert.equal(fundingWaiting({maker_role},[buyer,seller],false),maker_role==="seller"?"Waiting for the seller to lock the Bitcoin.":"Waiting for the maker to secure the offer deposit.");
 }
});

test("empty chat asks about payment instructions only before a payment report",()=>{
 assert.match(emptyTradeChat("funded","buyer",true),/where to send/);
 assert.match(emptyTradeChat("payment_sent","buyer",true),/Don’t pay again/);
 assert.match(emptyTradeChat("payment_sent","seller",true),/Check your account/);
 assert.equal(emptyTradeChat("cancelling","buyer",true),"No messages were exchanged.");
 assert.equal(emptyTradeChat("funded","buyer",false),"No messages were exchanged.");
});

test("contribution feedback follows the actual reviewed sources",()=>{
 assert.equal(contributionProgress(["taker_bond"],"seller"),"Locking your deposit");
 assert.equal(contributionProgress(["maker_bond"],"seller"),"Locking your deposit");
 assert.equal(contributionProgress(["taker_bond"],"buyer"),"Locking your Bitcoin and deposit");
});
