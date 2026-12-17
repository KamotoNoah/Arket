import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import {test} from "node:test";
import {ArkAddress,DefaultVtxo,SingleKey,type OperatorInfo} from "@arkade-os/sdk";
import {sha256} from "@noble/hashes/sha2.js";
import {originalRefresh,renewalConsent,renewEscrowFixture,reportPaymentFixture,tradeCryptoFixture} from "../../test/trade-fixture";
import {CHAIN} from "../deployment";
import {hex,unhex} from "../protocol";
import {escrowRenewalAt,escrowSigner,needsEscrowRenewal,needsFreshApproval,rotationTarget} from "../trade/lifecycle";
import {
  checkpointTrade,receivingAddress,details,disputeRefreshProofBytes,
  originalDisputeLocks,payouts,renewalLocks,validateDisputeRefresh,verifyDispute,verifyRenewedRelease,
} from "../trade/model";
import {signDisputeRefresh,verifySignerMigration} from "./trade";

const active=CHAIN.signer.slice(2),old=CHAIN.retiredSigners.at(-1)!.slice(2);
// Public provider pins only. No test can sign as either service.
const retired={async xOnlyPublicKey(){return unhex(old);}} as SingleKey;
const fixture=()=>tradeCryptoFixture("seller",undefined,undefined,undefined,true,retired);

for(const sponsored of [false,true])test("seller moves both contributions and preserves the offline buyer's terms across two renewals, sponsored="+sponsored,async t=>{
  const f=await fixture();
  t.after(()=>f.close());
  const {trade,data:d}=f,original=d.locks,prior=payouts(trade,d);
  const digest=await reportPaymentFixture(f);
  d.readinessRenewal=renewalConsent(f,"buyer","payout",{generation:d.generation,locks:original,refresh:await originalRefresh(f),payout:f.early});
  trade.details=JSON.stringify(d);
  assert.equal(rotationTarget(d),active);
  assert.equal(needsEscrowRenewal(trade,d),true);
  const signer=SingleKey.fromRandomBytes(),script=new DefaultVtxo.Script({pubKey:await signer.xOnlyPublicKey(),
    serverPubKey:unhex(active),csvTimelock:{type:"seconds",value:BigInt(CHAIN.exitDelay)}});
  const feeCoin={script:hex(script.pkScript),txid:"08".repeat(32),vout:0,value:5000,tapTree:script.encode(),
    proofTapLeafScript:script.forfeit(),forfeitTapLeafScript:script.forfeit(),status:{confirmed:true},isUnrolled:false,createdAt:new Date()};
  const refresh=await signDisputeRefresh(f.seller,f.sellerMember,trade,
    sponsored?{signer,script:feeCoin.script,feeSats:10,coin:feeCoin}:undefined);
  assert.equal(refresh.nextSigner,active);
  if(!sponsored)for(const nextSigner of [undefined,old,"ab".repeat(32),CHAIN.retiredSigners[0].slice(2)])
    assert.throws(()=>validateDisputeRefresh(trade,d,d.locks,f.sellerMember.actor,{...refresh,nextSigner}));
  const authorization=renewalConsent(f,"seller","renew_escrow",{generation:d.generation,locks:original,refresh});
  await renewEscrowFixture(f,authorization);
  assert.equal(escrowSigner(d),active);
  assert.equal(rotationTarget(d),undefined);
  assert.equal(d.operator,old);
  assert.deepEqual(d.locks.map(l=>l.value),original.map(l=>l.value));
  assert.ok(d.locks.every((l,i)=>l.signer===active&&l.script!==original[i].script));
  assert.equal(verifyRenewedRelease(trade,d),digest);
  const outputs=payouts(trade,d);
  assert.equal(outputs.length,prior.length);
  for(const [i,out] of outputs.entries()){
    const key=out.owner==="buyer"?d.taker!.payoutKey:out.owner==="seller"?d.maker.payoutKey:d.arbiter;
    assert.equal(out.amount,prior[i].amount);
    assert.deepEqual(out.script,ArkAddress.decode(receivingAddress(key!,active)).pkScript);
    assert.notDeepEqual(out.script,prior[i].script);
  }
  assert.throws(()=>renewalLocks(trade,d,old));
  assert.throws(()=>verifyRenewedRelease(trade,{...d,maker:{...d.maker,payoutKey:d.taker!.payoutKey}}));
  assert.throws(()=>verifyRenewedRelease(trade,{...d,feeAddress:d.maker.address}));
  assert.throws(()=>verifyRenewedRelease(trade,{...d,locks:[d.locks[0],original[1]]}));
  assert.throws(()=>verifyRenewedRelease(trade,{...d,readinessRenewal:renewalConsent(f,"seller","renew_escrow",{
    generation:d.generation,locks:original,refresh:{...refresh,queue:undefined}})}));
  await renewEscrowFixture(f);
  assert.equal(verifyRenewedRelease(trade,d),digest);
  assert.deepEqual(originalDisputeLocks(checkpointTrade(trade)),original);
});

