import 'fake-indexeddb/auto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {paidTradeFixture,signDirectFixture,refundCryptoFixture,disputeCryptoFixture,ruleFixture,preparedPayoutFixture} from '../../test/trade-fixture';
import {contributionRoles} from '../trade/terms';
import {
  checkpointTrade,
  details,
  tradeCommandBytes,
  verifyTradeConsent,
  verifyPayoutPreparation,
} from "../trade/model";
import {FinancialJournal} from "./financial";
import {financialPSBT, parseSubmit, withholdCheckpoints} from "./psbt";
import {preparePeerPayout, recoverRecipientPayouts, recipientRecoveryRequired} from "./trade";
import {recoveryDigest,RecoveryReplicas} from './recovery';
import {RecoveryOutbox} from './recovery-outbox';
import {recoveryRecord,saveRecovery} from './recovery-store';
import {coordinatorRecovery,coordinatorRecoveryBytes,restoreCoordinatorHistory} from './coordinator-recovery';
import {sha256} from '@noble/hashes/sha2.js';
import {hex} from '../protocol';
import {signTrade} from './keys';

type Fixture=Awaited<ReturnType<typeof paidTradeFixture>>;
async function approval(f:Fixture,journal:FinancialJournal){
 return journal.preparePayment(withholdCheckpoints(f.early),
  {destination:'owned Bitcoin recovery destination',member:f.buyerMember,snapshot:checkpointTrade(f.trade),pendingProof:f.early.pendingProof,checkpointTxs:f.early.checkpointTxs,purpose:'recipient-approval'});
}
test('committing a buyer approval wakes the backup outbox once without waiting for a relay',async t=>{
 const f=await paidTradeFixture();
 const replicas=new RecoveryReplicas(["ws://127.0.0.1:1","ws://127.0.0.1:2"],f.buyer.recovery);
 const outbox=new RecoveryOutbox(f.buyer.accountID,replicas,undefined,undefined,()=>{});
 const wake=t.mock.method(outbox,"wake",()=>{});
 const journal=new FinancialJournal(f.buyer.accountID,f.buyer.recovery);
 try{
  const saved=await approval(f,journal);
  assert.equal(wake.mock.callCount(),1);
  const pending=await recoveryRecord(f.buyer.accountID,saved.entity);
  assert.equal(pending?.event.id,saved.event.id);
  assert.equal(pending?.pending,1);
  assert.equal(pending?.background,1);
 }finally{outbox.close();replicas.close();f.close();}
});
for(const maker of ['buyer','seller'] as const)test(`completed release recovers the original recipient phase through coordinator restore: ${maker} maker`,async()=>{
 const f=await paidTradeFixture(maker),original=new FinancialJournal(f.buyer.accountID,f.buyer.recovery);
 try{
  const saved=await approval(f,original),id=financialPSBT(f.early.signedArkTx).id;
  const envelope=coordinatorRecovery(f.buyer,f.data.arbiter,{trade_id:f.trade.id,generation:f.data.generation,operation_id:id,phase:'submit',request_digest:recoveryDigest({signedArkTx:f.early.signedArkTx,checkpointTxs:withholdCheckpoints(f.early).checkpointTxs})},saved);
  const receipt=hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(envelope))));
  const restored={...f.buyer,accountID:crypto.randomUUID()},journal=new FinancialJournal(restored.accountID,restored.recovery);
  await restoreCoordinatorHistory(restored,f.data.arbiter,async after=>({account:restored.coordinationPublicKey,network:"mutinynet",coordinator:"arket-local-v1",authority:f.data.arbiter,head:"01".repeat(32),complete:true,records:after?[]:[{recovery:envelope,signature:receipt}],cursor:'01'.repeat(32)}),()=>{},async()=>{},async op=>{journal.operations.set(op.id,op);});
  assert.equal(await journal.saved(id,'finalize'),undefined);
  const result=await preparedPayoutFixture(f);
  const {details:_,...row}=f.trade;
  const summary={...row,recipient_recovery:{generation:f.data.generation,recipients:{[f.buyerMember.actor]:[id]}}};
  assert.equal(await recipientRecoveryRequired(f.buyerMember,summary,journal),true);
  // The fixture wallet exposes construction state only: no signer, provider
  // submission or original peer session is available to recipient recovery.
  assert.equal('identity' in f.wallet,false);
  let observations=0, destinations=0;
  const recover=(target:FinancialJournal)=>recoverRecipientPayouts(f.wallet,f.trade,f.buyerMember.actor,target,{
    member:async()=>f.buyerMember,
    destination:async()=>{destinations++;return 'owned Bitcoin recovery destination';},
    observe:async operation=>{
      assert.equal(operation,id);observations++;
      await target.observe(id,async(request,response)=>{assert.equal(financialPSBT(request.signedArkTx).id,response.arkTxid);return true;});
    },
    current:()=>{},
  });
  await recover(journal);
  const final=await journal.saved(id,'finalize');assert.equal(final?.stage,'finalize');
  if(final?.stage==='finalize'){assert.deepEqual(final.response,result.preparation.response);assert.deepEqual(final.request.finalCheckpointTxs,result.preparation.checkpoints);}
  assert.equal(await recipientRecoveryRequired(f.buyerMember,summary,journal),false);
  await assert.rejects(recipientRecoveryRequired({...f.buyerMember,generation:crypto.randomUUID()},summary,journal),/generation/);
  assert.equal(journal.operations.get(id)?.status,'observed');
  const retained=await recoveryRecord(restored.accountID,`financial:${id}:finalize`);
  assert.ok(retained);
  await recover(new FinancialJournal(restored.accountID,restored.recovery));
  assert.equal(destinations,1);
  assert.equal(observations,1);
  assert.equal((await recoveryRecord(restored.accountID,retained.entity))?.event.id,retained.event.id);
 }finally{f.close();}
});
for(const outcome of ['refund','dispute'] as const)test(`an absent recipient imports accepted ${outcome} material without a new authorization`,async()=>{
 const f=outcome==='refund'?await refundCryptoFixture('seller'):await disputeCryptoFixture('seller','seller');
 try{
  if(outcome==='dispute')await ruleFixture(f,contributionRoles.map(role=>({role,buyerBps:5000,sellerBps:5000,arbiterBps:0})),'either','seller');
  const {id}=await preparedPayoutFixture(f),journal=new FinancialJournal(crypto.randomUUID(),f.buyer.recovery);
  await preparePeerPayout(f.wallet,f.buyerMember,f.trade,'owned Bitcoin recovery destination',journal);
  const submit=await journal.saved(id,'submit');assert.equal(submit?.stage,'submit');
  if(submit?.stage==='submit'){assert.equal(submit.payment?.purpose,'recipient-approval');assert.deepEqual(parseSubmit(submit.request).inputs.map(i=>i.txid),details(f.trade).locks.map(i=>i.txid));}
  assert.equal((await journal.saved(id,'finalize'))?.stage,'finalize');
 }finally{f.close();}
});
test('recipient recovery rejects missing, conflicting, wrong-recipient and changed-generation material',async()=>{
 const f=await paidTradeFixture(),journal=new FinancialJournal(f.buyer.accountID,f.buyer.recovery);
 try{
  await approval(f,journal);const {id,preparation}=await preparedPayoutFixture(f),copy=()=>structuredClone(f.trade);
  const bad=copy();bad.details=JSON.stringify({...details(bad),preparation:{...preparation,response:{...preparation.response,arkTxid:'ff'.repeat(32)}}});
  await assert.rejects(preparePeerPayout(f.wallet,f.buyerMember,bad,'own',journal));
  const unsigned=withholdCheckpoints(details(f.trade).released!).checkpointTxs;
  bad.details=JSON.stringify({...details(f.trade),preparation:{...preparation,response:{...preparation.response,signedCheckpointTxs:unsigned}}});
  await assert.rejects(preparePeerPayout(f.wallet,f.buyerMember,bad,'own',journal),/missing tapScriptSig/);
  assert.equal(await journal.saved(id,"finalize"),undefined);
  await assert.rejects(preparePeerPayout(f.wallet,{...f.buyerMember,generation:crypto.randomUUID()},f.trade,'own',journal),/recipient or generation/);
  await assert.rejects(preparePeerPayout(f.wallet,{...f.buyerMember,address:f.sellerMember.address},f.trade,'own',journal),/recipient or generation/);
  const missing=new FinancialJournal(crypto.randomUUID(),f.buyer.recovery);
  await assert.rejects(preparePeerPayout(f.wallet,f.buyerMember,f.trade,'own',missing),/saved buyer authorization/);
  verifyPayoutPreparation(f.wallet,f.trade,preparation);
  await preparePeerPayout(f.wallet,f.buyerMember,f.trade,'own',journal);
  const before=await recoveryRecord(f.buyer.accountID,`financial:${id}:finalize`);
  const changed=copy();changed.details=JSON.stringify({...details(changed),preparation:{...preparation,checkpoints:[...preparation.checkpoints].reverse()}});
  await assert.rejects(preparePeerPayout(f.wallet,f.buyerMember,changed,'own',journal),/cannot be replaced/);
  assert.equal((await recoveryRecord(f.buyer.accountID,before!.entity))?.event.id,before!.event.id);
  assert.equal(journal.operations.get(id)?.status,'uncertain');
 }finally{f.close();}
});
test('recipient save failure is retryable and a stale session cannot admit a recovery write after database open',async t=>{
 const f=await paidTradeFixture(),journal=new FinancialJournal(f.buyer.accountID,f.buyer.recovery);
 try{
  await approval(f,journal);const {id}=await preparedPayoutFixture(f);let refuse=true;
  const original=journal.prepare.bind(journal),mock=t.mock.method(journal,'prepare',async(...args:Parameters<typeof journal.prepare>)=>{if(refuse&&args[1].stage==='finalize'){refuse=false;throw Error('aborted local commit');}return original(...args);});
  await assert.rejects(preparePeerPayout(f.wallet,f.buyerMember,f.trade,'own',journal),/aborted local commit/);
  assert.equal(await journal.saved(id,'finalize'),undefined);mock.mock.restore();
  const bundle=await recoveryRecord(f.buyer.accountID,`financial:${id}:submit`);
  let owned=true,entered!:()=>void,release=()=>{};const opened=new Promise<void>(resolve=>entered=resolve),open=indexedDB.open.bind(indexedDB);
  const intercepted=t.mock.method(indexedDB,'open',(...args:Parameters<typeof indexedDB.open>)=>{const req=open(...args);Object.defineProperty(req,'onsuccess',{set(callback){req.addEventListener('success',()=>{entered();release=()=>callback.call(req,new Event('success'));});}});return req;});
  // Reuse the actual storage owner's post-open admission boundary.
  const writing=assert.rejects(saveRecovery(f.buyer.accountID,bundle!,()=>{if(!owned)throw Error('session changed');}),/session changed/);
  await opened;owned=false;release();await writing;intercepted.mock.restore();
  await preparePeerPayout(f.wallet,f.buyerMember,f.trade,'own',journal);
  assert.equal((await journal.saved(id,'finalize'))?.stage,'finalize');
 }finally{f.close();}
});

