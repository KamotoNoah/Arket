import {test} from "node:test";
import assert from "node:assert/strict";
import {marketDataset,labMove,labTrades} from "./market-scenes";
import {readSelection,selectionQuery,LAB_TIME,labFixture,labMessages} from "./trade-scenes";
import {details,lockValue,validateTradePolicy} from "../trade/model";

test("a settled lab trade keeps the award that the selected trader approved",()=>{
 for(const viewer of ["buyer","seller"] as const){
  const {trade}=labFixture({scene:`ruling-${viewer}`,maker:"buyer",viewer});
  const ruling=details(trade);
  for(const next of [labMove(trade,"resolved"),labMove(labMove(trade,"adjudicating"),"resolved")]){
   const result=details(next);
   assert.equal(result.executor,viewer);
   assert.deepEqual(result.ruling,ruling.ruling);
   assert.deepEqual(result.allocation,ruling.allocation);
  }
 }
});

test("sample payment instructions follow the accepted amount and currency",()=>{
 const {trade}=labFixture({scene:"funded",maker:"seller",viewer:"buyer"});
 const [instructions]=labMessages({...trade,fiat_minor:"4215",fiat_currency:"EUR"});
 assert.match(instructions.text,/€42\.15 EUR/);
});

test("expanded lab links carry bounded presets, seed, surface and scenario",()=>{
 const selection=readSelection("?surface=offers&scenario=paused&seed=test-seed&count=250&viewport=desktop&state=paused");
 assert.deepEqual(readSelection("?"+selectionQuery(selection)),selection);
 assert.equal(readSelection("?count=10000000&surface=__proto__&scenario=invalid").count,5);
 assert.equal(readSelection("?count=0").count,0);
});
test("one seeded lab dataset has stable identities, exact money and bounded view pages",()=>{
 for(const count of [0,5,50,250]){
  const selection=readSelection(`?surface=offers&count=${count}&seed=repeatable`),a=marketDataset(selection),b=marketDataset(selection);
  assert.deepEqual(a,b);assert.equal(a.trades.length,count*4);assert.equal(a.payments.length,count);
  assert.equal(new Set(a.trades.map(trade=>trade.id)).size,count*4);
  assert.equal(new Set(Object.values(a.actors)).size,count*4);
  for(const row of a.payments)if(row.kind!=="Ark transfer")assert.equal(row.direction,["Lightning receive","Bitcoin boarding"].includes(row.kind)?"in":"out");
  for(const trade of a.trades){validateTradePolicy(trade);const d=details(trade);
    assert.equal(d.rate.as_of,new Date(LAB_TIME).toISOString());
    for(const lock of d.locks)assert.equal(lock.value,lockValue(trade,d,lock.role));
  }
  assert.ok(labTrades(a.trades,"offers",a.actors).slice(0,25).length<=25);
 }
});
test("simulated pause, resume and withdrawal move the original offer across the same projections",()=>{
 const selection=readSelection("?surface=offers&count=5"),data=marketDataset(selection),original=labTrades(data.trades,"offers",data.actors).find(trade=>trade.state==="listed")!;
 const paused=labMove(original,"paused"),resumed=labMove(paused,"listed"),withdrawn=labMove(paused,"withdrawn",LAB_TIME+60000);
 assert.equal(withdrawn.event_at,new Date(LAB_TIME+60000).toISOString());
 assert.equal(paused.id,original.id);assert.equal(paused.maker_bond_sats,original.maker_bond_sats);
 assert.equal(details(paused).generation,details(original).generation);
 assert.ok(!labTrades([paused],"market",data.actors).length);
 assert.equal(labTrades([resumed],"market",data.actors).length,1);
 assert.equal(labTrades([withdrawn],"history",data.actors).length,1);
 assert.equal(labFixture({scene:"paused",maker:"seller",viewer:"seller"}).trade.state,"paused");
});
test("simulated actions retain the original payment window and elapsed deadline",()=>{
 const original=labFixture({scene:"expired",maker:"seller",viewer:"buyer"}).trade;
 const reported=labMove(original,"payment_sent"),before=details(original),after=details(reported);
 assert.equal(after.deadline,before.deadline);assert.equal(after.matchedAt,before.matchedAt);assert.deepEqual(after.paymentOptions,before.paymentOptions);
 assert.ok(after.deadline!*1000<LAB_TIME);
});


test("wallet lab uses the shared trade projection for locks and observed net receipts",()=>{
 const data=marketDataset(readSelection("?surface=wallet&count=5&maker=seller"));
 assert.ok(data.activity.some(row=>row.kind==="Trade lock"));
 const settled=data.activity.filter(row=>row.kind==="Trade"&&row.status==="completed");
 assert.ok(settled.length);assert.ok(settled.every(row=>row.breakdown&&row.net===row.breakdown.payout-row.breakdown.principal-row.breakdown.deposit));
 assert.ok(data.trades.every(trade=>trade.id.startsWith("lab-")),"rendered samples remain non-payable");
});

test("mixed lab offer preserves the selected rail and starts its full clock at readiness",()=>{
 const offer=labFixture({scene:"mixed-offer",maker:"seller",viewer:"buyer"}).trade;
 const matched=labMove(offer,"matched"),terms=details(matched);
 assert.deepEqual(terms.paymentOptions.map(({method,seconds})=>[method,seconds]),[["sepa-instant",21600],["sepa",172800],["swift",259200]]);
 assert.equal(terms.fundingDeadline,terms.matchedAt!+9000);
 assert.equal(terms.deadline,undefined);
 for(const option of terms.paymentOptions!){
   const chosen={...matched,details:JSON.stringify({...terms,paymentMethod:option.method})};
   const readyAt=LAB_TIME+8999*1000;
   const ready=details(labMove(chosen,"funded",readyAt));
   assert.equal(ready.paymentReadyAt,readyAt/1000);
   assert.equal(ready.deadline,readyAt/1000+option.seconds);
 }
});
