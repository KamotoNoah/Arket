import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import {test,type TestContext} from "node:test";
import {DefaultContractHandler,DefaultVtxo,identityDescriptor,SingleKey} from "@arkade-os/sdk";
import {sha256} from "@noble/hashes/sha2.js";
import {earlyCancelFixture} from "../../test/early-cancel-fixture";
import {serviceUnit} from "../../test/service-unit";
import {ruleFixture,stampPaymentReady} from "../../test/trade-fixture";
import {hex,type Trade} from "../protocol";
import {bondPairingTrade,details,disputeRefreshProofBytes,payoutTemplate,validateDisputeRefresh,type SignedTradeCommand} from "../trade/model";
import {writeMember} from "../trade/storage";
import {returnContributions} from "../trade/terms";
import {walletNetwork} from "./ark";
import {financialPSBT,psbtString} from "./psbt";
import {signDisputeRefresh,signPayout} from "./trade";
import {tradeSession} from "./trade-runtime";
import {FinancialJournal} from "./financial";
import {coordinatorRecoveryBytes} from "./coordinator-recovery";

async function renewalFixture(t:TestContext){
 const f=await earlyCancelFixture("buyer","buyer");
 const {data:d,trade,buyer,buyerMember}=f;
 const prior={arbiter:walletNetwork.arbiter,signer:walletNetwork.signer,feeAddress:walletNetwork.feeAddress};
 t.after(()=>{Object.assign(walletNetwork,prior);f.close();});
 Object.assign(walletNetwork,{arbiter:d.arbiter,signer:"02"+d.operator,feeAddress:d.feeAddress});
 const operatorPubkey=await f.operator.xOnlyPublicKey();
 await writeMember({...buyerMember,descriptor:await identityDescriptor(buyer.bitcoin),
  params:DefaultContractHandler.serializeParams({pubKey:await buyer.bitcoin.xOnlyPublicKey(),serverPubKey:operatorPubkey,csvTimelock:{type:"seconds",value:BigInt(d.delay)}})});

 // Authenticate the paired deposit and both replacement locks from the first renewal.
 const pairing=bondPairingTrade(trade),pair=payoutTemplate(f.wallet,pairing);
 const payout=await signPayout(f.wallet,buyer,buyerMember,pairing);
 d.pairingConsent=f.signed("buyer","pair_bond",{generation:d.generation,locks:details(pairing).locks,payout});
 d.makerBondPaired=true;
 const output=pair.arkTx.getOutput(0);
 Object.assign(d.locks.find(l=>l.role==="maker_bond")!,{txid:pair.arkTx.id,vout:0,script:hex(output.script!)});
 const readyAt=d.matchedAt!+1;
 await stampPaymentReady(f.arbiter,trade.id,d,readyAt);
 trade.state="payment_sent";trade.details=JSON.stringify(d);
 const refresh=await signDisputeRefresh(buyer,buyerMember,trade);
 d.statementDeadline=Math.floor(Date.now()/1000)+86400;
 d.dispute=f.signed("buyer","dispute",{generation:d.generation,previousState:trade.state,locks:d.locks,refresh});
 d.outcome="dispute";
 d.locks=d.locks.map((l,vout)=>({...l,txid:"ab".repeat(32),vout}));
 d.refreshProof={commitmentTxid:"cd".repeat(32),locks:d.locks,refreshedAt:readyAt,signature:""};
 d.refreshProof.signature=hex(await f.arbiter.signMessage(sha256(disputeRefreshProofBytes(trade,d))));
 trade.state="disputed";trade.revision="8";trade.details=JSON.stringify(d);
 const observed={...trade};
 const {approved}=await ruleFixture(f,returnContributions("buyer"),"buyer","buyer");
 const selected:Trade={...trade,state:"adjudicating",revision:"10",details:JSON.stringify({...d,released:approved})};

 const calls:string[]=[];
 const expected:{sponsor?:Parameters<typeof validateDisputeRefresh>[6]}={};
 let current=observed,stopped=false;
 async function peerSponsor(){
  const signer=SingleKey.fromRandomBytes(),contract=new DefaultVtxo.Script({
   pubKey:await signer.xOnlyPublicKey(),serverPubKey:operatorPubkey,csvTimelock:{type:"seconds",value:BigInt(d.delay)}});
  const script=hex(contract.pkScript);
  const refresh=await signDisputeRefresh(f.seller,f.sellerMember,observed,{signer,script,feeSats:3,
   coin:{txid:"db".repeat(32),vout:1,value:5000,tapTree:contract.encode(),proofTapLeafScript:contract.forfeit(),
    forfeitTapLeafScript:contract.forfeit(),status:{confirmed:true}}});
  const renewal=f.signed("seller","renew_escrow",{generation:d.generation,locks:d.locks,dispute:d.dispute!.command.command_id,refresh},observed.revision);
  current={...observed,revision:"9",details:JSON.stringify({...details(observed),renewal})};
  return current;
 }
 let receipt:Response|undefined;
 const channel=serviceUnit(async(operation,options)=>{
  calls.push(operation);
  if(operation==="trade"){
   if(stopped&&JSON.parse(options.body as string).renewal_progress)
    return Response.json({code:"renewal_fee_changed"},{status:409});
   return Response.json(current);
  }
  if(operation==="receipt")return receipt?.clone()??new Response(null,{status:404});
  assert.equal(operation,"command");
  const signed=JSON.parse(options.body as string) as SignedTradeCommand;
  assert.equal(signed.command.action,"renew_escrow");
  stopped=false;
  assert.equal(signed.command.expected_revision,current.revision);
  const payload=JSON.parse(signed.command.payload);
  assert.deepEqual(payload.locks,d.locks);
  const validate=(refresh:typeof payload.refresh)=>validateDisputeRefresh(current,details(current),d.locks,buyerMember.actor,refresh,undefined,expected.sponsor);
  validate(payload.refresh);
  const changed=financialPSBT(payload.refresh.proof);
  changed.updateInput(1,{sighashType:0x83},true);
  assert.throws(()=>validate({...payload.refresh,proof:psbtString(changed)}),/signing metadata/);
  current={...current,revision:String(Number(current.revision)+1),details:JSON.stringify({...details(current),renewal:signed})};
  const headers=signed.recovery?{"Arket-Recovery-Receipt":hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery))))}:undefined;
  receipt=Response.json({command_id:signed.command.command_id,trade:current},{headers});
  return receipt.clone();
 });
 channel.grant=async()=>{};
 const wallet={...f.wallet,identity:buyer.bitcoin,operatorPubkey,async signerForDescriptor(){return buyer.bitcoin;},
  async advanceSigningDescriptorWatermark(){},
  async getContractManager(){return {async createContract(contract:unknown){return contract;}};},
  indexerProvider:{async getVtxos(){
   calls.push("locks");
   return {vtxos:d.locks.map(l=>({...l,createdAt:new Date(),expiresAt:new Date(Date.now()+3600000),status:{confirmed:true}}))};
  }}};
 const connection={wallet,async renewalFeePolicy(){return {offchainInput:"0.0",offchainOutput:"0.0",onchainInput:"0.0",onchainOutput:"0.0"};}};
 const session=tradeSession({keys:buyer,journal:new FinancialJournal(buyer.accountID,buyer.recovery),standing:{},access:async()=>channel,capture:()=>{},beforeFunding:()=>{},reservationsKnown:()=>true,
  connection} as unknown as Parameters<typeof tradeSession>[0]);
 t.after(()=>session.close());
 return {session,connection,calls,observed,expected,selectPayout:()=>current=selected,peerSponsor,stop:()=>{stopped=true;}};
}

