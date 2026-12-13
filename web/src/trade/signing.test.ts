import {test} from "node:test";
import assert from "node:assert/strict";
import {CLTVMultisigTapscript,CSVMultisigTapscript,MultisigTapscript} from "@arkade-os/sdk";
import {hex,type Trade} from "../protocol";
import type {SigningNode} from "../ui/SigningFlow";
import {escrowContract,type EscrowBinding} from "../wallet/contracts";
import {captureTradeReview,tradeReviewIsCurrent,tradeSigningDiagram} from "./signing";
import {binding,details,earlyReturnTrade,payouts,payoutAmounts} from "./model";
import {returnContributions} from "./terms";
import {tradeCryptoFixture,withdrawalCryptoFixture,refundCryptoFixture} from "../../test/trade-fixture";

function assertEscrowPairs(node:SigningNode,trade:Trade,role:EscrowBinding["role"]){
 const d=details(trade),policy=binding(trade,role),scripts=escrowContract(policy).scripts;
 assert.ok(node.spendApproval);
 const parties=node.spendApproval.parties.map(person=>{
  const key=person.platform?d.arbiter:person.publicKey===d.maker.actor?d.maker.key:d.taker?.actor===person.publicKey?d.taker?.key:undefined;
  assert.ok(key);return key;
 });
 const pairs=parties.flatMap((key,index)=>parties.slice(index+1).map(peer=>[key,peer]));
 const keys=(pubkeys:string[])=>[...pubkeys].sort().join(",");
 assert.equal(scripts.length,2*pairs.length+(policy.penaltyAt===undefined?0:1));
 if(policy.penaltyAt!==undefined){
  const {absoluteTimelock,pubkeys}=CLTVMultisigTapscript.decode(scripts[scripts.length-1]).params;
  assert.equal(absoluteTimelock,BigInt(policy.penaltyAt));
  assert.deepEqual(pubkeys.map(hex),[d.arbiter,d.operator]);
  assert.match(node.spendApproval.help,/timelock.*no-show claim/);
 }
 assert.deepEqual(scripts.slice(0,pairs.length).map(script=>keys(MultisigTapscript.decode(script).params.pubkeys.map(hex))).sort(),
  pairs.map(pair=>keys([...pair,d.operator])).sort());
 assert.deepEqual(scripts.slice(pairs.length,2*pairs.length).map(script=>keys(CSVMultisigTapscript.decode(script).params.pubkeys.map(hex))).sort(),pairs.map(keys).sort());
}

