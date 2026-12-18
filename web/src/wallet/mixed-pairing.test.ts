import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {sellerPairingFixture} from "../../test/seller-pairing-fixture";
import {serviceUnit} from "../../test/service-unit";
import {checkpointTrade,settlementPlan,verifyMixedPayment,verifyTradePayment,tradeCommandBytes,tradeCommandSlot} from "../trade/model";
import {DefaultContractHandler,DefaultVtxo,DelegateContractHandler,DelegateVtxo,ExecutorContractHandler,getArkPsbtFields,OperatorKeyTweak,SingleKey,type Wallet,type ExtendedVirtualCoin} from "@arkade-os/sdk";
import {hex} from "../protocol";
import {escrowSigner,signSellerPairing} from "./trade";
import {financialPSBT,psbtString,withholdCheckpoints} from "./psbt";
import {FinancialJournal,financialOperations,localFinancialReservations,resumeFinancial} from "./financial";
import {reservedInputs} from "./input-exclusions";
import {coordinatorRecovery} from "./coordinator-recovery";
import {recoveryDigest,decodeRecovery,recoveryBundle} from "./recovery";
import {localRecovery,saveRecovery} from "./recovery-store";
import {signTrade} from "./keys";
import {tradeCommands,type SavedCommand} from "./trade-runtime";
import {sha256} from "@noble/hashes/sha2.js";

for(const mode of ["attempted","restored","finalized"] as const)
test(`only a confirmed seller input conflict retires an unresolved pairing (${mode})`,async t=>{
  const f=await sellerPairingFixture();
  t.after(()=>f.close());
  const {trade,operation:id,seller:keys,sellerMember:member,payout,plan,pairingConsent,released}=f;
  const key=keys.recovery;
  let account=keys.accountID;
  let journal=new FinancialJournal(account,key);
  const snapshot=checkpointTrade(settlementPlan(trade,{outcome:"pairing",pairingConsent}));
  const request=withholdCheckpoints(released);
  const payment={destination:member.address,member,snapshot,pendingProof:released.pendingProof,checkpointTxs:released.checkpointTxs};
  const submit=await journal.preparePayment(request,payment);
  await journal.attempt(submit);
  const command={...pairingConsent.command,command_id:crypto.randomUUID(),
    payload:JSON.stringify({generation:member.generation,locks:plan.locks,securePrincipal:trade.principal_sats,payout,pairingConsent})};
  const signed={command,signature:signTrade(tradeCommandBytes(command),keys,trade.id)};
  const record=recoveryBundle(key,{domain:"arket.recovery.v2",network:command.network,entity:`seller-funding:${trade.id}:${command.command_id}`,revision:1,parent:null,
    payload:{protocol:"arket.market.v1",kind:"trade-command",member,signed}});
  const recovery=coordinatorRecovery(keys,f.data.arbiter,{trade_id:trade.id,generation:member.generation,operation_id:command.command_id,
    phase:"pair_bond",request_digest:hex(sha256(tradeCommandBytes(command)))},record);
  const saved:SavedCommand={signed:{...signed,recovery},status:"done",id:tradeCommandSlot(command)};
  if(mode==="finalized"){
    const sign=async(raw:string)=>psbtString(await f.operator.sign(financialPSBT(raw)));
    const response={arkTxid:id,finalArkTx:await sign(request.signedArkTx),signedCheckpointTxs:await Promise.all(released.checkpointTxs.map(sign))};
    await journal.prepare(id,{protocol:"arket.market.v1",stage:"finalize",request:{arkTxid:id,finalCheckpointTxs:response.signedCheckpointTxs},response});
  }
  if(mode==="restored"){
    account=crypto.randomUUID();
    await saveRecovery(account,{...submit,dispatch:undefined});
    journal=new FinancialJournal(account,key);
  }
  const {entity,payload}=decodeRecovery(key,record.event,record.parts);
  await journal.reservations.save({...record,entity,digest:recoveryDigest(payload),pending:0},saved.signed,()=>{});
  const later={...trade,revision:String(BigInt(trade.revision)+2n)};
  let calls=0,conflict=false;
  const channel=serviceUnit(async operation=>{
    calls++;
    assert.equal(operation,"receipt");
    return conflict?Response.json({code:"pairing_inputs"},{status:409}):Response.json({code:"receipt_pending"},{status:404});
  });
  channel.grant=async()=>{};
  const owner=tradeCommands(keys,"01".repeat(32),undefined,async()=>channel,undefined,undefined,journal);
  const check=()=>owner.reconcileReservation(saved,later);
  await owner.reconcileReservation(saved,{...snapshot,revision:later.revision});
  assert.equal(calls,0);
  await check();
  assert.equal((await localFinancialReservations(account,key))[0].status,"uncertain");
  conflict=true;
  if(mode==="finalized"){
    await assert.rejects(check(),/provider response/);
    assert.equal(await journal.saved(id,"admission-refused"),undefined);
    assert.equal(journal.operations.get(id)?.status,"uncertain");
    return;
  }
  await check();
  assert.equal(journal.operations.get(id)?.status,"refused");
  assert.equal(await journal.saved(id,"observed"),undefined);
  const operations=await localFinancialReservations(account,key);
  const other={txid:"ca".repeat(32),vout:1};
  assert.deepEqual(reservedInputs(operations,undefined,[other]),[other]);
  assert.equal(operations[0].status,"refused");
  await assert.rejects(resumeFinancial(await new FinancialJournal(account,key).phase(id,"submit"),{
    submitTx:async()=>assert.fail("retired submission"),finalizeTx:async()=>assert.fail("retired finalization")
  },f.data.operator,async()=>assert.fail("retired signing")),/refused/);
  const heads=new Map((await localRecovery(account)).map(row=>[row.entity,{...row,record:decodeRecovery(key,row.event,row.parts)}]));
  heads.get(`financial:${id}:admission-refused`)!.record.payload.pairingConsent="cc".repeat(32);
  assert.throws(()=>financialOperations(heads),/signed approval/);
});

