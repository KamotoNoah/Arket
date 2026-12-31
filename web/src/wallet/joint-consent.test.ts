import "fake-indexeddb/auto";
import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {ArkAddress,buildOffchainTx,CSVMultisigTapscript,DefaultContractHandler,DefaultVtxo,identityDescriptor} from "@arkade-os/sdk";
import {sha256} from "@noble/hashes/sha2.js";
import {serviceUnit} from "../../test/service-unit";
import {fixtureCheckpointScript,observeTakeFixture,renewalConsent,renewEscrowFixture,signDirectFixture,stampPaymentReady,tradeCryptoFixture} from "../../test/trade-fixture";
import {hex,unhex} from "../protocol";
import {tradeActivity,tradeActivityBindings} from "../trade/activity";
import {binding,checkpointTrade,details,jointMakerBond,jointRefundTemplate,pairedDeposit,pairingLocks,payoutTemplate,
  takeReturnTemplate,takeTimeoutPayload,tradeCommandBytes,tradeCommandPayload,tradeCommandSlot,validatePayoutBundle,verifyTradeConsent,
  type SignedTradeCommand,type TradeDetails} from "../trade/model";
import {needsRenewedPayout} from "../trade/lifecycle";
import {read,writeMember} from "../trade/storage";
import {walletNetwork} from "./ark";
import {coordinatorRecoveryBytes} from "./coordinator-recovery";
import {FinancialJournal} from "./financial";
import {verifyMatchReceipt} from "./match-receipts";
import {paymentInstructions} from "./payment-instructions";
import {tradeFollowUp} from "./trade-follow-up";
import {tradeSession,type SavedCommand} from "./trade-runtime";
import {escrowContract} from "./contracts";
import {signTrade} from "./keys";
import {jointFunding,pairingInputs,pairingTree,permissionHash} from "./offline-pairing-contract";
import {financialPSBT,psbtString} from "./psbt";
import {signDisputeRefresh,signTakePermissions} from "./trade";

async function jointFixture(t:TestContext,ready=false){
  const f=await tradeCryptoFixture("buyer",undefined,undefined,undefined,false);
  t.after(f.close);
  const {trade,data:d,wallet,seller,sellerMember}=f;
  trade.state="matched";
  d.directFunding.autoPairBuyer=true;
  if(ready)d.directFunding.readyOnJoint=true;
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
  const expiry=d.matchedAt!+30*86400;
  const funding={member:sellerMember,snapshot:candidate,joint:{checkpoints:tx.checkpoints.slice(1).map(cp=>cp.id),change}};
  const {payout,permissions,joint}=await signTakePermissions(wallet,seller,funding,[lock],expiry);
  assert.ok(joint);
  const payload={...original,operation:lock.txid,locks:[lock],payout,...permissions,take:{...original.take,joint}};
  const take=renewalConsent(f,"seller","match",payload);
  d.takerConsent=await observeTakeFixture(f,take);
  d.buyerPermit=permit;d.locks=locks;d.makerBondPaired=true;d.pairingConsent=approval;
  d.offlinePairing={...d.offlinePairing,operation:lock.txid};
  if(ready){
    trade.state="funded";
    d.readinessRenewal=permissions.jointRenewal;
    await stampPaymentReady(f.arbiter,trade.id,d,d.matchedAt!);
  }
  if(ready)trade.revision=String(BigInt(candidate.revision)+1n);
  trade.details=JSON.stringify(d);
  const options={wallet,verifiedPairings:new Set<string>()};
  assert.deepEqual(pairedDeposit(wallet,trade,d,publication,permit),bond);
  verifyTradeConsent(trade,d,options);
  verifyTradeConsent(checkpointTrade(trade));
  return {f,options,publication,permit,approval,listing,candidate,lock,bond,locks,payout,joint,payload,take,permissions,expiry};
}

