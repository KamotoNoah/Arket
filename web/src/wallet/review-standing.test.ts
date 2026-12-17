import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {paidTradeFixture,signDirectFixture} from "../../test/trade-fixture";
import {verifyTradeConsent} from "../trade/model";

async function signedTrade(){
 const f=await paidTradeFixture();
 await signDirectFixture(f);
 verifyTradeConsent(f.trade);
 return f;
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
