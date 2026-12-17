import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {preparedRenewedReleaseFixture,renewalConsent,renewEscrowFixture,reportPaymentFixture,tradeCryptoFixture} from "../../test/trade-fixture";
import {
  checkpointTrade,details,originalDisputeLocks,participant,payoutTemplate,renewedReleaseDigest,validatePayoutBundle,
  verifyPayoutPreparation,verifyReleaseConsent,verifyRenewedRelease,
  verifyTradePayment,
} from "../trade/model";
import {FinancialJournal} from "./financial";
import {requireTradeIdle} from "./trade-runtime";
import {financialPSBT,psbtString,parseSubmit,withholdCheckpoints} from "./psbt";
import {preparePeerPayout,signPayout} from "./trade";

test("the buyer's payment report covers the same distribution across two proven renewals",async()=>{
  const f=await tradeCryptoFixture("seller");
  try{
    const d=f.data,original=d.locks,digest=await reportPaymentFixture(f);
    const duplicate=original.map((lock,i)=>i===1?{...lock,txid:original[0].txid,vout:original[0].vout}:lock);
    assert.throws(()=>renewedReleaseDigest(f.trade,{...d,locks:duplicate}),/original contributions/);
    assert.throws(()=>renewedReleaseDigest(f.trade,{...d,makerBondPaired:undefined}),/paired escrow/);
    assert.throws(()=>verifyRenewedRelease(f.trade,{...d,payout:undefined}),/payment report/);
    await renewEscrowFixture(f);
    assert.equal(verifyRenewedRelease(f.trade,d),digest);
    await renewEscrowFixture(f);
    assert.deepEqual(originalDisputeLocks(f.trade),original);
    assert.equal(verifyRenewedRelease(f.trade,d),digest);
    const reordered=d.locks.map(({script,txid,value,role,vout})=>({script,txid,value,role,vout}));
    const latest=d.renewalHistory![0];
    const restored=(locks:typeof d.locks)=>({...d,renewalHistory:[{...latest,proof:{...latest.proof,locks}}]});
    assert.equal(verifyRenewedRelease(f.trade,restored(reordered)),digest);
    assert.equal(verifyRenewedRelease(f.trade,{...d,locks:reordered}),digest);
    const extra=reordered.map(lock=>({...lock,additional:0}));
    assert.throws(()=>verifyRenewedRelease(f.trade,{...restored(extra),locks:extra}),/contributions/);
    assert.throws(()=>verifyRenewedRelease(f.trade,restored(reordered.reverse())),/contributions/);
    assert.throws(()=>verifyRenewedRelease(f.trade,{...d,payout:f.early}),/payment report/);
    assert.throws(()=>verifyRenewedRelease(f.trade,{...d,paymentReport:renewalConsent(f,"buyer","paid",{})}),/buyer’s approval/);
    assert.throws(()=>verifyRenewedRelease(f.trade,{...d,paymentReport:renewalConsent(f,"seller","paid",{renewedRelease:digest})}),/payment report/);
    assert.throws(()=>verifyRenewedRelease(f.trade,{...d,paymentReport:{...d.paymentReport!,signature:"00".repeat(64)}}),/payment report/);
    assert.throws(()=>verifyRenewedRelease(f.trade,{...d,feeAddress:f.buyerMember.address}),/buyer’s approval/);
    assert.throws(()=>verifyRenewedRelease(f.trade,{...d,paymentReadyAt:d.paymentReadyAt!+1}),/buyer’s approval/);
    assert.throws(()=>verifyRenewedRelease(f.trade,{...d,renewalHistory:[]}),/contributions/);
    assert.throws(()=>verifyRenewedRelease(f.trade,{...d,readinessProof:{...d.readinessProof!,signature:"00".repeat(64)}}),/coordinator signature/);
    assert.throws(()=>verifyRenewedRelease(f.trade,{...d,cancellation:renewalConsent(f,"buyer","cancel",{})}),/payment report/);
    assert.throws(()=>verifyRenewedRelease(f.trade,{...d,dispute:renewalConsent(f,"buyer","dispute",{})}),/paired escrow/);
  }finally{f.close();}
});

