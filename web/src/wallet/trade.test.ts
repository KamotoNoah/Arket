import "fake-indexeddb/auto";
import {test} from "node:test";
import {FinancialJournal,resumeFinancial} from "./financial";
import assert from "node:assert/strict";
import {paidTradeFixture,preparedPayoutFixture,tradeCryptoFixture,withdrawalCryptoFixture,refundCryptoFixture} from "../../test/trade-fixture";
import {
  validatePayoutBundle,
  verifyPayoutPreparation,
  payoutTemplate,
  verifyReleaseConsent,
  releaseApproval,
  checkpointTrade,
  details,
  payouts,
  payoutAmounts,
  validateTradePolicy,
  selectTradeAmount,
  fundingTarget,
  settlementPlan,
  verifyRefundConsent,
  verifyTradePayment,
} from "../trade/model";
import {signPayout} from "./trade";
import {psbtString, financialPSBT, parseSubmit, verifySubmissionResponse, withholdCheckpoints} from "./psbt";
import {MultisigTapscript,verifyTapscriptSignatures,combineTapscriptSigs} from "@arkade-os/sdk";
import {hex} from "../protocol";

test("payout preparation requires all final Ark signers and independently completed checkpoints",async()=>{
  const f=await paidTradeFixture();
  try{
    const {preparation}=await preparedPayoutFixture(f),{response}=preparation;
    const verify=(finalArkTx:string)=>verifyPayoutPreparation(f.wallet,f.trade,{...preparation,response:{...response,finalArkTx}});
    verify(response.finalArkTx);
    for(const [i,onlyOperator] of [[0,true],[1,false]] as const){
      const tx=financialPSBT(response.finalArkTx);
      const shares=tx.getInput(i).tapScriptSig!.filter(([key])=>(hex(key.pubKey)===f.data.operator)===onlyOperator);
      assert.ok(shares.length);
      tx.updateInput(i,{tapScriptSig:undefined},true);
      tx.updateInput(i,{tapScriptSig:shares},true);
      assert.equal(tx.id,response.arkTxid);
      assert.throws(()=>verify(psbtString(tx)),/Missing signatures from/);
    }
    // The operator's partial checkpoints are valid in its reply only.
    assert.throws(()=>verifyPayoutPreparation(f.wallet,f.trade,{response,checkpoints:response.signedCheckpointTxs}),/Missing signatures from/);
  }finally{f.close();}
});

test("range funding keeps the maximum maker bond separate from the selected taker bond",async()=>{
 const f=await tradeCryptoFixture("buyer");try{
  const selected=selectTradeAmount({...f.trade,details:JSON.stringify({...f.data,locks:f.data.locks.filter(lock=>lock.role==="maker_bond").map(lock=>({...lock,value:10000}))}),minimum_sats:"100000",maximum_sats:"200000",maximum_fiat_minor:"20000",maker_bond_sats:"10000"},"12346");
  const target=fundingTarget({...selected,state:"listed"},f.sellerMember.actor);
  assert.deepEqual([target.binding.role,target.value,target.vout],["taker_bond",129633,0]);
  assert.equal(selected.maker_bond_sats,"10000");
  assert.throws(()=>fundingTarget({...selected,state:"listed"},f.buyerMember.actor),/unavailable/);
  assert.throws(()=>fundingTarget({...f.trade,state:"listed"},f.sellerMember.actor),/already locked/);
 }finally{f.close();}
});

