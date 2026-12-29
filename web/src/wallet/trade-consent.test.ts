import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {sha256} from "@noble/hashes/sha2.js";
import {COORDINATOR, NETWORK, POLICY, hex} from "../protocol";
import {signTrade} from "./keys";
import {DefaultVtxo,SingleKey} from "@arkade-os/sdk";
import {checkpointTrade, details, pairingEvidence, receivingAddress, settlementPlan, tradeCommandBytes, timingProofBytes, verifyReleaseConsent, verifyTradeConsent} from "../trade/model";
import {tradeActivityBindings} from "../trade/activity";
import {paidTradeFixture,renewalConsent,tradeCryptoFixture,signDirectFixture,ruleFixture} from "../../test/trade-fixture";
import {sellerPairingFixture} from "../../test/seller-pairing-fixture";
import {signDisputeRefresh,signPayout} from "./trade";
import {returnContributions} from "../trade/terms";
import {verifyRate} from "../trade/rates";
import {financialPSBT} from "./psbt";

test("a repeated receiver reuses its address only for the same owner and operator",async t=>{
  const newKey=async()=>hex(await SingleKey.fromRandomBytes().xOnlyPublicKey());
  const owner=await newKey(),operator=await newKey(),other=await newKey();
  const derive=t.mock.method(DefaultVtxo.Script.prototype,"address");
  const original=receivingAddress(owner,operator);
  assert.equal(receivingAddress(owner,operator),original);
  assert.equal(derive.mock.callCount(),1);
  assert.notEqual(receivingAddress(owner,other),original);
  assert.notEqual(receivingAddress(other,operator),original);
  assert.equal(derive.mock.callCount(),3);
  assert.throws(()=>receivingAddress(owner,owner),/Invalid Ark receiving key/);
  assert.throws(()=>receivingAddress(owner.slice(0,-1),owner.slice(-1)+operator),/Invalid Ark receiving key/);
});

test("indexed fees validate the exact receiver and index without a treasury account in the app",async()=>{
  const f=await tradeCryptoFixture();
  try{
    f.trade.state="funded";
    await signDirectFixture(f);
    const {operator,arbiter,feeAddress}=f.data,options={operator,arbiter,feeAddress};
    const feeKey=hex(await SingleKey.fromRandomBytes().xOnlyPublicKey());
    const indexed={...f.data,feeIndex:0,feeKey,feeAddress:receivingAddress(feeKey,operator)};
    verifyTradeConsent(f.trade,f.data,options);
    verifyTradeConsent(f.trade,indexed,options);
    verifyTradeConsent(f.trade,{...indexed,feeIndex:0x7fffffff},options);
    for(const change of [{feeIndex:-1},{feeIndex:0.5},{feeIndex:0x80000000},{feeIndex:undefined},
      {feeKey:undefined},{feeKey:"ff".repeat(32)},{feeKey:operator},{feeAddress},
      {feeKey:f.data.maker.payoutKey,feeAddress:f.data.maker.address},
      {feeKey:f.data.taker!.payoutKey,feeAddress:f.data.taker!.address}]){
      assert.throws(()=>verifyTradeConsent(f.trade,{...indexed,...change},options),/platform fee|fee terms/);
    }
  }finally{f.close();}
});

test("a signed normal payout does not replace the buyer's payment report",async()=>{
  const f=await paidTradeFixture("buyer");
  try{
    await signDirectFixture(f);
    const d=f.data;
    verifyTradeConsent(f.trade,d);
    verifyReleaseConsent(f.trade,f.early,d);
    const stripped={...d,paymentReport:undefined,readinessRenewal:undefined};
    assert.throws(()=>verifyTradeConsent(f.trade,stripped),/payment report/);
    assert.throws(()=>verifyReleaseConsent(f.trade,f.early,stripped),/payment report/);
    for(const paymentReport of [undefined,{...d.paymentReport!,signature:"00".repeat(64)},
      renewalConsent(f,"buyer","paid",{renewedRelease:"00".repeat(32)})]){
      const changed={...d,paymentReport};
      assert.throws(()=>verifyTradeConsent(f.trade,changed),/payment report|buyer’s approval/);
      assert.throws(()=>verifyReleaseConsent(f.trade,f.early,changed),/payment report|buyer’s approval/);
    }
  }finally{f.close();}
});