test("renewed release requires exact seller consent and arbiter signatures before seller signing and fresh buyer recovery",async()=>{
  const f=await tradeCryptoFixture();
  try{
    const {id,preparation,original,unsigned}=await preparedRenewedReleaseFixture(f,false);
    const d=details(f.trade),released=d.released!;
    verifyPayoutPreparation(f.wallet,f.trade,preparation);
    verifyReleaseConsent(f.trade,released);
    const delayed=financialPSBT(unsigned.signedArkTx);
    delayed.updateInput(0,{sequence:10});
    const payout={...unsigned,signedArkTx:psbtString(delayed)};
    const releaseConsent=renewalConsent(f,"seller","release",{payout,renewedRelease:verifyRenewedRelease(f.trade,d)});
    assert.throws(()=>verifyReleaseConsent(f.trade,payout,{...d,releaseConsent}),/release policy/);
    assert.throws(()=>verifyReleaseConsent(f.trade,original),/exact authorization/);
    assert.throws(()=>verifyReleaseConsent(f.trade,released,{...d,renewedRelease:undefined}),/settlement path/);
    const restored=checkpointTrade(f.trade);
    const sign=(payout:typeof released)=>signPayout(f.wallet,f.seller,f.sellerMember,restored,payout);
    await assert.rejects(signPayout(f.wallet,f.seller,f.sellerMember,restored),/co-signed payout/);
    await assert.rejects(signPayout(f.wallet,f.buyer,f.buyerMember,restored,released),/co-signed payout/);
    await assert.rejects(sign(unsigned),/tapScriptSig|signature/i);
    const ordinary=payoutTemplate(f.wallet,{...f.trade,details:JSON.stringify({...d,renewedRelease:undefined})});
    await assert.rejects(sign({...released,pendingProof:psbtString(ordinary.proof)}),/signing metadata/);
    const signed=await sign(released);
    validatePayoutBundle(restored,signed,payoutTemplate(f.wallet,restored),[participant(restored,"seller").key,d.arbiter]);
    assert.equal(financialPSBT(signed.signedArkTx).id,id);

    const journal=new FinancialJournal(crypto.randomUUID(),f.buyer.recovery);
    const receive=(trade:typeof f.trade)=>preparePeerPayout(f.wallet,f.buyerMember,trade,"owned Bitcoin recovery destination",journal);
    const wrong=renewalConsent(f,"seller","release",{payout:unsigned,renewedRelease:"00".repeat(32)});
    const invalid={...f.trade,details:JSON.stringify({...d,releaseConsent:wrong})};
    await assert.rejects(signPayout(f.wallet,f.seller,f.sellerMember,invalid,released),/settlement path/);
    await assert.rejects(receive(invalid),/settlement path/);
    const partial={...preparation,response:{...preparation.response,finalArkTx:released.signedArkTx}};
    await assert.rejects(receive({...f.trade,details:JSON.stringify({...d,preparation:partial})}),/signature/i);
    assert.equal(await journal.saved(id,"submit"),undefined);
    f.trade.state="completed";
    await assert.rejects(signPayout(f.wallet,f.seller,f.sellerMember,f.trade,released),/co-signed payout/);
    assert.equal(await receive(f.trade),id);
    const submit=await journal.saved(id,"submit"),final=await journal.saved(id,"finalize");
    assert.ok(submit?.stage==="submit");
    assert.equal(submit.payment?.purpose,"recipient-approval");
    assert.deepEqual(parseSubmit(submit.request).inputs.map(i=>[i.txid,i.vout]),d.locks.map(i=>[i.txid,i.vout]));
    const saved=structuredClone(submit.payment);
    assert.ok(saved);
    verifyTradePayment(submit.request,saved);
    const {member:_,...unscoped}=saved;
    assert.throws(()=>verifyTradePayment(submit.request,unscoped as typeof saved),/unsupported instructions/);
    assert.throws(()=>verifyTradePayment(submit.request,{...saved,route:"unrecognized"} as typeof saved),/unsupported instructions/);
    const ambiguous={...saved,takeFunding:id};
    assert.throws(()=>verifyTradePayment(submit.request,ambiguous),/unsupported instructions/);
    const {snapshot,...incomplete}=saved;
    assert.throws(()=>verifyTradePayment(submit.request,incomplete as typeof saved),/unsupported instructions/);
    snapshot.details=JSON.stringify({...details(snapshot),paymentReport:undefined});
    assert.throws(()=>verifyTradePayment(submit.request,saved),/payment report/);
    assert.ok(final?.stage==="finalize");
    assert.deepEqual(final.response,preparation.response);
  }finally{f.close();}
});

test("an approval at any proven renewal can coexist with a refund or dispute only for its buyer",async()=>{
  const f=await tradeCryptoFixture();
  try{
    const journal=new FinancialJournal(f.buyer.accountID,f.buyer.recovery);
    await reportPaymentFixture(f);
    await renewEscrowFixture(f);
    const payout=await signPayout(f.wallet,f.buyer,f.buyerMember,f.trade);
    await journal.preparePayment(withholdCheckpoints(payout),{destination:"fixture",
      member:f.buyerMember,snapshot:checkpointTrade(f.trade),pendingProof:payout.pendingProof,
      checkpointTxs:payout.checkpointTxs,purpose:"recipient-approval",
    });
    const check=()=>requireTradeIdle(journal.operations.values(),f.buyer,f.trade);
    check();
    await renewEscrowFixture(f);
    check();
    assert.throws(()=>requireTradeIdle(journal.operations.values(),f.seller,f.trade),/finish the exact saved/);
    const op=[...journal.operations.values()][0],submit=op.stages.get("submit");
    assert.ok(submit?.stage==="submit"&&submit.payment);
    delete submit.payment.purpose;
    assert.throws(check,/finish the exact saved/);
    submit.payment.purpose="recipient-approval";
    f.data.renewalHistory![0].proof.signature="00".repeat(64);
    f.trade.details=JSON.stringify(f.data);
    assert.throws(check,/coordinator signature/);
    assert.equal(op.status,"uncertain");
  }finally{f.close();}
});
