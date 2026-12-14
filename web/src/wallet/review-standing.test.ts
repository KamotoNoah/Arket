import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {signTrade} from "./keys";
import {paidTradeFixture} from "../../test/trade-fixture";
import {verifyTradeConsent,tradeCommandBytes,type TradeCommand} from "../trade/model";
import {NETWORK,COORDINATOR,POLICY} from "../protocol";

async function signedTrade(){
 const f=await paidTradeFixture();
 for(const [person,action,keys] of [[f.data.maker,"draft",f.buyer],[f.data.taker!,"match",f.seller]] as const){
  const command:TradeCommand={command_id:crypto.randomUUID(),actor:person.actor,trade_id:f.trade.id,expected_revision:"0",network:NETWORK,coordinator:COORDINATOR,action,
   payload:JSON.stringify({person,policy:POLICY,currency:"USD",paymentMethods:["ach"],paymentOptions:[{method:"ach",class:"regular",seconds:86400}],publicDuration:86400,paymentMethod:"ach",principal:"100000",fiat:"10000",rate:f.data.rate,window:f.data.window,
   ...(action==="draft"?{minimum:"100000",minimumFiat:"10000",generation:f.data.generation,makerRole:"buyer"}:{})})};
  const signed={command,signature:signTrade(tradeCommandBytes(command),keys,f.trade.id)};
  if(action==="draft")f.data.makerConsent=signed;else f.data.takerConsent=signed;
 }
 f.trade.details=JSON.stringify(f.data);verifyTradeConsent(f.trade);return f;
}
test("review: independent deadline modification is now rejected",async()=>{
 const f=await signedTrade();try{
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,deadline:f.data.deadline!+3600})}));
 }finally{f.close();}
});
test("review: matched time and deadline cannot both move without new authentication",async()=>{
 const f=await signedTrade();try{
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,matchedAt:f.data.matchedAt!+3600,deadline:f.data.deadline!+3600})}));
 }finally{f.close();}
});
test("review: current matched trade requires its advertised window",async()=>{
 const f=await signedTrade();try{
  const t={...f.trade};delete t.trade_window;assert.throws(()=>verifyTradeConsent(t));
 }finally{f.close();}
});