test("draft and match consent accept reordered fields and reject changed trade terms",async()=>{
 const f=await tradeCryptoFixture();try{
  f.trade.state="funded";
  await signDirectFixture(f);
  verifyTradeConsent(f.trade);
  // The same authenticated quote and script can appear in many revisions.
  // A prior success must never extend the price window or mask a new delay.
  const {rate,arbiter,delay}=f.data;
  const quoted=Date.parse(rate.as_of);
  verifyRate(rate,arbiter,true,quoted);
  assert.throws(()=>verifyRate(rate,arbiter,true,quoted+16*60_000),/expired/);
  assert.throws(()=>verifyTradeConsent(f.trade,{...f.data,delay:delay+512}),/observed take output/);
  verifyTradeConsent(structuredClone(f.trade));
  for(const change of [
    {directFunding:undefined},{directFunding:{fundingWindow:5400}},
    {latestMatchAt:undefined},{latestMatchAt:499999999},{latestMatchAt:0xffffffff},
    {fundingDeadline:undefined},{fundingDeadline:f.data.fundingDeadline!+1},
  ])assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,...change})}),/funding/);
  for(const reserve of [undefined,0,"367200",367200+3600]){
    const details=JSON.stringify({...f.data,reserve});
    assert.throws(()=>verifyTradeConsent({...f.trade,details}),/signed escrow reserve/);
  }
  const reverseFields=(value:object)=>Object.fromEntries(Object.entries(value).reverse());
  const reordered={...f.data,maker:reverseFields(f.data.maker),taker:reverseFields(f.data.taker!),
   rate:reverseFields(f.data.rate!),acceptedRate:reverseFields(f.data.acceptedRate!)};
  verifyTradeConsent({...f.trade,details:JSON.stringify(reordered)});
  for(const role of ["maker","taker"] as const){
   const person=reordered[role];
   const {bitcoinAddress,...missingAddress}=person;
   const otherAddress=reordered[role==="maker"?"taker":"maker"].bitcoinAddress;
   assert.notEqual(bitcoinAddress,otherAddress);
   for(const changed of [missingAddress,{...person,bitcoinAddress:otherAddress},{...person,extra:"unsigned"}]){
    assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...reordered,[role]:changed})}),/signed participant consent/);
   }
  }
  for(const change of [{trade_id:crypto.randomUUID()},{network:NETWORK==="mainnet"?"mutinynet":"mainnet"},{coordinator:"another-market"}] as const){
    const command={...f.data.makerConsent.command,...change};
    const makerConsent={command,signature:signTrade(tradeCommandBytes(command),f[f.trade.maker_role],f.trade.id)};
    assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,makerConsent})}),/participant consent/);
  }
  const match=f.data.matchProof!;
  for(const [coordinator,network] of [[COORDINATOR,"mainnet"],["another-market",NETWORK]]){
    const bytes=new TextEncoder().encode(`arket.match.v4|${coordinator}|${network}|${POLICY}|${f.trade.id}|${f.data.generation}|${match.window}|${match.matchedAt}|ach|86400|367200||`);
    const signature=hex(await f.arbiter.signMessage(sha256(bytes)));
    assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,matchProof:{...match,signature}})}));
  }
  assert.ok(details(checkpointTrade(f.trade)).matchProof); // The authenticated stamp survives essential recovery.
  assert.throws(()=>verifyTradeConsent({...f.trade,fiat_currency:"EUR"}));
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,paymentOptions:[{...f.data.paymentOptions[0],method:"wise"}],publicDuration:86400,paymentMethod:"wise"})}));
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,acceptedRate:{...f.data.acceptedRate,as_of:new Date().toISOString()}})}));
  // Arithmetic is not authentication: moving the readiness clock together
  // keeps deadline == readyAt + window, yet only the coordinator's signature
  // separates the true clock from the forged one.
  const moved={...f.data,paymentReadyAt:f.data.paymentReadyAt!+3600,deadline:f.data.deadline!+3600};
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify(moved)}));
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,matchProof:undefined})}));
  assert.throws(()=>verifyTradeConsent({...f.trade,trade_window:undefined,details:JSON.stringify(f.data)}));
  assert.throws(()=>verifyTradeConsent({...f.trade,trade_window:43200,details:JSON.stringify(f.data)}));
  // Re-stamping by the very authority gates the check: the identical moved
  // fields verify once the coordinator signs them, proving the signature—
  // not the arithmetic—decides.
  const restamped={...f.data,paymentReadyAt:f.data.paymentReadyAt!+3600,deadline:f.data.deadline!+3600};
  const clock={method:f.data.paymentMethod,window:restamped.paymentOptions[0].seconds,readyAt:restamped.paymentReadyAt!,deadline:restamped.deadline!};
  restamped.timingProof={...clock,
    signature:hex(await f.arbiter.signMessage(sha256(timingProofBytes(f.trade.id,f.data.generation,clock))))};
  verifyTradeConsent({...f.trade,details:JSON.stringify(restamped)});
 }finally{f.close();}
});

