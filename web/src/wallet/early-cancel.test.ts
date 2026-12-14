import {test} from "node:test";
import assert from "node:assert/strict";
import {earlyCancelFixture} from "../../test/early-cancel-fixture";
import {
  canCancelEarly,lockValue,
  details,
  fundingClosurePlan,
  earlyReturnSummary,
  earlyReturnTrade,
  payouts,
  ownedPayouts,
  checkpointTrade,
  verifyTradeConsent,
  settlementPlan,
  validatePayoutBundle,
  validateDisputeRefresh,
  payoutTemplate,
} from "../trade/model";
import {signDisputeRefresh,signPayout} from "./trade";
import {validatePayment} from "./payment";
import {withholdCheckpoints, financialPSBT, psbtString} from "./psbt";
import "fake-indexeddb/auto";
import {FinancialJournal,financialOperations} from "./financial";
import {RecoveryReplicas,decodeRecovery} from "./recovery";
import {localRecovery} from "./recovery-store";
import {requireTradeIdle} from "./trade-runtime";

// Exercise the production admission owner with actual SDK requests.
// Browser coverage below exercises the complete fresh-restore return.
for(const maker of ["buyer","seller"] as const)for(const binding of ["disjoint","overlap","unknown"] as const)
test(`independent return admission keeps ${binding} pending-input exclusions: ${maker} maker`,async()=>{
 const peer=maker==="buyer"?"seller":"buyer",f=await earlyCancelFixture(maker,peer),member=f[`${maker}Member`];
 const journal=new FinancialJournal(f[maker].accountID,f[maker].recovery,undefined);
 try{
  let plan=settlementPlan(f.cancelled,{outcome:"early_refund",actor:f[`${peer}Member`].actor});
  if(binding==="overlap"){
   const accepted=await f.approve(f.cancelled,maker,f.proposal(f.cancelled,maker));
   plan=settlementPlan(accepted,{outcome:"early_refund",actor:member.actor});
  }
  const d=details(plan),payout=d.released!;
  await journal.preparePayment(withholdCheckpoints(payout),{destination:"fixture",owned:ownedPayouts(plan,maker),trade:{member,snapshot:checkpointTrade(plan),pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs,purpose:binding==="overlap"?undefined:"recipient-approval"}});
  const op=[...journal.operations.values()][0];
  if(binding!=="unknown"){
   const response={arkTxid:op.id,finalArkTx:psbtString(await f.operator.sign(financialPSBT(payout.signedArkTx))),signedCheckpointTxs:await Promise.all(payout.checkpointTxs.map(async cp=>psbtString(await f.operator.sign(financialPSBT(cp)))))};
   await journal.prepare(op.id,{protocol:"arket.market.v1",stage:"finalize",request:{arkTxid:op.id,finalCheckpointTxs:response.signedCheckpointTxs},response});
  }else{
   // A damaged retained binding must not be treated as an empty reservation.
   const submit=op.stages.get("submit");if(submit?.stage==="submit")submit.request.checkpointTxs=[];
  }
  if(binding==="disjoint")requireTradeIdle(journal.operations.values(),f[maker],f.cancelled);
  else assert.throws(()=>requireTradeIdle(journal.operations.values(),f[maker],f.cancelled),/finish the exact saved/);
  assert.equal(journal.operations.get(op.id)?.status,"uncertain");
  assert.equal(journal.operations.size,1,"admission neither clears nor replaces the retained operation");
 }finally{f.close();}
});