for(const role of ["buyer","seller"] as const)test(`cooperative ${role}-maker refund needs both exact consents and returns full principal/bonds without fees`,async()=>{
  const f=await refundCryptoFixture(role);try{
    const refunds=payouts(f.trade);assert.deepEqual(refunds.map(out=>out.amount),[5000n,105000n]);
    const approved={signedArkTx:psbtString(await f.arbiter.sign(financialPSBT(f.early.signedArkTx))),
      checkpointTxs:await Promise.all(f.early.checkpointTxs.map(async raw=>psbtString(await f.arbiter.sign(financialPSBT(raw))))),
      pendingProof:psbtString(await f.arbiter.sign(financialPSBT(f.early.pendingProof)))};
    const full=await signPayout(f.wallet,f.seller,f.sellerMember,f.trade,approved);
    validatePayoutBundle(f.trade,full,f.template,[f.data.maker.key,f.data.taker!.key,f.data.arbiter]);
    verifyTradePayment(withholdCheckpoints(full),{destination:"fixture",member:f.sellerMember,snapshot:checkpointTrade(f.trade),pendingProof:full.pendingProof,checkpointTxs:full.checkpointTxs});
    const saved=f.data.refundConsent;
    delete f.data.refundConsent;f.trade.details=JSON.stringify(f.data);
    assert.throws(()=>verifyRefundConsent(f.trade,full),/consent/);
    await assert.rejects(signPayout(f.wallet,f.seller,f.sellerMember,f.trade,approved),/consent/);
    f.data.refundConsent={...saved!,signature:"00".repeat(64)};f.trade.details=JSON.stringify(f.data);
    assert.throws(()=>verifyRefundConsent(f.trade,full),/consent/);
    f.data.refundConsent=saved;f.trade.details=JSON.stringify(f.data);
    const altered=financialPSBT(full.signedArkTx);altered.updateOutput(1,{amount:109999n},true);
    assert.throws(()=>verifyRefundConsent(f.trade,{...full,signedArkTx:psbtString(altered)}),/differs/);
  }finally{f.close();}
});

for(const [role,roles,amounts] of [
  ["buyer",["maker_bond","taker_bond"],[5000n,105000n]],
  ["seller",["maker_bond","taker_bond"],[5000n,5000n]],
] as const)test(`unpaired ${role}-maker refund returns only ${roles.join("+")} with both exact consents`,async()=>{
  const f=await refundCryptoFixture(role,undefined,[...roles]);try{
    assert.deepEqual(payouts(f.trade).map(out=>out.amount),amounts);
    const approved={signedArkTx:psbtString(await f.arbiter.sign(financialPSBT(f.early.signedArkTx))),
      checkpointTxs:await Promise.all(f.early.checkpointTxs.map(async cp=>psbtString(await f.arbiter.sign(financialPSBT(cp))))),
      pendingProof:psbtString(await f.arbiter.sign(financialPSBT(f.early.pendingProof)))};
    const full=await signPayout(f.wallet,f.seller,f.sellerMember,f.trade,approved);
    validatePayoutBundle(f.trade,full,f.template,[f.data.maker.key,f.data.taker!.key,f.data.arbiter]);
    for(const member of [f.buyerMember,f.sellerMember]){
      const payment={destination:"fixture",member,snapshot:checkpointTrade(f.trade),pendingProof:full.pendingProof,checkpointTxs:full.checkpointTxs};
      verifyTradePayment(withholdCheckpoints(full),payment);
      const forged={...payment,owned:[99]};
      assert.throws(()=>verifyTradePayment(withholdCheckpoints(full),forged),/unsupported instructions/);
    }
    const before=f.trade.details;
    f.trade.details=JSON.stringify({...f.data,refundConsent:undefined});
    assert.throws(()=>verifyRefundConsent(f.trade,full),/consent/);
    f.trade.details=before;
    const altered=financialPSBT(full.signedArkTx);altered.updateOutput(0,{amount:amounts[0]-1n},true);
    assert.throws(()=>verifyRefundConsent(f.trade,{...full,signedArkTx:psbtString(altered)}),/differs/);
    f.data.locks[0].value--;f.trade.details=JSON.stringify(f.data);
    assert.throws(()=>payouts(f.trade),/contributions/);
  }finally{f.close();}
});