for(const [values,change] of [[[100000],0n],[[60000,50000],10000n]] as [number[],bigint][]){
  test(`seller pairs the original deposit with ${values.length} wallet input(s) in a single spend`,async()=>{
    const f=await sellerPairingFixture(undefined,values);
    try{
      const {trade,plan,payout,released,sellerMember:member,pairingConsent}=f;
      const tx=financialPSBT(released.signedArkTx);
      assert.equal(tx.inputsLength,values.length+1);
      assert.equal(tx.getOutput(0).amount,105000n);
      assert.equal(tx.outputsLength,change?3:2);
      if(change)assert.equal(tx.getOutput(1).amount,change);
      verifyMixedPayment(plan,payout,member,false);
      assert.throws(()=>verifyMixedPayment(plan,payout,member));
      verifyMixedPayment(plan,released,member);
      const snapshot=checkpointTrade(settlementPlan(trade,{outcome:"pairing",pairingConsent}));
      const request=withholdCheckpoints(released);
      const payment={destination:member.address,member,snapshot,pendingProof:released.pendingProof,checkpointTxs:released.checkpointTxs};
      const journal=new FinancialJournal(f.seller.accountID,f.seller.recovery);
      await journal.preparePayment(request,payment);
      const saved=await journal.saved(tx.id,"submit");
      assert.ok(saved?.stage==="submit"&&saved.payment);
      assert.equal(journal.verifyPayment(saved.request,saved.payment),tx.id);
      // The same transaction ID does not authenticate signatures, checkpoint
      // shares, the pending proof or the maker's consent.
      assert.equal(financialPSBT(payout.signedArkTx).id,tx.id);
      assert.throws(()=>journal.verifyPayment({...request,signedArkTx:payout.signedArkTx},payment));
      assert.throws(()=>journal.verifyPayment(request,{...payment,checkpointTxs:payout.checkpointTxs}));
      assert.throws(()=>journal.verifyPayment(request,{...payment,pendingProof:payout.pendingProof}));
      assert.throws(()=>journal.verifyPayment(request,{...payment,snapshot:{...snapshot,principal_sats:"1"}}));
      const extra={...payment,owned:undefined};
      assert.throws(()=>journal.verifyPayment(request,extra),/unsupported instructions/);
      const forged={...payment,owned:[0]};
      assert.throws(()=>verifyTradePayment(request,forged),/unsupported instructions/);
      assert.throws(()=>verifyMixedPayment(plan,released,f.buyerMember));
      assert.throws(()=>verifyMixedPayment(plan,{...released,checkpointTxs:released.checkpointTxs.toReversed()},member));
      assert.throws(()=>verifyMixedPayment(plan,{...released,pendingProof:payout.pendingProof},member));
      tx.updateOutput(0,{amount:104999n},true);
      if(change)tx.updateOutput(1,{amount:change+1n},true);
      const signedArkTx=psbtString(tx);
      assert.throws(()=>verifyMixedPayment(plan,{...released,signedArkTx},member),/amount|change/);
      assert.throws(()=>verifyTradePayment({...request,signedArkTx},payment),/authorized transaction/);
    }finally{f.close();}
  });
}
test("the maker cannot fund a short sale or create dust change",async()=>{
  for(const value of [99999,100001,100329])
    await assert.rejects(sellerPairingFixture(undefined,[value]),/exact funding/);
});

