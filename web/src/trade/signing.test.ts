import {test} from "node:test";
import assert from "node:assert/strict";
import {CLTVMultisigTapscript,CSVMultisigTapscript,MultisigTapscript} from "@arkade-os/sdk";
import {hex,type Trade} from "../protocol";
import type {SigningNode} from "../ui/SigningFlow";
import {escrowContract,type EscrowBinding} from "../wallet/contracts";
import {signDisputeRefresh} from "../wallet/trade";
import {captureTradeReview,fundingReviewState,reviewAfterRenewalApproval,tradeReviewIsCurrent,tradeSigningDiagram} from "./signing";
import {labFixture,LAB_TIME} from "../dev/trade-scenes";
import {binding,details,earlyReturnTrade,payouts,payoutAmounts,selectTradeAmount,validateTradePolicy} from "./model";
import {automaticPairingLimit,returnContributions} from "./terms";
import {renewalConsent,reportPaymentFixture,renewEscrowFixture,tradeCryptoFixture,withdrawalCryptoFixture,refundCryptoFixture} from "../../test/trade-fixture";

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

test("both reviews explain the joint clock, renewal, cancellation and separate funding fallback",()=>{
 const {trade:draft,actor:buyer}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"});
 const d=details(draft);
 d.directFunding.readyOnJoint=true;
 draft.details=JSON.stringify(d);
 for(const autoPairBuyer of [false,undefined]){
  assert.throws(()=>validateTradePolicy(draft,{...d,directFunding:{...d.directFunding,autoPairBuyer}}),/automatic buy offer/);
 }
 assert.throws(()=>validateTradePolicy({...draft,maker_role:"seller"}),/automatic buy offer/);
 const publish=captureTradeReview(draft,buyer,"session",{action:"publish"});
 const manual=captureTradeReview(draft,buyer,"session",{action:"publish",automatic:false});
 assert.equal(manual.jointTerms,undefined);
 const {trade:offer,actor:seller}=labFixture({scene:"listed",maker:"buyer",viewer:"seller"});
 const choice={appearance:"ab".repeat(32),method:d.paymentMethod};
 offer.details=JSON.stringify({...details(offer),directFunding:d.directFunding});
 assert.equal(captureTradeReview(offer,seller,"session",{action:"match",offer,choice}).jointTerms,undefined);
 offer.details=JSON.stringify({...details(offer),offlinePairing:{joint:true,limitSats:"0"},buyerPermit:"ab".repeat(64)});
 const take=captureTradeReview(offer,seller,"session",{action:"match",offer,choice});
 for(const review of [publish,take]){
  assert.match(review.jointTerms!,/payment clock at match.*offline.*no compensation.*both traders.*dispute.*separate funding.*penalty/i);
  assert.match(review.depositTerms!,/With separate funding/);
  assert.ok(tradeSigningDiagram(review)!.note!.includes(review.jointTerms!));
  assert.doesNotMatch(tradeSigningDiagram(review)!.note!,/After pairing, Arket enforces/);
 }
 assert.match(tradeSigningDiagram(take)!.signers[0].signs,/free joint renewal/);
});