test("a peer replaces a paid renewal for free only after a confirmed pre-registration refusal",async t=>{
 const {session,calls,peerSponsor,stop}=await renewalFixture(t);
 const paid=await peerSponsor();
 assert.deepEqual((await session.sponsoredRenewal(paid)).trade,paid);
 assert.deepEqual(calls,["trade","trade"]);
 calls.length=0;
 stop();
 const updated=(await session.sponsoredRenewal(paid)).trade!;
 assert.deepEqual(calls,["trade","trade","locks","command","trade"]);
 assert.notEqual(details(updated).renewal!.command.actor,details(paid).renewal!.command.actor);
 assert.equal(JSON.parse(details(updated).renewal!.command.payload).refresh.feeSats??0,0);
});

test("automatic follow-up stops for a selected Ark payout until its zero-fee renewal is reviewed",async t=>{
 const {session,calls,observed,selectPayout}=await renewalFixture(t);
 const selected=selectPayout();
 const latest=await session.followTrade(observed);
 assert.deepEqual(calls,["trade"]);
 assert.deepEqual(latest,selected);
 const {renewalFeeReview:review}=await session.sponsoredRenewal(selected);
 assert.equal(review?.fee,0);
 assert.deepEqual(calls,["trade","trade","locks"]);
 const result=await session.sponsoredRenewal(selected,review.id);
 assert.ok(details(result.trade!).renewal);
 assert.deepEqual(calls,["trade","trade","locks","trade","locks","command","trade"]);

 // A stale coordinator reply can still recover this exact signed renewal.
 calls.length=0;
 selectPayout();
 const recovered=await session.followTrade(observed);
 assert.deepEqual(calls,["trade"]);
 assert.deepEqual(recovered,result.trade);
});