test("a compact seller authorization binds the publication deposit and the funded output for both wallets",async()=>{
 const f=await sellerPairingFixture();
 try{
  const {trade,data:d,pairingConsent,released,operation}=f;
  const pending={...d,outcome:"pairing" as const,pairingConsent};
  const verifiedPairings=new Set<string>(),options={wallet:f.wallet,verifiedPairings};
  verifyTradeConsent(trade,{...pending,released},options);
  verifyTradeConsent(trade,pending,options);
  for(const view of [pending,{...pending,released}]){
   assert.equal(pairingEvidence(trade,view)?.operation,operation);
   const activity=tradeActivityBindings([{...trade,details:JSON.stringify(view)}]);
   assert.ok(activity.covered.has(operation));
   assert.deepEqual(activity.txids,[],"a pairing does not settle the trade");
  }
  verifyReleaseConsent(trade,released,pending);
  assert.throws(()=>verifyTradeConsent(trade,{...pending,released:f.early},options),/authorized output/);
  assert.throws(()=>verifyReleaseConsent(trade,f.early,pending),/exact authorized/);
  const lock=financialPSBT(released.signedArkTx).getOutput(0);
  const combined={role:"maker_bond" as const,txid:operation,vout:0,value:Number(lock.amount),script:hex(lock.script!)};
  const paired={...d,makerBondPaired:true as const,pairingConsent,locks:[combined,d.locks[1]]};
  verifyTradeConsent(trade,paired,options);
  for(const changed of [
    {directFunding:{...d.directFunding,bitcoinTakes:true}},
    {bitcoinFunding:{operation}},
    {locks:[...paired.locks,{...combined,role:"principal"}]},
    {earlyCancellation:{sellerDefault:true}},
  ])assert.throws(()=>verifyTradeConsent({...trade,details:JSON.stringify({...paired,...changed})},undefined,options),/unsupported escrow terms/);
  verifyTradeConsent(checkpointTrade({...trade,details:JSON.stringify(paired)}),undefined,options);
  for(const change of [{txid:d.locks[0].txid},{value:5000},{vout:1},{script:d.locks[0].script}])
   assert.throws(()=>verifyTradeConsent(trade,{...paired,locks:[{...combined,...change},d.locks[1]]},options),/paired deposit/);
  const payload=JSON.parse(pairingConsent.command.payload);
  for(const change of [{operation:d.locks[0].txid},{securePrincipal:"99999"},{generation:crypto.randomUUID()},
    {locks:[{...payload.locks[0],value:105000}]},{payout:released}]){
   const changed=renewalConsent(f,"seller","pair_bond",{...payload,...change});
   assert.throws(()=>verifyTradeConsent(trade,{...paired,pairingConsent:changed},options),/paired deposit|principal/);
  }
  assert.throws(()=>verifyTradeConsent(trade,{...paired,pairingConsent:{...pairingConsent,signature:"ff".repeat(64)}},options),/authorization/);
 }finally{f.close();}
});

