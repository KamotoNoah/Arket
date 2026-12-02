import {test} from "node:test";
import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import {verifyTapscriptSignatures} from "@arkade-os/sdk";
import {tradeCryptoFixture,disputeCryptoFixture} from "../../test/trade-fixture";
import {
  bondPairingTrade,
  details,
  ownedPayouts,
  rulingSigner,
  checkpointTrade,
  tradeCommandBytes,
  binding,
  type TradeCommand,
  payoutTemplate,
  validatePayoutBundle,
} from "../trade/model";
import {NETWORK,COORDINATOR,hex} from "../protocol";
import {signTrade} from "./keys";
import {financialPSBT, selectedInputs, psbtString, withholdCheckpoints} from "./psbt";
import {localFinancialReservations} from "./financial";
import {queueRecovery} from "./recovery-store";
import {signPayout} from "./trade";
import {escrowContract} from "./contracts";
import {validatePayment} from "./payment";

for(const maker of ["buyer","seller"] as const)test(`${maker} publication bond pairs at its exact value before fiat, with original maker authority`,async()=>{
 const f=await tradeCryptoFixture(maker,undefined,undefined,undefined,false);try{
  f.trade.state="matched";f.trade.details=JSON.stringify(f.data);
  const plan=bondPairingTrade(f.trade),template=payoutTemplate(f.wallet,plan);
  const payout={signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)};
  const command:TradeCommand={command_id:crypto.randomUUID(),actor:f.data.maker.actor,trade_id:f.trade.id,expected_revision:f.trade.revision,action:"pair_bond",
   network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({generation:f.data.generation,locks:details(plan).locks,payout})};
  const consent={command,signature:signTrade(tradeCommandBytes(command),f[maker],f.trade.id)};
  const approved={...payout,signedArkTx:psbtString(await f.arbiter.sign(template.arkTx)),checkpointTxs:await Promise.all(template.checkpoints.map(async cp=>psbtString(await f.arbiter.sign(cp)))),pendingProof:psbtString(await f.arbiter.sign(template.proof))};
  plan.details=JSON.stringify({...details(plan),pairingConsent:consent});
  const signed=await signPayout(f.wallet,f[maker],f[maker==="buyer"?"buyerMember":"sellerMember"],plan,approved);
  validatePayoutBundle(plan,signed,template,[f.data.maker.key,f.data.arbiter]);
  const next={...f.trade,details:JSON.stringify({...f.data,makerBondPaired:true})};
  assert.equal(hex(template.arkTx.getOutput(0).script!),hex(escrowContract(binding(next,"maker_bond")).pkScript));
  assert.equal(template.arkTx.getOutput(0).amount,5000n);
  assert.equal(template.arkTx.inputsLength,1);
  validatePayment(withholdCheckpoints(signed),{destination:"owned independent recovery",owned:[],trade:{member:f[maker==="buyer"?"buyerMember":"sellerMember"],snapshot:checkpointTrade(plan),pendingProof:signed.pendingProof,checkpointTxs:signed.checkpointTxs}});
  const changed=financialPSBT(signed.signedArkTx);changed.updateOutput(0,{amount:4999n},true);
  assert.throws(()=>validatePayoutBundle(plan,{...signed,signedArkTx:psbtString(changed)},template,[]),/template/);
 }finally{f.close();}
});

for(const maker of ["buyer","seller"] as const)for(const winner of ["buyer","seller"] as const)
test(`paired ${maker} maker dispute settles with ${winner} + arbiter; zero-award peer supplies no signature`,async()=>{
 const f=await disputeCryptoFixture(maker,winner);try{
  const loser=winner==="buyer"?"seller":"buyer";
  delete f.data.rulingConsents![f[loser==="buyer"?"buyerMember":"sellerMember"].actor];f.trade.details=JSON.stringify(f.data);
  assert.equal(rulingSigner(f.trade,loser),false);
  const member=f[winner==="buyer"?"buyerMember":"sellerMember"];
  const signed=await signPayout(f.wallet,f[winner],member,f.trade,f.approved);
  validatePayoutBundle(f.trade,signed,f.template,[f.data.arbiter,member.actor===f.data.maker.actor?f.data.maker.key:f.data.taker!.key]);
  const key=member.actor===f.data.maker.actor?f.data.maker.key:f.data.taker!.key;
  for(const encoded of signed.checkpointTxs)verifyTapscriptSignatures(financialPSBT(encoded),0,[key,f.data.arbiter]);
  for(const encoded of f.approved.checkpointTxs)assert.throws(()=>verifyTapscriptSignatures(financialPSBT(encoded),0,[key]));
  const losingKey=loser===maker?f.data.maker.key:f.data.taker!.key;
  for(const encoded of signed.checkpointTxs)assert.equal(financialPSBT(encoded).getInput(0).tapScriptSig?.some(([entry])=>hex(entry.pubKey)===losingKey),false);
  assert.deepEqual(ownedPayouts(f.trade,loser),[]);
  validatePayment(withholdCheckpoints(signed),{destination:"owned independent recovery",owned:ownedPayouts(f.trade,winner),trade:{member,snapshot:checkpointTrade(f.trade),pendingProof:signed.pendingProof,checkpointTxs:signed.checkpointTxs}});
 }finally{f.close();}
});

test("unsupported saved market consent retains exact reservations but cannot enter current execution",async()=>{
 const f=await disputeCryptoFixture();try{
  const payout=await signPayout(f.wallet,f.buyer,f.buyerMember,f.trade,f.approved),request=withholdCheckpoints(payout);
  const payment={destination:"owned independent recovery",owned:ownedPayouts(f.trade,"buyer"),trade:{member:f.buyerMember,snapshot:{...checkpointTrade(f.trade),policy_id:"unsupported"},pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs}};
  const entity=`financial:${financialPSBT(request.signedArkTx).id}:submit`;
  await queueRecovery(f.buyer.accountID,f.buyer.recovery,entity,{stage:"submit",protocol:"arket.market.v1",request,payment});
  const records=await localFinancialReservations(f.buyer.accountID,f.buyer.recovery);
  assert.equal(records.length,1);assert.equal(records[0].status,"uncertain");
  const saved=records[0].stages.get("submit");assert.equal(saved?.stage,"submit");
  if(saved?.stage!=="submit")throw new Error("missing exact reservation");
  assert.deepEqual(selectedInputs(saved.request).map(input=>`${input.txid}:${input.vout}`),selectedInputs(request).map(input=>`${input.txid}:${input.vout}`));
  assert.throws(()=>validatePayment(request,payment),/policy|terms/);
 }finally{f.close();}
});