test("a later signer change remains provable through a dispute, including after a subsequent ordinary renewal",async t=>{
  const f=await fixture();
  t.after(()=>f.close());
  const {trade,data:d}=f,original=d.locks;
  d.statementDeadline=Math.floor(Date.now()/1000)+86400;
  d.dispute=renewalConsent(f,"buyer","dispute",{generation:d.generation,previousState:"payment_sent",locks:original,refresh:await originalRefresh(f)});
  d.outcome="dispute";trade.state="disputed";
  const replace=async (byte:string,nextSigner?:string)=>{
    d.locks=renewalLocks(trade,d,nextSigner).map((lock,vout)=>({...lock,txid:byte.repeat(32),vout}));
    d.refreshProof={locks:d.locks,commitmentTxid:"ce".repeat(32),refreshedAt:Math.floor(Date.now()/1000),signature:""};
    d.refreshProof.signature=hex(await f.arbiter.signMessage(sha256(disputeRefreshProofBytes(trade,d))));
    trade.details=JSON.stringify(d);
  };
  await replace("24");
  verifyDispute(trade,d);
  const refresh=await signDisputeRefresh(f.seller,f.sellerMember,trade);
  const approval={generation:d.generation,dispute:d.dispute.command.command_id,locks:d.locks,refresh};
  const prior={...approval,refresh:await originalRefresh(f)};
  const stale={...d,renewal:renewalConsent(f,"buyer","renew_escrow",prior)};
  assert.equal(needsFreshApproval(stale),true);
  // The selected participant must explicitly review an accepted payout,
  // even if the old approval already uses the same input outpoints.
  assert.equal(needsEscrowRenewal({...trade,state:"adjudicating"},stale),false);
  assert.equal(needsFreshApproval({...d,renewal:renewalConsent(f,"seller","renew_escrow",approval)}),false);
  d.disputeRotations=[renewalConsent(f,"seller","renew_escrow",approval)];
  await replace("25",refresh.nextSigner);
  verifyDispute(trade,d);
  await replace("26");
  assert.deepEqual(originalDisputeLocks(checkpointTrade(trade)),original);
  assert.throws(()=>verifyDispute(trade,{...d,disputeRotations:undefined}));
  for(const altered of [{...approval,dispute:crypto.randomUUID()},{...approval,refresh:{...refresh,nextSigner:old}},
    {...approval,refresh:{...refresh,queue:undefined}}])
    assert.throws(()=>verifyDispute(trade,{...d,disputeRotations:[renewalConsent(f,"seller","renew_escrow",altered)]}));
  assert.throws(()=>verifyDispute(trade,{...details(trade),disputeRotations:[...d.disputeRotations!,...d.disputeRotations!]}));
});

test("a returning wallet refreshes expiring queue signatures only for the current escrow",async t=>{
  const f=await tradeCryptoFixture("buyer");
  t.after(()=>f.close());
  const {trade,data:d}=f;
  const now=Math.floor(Date.now()/1000);
  const refresh=await signDisputeRefresh(f.buyer,f.buyerMember,trade);
  const approval=(expiresAt:number,feeSats=0)=>renewalConsent(f,"buyer","renew_escrow",{
    generation:d.generation,locks:d.locks,refresh:{...refresh,feeSats,queue:{...refresh.queue,expiresAt}},
  });
  trade.state="payment_sent";
  d.paymentReadyAt=now-60*3600;
  d.readinessRenewal=approval(now+1000);
  d.escrowExpiresAt=now+6*3600;
  assert.equal(needsEscrowRenewal(trade,d),false);
  d.readinessRenewal=approval(now-1);
  assert.equal(needsEscrowRenewal(trade,d),true);
  assert.equal(escrowRenewalAt(trade,d),0);
  d.renewal=approval(now+200,7);
  assert.equal(needsEscrowRenewal(trade,d),true);
  d.renewal=approval(now+1000);
  assert.equal(needsEscrowRenewal(trade,d),false);
  trade.state="disputed";
  d.dispute=d.readinessRenewal;
  delete d.renewal;
  assert.equal(needsEscrowRenewal(trade,d),true);
  d.ruling=d.dispute;
  assert.equal(needsEscrowRenewal(trade,d),false);
  delete d.ruling;
  d.locks=d.locks.map(l=>({...l,txid:"71".repeat(32)}));
  assert.equal(needsFreshApproval(d),false);
});

test("migration needs one live retirement record with time for the batch",t=>{
  const now=1800000000n;
  t.mock.timers.enable({apis:["Date"],now:Number(now)*1000});
  function record(cutoffDate:bigint){return {pubkey:"02"+old,cutoffDate};}
  const info={network:CHAIN.sdk,signerPubkey:CHAIN.signer,sessionDuration:60n,deprecatedSigners:[record(0n)]} as OperatorInfo;
  verifySignerMigration(old,info);
  verifySignerMigration(old,{...info,deprecatedSigners:[record(now+61n)]});
  for(const deprecatedSigners of [[],[record(now+60n)],[record(now-1n)],
    ...[old,old.toUpperCase(),"04"+old].map(pubkey=>[record(0n),{pubkey,cutoffDate:now+61n}])]){
    assert.throws(()=>verifySignerMigration(old,{...info,deprecatedSigners}),/original escrow key/);
  }
  for(const change of [{sessionDuration:0n},{network:"unknown"},{signerPubkey:"03"+"42".repeat(32)}])
    assert.throws(()=>verifySignerMigration(old,{...info,...change}),/original escrow key/);
  assert.throws(()=>verifySignerMigration("42".repeat(32),{...info,deprecatedSigners:[{pubkey:"42".repeat(32),cutoffDate:0n}]}));
});
