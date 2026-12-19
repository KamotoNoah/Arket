import assert from "node:assert/strict";
import {test,type TestContext} from "node:test";
import {TxType,type ArkTransaction,type Wallet} from "@arkade-os/sdk";
import {arkHistory,walletActivityReader,type ActivityRequest} from "../web/src/wallet/activity";
import {wallet} from "../web/src/wallet/client";
import {financialPSBT} from "../web/src/wallet/psbt";
import {paidTradeFixture,signDirectFixture} from "../web/test/trade-fixture";
import {history} from "./history";

const state={status:"unlocked" as const,connected:true,sessionActor:"test",accountID:"account"};
const transfer=(id:string,createdAt:number):ArkTransaction=>({
  key:{arkTxid:id,boardingTxid:"",commitmentTxid:""},type:TxType.TxSent,createdAt,amount:100,settled:false,
});

// Exercise the same history cut and coverage as the worker, including its
// bounded reply. Only the SDK snapshot and transport are local stand-ins.
function walletHistory(t:TestContext,rows:ArkTransaction[]){
  const sdk={getTransactionHistory:async()=>rows.slice()} as unknown as Wallet;
  const reader=walletActivityReader(state.accountID,arkHistory(sdk),()=>({operations:[]}));
  t.after(()=>reader.close());
  t.mock.method(wallet,"activity",async (request:ActivityRequest)=>({activity:await reader.read(request)}));
}

for(const count of [0,49,50,51,99,100,101,120,150])
test(`stateless history ends on its last real page with ${count} transfers and the trade service offline`,async t=>{
  const rows=Array.from({length:count},(_,i)=>transfer(String(i),count-i));
  t.mock.method(wallet,"tradeIDs",async()=>{throw new Error("offline");});
  t.mock.method(wallet,"service",async()=>{throw new Error("offline");});
  walletHistory(t,rows);
  let before:string|undefined;
  for(let start=0;start<Math.max(1,count);start+=50){
    const page=await history(state,before);
    assert.ok(page.partial);
    assert.deepEqual(page.items.map(row=>row.txid),rows.slice(start,start+50).map(tx=>tx.key.arkTxid));
    assert.equal(!!page.next,start+50<count);
    before=page.next;
  }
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
  walletHistory(t,rows);
  const active=await history(state);
  assert.equal(active.items.length,2);
  assert.equal(active.items.find(row=>row.kind==="Trade lock")?.amount,5000);
  assert.ok(active.items.some(row=>row.txid==="ordinary"));
  trade.state="completed";
  data.released=data.payout;
  trade.details=JSON.stringify(data);
  const payout=financialPSBT(data.released!.signedArkTx).id;
  rows.push(transfer(payout,3));
  const settled=await history(state);
  assert.equal(settled.items.length,2);
  const receipt=settled.items.find(row=>row.tradeID===trade.id);
  assert.equal(receipt?.kind,"Trade");
  assert.equal(receipt?.net,99500);
  assert.equal(receipt?.status,"completed");
  assert.ok(settled.items.some(row=>row.txid==="ordinary"));
  trade.principal_sats="99999";
  const unverified=await history(state);
  assert.ok(unverified.partial);
  assert.deepEqual(unverified.items.map(row=>row.txid),[payout,"ordinary",data.locks[0].txid]);
});

test("a grouped receipt at a page cut cannot skip an ordinary transfer or leave an empty continuation",async t=>{
  const f=await paidTradeFixture("buyer");
  t.after(()=>f.close());
  await signDirectFixture(f);
  const {trade,data}=f;
  trade.state="completed";
  data.released=data.payout;
  trade.details=JSON.stringify(data);
  t.mock.method(wallet,"snapshot",()=>state);
  t.mock.method(wallet,"tradeIDs",async()=>({tradeIDs:[]}));
  t.mock.method(wallet,"tradeIdentity",async()=>({actor:f.buyerMember.actor}));
  t.mock.method(wallet,"service",async()=>({status:200,payload:JSON.stringify({trades:[trade]})}));
  const payout=financialPSBT(data.released!.signedArkTx).id;
  const rows=Array.from({length:99},(_,i)=>transfer(String(i),100-i));
  // Two raw locks straddle the SDK cut. Both disappear, and one net receipt
  // occupies the last slot on page one, tied with the next ordinary transfer.
  rows.push(transfer(data.locks[0].txid,105),transfer(data.locks[1].txid,1),transfer(payout,51));
  walletHistory(t,rows);
  const first=await history(state);
  assert.ok(first.next);
  assert.equal(first.items.at(-1)?.tradeID,trade.id);
  const second=await history(state,first.next);
  assert.equal(second.next,undefined);
  assert.equal(second.items.length,50);
  const all=[...first.items,...second.items];
  assert.equal(all.filter(row=>row.kind==="Trade").length,1);
  assert.deepEqual(all.filter(row=>row.kind==="Ark transfer").map(row=>row.txid),rows.slice(0,99).map(tx=>tx.key.arkTxid));
});
