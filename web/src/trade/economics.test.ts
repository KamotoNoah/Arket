import assert from "node:assert/strict";
import {test} from "node:test";
import {earlyCancelFixture} from "../../test/early-cancel-fixture";
import {escrowOutput} from "../wallet/contracts";
import {financialPSBT} from "../wallet/psbt";
import {tradeActivity,tradeActivityBindings} from "./activity";
import {quotedOfferRange} from "./catalog";
import {
  binding, lockValue, checkpointTrade, details, earlyReturnAmounts, makerPenalty, makerTimeoutSplit,
  payoutAmounts, payouts, selectTradeAmount, settlementPlan, verifyTradeConsent,
} from "./model";
import {
  DEFAULT_ECONOMICS, depositSats, makerFeeSats, matchedPenalty, penaltySats, platformPenaltySats,
  takerFeeSats, validEconomics, type TradeEconomics,
} from "./terms";

const economics:TradeEconomics = {
  minSats:10_000, maxSats:1_000_000_000, depositBps:2000,
  makerFeeBps:150, takerFeeBps:200, slashBps:6500, slashPlatformBps:3500,
};

test("integer fees, partial penalties and both returned shares remain spendable",()=>{
  assert.ok(validEconomics(economics));
  assert.ok(validEconomics({...economics,makerFeeBps:0,takerFeeBps:330}));
  for (const changes of [
    {minSats:990}, {maxSats:1_000_000_001}, {maxSats:9000}, {makerFeeBps:-1},
    {takerFeeBps:1999}, {takerFeeBps:179}, {depositBps:2000.5}, {depositBps:10001},
    {slashBps:0}, {slashBps:2000}, {slashBps:9999}, {slashPlatformBps:10000},
    {slashPlatformBps:100}, {slashPlatformBps:NaN},
  ]) assert.equal(validEconomics({...economics,...changes}),false,JSON.stringify(changes));
  assert.equal(depositSats(100001n,economics),20001n);
  assert.equal(makerFeeSats(100001n,economics),1501n);
  assert.equal(takerFeeSats(100001n,economics),2001n);
  assert.equal(penaltySats(20001n,economics),13001n);
  assert.equal(platformPenaltySats(13001n,economics),4550n);
  assert.equal(matchedPenalty(20000n,1n,10000n,economics),943n);
  assert.equal(matchedPenalty(20000n,5000n,10000n,economics),6500n);
  assert.equal(matchedPenalty(20000n,9999n,10000n,{...economics,slashBps:10000}),19670n);
  assert.equal(matchedPenalty(5000n,9999n,10000n),4670n);
});