test("the buyer’s signed spend identifies the original pairing even when later locks replace it",async t=>{
 const f=await tradeCryptoFixture("buyer",undefined,undefined,undefined,false);
 t.after(()=>f.close());
 const {trade,data:d}=f;
 trade.state="matched";
 delete d.paymentReadyAt;delete d.deadline;delete d.timingProof;
 await signDirectFixture(f);
 const plan=settlementPlan(trade,{outcome:"pairing"});
 const payout=await signPayout(f.wallet,f.buyer,f.buyerMember,plan);
 const pairingConsent=renewalConsent(f,"buyer","pair_bond",{generation:d.generation,locks:plan.locks,payout});
 const pending={...d,outcome:"pairing" as const,pairingConsent};
 verifyTradeConsent(trade,pending,{wallet:f.wallet});
 const operation=financialPSBT(payout.signedArkTx).id;
 assert.equal(pairingEvidence(trade,pending)?.operation,operation);
 const replacement={...d,pairingConsent,makerBondPaired:true as const,locks:d.locks.map(l=>({...l,txid:"cd".repeat(32)}))};
 const activity=tradeActivityBindings([{...trade,details:JSON.stringify(replacement)}]);
 assert.ok(activity.covered.has(plan.locks[0].txid));
 assert.ok(activity.covered.has(operation));
 assert.deepEqual(activity.txids,[]);
 // Display can group these transactions. A changed lock needs verified renewal evidence.
 assert.throws(()=>verifyTradeConsent(trade,replacement,{wallet:f.wallet}));
});

for(const previousState of ["matched","cancelling"] as const)
test(`a paired escrow disputed from ${previousState} before payment retains verifiable consent through a ruling`,async()=>{
 const f=await sellerPairingFixture();
 try{
  const {trade,data:d,pairingConsent,released,operation}=f;
  const lock=financialPSBT(released.signedArkTx).getOutput(0);
  Object.assign(d.locks[0],{txid:operation,value:Number(lock.amount),script:hex(lock.script!)});
  d.makerBondPaired=true;d.pairingConsent=pairingConsent;
  trade.details=JSON.stringify(d);
  if(previousState==="cancelling"){
    const payout=await signPayout(f.wallet,f.buyer,f.buyerMember,settlementPlan(trade,{outcome:"refund"}));
    d.cancellation=renewalConsent(f,"buyer","cancel",{previousState:"matched",payout});
    d.cancellationState="matched";trade.revision=String(Number(trade.revision)+1);
  }
  trade.state=previousState;trade.details=JSON.stringify(d);
  const refresh=await signDisputeRefresh(f.seller,f.sellerMember,trade);
  const opening={generation:d.generation,previousState,locks:d.locks,refresh};
  d.statementDeadline=Math.floor(Date.now()/1000)+86400;
  d.dispute=renewalConsent(f,"seller","dispute",opening);
  trade.state="disputed";trade.details=JSON.stringify(d);
  const options={wallet:f.wallet};
  verifyTradeConsent(checkpointTrade(trade),undefined,options);
  const postPayment=renewalConsent(f,"seller","dispute",{...opening,previousState:"funded"});
  assert.throws(()=>verifyTradeConsent(trade,{...d,dispute:postPayment},options),/payment window/);
  assert.throws(()=>verifyTradeConsent(trade,{...d,dispute:{...d.dispute!,signature:"00".repeat(64)}},options),/opening authorization/);
  if(d.cancellation)assert.throws(()=>verifyTradeConsent(trade,{...d,cancellation:undefined},options),/payment window/);
  await ruleFixture(f,returnContributions("seller"),"seller","seller");
  trade.state="adjudicating";trade.details=JSON.stringify(d);
  verifyTradeConsent(checkpointTrade(trade),undefined,options);
 }finally{f.close();}
});