test("only active signed pre-readiness cancellation survives checkpoint restore", async () => {
  for (const role of ["buyer", "seller"] as const) {
    const f = await refundCryptoFixture(role, undefined, ["maker_bond","taker_bond"]);
    try {
      await signDirectFixture(f);
      delete f.data.paymentReadyAt; delete f.data.deadline; delete f.data.timingProof;
      const cancel = f.data.cancellation!, refund = f.data.refundConsent!;
      refund.command.expected_revision = (BigInt(cancel.command.expected_revision) + 1n).toString();
      refund.signature = signTrade(tradeCommandBytes(refund.command), f.buyer, f.trade.id);
      for (const state of ["cancelling", "refunding", "refunded"] as const) {
        const trade = { ...f.trade, state, revision: (BigInt(cancel.command.expected_revision) + (state === "cancelling" ? 1n : 2n)).toString(),
          details: JSON.stringify({ ...f.data, cancellationState: "matched", outcome: state === "cancelling" ? undefined : "refund" }) };
        verifyTradeConsent(trade);
        verifyTradeConsent(checkpointTrade(trade)); // Checkpoint alone, no source merge.
      }
      // An earlier genuine cancellation may have been declined or retracted.
      // It cannot exempt subsequent funding, even if retained in a backup.
      for (const state of ["funded", "payment_sent", "releasing", "completed", "disputed", "adjudicating", "resolved"] as const) {
        const trade = { ...f.trade, state, details: JSON.stringify(f.data) };
        assert.throws(() => verifyTradeConsent(trade), /payment window/i);
        assert.throws(() => verifyTradeConsent(checkpointTrade(trade)), /payment window/i);
      }
      for (const origin of ["draft", "listed"] as const) {
        const command = { ...cancel.command, payload: JSON.stringify({ ...JSON.parse(cancel.command.payload), previousState: origin }) };
        const cancellation = { command, signature: signTrade(tradeCommandBytes(command), f.seller, f.trade.id) };
        assert.throws(() => verifyTradeConsent(checkpointTrade({ ...f.trade, details: JSON.stringify({ ...f.data, cancellation }) })), /payment window/i);
      }
      for (const change of [
        { refundConsent: undefined },
        { refundConsent: { ...refund, signature: "0".repeat(128) } },
        { cancellation: { ...cancel, signature: "0".repeat(128) } },
      ]) assert.throws(() => verifyTradeConsent(checkpointTrade({ ...f.trade, details: JSON.stringify({ ...f.data, ...change }) })), /payment window/i);
    } finally { f.close(); }
  }
});