for(const maker of ["buyer","seller"] as const)for(const canceller of ["buyer","seller"] as const)for(const paired of [false,true])
test(`early cancellation: ${maker} maker, ${canceller} cancels, paired=${paired}`,async()=>{
 const f=await earlyCancelFixture(maker,canceller,paired);
 try{
  const member=f[`${canceller}Member`],peer=canceller==="buyer"?"seller":"buyer";
  assert.equal(canCancelEarly(f.initial,member.actor),true);
  verifyTradeConsent(checkpointTrade(f.cancelled));
  const dropped=details(f.cancelled);dropped.locks.pop();
  assert.throws(()=>verifyTradeConsent({...f.cancelled,details:JSON.stringify(dropped)}),paired?/original contributions/:/observed take output/);
  const plan=earlyReturnTrade(f.cancelled,member.actor),d=details(plan),outputs=payouts(plan);
  const saleLocked=maker==="buyer"||paired;
  assert.deepEqual(outputs.map(o=>[o.owner,o.amount]),canceller==="buyer"?[["seller",2500n],[undefined,2500n]]:[["buyer",2500n],...(saleLocked?[["seller",100000n]]:[]),[undefined,2500n]]);
  const signed=await signPayout(f.wallet,f[canceller],member,plan,d.released!);
  validatePayoutBundle(plan,signed,payoutTemplate(f.wallet,plan),[d.arbiter,member.actor===d.maker.actor?d.maker.key:d.taker!.key]);
  const payment={destination:"fixture",owned:ownedPayouts(plan,canceller),trade:{member,snapshot:checkpointTrade(plan),pendingProof:signed.pendingProof,checkpointTxs:signed.checkpointTxs}};
  validatePayment(withholdCheckpoints(signed),payment);
  assert.deepEqual(details(plan).locks.map(l=>l.role).sort(),(canceller===maker?["maker_bond"]:["taker_bond"]));
  // The innocent peer can return its own original deposit while the penalty
  // is unobserved. It never signs or spends the cancelling trader's inputs.
  const accepted=await f.approve(f.cancelled,peer,f.proposal(f.cancelled,peer));
  verifyTradeConsent(checkpointTrade(accepted));
  const returned=earlyReturnTrade(accepted,f[`${peer}Member`].actor),back=payouts(returned);
  assert.deepEqual(back.map(o=>[o.owner,o.amount]),[[peer,peer==="buyer"||!saleLocked?5000n:105000n]]);
  const observed=details(accepted);
  const opening=observed.earlyCancellation!.returns[member.actor];
  opening.observed=financialPSBT(opening.payout.signedArkTx).id;
  const peerActor=f[`${peer}Member`].actor;
  assert.equal(earlyReturnSummary(accepted,peerActor,observed)?.observedAmount,2500n);
  const independent=observed.earlyCancellation!.returns[peerActor];
  independent.observed=financialPSBT(independent.payout.signedArkTx).id;
  assert.equal(earlyReturnSummary(accepted,peerActor,observed)?.observedAmount,back[0].amount+2500n);
  await signPayout(f.wallet,f[peer],f[`${peer}Member`],returned,details(returned).released!);
  await assert.rejects(signPayout(f.wallet,f[peer],f[`${peer}Member`],plan,d.released!),/owner/);
  const tampered=structuredClone(d);tampered.earlyCancellation!.consent.command.payload=JSON.stringify({...JSON.parse(tampered.earlyCancellation!.consent.command.payload),previousState:"funded"});
  assert.throws(()=>verifyTradeConsent({...plan,details:JSON.stringify(tampered)}));
  const forged=financialPSBT(signed.signedArkTx);forged.updateOutput(0,{amount:2499n},true);
  assert.throws(()=>validatePayment({...withholdCheckpoints(signed),signedArkTx:Buffer.from(forged.toPSBT()).toString("base64")},payment));
 }finally{f.close();}
});

test("early cancellation requires both matched locks and stops during funding or after readiness",async()=>{
 const f=await earlyCancelFixture("seller","seller",false);
 try{
  const t=f.initial,d=details(t);
  for(const locks of [[d.locks[0]],[d.locks[1]],[d.locks[0],d.locks[0]],d.locks.toReversed()])
   for(const member of [f.buyerMember,f.sellerMember])assert.equal(canCancelEarly(t,member.actor,{...d,locks}),false);
  for(const change of [{funding:{[f.buyerMember.actor]:{operation:"pending",locks:[]}}},{outcome:"pairing"},{paymentReadyAt:1},{payout:f.unsigned}])assert.equal(canCancelEarly({...t,details:JSON.stringify({...d,...change})},f.sellerMember.actor),false);
  assert.equal(canCancelEarly({...t,state:"funded"},f.sellerMember.actor),false);
  assert.equal(canCancelEarly({...t,state:"listed"},f.sellerMember.actor),false);
  assert.equal(canCancelEarly(t,"ff".repeat(32)),false);
 }finally{f.close();}
});