for(const maker of ["buyer","seller"] as const){
 test(`signing review retains exact release outputs and the offline buyer approval: ${maker}`,async()=>{
  const f=await tradeCryptoFixture(maker);try{
   const original=JSON.stringify(f.trade),view=tradeSigningDiagram(captureTradeReview(f.trade,f.sellerMember.actor,"session",{action:"release"}))!,tx=f.template.arkTx;
   assert.deepEqual(view.outputs.map(o=>BigInt(o.amount!)),Array.from({length:tx.outputsLength},(_,i)=>tx.getOutput(i).amount).filter(amount=>amount!>0n));
   assert.equal(view.signers.find(s=>s.publicKey===f.buyerMember.actor)?.when,"saved");
   assert.equal(view.signers.find(s=>s.publicKey===f.sellerMember.actor)?.when,"now");
   assert.deepEqual(view.inputs.map(node=>node.outpoint),details(f.trade).locks.map(lock=>`${lock.txid}:${lock.vout}`));
   assert.equal(view.signers.length,2);
   const paid=captureTradeReview({...f.trade,state:"funded"},f.buyerMember.actor,"session",{action:"paid"});
   assert.ok(paid.paymentReport);
   assert.equal(paid.paymentReport.buyerPayoutSats,String(tx.getOutput(0).amount));
   assert.equal(tradeSigningDiagram(paid),undefined);
   assert.equal(paid.paymentReport.feeSats,maker==="buyer"?f.trade.maker_fee_sats:f.trade.taker_fee_sats);
   assert.equal(view.inputs.reduce((n,i)=>n+BigInt(i.amount!),0n),view.outputs.reduce((n,i)=>n+BigInt(i.amount!),0n));
   assert.equal(JSON.stringify(f.trade),original);
  }finally{f.close();}
 });
 test(`funding diagrams match the publication and paired escrow script branches: ${maker}`,async()=>{
  const f=await tradeCryptoFixture(maker);try{
   const d=details(f.trade),draft={...f.trade,state:"draft" as const,taker:undefined,details:JSON.stringify({...d,taker:undefined,makerBondPaired:undefined,latestMatchAt:1800000000,directFunding:{fundingWindow:9000,autoPairBuyer:maker==="buyer"||undefined},locks:[]})};
   const review=captureTradeReview(draft,draft.maker,"session",{action:"publish",automatic:false});
   assert.match(review.depositTerms!,/cancel early or miss the funding deadline.*100% of your matched deposit.*50%.*50%/);
   const publish=tradeSigningDiagram(review)!;
   assert.deepEqual(publish.outputs.map(o=>o.amount),[draft.maker_bond_sats]);assert.equal(publish.inputs[0].amount,draft.maker_bond_sats);
   assert.equal(publish.outputs[0].label,"Locked deposit");assert.equal(publish.inputs[0].outpoint,undefined);
   assertEscrowPairs(publish.outputs[0],draft,"maker_bond");
   assert.deepEqual(publish.signers.map(s=>s.publicKey),[draft.maker]);
   const limit=automaticPairingLimit(draft,review.terms);
   assert.equal(limit,maker==="buyer"?"0":"110000");
   assert.equal(automaticPairingLimit({...draft,minimum_sats:"50000"},{...review.terms,minimumFiat:"5000"}),maker==="buyer"?"0":undefined);
   const approved=captureTradeReview(draft,draft.maker,"session",{action:"publish",availableSats:maker==="buyer"?"5000":"115330"});
   assert.equal(approved.autoPairLimitSats,limit);
   const automatic=tradeSigningDiagram(approved)!;
   if(maker==="seller"){
    const short=captureTradeReview(draft,draft.maker,"session",{action:"publish",availableSats:"115329"});
    assert.equal(short.autoPairLimitSats,limit);
    assert.equal(short.deferSale,true);
    assert.equal(approved.deferSale,false);
    assert.equal(short.publication!.required,5000n);
    assert.equal(short.automaticRequired,115330n);
    const outputs=tradeSigningDiagram(approved,"outputs")!;
    assert.deepEqual(outputs.inputs.map(i=>i.amount),["115330"]);
    assert.deepEqual(outputs.outputs.map(o=>o.amount),["5000","110330"]);
    assert.deepEqual(tradeSigningDiagram(short),automatic,"spendable sale funds do not change the deposit flow");
    assert.equal(automatic.inputLabel,"From");
    assert.equal(automatic.outputLabel,"To");
    assert.equal(automatic.inputs[0].label,"Your wallet");
   }
   assert.equal(review.autoPairLimitSats,undefined,"a separate review cannot change the original approval");
   assert.deepEqual(automatic.inputs.map(i=>i.amount),[draft.maker_bond_sats]);
   assert.deepEqual(automatic.outputs.map(o=>[o.label,o.amount]),[["Locked deposit",draft.maker_bond_sats]]);
   assert.equal(automatic.signers[1].when,"later");
   assert.match(automatic.outputs[0].spendApproval!.help,/Arket and the Ark provider.*escrow/);
   if(maker==="buyer"){
    assert.match(automatic.note!,/Arket enforces the deadline.*seller’s advance approval.*no timelock/);
    assert.doesNotMatch(automatic.outputs[0].spendApproval!.help,/timelock/);
   }
   const taker=f[maker==="buyer"?"sellerMember":"buyerMember"].actor;
   const offer={...draft,state:"listed" as const};
   const match=tradeSigningDiagram(captureTradeReview(offer,taker,"session",{action:"match",offer,choice:{appearance:"ab".repeat(32),method:d.paymentMethod}}))!;
   assert.deepEqual(match.outputs.map(o=>o.amount),maker==="buyer"?["105000"]:[draft.taker_bond_sats]);
   assertEscrowPairs(match.outputs[0],f.trade,"taker_bond");
   if(maker==="buyer"){
    const pairedOffer={...offer,details:JSON.stringify({...details(offer),offlinePairing:{limitSats:"0"},buyerPermit:"ab".repeat(64)})};
    const take=tradeSigningDiagram(captureTradeReview(pairedOffer,taker,"session",{action:"match",offer:pairedOffer,choice:{appearance:"ab".repeat(32),method:d.paymentMethod}}))!;
    assert.match(take.note!,/Arket enforces the deadline.*seller’s advance approval.*no timelock/);
    assert.match(take.signers[0].signs,/approve the buyer’s deposit split/);
   }
   if(maker==="seller"){
    const prefunded={...draft,details:JSON.stringify({...details(draft),directFunding:{fundingWindow:9000,autoPairSellerMaxSats:draft.principal_sats}})};
    const reserve=tradeSigningDiagram(captureTradeReview(prefunded,draft.maker,"session",{action:"publish"}))!;
    assert.equal(reserve.inputs[0].amount,"105000");
    assert.deepEqual(reserve.outputs.map(o=>o.amount),["5000","100000"]);
    assertEscrowPairs(reserve.outputs[0],prefunded,"maker_bond");
    assert.equal(reserve.outputs[1].spendApproval,undefined);
    assert.equal(reserve.outputs[1].person?.publicKey,draft.maker);
    assert.equal(captureTradeReview(prefunded,draft.maker,"session",{action:"publish"}).amount,5000n);
    const matched={...f.trade,state:"matched" as const,details:JSON.stringify({...d,makerBondPaired:undefined,locks:[{...d.locks[0],value:5000},d.locks[1]]})};
    const lock=tradeSigningDiagram(captureTradeReview(matched,matched.maker,"session",{action:"lock"}))!;
    assertEscrowPairs(lock.outputs[0],f.trade,"maker_bond");
    assert.deepEqual(lock.inputs.map(i=>i.amount),["5000","100000"]);
    assert.deepEqual(lock.outputs.map(o=>o.amount),["105000"]);
    assert.equal(lock.signers[0].publicKey,matched.maker);
    assert.equal(lock.signers[1].platform,true);
   }
   assert.equal(match.signers[0].publicKey,taker);assert.equal(match.signers[0].appearance,"ab".repeat(32));
   assert.equal(match.signers.length,1);
  }finally{f.close();}
 });
 test(`withdrawal and cooperative return diagrams reuse execution's exact recipients: ${maker}`,async()=>{
  for(const outcome of ["withdraw","refund","unpaired refund"] as const){
   const kind=outcome==="withdraw"?"withdraw":"refund",unpaired=outcome==="unpaired refund";
   const f=kind==="withdraw"?await withdrawalCryptoFixture(maker):await refundCryptoFixture(maker,undefined,unpaired?["maker_bond","taker_bond"]:undefined);try{
    const plan=tradeSigningDiagram(captureTradeReview(f.trade,f[maker+"Member" as "buyerMember"|"sellerMember"].actor,"session",{action:kind}))!;
    assert.deepEqual(plan.outputs.map(o=>BigInt(o.amount!)),payouts(f.trade).map(o=>o.amount));
    assert.equal(plan.outputs.reduce((n,o)=>n+BigInt(o.amount!),0n),plan.inputs.reduce((n,o)=>n+BigInt(o.amount!),0n));
    assert.equal(plan.signers.filter(s=>s.platform).length,kind==="withdraw"||unpaired?1:0);
    if(kind==="refund")assert.match(plan.note!,unpaired?/maker and Arket sign/:/Both traders sign/);
   }finally{f.close();}
  }
 });
 test(`independent cancellation never includes the other trader's inputs: ${maker}`,async()=>{
  const f=await tradeCryptoFixture(maker);try{
   const d=details(f.trade),trade={...f.trade,state:"matched" as const,details:JSON.stringify({...d,paymentReadyAt:undefined,deadline:undefined,timingProof:undefined,payout:undefined,releaseConsent:undefined})};
   const actor=trade.maker,own=earlyReturnTrade(trade,actor),review=tradeSigningDiagram(captureTradeReview(trade,actor,"session",{action:"cancel_early"}))!;
   assert.deepEqual(review.outputs.map(o=>BigInt(o.amount!)),payouts(own).map(o=>o.amount));
   assert.equal(review.inputs.length,details(own).locks.length);
   assert.equal(review.signers.some(s=>s.publicKey===trade.taker),false);
   const cancelled={...trade,details:JSON.stringify({...details(trade),outcome:"early_refund",earlyCancellation:{consent:{command:{actor}},returns:{}}})};
   const peer=trade.taker!,returned=tradeSigningDiagram(captureTradeReview(cancelled,peer,"session",{action:"return_cancelled"}))!,peerPlan=earlyReturnTrade(cancelled,peer);
   assert.deepEqual(returned.outputs.map(o=>BigInt(o.amount!)),payouts(peerPlan).map(o=>o.amount));
   assert.equal(returned.signers.some(s=>s.publicKey===actor),false);
  }finally{f.close();}
 });
 test(`ruling review and either-trader approval keep one signed allocation: ${maker}`,async()=>{
  const f=await tradeCryptoFixture(maker);try{
   const d=details(f.trade),allocation=returnContributions(maker).map(row=>({...row,buyerBps:3333,sellerBps:5667,arbiterBps:1000}));
   const trade={...f.trade,state:"disputed" as const,details:JSON.stringify({...d,outcome:"dispute",approvers:"either",allocation})};
   for(const actor of [f.buyerMember.actor,f.sellerMember.actor]){
    const review=tradeSigningDiagram(captureTradeReview(trade,actor,"session",{action:"accept_ruling"}))!;
    assert.deepEqual(review.outputs.map(o=>BigInt(o.amount!)),payouts(trade).map(o=>o.amount));
    assert.equal(review.signers.filter(s=>s.when==="now").length,1);assert.equal(review.signers[0].publicKey,actor);
    assert.equal(review.signers.some(s=>s.when==="saved"&&s.label==="Platform"&&s.platform),true);
   }
   const review=tradeSigningDiagram({trade,action:"ruling",actor:d.arbiter,allocation,approvers:"either"})!;
   assert.equal(review.signers.filter(s=>s.when==="either").length,2);assert.deepEqual(review.outputs.map(o=>BigInt(o.amount!)),payoutAmounts(trade).map(o=>o.amount));
   const bitcoin=tradeSigningDiagram({trade,action:"bitcoin_ruling",actor:f.buyerMember.actor})!;
   assert.ok(bitcoin.inputs.some(node=>node.label==="Sale and seller’s deposit"&&node.amount==="105000"));
   assert.deepEqual(bitcoin.inputs.map(node=>node.outpoint),d.locks.map(lock=>`${lock.txid}:${lock.vout}`));
   assert.deepEqual(bitcoin.outputs.map(o=>BigInt(o.amount!)),payoutAmounts(trade).map(o=>o.amount));
   assert.deepEqual(bitcoin.signers.map(s=>[s.signs,s.platform??false]),[["Exact payout",false],["Unilateral exit payout",true]]);
   const request=tradeSigningDiagram(captureTradeReview(trade,f.buyerMember.actor,"session",{action:"dispute"}))!;
   assert.equal(request.outputs[0].amount,undefined);
   assert.deepEqual(request.signers.map(({signs,when})=>[signs,when]),[
    ["Dispute request and one free renewal","now"],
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
  const reviewedWindow=review.terms.paymentOptions[0].seconds;
  assert.equal(tradeReviewIsCurrent(review,trade,actor,"session"),true);
  assert.equal(tradeReviewIsCurrent(review,trade,f.sellerMember.actor,"session"),false);
  assert.equal(tradeReviewIsCurrent(review,trade,actor,"next-session"),false);
  assert.equal(tradeReviewIsCurrent(review,{...trade,event_seq:"99",event_at:"2026-12-13T09:00:00Z"},actor,"session"),true);
  for(const changed of [
   {state:"cancelling" as const},{fiat_minor:"10100"},{maker_fee_sats:"1500"},
   {details:JSON.stringify({...f.data,locks:[...f.data.locks].reverse()})},
   {details:JSON.stringify({...f.data,generation:crypto.randomUUID()})},
   {details:undefined},
  ])assert.equal(tradeReviewIsCurrent(review,{...trade,...changed},actor,"session"),false);
  trade.revision=String(BigInt(trade.revision)+1n);
  const changed=details(trade);
  changed.paymentOptions[0].seconds+=3600;
  trade.details=JSON.stringify(changed);
  assert.equal(tradeReviewIsCurrent(review,trade,actor,"session"),false);
  assert.equal(review.terms.paymentOptions[0].seconds,reviewedWindow);
 }finally{f.close();}
});

test("only a live, unreserved draft can start or confirm a new publication",()=>{
 const {trade,actor}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"});
 const d=details(trade),expires=d.draftExpiresAt!*1000;
 const review=captureTradeReview(trade,actor,"session",{action:"publish"});
 for(const [now,eligible] of [[expires-1,true],[expires,false]] as const){
  assert.equal(fundingReviewState(trade,actor,{now}).action,eligible?"publish":undefined);
  assert.equal(tradeReviewIsCurrent(review,trade,actor,"session",{now}),eligible);
 }
 for(const change of [{discardedAt:LAB_TIME/1000},{funding:{[actor]:{operation:"saved",locks:[]}}},
  {locks:[{role:"maker_bond"}]},{rollover:{}}]){
  const reserved={...trade,details:JSON.stringify({...d,...change})};
  assert.equal(fundingReviewState(reserved,actor,{now:LAB_TIME}).action,undefined);
 }
 assert.equal(tradeReviewIsCurrent(review,trade,actor,"session",{now:LAB_TIME,pending:true}),false);
 assert.equal(tradeReviewIsCurrent(review,trade,actor,"session",{now:LAB_TIME,availability:{action:"discard",pending:true}}),false);
 assert.equal(fundingReviewState(trade,"another identity",{now:LAB_TIME}).action,undefined);
 const retired=labFixture({scene:"draft",maker:"buyer",viewer:"buyer",scenario:"retired"});
 assert.equal(fundingReviewState(retired.trade,actor,{now:LAB_TIME}).action,undefined);
});

test("a saved change blocks withdrawal even after review and expiry",()=>{
 const {trade,actor}=labFixture({scene:"listed",maker:"buyer",viewer:"buyer",scenario:"retired"});
 const review=captureTradeReview(trade,actor,"session",{action:"withdraw"});
 const end=details(trade).publicUntil!*1000;
 for(const now of [end-1,end]){
  assert.equal(tradeReviewIsCurrent(review,trade,actor,"session",{now}),true);
  for(const availability of [{action:"pause",pending:true},{action:"resume",pending:false,unknown:true}] as const)
   assert.equal(tradeReviewIsCurrent(review,trade,actor,"session",{now,availability}),false);
 }
});

test("a seller's lock review ends when the funding window closes",()=>{
 const {trade,actor}=labFixture({scene:"buyer-funded",maker:"seller",viewer:"seller"});
 const review=captureTradeReview(trade,actor,"session",{action:"lock"});
 const end=details(trade).fundingDeadline!*1000;
 assert.equal(tradeReviewIsCurrent(review,trade,actor,"session",{now:end-1}),true);
 assert.equal(tradeReviewIsCurrent(review,trade,actor,"session",{now:end}),false);
});

for(const maker of ["buyer","seller"] as const)test(`a taker's cancellation review expires exactly when full recovery opens, maker ${maker}`,()=>{
 const viewer=maker==="buyer"?"seller":"buyer";
 const {trade,actor}=labFixture({scene:"matched",maker,viewer});
 const d=details(trade),end=d.fundingDeadline!*1000,sale=viewer==="seller"?100000n:0n;
 const cancel=captureTradeReview(trade,actor,"session",{action:"cancel_early"},end-1);
 const recover=captureTradeReview(trade,actor,"session",{action:"cancel_early"},end);
 assert.partialDeepStrictEqual(cancel.earlyReturn,{kind:"voluntary",ownReturn:sale,penalty:5000n,platformFee:2500n,compensation:2500n});
 assert.partialDeepStrictEqual(recover.earlyReturn,{kind:"closure",ownReturn:sale+5000n,compensation:2500n,unlockAt:d.latestMatchAt!+d.directFunding!.fundingWindow});
 const voluntary=tradeSigningDiagram(cancel)!,closure=tradeSigningDiagram(recover)!;
 assert.equal(voluntary.outputs.find(node=>node.person?.platform)?.amount,"2500");
 assert.deepEqual(closure.inputs.map(node=>node.outpoint),d.locks.filter(lock=>lock.role==="taker_bond").map(lock=>`${lock.txid}:${lock.vout}`));
 assert.deepEqual(closure.outputs.map(node=>[node.person?.publicKey,node.amount]),[[actor,String(sale+5000n)]]);
 assert.deepEqual(closure.signers.map(s=>s.publicKey??s.platform),[actor,true]);
 assert.match(closure.note!,/separately/);
 if(maker==="buyer"){
  const paired={...trade,details:JSON.stringify({...d,makerBondPaired:true,offlinePairing:{limitSats:"0",operation:d.locks[0].txid},buyerPermit:"ab".repeat(64)})};
  const recovery=captureTradeReview(paired,actor,"session",{action:"cancel_early"},end);
  assert.partialDeepStrictEqual(recovery.earlyReturn,{kind:"closure",ownReturn:105000n,compensation:2500n,unlockAt:undefined});
  assert.match(tradeSigningDiagram(recovery)!.note!,/separately using the approval/);
 }
 for(const [now,closed] of [[end-1,false],[end,true],[end+1,true]] as const){
  assert.equal(tradeReviewIsCurrent(cancel,trade,actor,"session",{now}),!closed);
  assert.equal(tradeReviewIsCurrent(recover,trade,actor,"session",{now}),closed);
 }
 assert.equal(tradeReviewIsCurrent(recover,trade,actor,"next",{now:end}),false);
 assert.equal(tradeReviewIsCurrent(recover,trade,trade.maker,"session",{now:end}),false);
 const pending={...trade,details:JSON.stringify({...d,funding:{[actor]:{operation:"saved",locks:[]}}})};
 assert.equal(tradeReviewIsCurrent(recover,pending,actor,"session",{now:end}),false);
 for(const [value,owner] of [[trade,trade.maker],[{...trade,details:JSON.stringify({...d,makerBondPaired:true})},actor]] as const){
  const review=captureTradeReview(value,owner,"session",{action:"cancel_early"},end-1);
  assert.equal(review.earlyReturn?.kind,"voluntary");
  assert.equal(tradeReviewIsCurrent(review,value,owner,"session",{now:end}),true);
 }
});

test("a priced take stays current against its original offer and expires if that offer changes",async()=>{
 const f=await tradeCryptoFixture("seller");
 try{
  const d={...f.data,taker:undefined,acceptedRate:undefined,locks:f.data.locks.slice(0,1),directFunding:{fundingWindow:9000},publicUntil:LAB_TIME/1000+60};
  const offer={...f.trade,state:"listed" as const,taker:undefined,details:JSON.stringify(d)};
  const quote=selectTradeAmount(offer,offer.fiat_minor,d.rate,d);
  const actor=f.buyerMember.actor;
  const review=captureTradeReview(quote,actor,"session",{action:"match",offer,choice:{appearance:"",method:d.paymentMethod}});
  assert.notEqual(quote.details,offer.details);
  assert.equal(tradeReviewIsCurrent(review,offer,actor,"session",{now:LAB_TIME}),true);
  assert.equal(tradeReviewIsCurrent(review,offer,actor,"session",{now:LAB_TIME,available:false}),false);
  assert.equal(tradeReviewIsCurrent(review,offer,actor,"session",{now:d.publicUntil*1000}),false);
  assert.equal(tradeReviewIsCurrent(review,{...offer,maker_bond_sats:"2500"},actor,"session",{now:LAB_TIME}),false);
  assert.equal(tradeReviewIsCurrent(review,{...offer,details:JSON.stringify({...d,contractDescription:"Changed instructions"})},actor,"session",{now:LAB_TIME}),false);
 }finally{f.close();}
});

test("a verified free renewal from either trader keeps an unchanged release review and expires on any settlement change",async()=>{
 const f=await tradeCryptoFixture("seller");
 try{
  await reportPaymentFixture(f);
  await renewEscrowFixture(f);
  const actor=f.sellerMember.actor,review=captureTradeReview(f.trade,actor,"session",{action:"release"});
  const diagram=tradeSigningDiagram(review)!;
  assert.deepEqual(diagram.inputs.map(row=>row.outpoint),f.data.locks.map(lock=>`${lock.txid}:${lock.vout}`));
  assert.equal(diagram.signers.find(s=>s.platform)?.when,"later");
  assert.match(diagram.signers.find(s=>s.publicKey===f.buyerMember.actor)!.signs,/signed payment report/);
  assert.match(diagram.note!,/arbitrator and the Ark provider/);
  const changed={...f.trade,details:JSON.stringify({...f.data,payout:f.early})};
  assert.equal(tradeReviewIsCurrent(review,changed,actor,"session"),false);
  assert.equal(tradeSigningDiagram(captureTradeReview(changed,actor,"session",{action:"release"}))!.signers.some(s=>s.platform),false);
  const payload={generation:f.data.generation,locks:f.data.locks,refresh:await signDisputeRefresh(f.seller,f.sellerMember,f.trade)};
  const advance=renewalConsent(f,"seller","renew_escrow",payload);
  const next=(changes={})=>({...f.trade,revision:String(BigInt(f.trade.revision)+1n),event_seq:"99",event_at:"2026-07-04T14:59:00Z",
   details:JSON.stringify({...f.data,renewal:advance,followUpAt:123,...changes})});
  const approved=reviewAfterRenewalApproval(review,next())!;
  assert.equal(tradeReviewIsCurrent(approved,next(),actor,"session"),true);
  assert.equal(tradeReviewIsCurrent(approved,next(),actor,"other-session"),false);
  // Only the maker's detail response includes the pairing proof. Either
  // side of the approval can instead come from a snapshot.
  const proof={pairingSignatures:"AQID"};
  const detail=captureTradeReview({...f.trade,details:JSON.stringify({...f.data,...proof})},actor,"session",{action:"release"});
  assert.equal(tradeReviewIsCurrent(reviewAfterRenewalApproval(detail,next())!,next(),actor,"session"),true);
  assert.equal(tradeReviewIsCurrent(reviewAfterRenewalApproval(review,next(proof))!,next(proof),actor,"session"),true);
  assert.equal(reviewAfterRenewalApproval(detail,next({pairingSignatures:"BAUG"})),detail);
  assert.equal(reviewAfterRenewalApproval(detail,next({pairingConsent:advance})),detail);
  const buyerApproval=next({renewal:renewalConsent(f,"buyer","renew_escrow",{...payload,refresh:await signDisputeRefresh(f.buyer,f.buyerMember,f.trade)})});
  assert.equal(tradeReviewIsCurrent(reviewAfterRenewalApproval(review,buyerApproval)!,buyerApproval,actor,"session"),true);
  for(const changes of [
   {renewal:renewalConsent(f,"seller","renew_escrow",{...payload,refresh:{...payload.refresh,feeSats:1}})},
   {renewal:renewalConsent(f,"seller","renew_escrow",{...payload,refresh:{feeSats:0}})},
   {renewal:renewalConsent(f,"buyer","renew_escrow",payload)},
   {renewal:{...advance,signature:"00".repeat(64)}},
   {locks:[...f.data.locks].reverse()},{paymentReport:undefined},{feeAddress:f.buyerMember.address},
  ])assert.equal(reviewAfterRenewalApproval(review,next(changes)),review);
  assert.equal(reviewAfterRenewalApproval(review,{...next(),fiat_minor:"12000"}),review);
 }finally{f.close();}
});