for(const maker of ["buyer","seller"] as const){
 test(`signing review retains exact release outputs and the offline buyer approval: ${maker}`,async()=>{
  const f=await tradeCryptoFixture(maker);try{
   const original=JSON.stringify(f.trade),view=tradeSigningDiagram(f.trade,"release",f.sellerMember.actor),tx=f.template.arkTx;
   assert.deepEqual(view.outputs.map(o=>BigInt(o.amount!)),Array.from({length:tx.outputsLength},(_,i)=>tx.getOutput(i).amount).filter(amount=>amount!>0n));
   assert.equal(view.signers.find(s=>s.publicKey===f.buyerMember.actor)?.when,"saved");
   assert.equal(view.signers.find(s=>s.publicKey===f.sellerMember.actor)?.when,"now");
   assert.deepEqual(view.inputs.map(node=>node.outpoint),details(f.trade).locks.map(lock=>`${lock.txid}:${lock.vout}`));
   assert.equal(view.signers.length,2);
   assert.equal(view.inputs.reduce((n,i)=>n+BigInt(i.amount!),0n),view.outputs.reduce((n,i)=>n+BigInt(i.amount!),0n));
   assert.equal(JSON.stringify(f.trade),original);
  }finally{f.close();}
 });
 test(`funding diagrams match the publication and paired escrow script branches: ${maker}`,async()=>{
  const f=await tradeCryptoFixture(maker);try{
   const d=details(f.trade),draft={...f.trade,state:"draft" as const,taker:undefined,details:JSON.stringify({...d,taker:undefined,makerBondPaired:undefined,latestMatchAt:1800000000,directFunding:{fundingWindow:9000},locks:[]})};
   const publish=tradeSigningDiagram(draft,"publish",draft.maker);
   assert.deepEqual(publish.outputs.map(o=>o.amount),[draft.maker_bond_sats]);assert.equal(publish.inputs[0].amount,undefined);
   assert.equal(publish.outputs[0].label,"Locked deposit");assert.equal(publish.inputs[0].outpoint,undefined);
   assertEscrowPairs(publish.outputs[0],draft,"maker_bond");
   assert.deepEqual(publish.signers.map(s=>s.publicKey),[draft.maker]);
   const taker=f[maker==="buyer"?"sellerMember":"buyerMember"].actor;
   const match=tradeSigningDiagram({...draft,state:"listed"},"match",taker,{appearance:"ab".repeat(32)});
   assert.deepEqual(match.outputs.map(o=>o.amount),maker==="buyer"?[draft.taker_bond_sats,draft.principal_sats]:[draft.taker_bond_sats]);
   assertEscrowPairs(match.outputs[0],f.trade,"taker_bond");
   if(maker==="buyer")assertEscrowPairs(match.outputs[1],f.trade,"principal");
   else {
    const matched={...f.trade,state:"matched" as const,details:JSON.stringify({...d,locks:d.locks.filter(lock=>lock.role!=="principal")})};
    const lock=tradeSigningDiagram(matched,"lock",matched.maker);
    assertEscrowPairs(lock.outputs[0],matched,"principal");
    assert.deepEqual(lock.signers.map(s=>s.publicKey),[matched.maker]);
   }
   assert.equal(match.signers[0].publicKey,taker);assert.equal(match.signers[0].appearance,"ab".repeat(32));
   assert.equal(match.signers.length,1);
  }finally{f.close();}
 });
 test(`withdrawal and cooperative return diagrams reuse execution's exact recipients: ${maker}`,async()=>{
  for(const outcome of ["withdraw","refund","unpaired refund"] as const){
   const kind=outcome==="withdraw"?"withdraw":"refund",unpaired=outcome==="unpaired refund";
   const f=kind==="withdraw"?await withdrawalCryptoFixture(maker):await refundCryptoFixture(maker,undefined,unpaired?["maker_bond"]:undefined);try{
    const plan=tradeSigningDiagram(f.trade,kind,f[maker+"Member" as "buyerMember"|"sellerMember"].actor);
    assert.deepEqual(plan.outputs.map(o=>BigInt(o.amount!)),payouts(f.trade).map(o=>o.amount));
    assert.equal(plan.outputs.reduce((n,o)=>n+BigInt(o.amount!),0n),plan.inputs.reduce((n,o)=>n+BigInt(o.amount!),0n));
    assert.equal(plan.signers.filter(s=>s.platform).length,kind==="withdraw"||unpaired?1:0);
    if(kind==="refund")assert.match(plan.note!,unpaired?/maker and Arket sign/:/Both traders sign/);
   }finally{f.close();}
  }
 });
 test(`independent cancellation never includes the other trader's inputs: ${maker}`,async()=>{
  const f=await tradeCryptoFixture(maker);try{
   const d=details(f.trade),trade={...f.trade,state:"matched" as const,details:JSON.stringify({...d,paymentReadyAt:undefined,deadline:undefined,timingProof:undefined,payout:undefined,releaseConsent:undefined,locks:d.locks.filter(l=>l.role!=="principal"||maker==="seller")})};
   const actor=trade.maker,own=earlyReturnTrade(trade,actor),review=tradeSigningDiagram(trade,"cancel_early",actor);
   assert.deepEqual(review.outputs.map(o=>BigInt(o.amount!)),payouts(own).map(o=>o.amount));
   assert.equal(review.inputs.length,details(own).locks.length);
   assert.equal(review.signers.some(s=>s.publicKey===trade.taker),false);
   const cancelled={...trade,details:JSON.stringify({...details(trade),outcome:"early_refund",earlyCancellation:{consent:{command:{actor}},returns:{}}})};
   const peer=trade.taker!,returned=tradeSigningDiagram(cancelled,"return_cancelled",peer),peerPlan=earlyReturnTrade(cancelled,peer);
   assert.deepEqual(returned.outputs.map(o=>BigInt(o.amount!)),payouts(peerPlan).map(o=>o.amount));
   assert.equal(returned.signers.some(s=>s.publicKey===actor),false);
  }finally{f.close();}
 });
 test(`ruling review and either-trader approval keep one signed allocation: ${maker}`,async()=>{
  const f=await tradeCryptoFixture(maker);try{
   const d=details(f.trade),allocation=returnContributions(maker).map(row=>({...row,buyerBps:3333,sellerBps:5667,arbiterBps:1000}));
   const trade={...f.trade,state:"disputed" as const,details:JSON.stringify({...d,outcome:"dispute",approvers:"either",allocation})};
   for(const actor of [f.buyerMember.actor,f.sellerMember.actor]){
    const review=tradeSigningDiagram(trade,"accept_ruling",actor);
    assert.deepEqual(review.outputs.map(o=>BigInt(o.amount!)),payouts(trade).map(o=>o.amount));
    assert.equal(review.signers.filter(s=>s.when==="now").length,1);assert.equal(review.signers[0].publicKey,actor);
    assert.equal(review.signers.some(s=>s.when==="saved"&&s.label==="Platform"&&s.platform),true);
   }
   const review=tradeSigningDiagram(trade,"ruling",d.arbiter,{allocation,approvers:"either"});
   assert.equal(review.signers.filter(s=>s.when==="either").length,2);assert.deepEqual(review.outputs.map(o=>BigInt(o.amount!)),payoutAmounts(trade).map(o=>o.amount));
   const bitcoin=tradeSigningDiagram(trade,"bitcoin_ruling",f.buyerMember.actor);
   assert.ok(bitcoin.inputs.some(node=>node.label==="Trade amount"));
   assert.deepEqual(bitcoin.inputs.map(node=>node.outpoint),d.locks.map(lock=>`${lock.txid}:${lock.vout}`));
   assert.deepEqual(bitcoin.outputs.map(o=>BigInt(o.amount!)),payoutAmounts(trade).map(o=>o.amount));
   assert.deepEqual(bitcoin.signers.map(s=>[s.signs,s.platform??false]),[["Exact payout",false],["Unilateral exit payout",true]]);
   const request=tradeSigningDiagram(trade,"dispute",f.buyerMember.actor);
   assert.equal(request.outputs[0].amount,undefined);
   assert.deepEqual(request.signers.map(({signs,when})=>[signs,when]),[
    ["Dispute request and zero-fee renewal authorization","now"],
    ["Escrow renewal if needed","later"],
   ]);
  }finally{f.close();}
 });
}

test("a trade review retains its terms and expires with the revision, actor or session",async()=>{
 const f=await tradeCryptoFixture("buyer");
 try {
  const trade={...f.trade}, actor=f.buyerMember.actor;
  const review=captureTradeReview(trade,actor,"session",{action:"dispute"});
  const reviewedWindow=review.terms.window;
  assert.equal(tradeReviewIsCurrent(review,trade,actor,"session"),true);
  assert.equal(tradeReviewIsCurrent(review,trade,f.sellerMember.actor,"session"),false);
  assert.equal(tradeReviewIsCurrent(review,trade,actor,"next-session"),false);
  trade.revision=String(BigInt(trade.revision)+1n);
  trade.details=JSON.stringify({...details(trade),window:(reviewedWindow??0)+3600});
  assert.equal(tradeReviewIsCurrent(review,trade,actor,"session"),false);
  assert.equal(review.terms.window,reviewedWindow);
 }finally{f.close();}
});