for(const role of ["buyer","seller"] as const)test(`SDK ${role}-maker trade binds both escrows, exact fees/payouts and SIGHASH_ALL pending proofs`,async()=>{
  const f=await paidTradeFixture(role);try{
    validatePayoutBundle(f.trade,f.early,f.template,[f.data.maker.actor===f.buyerMember.actor?f.data.maker.key:f.data.taker!.key]);
    const approval=f.data.releaseConsent!.command.payload;
    assert.deepEqual(JSON.parse(approval),releaseApproval(f.early));
    assert.ok(approval.length<200&&approval.length*30<JSON.stringify({payout:f.early}).length);
    for(const changed of [
      {...f.early,checkpointTxs:[...f.early.checkpointTxs].reverse()},
      {...f.early,pendingProof:f.early.signedArkTx},
    ])assert.throws(()=>verifyReleaseConsent(f.trade,changed),/exact authorization/);
    const delayed=f.template.arkTx.clone();
    delayed.updateInput(1,{sequence:10});
    const changedAnchor=f.template.arkTx.clone();
    changedAnchor.updateOutput(3,{amount:1n});
    for(const signedArkTx of [f.early.checkpointTxs[0],psbtString(delayed),psbtString(changedAnchor)])
      assert.throws(()=>releaseApproval({...f.early,signedArkTx}),/release policy/);
    const consent=f.trade.details;
    f.trade.details=JSON.stringify({...f.data,releaseConsent:undefined});
    await assert.rejects(signPayout(f.wallet,f.seller,f.sellerMember,f.trade,f.early),/seller release authorization/);
    f.trade.details=JSON.stringify({...f.data,releaseConsent:{...f.data.releaseConsent,signature:"00".repeat(64)}});
    assert.throws(()=>verifyReleaseConsent(f.trade,f.early),/seller release authorization/);
    f.trade.details=consent;
    const seller=await signPayout(f.wallet,f.seller,f.sellerMember,f.trade,f.early);
    const complete={signedArkTx:psbtString(await f.arbiter.sign(financialPSBT(seller.signedArkTx))),
      checkpointTxs:await Promise.all(seller.checkpointTxs.map(async cp=>psbtString(await f.arbiter.sign(financialPSBT(cp))))),
      pendingProof:psbtString(await f.arbiter.sign(financialPSBT(seller.pendingProof)))};
    const required=[f.data.maker.key,f.data.taker!.key,f.data.arbiter];validatePayoutBundle(f.trade,complete,f.template,required);
    const withheld=withholdCheckpoints(complete);
    assert.deepEqual(Object.keys(withheld),["signedArkTx","checkpointTxs"]);
    const payment={destination:"fixture",member:f.buyerMember,snapshot:f.trade,pendingProof:complete.pendingProof,checkpointTxs:complete.checkpointTxs};
    const verified=verifyTradePayment(withheld,payment);
    assert.deepEqual(verified.bundle,complete);
    assert.equal(verified.tx.id,f.template.arkTx.id);
    assert.throws(()=>verifyTradePayment(complete,payment),/unsigned request/);
    for(const checkpointTxs of [undefined,[]])assert.throws(()=>verifyTradePayment(withheld,
      {...payment,checkpointTxs:checkpointTxs as string[]}),/checkpoint shares are missing/);
    for(const checkpointTxs of [[...complete.checkpointTxs].reverse(),complete.checkpointTxs.slice(1)])
      assert.throws(()=>verifyTradePayment(withheld,{...payment,checkpointTxs}),/unsigned request/);
    assert.equal(withheld.checkpointTxs.length,2);
    const requiredByCheckpoint=new Map<string,string[]>();
    for(let i=0;i<2;i++){
      const initial=financialPSBT(withheld.checkpointTxs[i]);assert.equal(initial.getInput(0).tapScriptSig,undefined);
      const server=await f.operator.sign(initial),leaf=server.getInput(0).tapLeafScript![0][1].slice(0,-1);
      const signers=MultisigTapscript.decode(leaf).params.pubkeys.map(hex);
      requiredByCheckpoint.set(initial.id,signers);
      assert.throws(()=>verifyTapscriptSignatures(server,0,signers),/Missing signatures from/);
      // Live operators normalize PSBT maps. Retained client signatures remain
      // valid; merging unrelated signing metadata must not block finalization.
      const shares=financialPSBT(complete.checkpointTxs[i]);
      const key=await f.operator.compressedPublicKey();
      server.updateInput(0,{bip32Derivation:[[key,{fingerprint:1,path:[]}]]},true);
      shares.updateInput(0,{bip32Derivation:[[key,{fingerprint:2,path:[]}]]},true);
      assert.throws(()=>server.clone().combine(shares));
      const combined=combineTapscriptSigs(shares,server);
      verifyTapscriptSignatures(combined,0,signers);assert.equal(combined.id,initial.id);
    }
    assert.deepEqual(payouts(f.trade).slice(0,2).map(out=>out.owner),["buyer","seller"]);
    for(const member of [f.buyerMember,f.sellerMember])verifyTradePayment(withheld,{destination:"fixture independent destination",member,snapshot:f.trade,pendingProof:complete.pendingProof,checkpointTxs:complete.checkpointTxs});
    const compact=checkpointTrade({...f.trade,details:JSON.stringify({...f.data,materials:{peer:"unneeded encrypted graph".repeat(10000)},payout:f.early})});
    assert.equal(JSON.parse(compact.details!).materials,undefined);assert.equal(details(compact).payout,undefined);
    verifyTradePayment(withheld,{...payment,snapshot:compact});
    assert.equal(details(compact).makerConsent.signature,f.data.makerConsent.signature);
    const response={arkTxid:f.template.arkTx.id,finalArkTx:psbtString(await f.operator.sign(financialPSBT(complete.signedArkTx))),
      signedCheckpointTxs:await Promise.all(complete.checkpointTxs.map(async cp=>psbtString(await f.operator.sign(financialPSBT(cp)))))};
    const checked=parseSubmit(complete);
    verifySubmissionResponse(checked,response,f.data.operator);
    verifySubmissionResponse(checked,{...response,signedCheckpointTxs:[...response.signedCheckpointTxs].reverse()},f.data.operator);
    const journal=new FinancialJournal(crypto.randomUUID(),f.seller.recovery);
    await journal.preparePayment(withheld,{...payment,member:f.sellerMember});
    const reversed=await Promise.all([...withheld.checkpointTxs].reverse().map(async cp=>psbtString(await f.operator.sign(financialPSBT(cp)))));
    let final:string[]=[];
    await resumeFinancial(await journal.phase(response.arkTxid,"submit"),{
      submitTx:async(signedArkTx,checkpointTxs)=>{
        assert.deepEqual({signedArkTx,checkpointTxs},withheld);
        return {...response,signedCheckpointTxs:reversed};
      },
      finalizeTx:async(id,cps)=>{assert.equal(id,response.arkTxid);final=cps;},
    },f.data.operator,async()=>assert.fail("A payout must reuse its signed checkpoint shares."));
    assert.deepEqual(final.map(cp=>financialPSBT(cp).id),reversed.map(cp=>financialPSBT(cp).id));
    for(const cp of final.map(financialPSBT)){
      const signers=requiredByCheckpoint.get(cp.id);
      assert.ok(signers);
      verifyTapscriptSignatures(cp,0,signers);
    }
    for(const checkpoints of [response.signedCheckpointTxs.slice(1),[...response.signedCheckpointTxs,response.signedCheckpointTxs[0]],
      [response.signedCheckpointTxs[0],response.signedCheckpointTxs[0]]])
      assert.throws(()=>verifySubmissionResponse(checked,{...response,signedCheckpointTxs:checkpoints},f.data.operator));
    const unexpected=financialPSBT(response.signedCheckpointTxs[0]);unexpected.updateOutput(0,{amount:unexpected.getOutput(0).amount!+1n},true);
    assert.throws(()=>verifySubmissionResponse(checked,{...response,signedCheckpointTxs:[psbtString(unexpected),...response.signedCheckpointTxs.slice(1)]},f.data.operator));
    const altered=financialPSBT(complete.signedArkTx);altered.updateOutput(0,{amount:altered.getOutput(0).amount!-1n},true);altered.updateOutput(2,{amount:altered.getOutput(2).amount!+1n},true);
    assert.throws(()=>validatePayoutBundle(f.trade,{...complete,signedArkTx:psbtString(altered)},f.template,required),/approved template/);
    assert.throws(()=>verifyTradePayment({...withheld,signedArkTx:psbtString(altered)},payment),/allocation/);
    assert.throws(()=>verifyTradePayment(withheld,{...payment,snapshot:{...f.trade,maker_fee_sats:"5000"}}),/fee policy/);
    assert.throws(()=>verifyReleaseConsent(f.trade,{...complete,signedArkTx:psbtString(altered)}),/seller's exact authorization/);
    const metadata=financialPSBT(complete.checkpointTxs[0]),utxo=metadata.getInput(0).witnessUtxo!;
    metadata.updateInput(0,{witnessUtxo:{...utxo,amount:utxo.amount+1n}},true);
    assert.equal(metadata.id,f.template.checkpoints[0].id);
    assert.throws(()=>validatePayoutBundle(f.trade,{...complete,checkpointTxs:[psbtString(metadata),...complete.checkpointTxs.slice(1)]},f.template,required),/signing metadata/);
    await assert.rejects(signPayout(f.wallet,f.seller,f.sellerMember,f.trade,
      {...f.early,checkpointTxs:[psbtString(metadata),...f.early.checkpointTxs.slice(1)]}),/signing metadata/);
    for(const field of ["signedArkTx","checkpointTxs","pendingProof"] as const){
      const raw=field==="checkpointTxs"?f.early.checkpointTxs[0]:f.early[field];
      const changed=financialPSBT(raw),id=changed.id;
      changed.updateInput(field==="pendingProof"?1:0,{sighashType:0x83},true);
      assert.equal(changed.id,id);
      const tampered={...f.early,[field]:field==="checkpointTxs"?[psbtString(changed),...f.early.checkpointTxs.slice(1)]:psbtString(changed)};
      assert.throws(()=>validatePayoutBundle(f.trade,tampered,f.template,[]),/signing metadata/);
      await assert.rejects(signPayout(f.wallet,f.seller,f.sellerMember,f.trade,tampered),/signing metadata/);
    }
  }finally{f.close();}
});

for(const role of ["buyer","seller"] as const)test(`unmatched ${role}-maker withdrawal binds only its full bond, saved consent and exact wallet`,async()=>{
  const f=await withdrawalCryptoFixture(role);
  try{
    for(const cp of f.unsigned.checkpointTxs)assert.equal(financialPSBT(cp).getInput(0).tapScriptSig,undefined);
    const released={signedArkTx:psbtString(await f.arbiter.sign(financialPSBT(f.unsigned.signedArkTx))),
      checkpointTxs:await Promise.all(f.unsigned.checkpointTxs.map(async cp=>psbtString(await f.arbiter.sign(financialPSBT(cp))))),
      pendingProof:psbtString(await f.arbiter.sign(financialPSBT(f.unsigned.pendingProof)))};
    f.trade.state="withdrawing";f.data.releaseConsent=f.consent;f.trade.details=JSON.stringify(f.data);
    const payout=await signPayout(f.wallet,f.maker,f.member,f.trade,released);
    validatePayoutBundle(f.trade,payout,payoutTemplate(f.wallet,f.trade),[f.data.maker.key,f.data.arbiter]);
    const payment={destination:"fixture",member:f.member,snapshot:checkpointTrade(f.trade),pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs};
    const request=withholdCheckpoints(payout);verifyTradePayment(request,payment);
    assert.equal(financialPSBT(request.signedArkTx).getOutput(0).amount,5000n);
    for(const changed of [{...f.trade,taker:"another-person"},{...f.trade,state:"matched" as const},
      {...f.trade,details:JSON.stringify({...f.data,locks:[{...f.data.locks[0],role:"principal"}]})}])assert.throws(()=>payouts(changed));
    const altered=financialPSBT(request.signedArkTx);altered.updateOutput(0,{amount:9999n},true);
    assert.throws(()=>verifyTradePayment({...request,signedArkTx:psbtString(altered)},payment),/exact maker bond/);
    const metadata=financialPSBT(payout.checkpointTxs[0]),utxo=metadata.getInput(0).witnessUtxo!;
    metadata.updateInput(0,{witnessUtxo:{...utxo,amount:9999n}},true);
    assert.throws(()=>validatePayoutBundle(f.trade,{...payout,checkpointTxs:[psbtString(metadata)]},payoutTemplate(f.wallet,f.trade),[f.data.maker.key]),/signing metadata/);
    f.data.releaseConsent={...f.consent,signature:"00".repeat(64)};f.trade.details=JSON.stringify(f.data);
    await assert.rejects(signPayout(f.wallet,f.maker,f.member,f.trade,released),/withdrawal authorization/);
  }finally{f.close();}
});

test("SettlementPlan reuses parsed terms across template construction, signing and bundle validation without re-parsing trade.details",async()=>{
  const f=await paidTradeFixture("buyer");
  try{
    let detailReads=0;
    const rawDetails=f.trade.details!;
    const instrumented=Object.defineProperty({...f.trade},"details",{
      enumerable:true,
      get(){detailReads++;return rawDetails;},
    });
    const plan=settlementPlan(instrumented);
    assert.equal(detailReads,1);
    const amounts=payoutAmounts(plan);
    const outputs=payouts(plan);
    const template=payoutTemplate(f.wallet,plan);
    const seller=await signPayout(f.wallet,f.seller,f.sellerMember,plan,f.early);
    validatePayoutBundle(plan,seller,template,[f.data.maker.key,f.data.taker!.key]);
    verifyReleaseConsent(plan,f.early);
    assert.equal(amounts.length,3);
    assert.equal(outputs.length,3);
    assert.equal(detailReads,1,"SettlementPlan operations must not re-parse trade.details");
  }finally{f.close();}
});

// Regression: a 16,881-sat trade's release was refused by the Ark provider
// (AMOUNT_TOO_LOW 254 < 330) because the coordinator's fee output was sub-dust.
test("no accepted trade can produce a sub-dust coordinator fee output",async()=>{
  const f=await tradeCryptoFixture("seller");
  try{
    // The fixture rate is 100,000 USD/BTC: 22,000 sats is 2,200 cents.
    // The offer floor itself is refused; a wider legal offer refuses a smaller pick.
    assert.throws(()=>validateTradePolicy({...f.trade,minimum_sats:"21999",details:JSON.stringify({...f.data,minimumFiat:"2199"})}),/policy differs/);
    const legal={...f.trade,principal_sats:"22000",fiat_minor:"2200",minimum_sats:"22000",maximum_sats:"22000",maximum_fiat_minor:"2200",maker_bond_sats:"1100",taker_bond_sats:"1100",maker_fee_sats:"110",taker_fee_sats:"220",
      details:JSON.stringify({...f.data,minimumFiat:"2200"})};
    for(const value of ["2199","1000","150"])assert.throws(()=>selectTradeAmount(legal,value));
    const coordinator=(fiat:string)=>payoutAmounts(selectTradeAmount(legal,fiat)).find(row=>row.owner==="coordinator")!;
    assert.equal(coordinator("2200").amount,330n);
    assert.throws(()=>selectTradeAmount(legal,"2201"));
  }finally{f.close();}
});