test("a buyer grant binds both joint outputs through restore, renewal and a late neutral refund",async t=>{
  const {f,options,publication,permit,approval,listing,candidate,lock,bond,locks,payout,joint,payload,take,permissions}=await jointFixture(t);
  const {trade,data:d,wallet,seller,sellerMember}=f;
  const {pairedPenalty:penalty,timeoutReturn}=permissions;
  assert.ok(penalty&&timeoutReturn);
  assert.equal(permissions.jointRenewal,undefined);
  const timeout={...take.command,command_id:timeoutReturn.id,action:"cancel_early" as const,expected_revision:String(BigInt(candidate.revision)+1n),
    payload:takeTimeoutPayload(d.generation,locks,payout)};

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

test("both traders sign immediate joint readiness and the seller can only renew the exact pair for free",async t=>{
  const {f,options,candidate,lock,locks,payout,joint,payload,take,permissions,expiry,listing,approval}=await jointFixture(t,true);
  const {trade,data:d,wallet,seller,sellerMember}=f;
  assert.deepEqual(Object.keys(permissions).sort(),["jointRenewal","returnIfCancelled"]);
  assert.equal(permissions.returnIfCancelled,true);
  const grant=permissions.jointRenewal!;
  assert.equal(grant.command.action,"renew_escrow");
  assert.equal(grant.command.actor,sellerMember.actor);
  assert.equal(grant.command.expected_revision,candidate.revision);
  assert.notEqual(grant.command.command_id,take.command.command_id);
  const renewal=JSON.parse(grant.command.payload);
  assert.deepEqual(Object.keys(renewal).sort(),["generation","locks","refresh"]);
  assert.deepEqual(renewal.locks,locks);
  assert.equal(renewal.refresh.feeSats,undefined);
  assert.equal(renewal.refresh.queue.expiresAt,expiry+48*3600);
  assert.equal(d.payout,undefined);
  assert.equal(needsRenewedPayout(trade),true);
  const receipt=verifyMatchReceipt({signed:take,id:tradeCommandSlot(take.command)},{command_id:take.command.command_id,trade});
  assert.equal(receipt.receipt.trade.state,"funded");

  await t.test("mutations fail even when the seller signs the altered match and the platform observes it",async()=>{
    const alteredGrant=(changes:Partial<typeof grant.command>)=>{
      const command={...grant.command,...changes};
      return {command,signature:signTrade(tradeCommandBytes(command),seller,trade.id)};
    };
    const invalid=[
      undefined,{...grant,signature:"00".repeat(64)},
      alteredGrant({command_id:take.command.command_id}),alteredGrant({expected_revision:trade.revision}),
      alteredGrant({payload:tradeCommandPayload({...renewal,generation:crypto.randomUUID()})}),
      alteredGrant({payload:tradeCommandPayload({...renewal,locks:[...locks].reverse()})}),
      alteredGrant({payload:tradeCommandPayload({...renewal,refresh:{...renewal.refresh,feeSats:1}})}),
      alteredGrant({payload:tradeCommandPayload({...renewal,refresh:{...renewal.refresh,queue:undefined}})}),
    ];
    const changes=[...invalid.map(jointRenewal=>({jointRenewal})),
      {directFunding:{...d.directFunding,readyOnJoint:undefined}},{pairedPenalty:payout},{timeoutReturn:{}},
      {returnIfCancelled:false},{payout:joint.refund},{take:{...payload.take,joint:{...joint,refund:payout}}}];
    for(const change of changes){
      const command={...take.command,payload:tradeCommandPayload({...payload,...change})};
      const takerConsent=await observeTakeFixture(f,{command,signature:signTrade(tradeCommandBytes(command),seller,trade.id)});
      const readinessRenewal="jointRenewal" in change?change.jointRenewal:grant;
      assert.throws(()=>verifyTradeConsent(trade,{...d,takerConsent,readinessRenewal},options));
    }
    assert.throws(()=>verifyTradeConsent(trade,{...d,readinessRenewal:undefined},options));
    const moved={...d};
    await stampPaymentReady(f.arbiter,trade.id,moved,d.matchedAt!+1);
    assert.throws(()=>verifyTradeConsent(trade,moved,options));
    assert.throws(()=>verifyTradeConsent({...trade,state:"matched"},d,options));
  });

  await t.test("split funding on this same listing retains the original deadline and paired penalty",async()=>{
    const split=await signTakePermissions(wallet,seller,{snapshot:candidate,member:sellerMember},[{...lock,vout:0}]);
    assert.equal(split.joint,undefined);
    assert.equal(split.permissions.jointRenewal,undefined);
    assert.ok(split.permissions.returnIfOutbid&&split.permissions.pairedPenalty);
    assert.ok(split.permissions.timeoutReturn?.pairedSignature&&split.permissions.timeoutReturn.conflictSignature);
  });

  // A joint spend observed too late for matching still has its neutral return.
  const withdrawn:TradeDetails={...listing,taker:undefined,acceptedRate:undefined,outcome:"withdrawal",jointReturn:{take,approval}};
  verifyTradeConsent(checkpointTrade({...trade,state:"withdrawn",taker:undefined,details:JSON.stringify(withdrawn)}));
  await renewEscrowFixture(f);
  assert.deepEqual(pairingLocks(trade,d),locks);
  assert.equal(d.paymentReadyAt,d.matchedAt);
  verifyTradeConsent(checkpointTrade(trade),undefined,{wallet});
});

for(const reported of [false,true])test(`joint payout sync ${reported?"after a payment report":"when the buyer reconnects"} preserves the original clock and exact approval`,async t=>{
  const {f,take}=await jointFixture(t,true);
  const {data:d,trade,arbiter}=f;
  const prior={arbiter:walletNetwork.arbiter,signer:walletNetwork.signer,feeAddress:walletNetwork.feeAddress};
  t.after(()=>{Object.assign(walletNetwork,prior);});
  Object.assign(walletNetwork,{arbiter:d.arbiter,signer:"02"+d.operator,feeAddress:d.feeAddress});
  let current=trade,missing=false,reads=0,approval:SignedTradeCommand|undefined,receipt:Response|undefined;
  const channel=serviceUnit(async(operation,options)=>{
    if(operation==="trade")return Response.json(current);
    const signed=JSON.parse(options.body as string) as SignedTradeCommand;
    if(operation==="receipt"){
      assert.deepEqual(signed,approval);
      return receipt!.clone();
    }
    assert.equal(operation,"command");
    const {command:c}=signed,payload=JSON.parse(c.payload),terms=details(current);
    assert.equal(c.expected_revision,current.revision);
    const revision=String(Number(current.revision)+1);
    if(c.action==="paid"){
      assert.ok(reported&&!terms.payout);
      current={...current,state:"payment_sent",revision,details:JSON.stringify({...terms,paymentReport:signed})};
      verifyTradeConsent(current);
      return Response.json({command_id:c.command_id,trade:current});
    }
    assert.equal(c.action,"replace_payout");
    assert.ok(!approval&&signed.recovery);
    approval=signed;
    assert.deepEqual(Object.keys(payload).sort(),["generation","locks","payout"]);
    assert.deepEqual(payload.locks,d.locks);
    validatePayoutBundle(current,payload.payout,payoutTemplate(f.wallet,current),[d.maker.key]);
    current={...current,revision,details:JSON.stringify({...terms,payout:payload.payout})};
    const signature=hex(await arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery))));
    receipt=Response.json({command_id:c.command_id,trade:current},{headers:{"Arket-Recovery-Receipt":signature}});
    if(!reported)throw new Error("Lost attachment receipt");
    return receipt.clone();
  });
  channel.grant=async()=>{};
  async function open(role:"buyer"|"seller"){
    const keys=f[role],member=f[`${role}Member`],operatorPubkey=await f.operator.xOnlyPublicKey();
    await writeMember({...member,descriptor:await identityDescriptor(keys.bitcoin),params:DefaultContractHandler.serializeParams({
      pubKey:await keys.bitcoin.xOnlyPublicKey(),serverPubKey:operatorPubkey,csvTimelock:{type:"seconds",value:BigInt(d.delay)}})});
    const wallet={...f.wallet,identity:keys.bitcoin,operatorPubkey,async signerForDescriptor(){return keys.bitcoin;},
      async advanceSigningDescriptorWatermark(){},async getContractManager(){return {async createContract(contract:unknown){return contract;}};},
      indexerProvider:{async getVtxos(){
        reads++;
        return {vtxos:d.locks.slice(missing?1:0).map(lock=>({...lock,expiresAt:new Date(Date.now()+86400_000),status:{confirmed:true}}))};
      }}};
    const journal=new FinancialJournal(keys.accountID,keys.recovery),instructions=paymentInstructions(keys,()=>{});
    const session=tradeSession({keys,connection:{wallet},journal,instructions,standing:{},access:async()=>channel,capture(){},
      reservationsKnown:()=>true} as unknown as Parameters<typeof tradeSession>[0]);
    t.after(()=>session.close());
    return {session,journal,instructions};
  }

  const seller=await open("seller");
  if(!reported){
    await seller.instructions.stage(trade,take.command.command_id,{text:"Use the agreed bank reference",remember:false});
    missing=true;
    await assert.rejects(seller.session.followTrade(trade),/exact funding/);
    assert.ok(seller.instructions.get(trade.id));
    missing=false;
    await seller.session.followTrade(trade);
    const chat=await read<SavedCommand>("commands",trade.id+":chat:"+take.command.command_id);
    assert.ok(chat&&JSON.parse(chat.signed.command.payload).fundedOnly);
    seller.session.close();
  }else await seller.session.chat(trade,false,undefined,true);
  const {session:buyer,journal}=await open("buyer");
  assert.equal((await buyer.chat(trade,false,undefined,true)).escrowCheck,undefined);
  if(reported){
    await buyer.action({trade,action:"paid"});
    await assert.rejects(seller.session.action({trade:current,action:"release"}),/exact payout authorization/);
  }
  const initial=current;
  missing=true;
  await assert.rejects(buyer.followTrade(initial),/exact funding/);
  assert.equal(journal.operations.size,0);
  assert.equal(approval,undefined);
  missing=false;
  const before=reads;
  if(!reported){
    await assert.rejects(buyer.followTrade(initial),/Lost attachment receipt/);
    buyer.close();
    const reopened=await open("buyer");
    assert.deepEqual(await reopened.session.followTrade(current),current);
  }else{
    const queue:(()=>Promise<void>)[]=[];
    const worker=tradeFollowUp({busy:()=>false,role:()=>"buyer",enqueue:work=>queue.push(work),sync:buyer.followTrade,
      failed:(_,error)=>{throw error;}});
    t.after(()=>worker.close());
    worker.update(initial,"paid");
    assert.equal(queue.length,1);
    await queue.shift()!();
  }
  assert.equal(reads,before+1);
  assert.ok(approval);
  const saved=await read<SavedCommand>("commands",tradeCommandSlot((approval as SignedTradeCommand).command));
  assert.equal(saved?.status,"done");
  assert.deepEqual(saved?.signed,approval);
  const updated=details(current);
  assert.deepEqual(updated.timingProof,d.timingProof);
  assert.deepEqual(updated.readinessRenewal,d.readinessRenewal);
  assert.equal(needsRenewedPayout(current),false);
  const payment=await journal.saved(financialPSBT(updated.payout!.signedArkTx).id,"submit");
  assert.ok(payment?.stage==="submit"&&payment.payment?.purpose==="recipient-approval");
  assert.deepEqual(details(payment.payment.snapshot).locks,d.locks);
  if(reported)assert.ok((await buyer.chat(current,false,undefined,true)).escrowCheck?.at);
});