test("the wallet signs a sale from default, delegated and renewable funds in one spend",async()=>{
  const f=await sellerPairingFixture(),maker=escrowSigner(f.seller,f.sellerMember);
  try{
    const identity=f.seller.bitcoin,batch=SingleKey.fromRandomBytes();
    const options={pubKey:await identity.xOnlyPublicKey(),serverPubKey:await f.operator.xOnlyPublicKey(),
      delegatePubKey:await batch.xOnlyPublicKey(),csvTimelock:{type:"seconds" as const,value:2048n}};
    const executor=ExecutorContractHandler.serializeParams({template:"renewal",owner:await identity.compressedPublicKey(),
      exitDelay:4194308,renewalWindow:1800,maxFee:1000,operatorPubKey:await f.operator.compressedPublicKey(),batchCosignerPubKey:await batch.compressedPublicKey()});
    const renewal=ExecutorContractHandler.createScript(executor);
    const sources=[
      {type:"default",tree:new DefaultVtxo.Script(options),params:DefaultContractHandler.serializeParams(options)},
      {type:"delegate",tree:new DelegateVtxo.Script(options),params:DelegateContractHandler.serializeParams(options)},
      {type:"executor",tree:renewal,params:executor},
    ];
    const coins=sources.map(({tree},vout)=>({txid:"cd".repeat(32),vout,value:35000,script:hex(tree.pkScript),
      tapTree:tree.encode(),forfeitTapLeafScript:tree.forfeit()} as ExtendedVirtualCoin));
    coins[2].operatorKeyTweaks=renewal.operatorKeyTweaks;
    coins[0].value=17500;
    coins.push({...coins[0],vout:3});
    let reads=0;
    const wallet={...f.wallet,identity,
      async getCurrentSigningDescriptor(){},async getUsedSigningDescriptors(){return [];},
      async signerForDescriptor(this:Wallet){reads++;return this.identity;},
      contractRepository:{async getContractsPage(){return {items:sources.map(({type,params},i)=>({type,params,script:coins[i].script}))};}},
      async getContractManager(){throw new Error("Sale inputs are already annotated by the wallet.");}
    } as unknown as Wallet;
    const signed=await signSellerPairing(wallet,f.plan,maker.signer,coins);
    assert.equal(reads,3);
    verifyMixedPayment(f.plan,signed,f.sellerMember,false);
    const tx=financialPSBT(signed.signedArkTx);
    assert.equal(tx.inputsLength,5);
    assert.deepEqual(getArkPsbtFields(tx,3,OperatorKeyTweak)[0],renewal.operatorKeyTweaks);
    assert.equal(tx.getOutput(1).amount,5000n);
    await assert.rejects(signSellerPairing(Object.assign(wallet,{identity:batch}),f.plan,maker.signer,coins),/signer differs/);
  }finally{maker.raw.fill(0);f.close();}
});
