import assert from "node:assert/strict";
import {test} from "node:test";
import {activityPage,type ActivityRequest,type WalletActivity} from "../web/src/wallet/activity";
import {wallet} from "../web/src/wallet/client";
import {paidTradeFixture,signDirectFixture} from "../web/test/trade-fixture";
import {history} from "./history";

const state={status:"unlocked" as const,connected:true,sessionActor:"test",accountID:"account"};
const transfer=(id:string,createdAt:number):WalletActivity=>({
  id,txid:id,createdAt,kind:"Ark transfer",status:"observed",amount:100,direction:"out",
});

test("stateless wallet history paginates without wrapping, even without the trade service",async t=>{
  const rows=Array.from({length:120},(_,i)=>transfer(String(i),120-i));
  t.mock.method(wallet,"tradeIDs",async()=>{throw new Error("offline");});
  t.mock.method(wallet,"service",async()=>{throw new Error("offline");});
  t.mock.method(wallet,"activity",async (r:ActivityRequest)=>({activity:activityPage(rows,r.before,r.ids)}));
  const first=await history(state),second=await history(state,first.next),last=await history(state,second.next);
  assert.ok(first.partial);
  assert.deepEqual([...first.items,...second.items,...last.items],rows);
  assert.equal(last.next,undefined);
});

test("history folds escrow transfers into a lock, then a verified net receipt",async t=>{
  const f=await paidTradeFixture("buyer");
  t.after(()=>f.close());
  await signDirectFixture(f);
  const {trade,data}=f;
  const rows=[transfer(data.locks[0].txid,1),transfer("ordinary",2)];
  t.mock.method(wallet,"snapshot",()=>state);
  t.mock.method(wallet,"tradeIDs",async()=>({tradeIDs:trade.state==="completed"?[]:[trade.id]}));
  t.mock.method(wallet,"authorizeTrade",async()=>f.buyerMember.actor);
  t.mock.method(wallet,"tradeIdentity",async()=>({actor:f.buyerMember.actor}));
  t.mock.method(wallet,"service",async()=>({status:200,payload:JSON.stringify({trades:[trade]})}));
  t.mock.method(wallet,"activity",async (r:ActivityRequest)=>({
    activity:{...activityPage(rows),observedTransactions:r.tradeTxids?.map(id=>({id}))},
  }));
  const active=await history(state);
  assert.equal(active.items.length,2);
  assert.equal(active.items.find(row=>row.kind==="Trade lock")?.amount,5000);
  assert.ok(active.items.some(row=>row.id==="ordinary"));
  trade.state="completed";
  data.released=data.payout;
  trade.details=JSON.stringify(data);
  const settled=await history(state);
  assert.equal(settled.items.length,2);
  const receipt=settled.items.find(row=>row.tradeID===trade.id);
  assert.equal(receipt?.kind,"Trade");
  assert.equal(receipt?.net,99500);
  assert.equal(receipt?.status,"completed");
  assert.ok(settled.items.some(row=>row.id==="ordinary"));
  trade.principal_sats="99999";
  const unverified=await history(state);
  assert.ok(unverified.partial);
  assert.deepEqual(unverified.items.map(row=>row.id),["ordinary",data.locks[0].txid]);
});