test("both signatures pin the schedule across restore, repricing and early returns",async()=>{
  const f=await earlyCancelFixture("buyer","buyer",true);
  try {
    const d=details(f.initial);
    const trade={...f.initial,economics,maker_bond_sats:"20000",taker_bond_sats:"20000",
      maker_fee_sats:"1500",taker_fee_sats:"2000"};
    for (const lock of d.locks) lock.value=lockValue(trade,d,lock.role);
    const maker=JSON.parse(d.makerConsent.command.payload);
    const taker=JSON.parse(d.takerConsent!.command.payload);
    const mismatch={...economics,slashBps:6000};
    const signed=(makerTerms:TradeEconomics|undefined,takerTerms:TradeEconomics|undefined)=>({
      ...trade,details:JSON.stringify({...d,
        makerConsent:f.signed("buyer","draft",{...maker,economics:makerTerms}),
        takerConsent:f.signed("seller","match",{...taker,economics:takerTerms}),
      }),
    });
    const restored=checkpointTrade(signed(economics,economics));
    verifyTradeConsent(restored);
    assert.deepEqual(restored.economics,economics);
    for(const other of [undefined,mismatch]){
      assert.throws(()=>verifyTradeConsent(signed(other,economics)),/signed limits/);
      assert.throws(()=>verifyTradeConsent(signed(economics,other)),/signed limits/);
    }
    assert.throws(()=>verifyTradeConsent({...restored,maker_fee_sats:"500"}),/fee policy/);
    assert.throws(()=>verifyTradeConsent({...restored,economics:undefined}),/fee policy/);
    assert.deepEqual(payoutAmounts(restored).map(x=>x.amount),[118500n,18000n,3500n]);
    assert.deepEqual(makerTimeoutSplit(restored),{compensation:8450n,platformFee:4550n});
    for(const actor of [trade.maker,trade.taker!]){
      const plan=settlementPlan(restored,{outcome:"early_refund",actor});
      const expected=actor===trade.maker
        ? {buyer:7000n,seller:8450n,coordinator:4550n}
        : {buyer:8450n,seller:107000n,coordinator:4550n};
      assert.deepEqual(earlyReturnAmounts(plan),expected);
      assert.deepEqual(payouts(plan).map(x=>x.amount),Object.values(expected));
    }
    assert.deepEqual(quotedOfferRange("500","2000",d.rate,0,"20000",false,economics),{minimum:"1000",maximum:"2000"});
    const selected=selectTradeAmount(restored,"10000",{...d.rate,rate:"1000000"});
    assert.equal(selected.principal_sats,"10000");
    assert.equal(selected.maker_bond_sats,"20000");
    assert.equal(selected.taker_bond_sats,"2000");
    assert.equal(selected.maker_fee_sats,"150");
    assert.equal(selected.taker_fee_sats,"200");
    assert.equal(makerPenalty(selected),13000n);
    const target={binding:binding(selected,"taker_bond"),txid:"01".repeat(32),vout:0,value:12000};
    assert.doesNotThrow(()=>escrowOutput(target));
    assert.throws(()=>escrowOutput({...target,binding:binding(f.initial,"taker_bond")}));
    assert.throws(()=>escrowOutput({...target,value:11999}));
    assert.throws(()=>selectTradeAmount(restored,"10000",{...d.rate,rate:"1100000"}),/10,000–1,000,000,000 sats/);
  } finally { f.close(); }
});

test("Activity reconciles a partial maker timeout penalty against observed spends",async()=>{
  const f=await earlyCancelFixture("seller","seller",false,["maker_bond","taker_bond"]);
  try {
    const trade={...f.initial,economics:{...DEFAULT_ECONOMICS,minSats:50_000,slashBps:6000,slashPlatformBps:4000}};
    const d=details(trade),buyer=trade.taker!,seller=trade.maker;
    const closure={makerTimeout:true};
    const refund=f.proposal({...trade,details:JSON.stringify({...d,...closure})},"buyer");
    const refundID=financialPSBT(refund.signedArkTx).id;
    // The maker spend reaches the wallet separately from the buyer’s return.
    const split=f.proposal(trade,"seller");
    const penalty={operation:financialPSBT(split.signedArkTx).id,arkTx:split.signedArkTx,
      checkpoint:split.checkpointTxs[0],at:1,observed:true};
    const consent=f.signed("buyer","cancel_early",closure);
    const recorded=checkpointTrade({...trade,state:"refunded",details:JSON.stringify({...d,outcome:"early_refund",
      earlyCancellation:{...closure,consent,penalty,returns:{[buyer]:{consent,payout:refund}}}})});
    const {txids,spends}=tradeActivityBindings([recorded]);
    assert.deepEqual(txids,[refundID,penalty.operation]);
    assert.equal(spends.flatMap(s=>s.inputs).length,2);
    const activity=(actor:string,ids:string[])=>tradeActivity([recorded],()=>actor,ids.map(id=>({id}))).rows;
    assert.equal(activity(seller,[refundID]).find(r=>r.kind==="Trade lock")?.amount,5000);
    {
      const waiting=activity(buyer,[refundID]);
      assert.equal(waiting.length,1);
      assert.equal(waiting[0].net,0);
      assert.equal(waiting[0].tradeStatus,"Return observed. Waiting for compensation.");
    }
    const sellerRows=activity(seller,txids),buyerRows=activity(buyer,txids);
    assert.equal(sellerRows.length,1);
    assert.equal(sellerRows[0].net,-3000);
    assert.equal(sellerRows[0].breakdown?.penalty,3000);
    assert.equal(sellerRows[0].breakdown?.returned,2000);
    assert.equal(buyerRows.length,1);
    assert.equal(buyerRows[0].net,1800);
    assert.equal(buyerRows[0].breakdown?.returned,5000);
    assert.equal(buyerRows[0].breakdown?.penalty,0);
  } finally { f.close(); }
});