test("a still eligible dispute renews after a single fresh trade and lock read",async t=>{
 const {session,calls,observed}=await renewalFixture(t);
 const renewed=await session.followTrade(observed);
 assert.ok(details(renewed).renewal);
 assert.deepEqual(calls,["trade","locks","command"]);
});

test("queue proofs survive the payment reserve and bind the actor, operation, coins and expiry",async t=>{
 const f=await earlyCancelFixture("buyer","buyer",true);
 t.after(()=>f.close());
 const now=Math.floor(Date.now()/1000),expiry=now+108*3600;
 const refresh=await signDisputeRefresh(f.buyer,f.buyerMember,f.trade,undefined,expiry);
 const queue=refresh.queue!;
 assert.equal(queue.expiresAt,expiry+48*3600);
 assert.ok(queue.expiresAt>now+60*3600);
 assert.equal(queue.inspect.length,256);
 assert.equal(queue.cancel.length,256);
 // A coordinator-supplied display date cannot extend a wallet grant.
 const unobserved={...f.trade,details:JSON.stringify({...f.data,escrowExpiresAt:now+365*86400})};
 const fallback=(await signDisputeRefresh(f.buyer,f.buyerMember,unobserved)).queue!;
 assert.ok(fallback.expiresAt>=now+45*86400&&fallback.expiresAt<=Math.floor(Date.now()/1000)+45*86400);
 const validate=(candidate:typeof refresh)=>validateDisputeRefresh(f.trade,f.data,f.data.locks,f.buyerMember.actor,candidate);
 validate(refresh);
 for(const invalid of [undefined,{...queue,expiresAt:0},{...queue,expiresAt:queue.expiresAt+1},
   {...queue,cancel:queue.inspect},{...queue,inspect:queue.cancel},{...queue,inspect:queue.inspect.slice(4)}])
   assert.throws(()=>validate({...refresh,queue:invalid}));
 const peer=await signDisputeRefresh(f.seller,f.sellerMember,f.trade,undefined,expiry);
 assert.throws(()=>validate({...refresh,queue:peer.queue}));
 const replacements={...f.trade,details:JSON.stringify({...f.data,locks:f.data.locks.map((lock,vout)=>({...lock,vout,txid:"41".repeat(32)}))})};
 const other=await signDisputeRefresh(f.buyer,f.buyerMember,replacements,undefined,expiry);
 assert.throws(()=>validate({...refresh,queue:other.queue}));
});

test("a paid renewal checks contracts only for spendable change and keeps the original fee review",async t=>{
 const {session,observed,connection,expected}=await renewalFixture(t),{wallet}=connection;
 const options={pubKey:await wallet.identity.xOnlyPublicKey(),serverPubKey:wallet.operatorPubkey,
  csvTimelock:{type:"seconds" as const,value:BigInt(details(observed).delay)}};
 const tree=new DefaultVtxo.Script(options),script=hex(tree.pkScript);
 const coins=[330,331,332,5000].map((value,vout)=>({txid:"dd".repeat(32),vout,value,script,tapTree:tree.encode(),
   proofTapLeafScript:tree.forfeit(),forfeitTapLeafScript:tree.forfeit(),createdAt:new Date(),status:{confirmed:true}}));
 const params=DefaultContractHandler.serializeParams(options);
 let reads=0;
 Object.assign(wallet,{dustAmount:330n,getSpendableVtxos:async()=>coins,
  contractRepository:{async getContractsPage(){
   reads++;
   return {items:[{script,type:"default",params}]};
  }}});
 Object.assign(connection,{getLockedVtxoOutpoints:async()=>[]});
 connection.renewalFeePolicy=async()=>({offchainInput:"1.0",offchainOutput:"0.0",onchainInput:"0.0",onchainOutput:"0.0"});
 const {renewalFeeReview:review}=await session.sponsoredRenewal(observed);
 assert.equal(review?.fee,3);
 assert.equal(review.change,4997);
 assert.equal(reads,1);
 coins[3].value++;
 await assert.rejects(session.sponsoredRenewal(observed,review.id),/fee or wallet input changed/);
 const revised=(await session.sponsoredRenewal(observed)).renewalFeeReview!;
 const original=params.pubKey;
 params.pubKey=hex(await SingleKey.fromRandomBytes().xOnlyPublicKey());
 await assert.rejects(session.sponsoredRenewal(observed,revised.id),/signer differs/);
 params.pubKey=original;
 expected.sponsor={coin:coins[3],script,feeSats:3,ownerKey:hex(options.pubKey)};
 const approved=(await session.sponsoredRenewal(observed,revised.id)).trade!;
 assert.equal(JSON.parse(details(approved).renewal!.command.payload).refresh.feeSats,3);
});
