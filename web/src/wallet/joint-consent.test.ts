import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {ArkAddress,buildOffchainTx,CSVMultisigTapscript,DefaultVtxo} from "@arkade-os/sdk";
import {fixtureCheckpointScript,observeTakeFixture,renewalConsent,renewEscrowFixture,signDirectFixture,tradeCryptoFixture} from "../../test/trade-fixture";
import {hex,unhex} from "../protocol";
import {tradeActivity,tradeActivityBindings} from "../trade/activity";
import {binding,checkpointTrade,details,jointMakerBond,jointRefundTemplate,pairedDeposit,pairingLocks,
  takeReturnTemplate,takeTimeoutPayload,tradeCommandBytes,verifyTradeConsent,type TradeDetails} from "../trade/model";
import {escrowContract} from "./contracts";
import {signTrade} from "./keys";
import {jointFunding,pairingInputs,pairingTree,permissionHash} from "./offline-pairing-contract";
import {financialPSBT,psbtString} from "./psbt";
import {signDisputeRefresh,signJointRefund,signPairedPenalty,signTakeReturn} from "./trade";

test("a buyer grant binds both joint outputs through restore, renewal and a late neutral refund",async t=>{
  const f=await tradeCryptoFixture("buyer",undefined,undefined,undefined,false);
  t.after(f.close);
  const {trade,data:d,wallet,seller,sellerMember}=f;
  trade.state="matched";
  d.directFunding.autoPairBuyer=true;
  delete d.paymentReadyAt;delete d.deadline;delete d.timingProof;
  await signDirectFixture(f);
  const original=JSON.parse(d.takerConsent!.command.payload);
  d.offlinePairing={limitSats:"0",joint:true};
  const bound=binding(trade,"maker_bond",d),terms=bound.pairing!,buyer=escrowContract(bound);
  const deposit=pairingTree(terms.owner,d.arbiter,d.operator,d.delay,true);
  const publication={...d.locks[0],script:hex(buyer.pkScript)};
  const {inputs}=pairingInputs(terms,deposit,buyer,publication.txid);
  const {checkpoints}=buildOffchainTx(inputs,[{script:buyer.pkScript,amount:BigInt(publication.value)}],wallet.serverUnrollScript);
  const permit=hex(await f.buyer.bitcoin.signMessage(permissionHash(terms,checkpoints),"schnorr"));
  const approval=renewalConsent(f,"buyer","pair_bond",{generation:d.generation,locks:[publication],limitSats:"0",permit});
  const listing:TradeDetails={...d,buyerPermit:permit,locks:[publication],matchedAt:undefined,matchProof:undefined,fundingDeadline:undefined,takerConsent:undefined};
  const candidate={...trade,state:"listed" as const,details:JSON.stringify(listing)};
  const escrow=escrowContract(binding(trade,"taker_bond",d)),change=330;
  const coin=new DefaultVtxo.Script({pubKey:unhex(d.taker!.payoutKey),serverPubKey:unhex(d.operator),csvTimelock:{type:"seconds",value:BigInt(d.delay)}});
  const takeInputs=[5000,100000+change].map((value,vout)=>({txid:"cd".repeat(32),vout,value,tapTree:coin.encode(),tapLeafScript:coin.forfeit()}));
  const tx=jointFunding(wallet,terms,deposit,buyer,escrow,publication.txid,d.taker!.key,permit,takeInputs,105000,
    ArkAddress.decode(d.taker!.address).pkScript,change);
  const lock={role:"taker_bond" as const,txid:tx.arkTx.id,vout:1,value:105000,script:hex(escrow.pkScript)};
  const bond=jointMakerBond(trade,lock),locks=[bond,lock];
  const payout=await signTakeReturn(wallet,seller,sellerMember,candidate,[lock]);
  const refund=await signJointRefund(wallet,seller,sellerMember,candidate,[lock]);
  const {penalty}=await signPairedPenalty(wallet,seller,sellerMember,candidate,[lock]);
  const joint={checkpoints:tx.checkpoints.slice(1).map(cp=>cp.id),change,refund};
  const timeout={...d.takerConsent!.command,action:"cancel_early" as const,expected_revision:String(BigInt(trade.revision)+1n),
    payload:takeTimeoutPayload(d.generation,locks,payout)};
  const timeoutReturn={id:timeout.command_id,signature:signTrade(tradeCommandBytes(timeout),seller,trade.id)};
  const payload={...original,operation:lock.txid,locks:[lock],payout,returnIfCancelled:true,pairedPenalty:penalty,timeoutReturn,take:{...original.take,joint}};
  const take=renewalConsent(f,"seller","match",payload);
  d.takerConsent=await observeTakeFixture(f,take);
  d.buyerPermit=permit;d.locks=locks;d.makerBondPaired=true;d.pairingConsent=approval;
  d.offlinePairing={...d.offlinePairing,operation:lock.txid};
  trade.details=JSON.stringify(d);
  const options={wallet,verifiedPairings:new Set<string>()};
  assert.deepEqual(pairedDeposit(wallet,trade,d,publication,permit),bond);
  verifyTradeConsent(trade,d,options);
  verifyTradeConsent(checkpointTrade(trade));

  await t.test("the signed take, paired locks and timeout cannot name different transactions",async()=>{
    for(const change of [{txid:"ef".repeat(32)},{vout:1},{value:4999},{script:publication.script}])
      assert.throws(()=>verifyTradeConsent(trade,{...d,locks:[{...bond,...change},lock]},options),/joint deposit/);
    for(const diff of [{change:0},{checkpoints:[...joint.checkpoints].reverse()},{checkpoints:[]},{checkpoints:joint.checkpoints.slice(0,1)}]){
      const altered=renewalConsent(f,"seller","match",{...payload,take:{...payload.take,joint:{...joint,...diff}}});
      const takerConsent=await observeTakeFixture(f,altered);
      assert.throws(()=>verifyTradeConsent(trade,{...d,takerConsent},options),/approved offer/);
    }
    for(const diff of [{signature:"00".repeat(64)},{pairedSignature:timeoutReturn.signature},{conflictSignature:timeoutReturn.signature}]){
      const altered=renewalConsent(f,"seller","match",{...payload,timeoutReturn:{...timeoutReturn,...diff}});
      const takerConsent=await observeTakeFixture(f,altered);
      assert.throws(()=>verifyTradeConsent(trade,{...d,takerConsent},options),/timeout approval/);
    }
  });

  await t.test("an ordinary take can still use the same listing without a joint return",()=>{
    const single=pairedDeposit(wallet,candidate,listing,publication,permit);
    assert.notEqual(single.txid,bond.txid);
    const ordinary={...lock,vout:0};
    assert.equal(takeReturnTemplate(wallet,candidate,sellerMember.actor,[ordinary]).checkpoints.length,1);
    assert.throws(()=>jointRefundTemplate(wallet,candidate,[ordinary]),/take return/);
    const prior={...candidate,details:JSON.stringify({...listing,offlinePairing:{limitSats:"0"}})};
    assert.throws(()=>takeReturnTemplate(wallet,prior,sellerMember.actor,[lock]),/take return/);
    assert.throws(()=>pairedDeposit(wallet,prior,details(prior),publication,permit),/approved offer/);
  });

  await t.test("an automatic deadline return spends only output 1 and charges the separate penalty to output 0",async()=>{
    const sign=async(raw:string)=>psbtString(await f.arbiter.sign(financialPSBT(raw)));
    const consent={command:timeout,signature:timeoutReturn.signature};
    const approved={signedArkTx:await sign(payout.signedArkTx),checkpointTxs:await Promise.all(payout.checkpointTxs.map(sign)),
      pendingProof:await sign(payout.pendingProof)};
    const early:TradeDetails={...d,outcome:"early_refund",earlyCancellation:{consent,makerTimeout:true,
      penalty:{at:d.fundingDeadline!,operation:financialPSBT(penalty.signedArkTx).id,arkTx:await sign(penalty.signedArkTx),
        checkpoint:await sign(penalty.checkpointTxs[0])},
      returns:{[sellerMember.actor]:{consent,automatic:true,payout:approved}}}};
    const cancelled={...trade,state:"refunding" as const,details:JSON.stringify(early)};
    verifyTradeConsent(checkpointTrade(cancelled),undefined,options);
    const advanced={...timeout,expected_revision:String(BigInt(timeout.expected_revision)+1n)};
    const invalid={command:advanced,signature:signTrade(tradeCommandBytes(advanced),seller,trade.id)};
    early.earlyCancellation!.consent=invalid;
    early.earlyCancellation!.returns[sellerMember.actor].consent=invalid;
    assert.throws(()=>verifyTradeConsent(cancelled,early,options),/automatic return/);
  });

  await t.test("a late neutral return needs both signed outputs and the publication grant",async()=>{
    const withdrawn:TradeDetails={...listing,taker:undefined,acceptedRate:undefined,outcome:"withdrawal",jointReturn:{take,approval}};
    const closed={...trade,state:"withdrawn" as const,taker:undefined,details:JSON.stringify(withdrawn)};
    verifyTradeConsent(closed,withdrawn,options);
    verifyTradeConsent(checkpointTrade(closed));
    const newerWallet={serverUnrollScript:CSVMultisigTapscript.decode(unhex(await fixtureCheckpointScript()))};
    verifyTradeConsent(closed,withdrawn,{wallet:newerWallet});
    const {covered,txids,spends}=tradeActivityBindings([closed]);
    assert.ok(covered.has(publication.txid)&&covered.has(lock.txid));
    assert.deepEqual(spends[0].inputs.map(i=>[i.txid,i.vout]),[[lock.txid,0],[lock.txid,1]]);
    const observed=tradeActivity([closed],()=>closed.maker,[{id:txids[0]}]);
    assert.equal(observed.rows[0].tradeStatus,"Deposit returned");
    assert.equal(observed.rows[0].net,0);
    const altered=renewalConsent(f,"seller","match",{...payload,take:{...payload.take,joint:{...joint,refund:payout}}});
    assert.throws(()=>verifyTradeConsent(closed,{...withdrawn,jointReturn:{take:altered,approval}},options),/payout bytes/);
    assert.throws(()=>verifyTradeConsent(closed,{...withdrawn,locks:[bond]},options),/joint return/);
    assert.throws(()=>verifyTradeConsent(trade,{...d,jointReturn:{take,approval}},options),/joint return/);
  });

  const refresh=await signDisputeRefresh(seller,sellerMember,trade);
  await renewEscrowFixture(f,renewalConsent(f,"seller","renew_escrow",{generation:d.generation,locks,refresh}));
  assert.deepEqual(pairingLocks(trade,d),locks);
  verifyTradeConsent(checkpointTrade(trade),undefined,{wallet});
});