test("an odd deposit gives the extra satoshi to the peer and does not tax principal",async()=>{
 const f=await earlyCancelFixture("seller","seller",true);
 try{
  const trade={...f.initial,principal_sats:"100020",minimum_sats:"100020",maximum_sats:"100020",fiat_minor:"10002",maximum_fiat_minor:"10002",maker_bond_sats:"5001",taker_bond_sats:"5001",maker_fee_sats:"501",taker_fee_sats:"1001"};
  const d={...details(trade),minimumFiat:"10002"};d.locks=d.locks.map(l=>({...l,value:lockValue(trade,d,l.role)}));trade.details=JSON.stringify(d);
  const plan=earlyReturnTrade(trade,f.sellerMember.actor);
  assert.deepEqual(payouts(plan).map(o=>[o.owner,o.amount]),[["buyer",2501n],["seller",100020n],[undefined,2500n]]);
 }finally{f.close();}
});

test("only an observed exact early return retires the interrupted buyer approval, including restore",async()=>{
 const f=await earlyCancelFixture("seller","seller",true),replicas=new RecoveryReplicas(["ws://127.0.0.1:1","ws://127.0.0.1:2"]),account=crypto.randomUUID();
 try{
  const journal=new FinancialJournal(account,f.buyer.recovery,replicas),member=f.buyerMember;
  const original={destination:"fixture",owned:ownedPayouts(f.initial,"buyer"),trade:{member,snapshot:checkpointTrade(f.initial),pendingProof:f.early.pendingProof,checkpointTxs:f.early.checkpointTxs,purpose:"recipient-approval" as const}};
  const oldID=financialPSBT(f.early.signedArkTx).id;
  await journal.preparePayment(withholdCheckpoints(f.early),original);
  const accepted=await f.approve(f.cancelled,"buyer",f.proposal(f.cancelled,"buyer")),plan=earlyReturnTrade(accepted,member.actor);
  const payout=await signPayout(f.wallet,f.buyer,member,plan,details(plan).released!),id=financialPSBT(payout.signedArkTx).id;
  await journal.preparePayment(withholdCheckpoints(payout),{destination:"fixture",owned:ownedPayouts(plan,"buyer"),trade:{member,snapshot:checkpointTrade(plan),pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs}});
  await assert.rejects(journal.prepare(oldID,{stage:"superseded",replacement:id}),/exact observed/);
  const response={arkTxid:id,finalArkTx:psbtString(await f.operator.sign(financialPSBT(payout.signedArkTx))),signedCheckpointTxs:await Promise.all(payout.checkpointTxs.map(async cp=>psbtString(await f.operator.sign(financialPSBT(cp)))))};
  await journal.prepare(id,{protocol:"arket.market.v1",stage:"finalize",request:{arkTxid:id,finalCheckpointTxs:response.signedCheckpointTxs},response});
  await journal.reconcile(async()=>false);assert.equal(journal.operations.get(oldID)?.status,"uncertain");
  await journal.prepare(id,{stage:"observed",arkTxid:id});
  await journal.reconcile(async()=>false);assert.equal(journal.operations.get(oldID)?.status,"superseded");
  const rows=await localRecovery(account),restored=financialOperations(new Map(rows.map(row=>[row.entity,{...row,record:decodeRecovery(f.buyer.recovery,row.event,row.parts)}])));
  assert.equal(restored.find(op=>op.id===oldID)?.status,"superseded");
  assert.equal(restored.find(op=>op.id===id)?.status,"observed");
  assert.equal(restored.find(op=>op.id===oldID)?.backupPending,true);
  assert.equal(restored.find(op=>op.id===id)?.backupPending,true);
  // Removing the exact replacement's observed receipt cannot release the
  // old reservation on restore, even though the cancellation is authenticated.
  assert.throws(()=>financialOperations(new Map(rows.filter(row=>row.entity!==`financial:${id}:observed`).map(row=>[row.entity,{...row,record:decodeRecovery(f.buyer.recovery,row.event,row.parts)}]))),/exact observed/);
 }finally{replicas.close();f.close();}
});


