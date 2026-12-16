import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {sellerPairingFixture} from "../../test/seller-pairing-fixture";
import {serviceUnit} from "../../test/service-unit";
import {checkpointTrade,settlementPlan,verifyTradePayment,tradeCommandBytes,tradeCommandSlot} from "../trade/model";
import {DefaultContractHandler,DefaultVtxo,DelegateContractHandler,DelegateVtxo,ExecutorContractHandler,SingleKey,type Wallet,type ExtendedVirtualCoin} from "@arkade-os/sdk";
import {hex} from "../protocol";
import {escrowSigner} from "./trade";
import {signSellerPairing,verifyMixedPayment} from "./mixed-pairing";
import {financialPSBT,psbtString,withholdCheckpoints} from "./psbt";
import {FinancialJournal,financialOperations,localFinancialReservations,resumeFinancial} from "./financial";
import {reservedInputs} from "./input-exclusions";
import {coordinatorRecovery} from "./coordinator-recovery";
import {decodeRecovery,recoveryBundle} from "./recovery";
import {localRecovery,saveRecovery,recoveryDigest} from "./recovery-store";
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
  let journal=new FinancialJournal(account,key,undefined);
  const snapshot=checkpointTrade(settlementPlan(trade,{outcome:"pairing",pairingConsent}));
  const request=withholdCheckpoints({signedArkTx:released.signedArkTx,checkpointTxs:released.checkpointTxs});
  const payment={destination:member.address,owned:[1],trade:{member,snapshot,pendingProof:released.pendingProof,checkpointTxs:released.checkpointTxs}};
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
    journal=new FinancialJournal(account,key,undefined);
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
  await assert.rejects(resumeFinancial(new FinancialJournal(account,key,undefined),{
    submitTx:async()=>assert.fail("retired submission"),finalizeTx:async()=>assert.fail("retired finalization")
  },id,f.data.operator,async()=>assert.fail("retired signing")),/refused/);
  const heads=new Map((await localRecovery(account)).map(row=>[row.entity,{...row,record:decodeRecovery(key,row.event,row.parts)}]));
  heads.get(`financial:${id}:admission-refused`)!.record.payload.pairingConsent="cc".repeat(32);
  assert.throws(()=>financialOperations(heads),/signed approval/);
});

for(const [values,owned] of [[[100000],[]],[[60000,50000],[1]]] as [number[],number[]][]){
  test(`seller pairs the original deposit with ${values.length} wallet input(s) in a single spend`,async()=>{
    const f=await sellerPairingFixture(undefined,values);
    try{
      const {trade,plan,payout,released,sellerMember:member,pairingConsent}=f;
      const tx=financialPSBT(released.signedArkTx);
      assert.equal(tx.inputsLength,values.length+1);
      assert.equal(tx.getOutput(0).amount,105000n);
      if(owned.length)assert.equal(tx.getOutput(1).amount,10000n);
      verifyMixedPayment(plan,payout,member,owned,false);
      assert.throws(()=>verifyMixedPayment(plan,payout,member,owned));
      verifyMixedPayment(plan,released,member,owned);
      const snapshot=checkpointTrade(settlementPlan(trade,{outcome:"pairing",pairingConsent}));
      const request=withholdCheckpoints({signedArkTx:released.signedArkTx,checkpointTxs:released.checkpointTxs});
      const payment={destination:member.address,owned,trade:{member,snapshot,pendingProof:released.pendingProof,checkpointTxs:released.checkpointTxs}};
      verifyTradePayment(request,payment);
      assert.throws(()=>verifyTradePayment(request,{...payment,owned:[0]}));
      assert.throws(()=>verifyMixedPayment(plan,released,f.buyerMember,owned));
      assert.throws(()=>verifyMixedPayment(plan,{...released,checkpointTxs:released.checkpointTxs.toReversed()},member,owned));
      assert.throws(()=>verifyMixedPayment(plan,{...released,pendingProof:payout.pendingProof},member,owned));
      tx.updateOutput(0,{amount:104999n},true);
      if(owned.length)tx.updateOutput(1,{amount:10001n},true);
      const signedArkTx=psbtString(tx);
      assert.throws(()=>verifyMixedPayment(plan,{...released,signedArkTx},member,owned),/amount|change/);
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
    const sources=[
      {type:"default",tree:new DefaultVtxo.Script(options),params:DefaultContractHandler.serializeParams(options)},
      {type:"delegate",tree:new DelegateVtxo.Script(options),params:DelegateContractHandler.serializeParams(options)},
      {type:"executor",tree:ExecutorContractHandler.createScript(executor),params:executor},
    ];
    const coins=sources.map(({tree},vout)=>({txid:"cd".repeat(32),vout,value:35000,script:hex(tree.pkScript),
      tapTree:tree.encode(),forfeitTapLeafScript:tree.forfeit()} as ExtendedVirtualCoin));
    let found=false;
    const wallet={...f.wallet,identity,
      contractRepository:{async getContractsPage(){return {items:sources.map(({type,params},i)=>({type,params,script:coins[i].script}))};}},
      async getContractManager(){return {async withOperatorKeyTweaks(inputs:ExtendedVirtualCoin[]){
        found=true;
        return inputs.map((coin,i)=>i===2?{...coin,operatorKeyTweaks:(sources[i].tree as {operatorKeyTweaks?:Uint8Array[]}).operatorKeyTweaks}:coin);
      }};}
    } as unknown as Wallet;
    const signed=await signSellerPairing(wallet,f.plan,maker.signer,coins);
    assert.equal(found,true);
    verifyMixedPayment(f.plan,signed,f.sellerMember,[1],false);
    assert.equal(financialPSBT(signed.signedArkTx).getOutput(1).amount,5000n);
    await assert.rejects(signSellerPairing(Object.assign(wallet,{identity:batch}),f.plan,maker.signer,coins),/signer differs/);
  }finally{maker.raw.fill(0);f.close();}
});