for(const maker of ["buyer","seller"] as const)
test(`swept timeout returns the taker's full contribution with a ${maker} maker`,async()=>{
 const taker=maker==="buyer"?"seller":"buyer",f=await earlyCancelFixture(maker,taker,false);
 try{
  const d=details(f.initial),member=f[`${taker}Member`],deadline=d.fundingDeadline!*1000;
  assert.equal(fundingClosurePlan(f.initial,member.actor,deadline-1),undefined);
  assert.equal(fundingClosurePlan(f.initial,f.initial.maker,deadline),undefined);
  const plan=fundingClosurePlan(f.initial,member.actor,deadline)!;
  assert.deepEqual(plan.locks,[d.locks[1]]);
  const refresh=await signDisputeRefresh(f[taker],member,plan);
  const proof=financialPSBT(refresh.proof);
  assert.equal(proof.outputsLength,1);
  assert.equal(proof.getOutput(0).amount,BigInt(d.locks[1].value));
  const consent=f.signed(taker,"cancel_early",{generation:d.generation,previousState:"matched",locks:d.locks,makerTimeout:true,refresh});
  const saved={...plan.details,makerTimeout:undefined,earlyCancellation:{consent,makerTimeout:true as const,returns:{}}};
  validateDisputeRefresh(plan.trade,saved,plan.locks,member.actor,refresh);
  assert.throws(()=>validateDisputeRefresh(plan.trade,{...saved,earlyCancellation:{consent,returns:{}}},plan.locks,member.actor,refresh));
  assert.throws(()=>validateDisputeRefresh(plan.trade,{...saved,makerBondPaired:true},plan.locks,member.actor,refresh));
 }finally{f.close();}
});

for(const peer of ["buyer","seller"] as const)
test(`swept independent return verifies after reload for the unpaired ${peer} maker`,async()=>{
 const canceller=peer==="buyer"?"seller":"buyer";
 const f=await earlyCancelFixture(peer,canceller,false);
 try{
  const member=f[`${peer}Member`],plan=settlementPlan(f.cancelled,{outcome:"early_refund",actor:member.actor});
  const refresh=await signDisputeRefresh(f[peer],member,plan);
  const proof=financialPSBT(refresh.proof);
  assert.equal(proof.inputsLength,plan.locks.length+1);
  assert.equal(proof.outputsLength,1);
  assert.equal(proof.getOutput(0).amount,plan.locks.reduce((sum,l)=>sum+BigInt(l.value),0n));
  const d=details(f.cancelled);
  const payload={generation:d.generation,locks:d.locks,refresh};
  const consent=f.signed(peer,"return_cancelled",payload,f.cancelled.revision);
  const leg=d.earlyCancellation!.returns[member.actor]={batch:true,consent,payout:{signedArkTx:"",pendingProof:"",checkpointTxs:[]}};
  const restored=()=>({...f.cancelled,details:JSON.stringify(d)});
  verifyTradeConsent(restored(),undefined,{wallet:f.wallet});
  assert.equal(settlementPlan(restored(),{outcome:"early_refund",actor:member.actor}).details.released,undefined);
  const wrong=financialPSBT(refresh.proof);
  wrong.updateOutput(0,{amount:proof.getOutput(0).amount!-1n},true);
  leg.consent=f.signed(peer,"return_cancelled",{...payload,refresh:{...refresh,proof:psbtString(wrong)}},f.cancelled.revision);
  assert.throws(()=>verifyTradeConsent(restored()),/proof differs/);
 }finally{f.close();}
});
