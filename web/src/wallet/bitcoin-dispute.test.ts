import {contributionRoles} from "../trade/terms";
import "fake-indexeddb/auto";
import {IDBFactory} from "fake-indexeddb";
import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {OnchainWallet,Transaction,SingleKey,CSVMultisigTapscript} from "@arkade-os/sdk";
import {bitcoinDisputeFixture,observeBitcoinDispute} from "../../test/bitcoin-dispute-fixture";
import {verifyBitcoinDispute,bitcoinDisputeFeeBytes,bitcoinDisputeTemplate} from "./bitcoin-dispute";
import {checkpointBitcoinOutcome} from "./bitcoin-dispute-execution";
import {deriveKeys,signTrade,escrowKey} from "./keys";
import {localRecovery,queueRecovery,recoveryRecord,saveRecovery} from "./recovery-store";
import {
  recoveryDigest,decodeRecovery,recoveryHeads,terminalRecoveryRecord,type RecoveryRecord,
  RecoveryReplicas,recoveryBundle,
} from "./recovery";
import {financialPSBT, withholdCheckpoints} from "./psbt";
import {localFinancialReservations} from "./financial";
import {checkpointTrade,binding,participant,tradeCommandBytes} from "../trade/model";
import {escrowContract} from "./contracts";

import {feeChild} from "./bitcoin-recovery";
import {relayFixture} from "../../test/relay-fixture";
import {escrowExitFixture} from "../../test/escrow-exit-fixture";
import {prepareEscrowExit} from "./escrow-exit";
import {readExitPackage,verifyBitcoinRoot} from "./exit";
import {hex} from "../protocol";
import {arkOnly} from "./ark";

await import(new URL("../../public/wasm_exec.js",import.meta.url).href);
const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
const go=new runtime.Go();void go.run((await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);
for(const maker of ["buyer","seller"] as const)for(const executor of ["buyer","seller"] as const)
test(`Bitcoin percentage award: ${maker} maker, only ${executor} + arbiter sign, fee sponsor pays separately`,async()=>{
 const f=await bitcoinDisputeFixture(maker,executor);try{
  const summary=await verifyBitcoinDispute(f.trade,f.value);
  assert.equal(summary.poolSats,110000);assert.equal(summary.feeSats,f.value.feeSats);
  assert.deepEqual(summary.awards,[{owner:"buyer",sats:66000},{owner:"seller",sats:33000},{owner:"arbiter",sats:11000}]);
  assert.equal(f.parent.inputsLength,2);assert.equal(f.parent.outputsLength,4);
  assert.equal(Object.keys(f.data.rulingConsents!).length,1,"absent recipient need not consent or sign");
  const recipient=executor==="buyer"?"seller":"buyer",restored=deriveKeys(f.phrases[recipient]);
  try{
   const recoveredWallet=await OnchainWallet.create(restored.bitcoin,"mutinynet",arkOnly);
   assert.equal(participant(f.trade,recipient).bitcoinAddress,recoveredWallet.address);
   const index=recipient==="buyer"?0:1,award=f.parent.getOutput(index);
   assert.equal(hex(award.script!),hex(recoveredWallet.onchainP2TR.script!));
   const spend=new Transaction();
   spend.addInput({txid:f.parent.id,index,witnessUtxo:{amount:award.amount!,script:award.script!},tapInternalKey:await restored.bitcoin.xOnlyPublicKey()});
   spend.addOutput({script:recoveredWallet.onchainP2TR.script!,amount:award.amount!-149n});
   const signed=await restored.bitcoin.sign(spend);signed.finalize();
   await verifyBitcoinRoot(signed.hex,{[f.parent.id]:f.value.parent},recoveredWallet.address);
  }
  finally{restored.recovery.fill(0);restored.coordination.fill(0);restored.lifecycles.fill(0);}
 }finally{f.close();}
});
test("Bitcoin dispute rejects changed payouts, fees, quorum, input order, ancestry and signatures",async()=>{
 const f=await bitcoinDisputeFixture();try{
  for(const mutate of [
   (v:typeof f.value)=>{v.feeSats++;},
   (v:typeof f.value)=>{v.generation=crypto.randomUUID();},
   (v:typeof f.value)=>{v.materials.reverse();},
   (v:typeof f.value)=>{v.materials[0].escrow.paired=undefined;},
   (v:typeof f.value)=>{v.materials[1].roots={};},
   (v:typeof f.value)=>{const tx=f.parent.clone();tx.updateOutput(0,{amount:1n},true);v.parent=tx.hex;},
   (v:typeof f.value)=>{const tx=f.parent.clone(),witness=tx.getInput(1).finalScriptWitness!;witness[0][0]^=1;tx.updateInput(1,{finalScriptWitness:witness},true);v.parent=tx.hex;},
   (v:typeof f.value)=>{v.feeRoots={};},
  ]){const changed=structuredClone(f.value);mutate(changed);
   changed.feeConsent.signature=signTrade(bitcoinDisputeFeeBytes(changed),f.buyer,f.trade.id);
   await assert.rejects(verifyBitcoinDispute(f.trade,changed));}
 }finally{f.close();}
});
test("Bitcoin dispute review detects a confirmed conflicting spend behind an unpublished escrow ancestor",async()=>{
 const f=await bitcoinDisputeFixture("buyer","buyer",undefined,0,undefined,100000,"shared");
 try{
  const expected=f.data.locks[0].txid;
  // Model a Bitcoin reader's reports while the escrow ancestor is unpublished.
  const replacement=new Transaction({version:3});
  replacement.addInput({txid:f.root.id,index:0});
  replacement.addOutput(f.root.getOutput(0));
  let mode:"expected"|"mempool"|"confirmed"|"unavailable"="expected",rootReads=0;
  const provider={...arkOnly,async getTxStatus(id:string){
   if(id===expected||id===f.parent.id||id===f.child.id)throw Object.assign(new Error("unpublished"),{status:404});
   if(id===replacement.id&&mode==="mempool")return {confirmed:false as const};
   return {confirmed:true as const,blockHeight:100,blockTime:1};
  },async getRawTransaction(){return replacement.toBytes(true,true);},
  async getTxOutspends(id:string){
   if(id!==f.root.id)return [{spent:false}];
   rootReads++;
   if(mode==="unavailable")throw new Error("Bitcoin reader unavailable");
   return [{spent:true,txid:mode==="expected"?expected:replacement.id}];
  }};
  assert.equal((await observeBitcoinDispute(f.trade,f.value,provider)).state,"pending");
  assert.equal(rootReads,1);
  mode="mempool";assert.equal((await observeBitcoinDispute(f.trade,f.value,provider)).state,"pending");
  mode="confirmed";assert.equal((await observeBitcoinDispute(f.trade,f.value,provider)).state,"conflict");
  mode="unavailable";await assert.rejects(observeBitcoinDispute(f.trade,f.value,provider),/reader unavailable/);
 }finally{f.close();}
});
test("Bitcoin dispute observation requires exact confirmed transactions and checks conflicting inputs",async()=>{
 const f=await bitcoinDisputeFixture();try{
  let confirmed=false,conflict=false,unavailable=false,malformed:false|"missing"|"invalid"=false;
  const provider={...arkOnly,async getTxStatus(){if(unavailable)throw new Error("offline");return confirmed?{confirmed:true as const,blockHeight:100,blockTime:10000}:{confirmed:false as const};},
   async getRawTransaction(id:string){return Uint8Array.from(Buffer.from(id===f.parent.id?f.value.parent:f.value.child,"hex"));},
   async getTxOutspends(id:string){return Array.from({length:id===f.root.id?3:4},()=>({spent:true,txid:malformed==="missing"?undefined:malformed==="invalid"?"invalid":conflict?"ff".repeat(32):id===f.root.id?f.parent.id:f.child.id,vin:0,status:{confirmed}}));}};
  assert.equal((await observeBitcoinDispute(f.trade,f.value,provider)).state,"pending");
  confirmed=true;assert.equal((await observeBitcoinDispute(f.trade,f.value,provider)).state,"confirmed");
  // Contradictory confirmed/spender reports model provider inconsistency.
  conflict=true;assert.equal((await observeBitcoinDispute(f.trade,f.value,provider)).state,"conflict");
  unavailable=true;await assert.rejects(observeBitcoinDispute(f.trade,f.value,provider),/offline/);
  unavailable=false;conflict=false;malformed="missing";confirmed=false;
  await assert.rejects(observeBitcoinDispute(f.trade,f.value,provider),/observation is incomplete/);
  confirmed=true;assert.equal((await observeBitcoinDispute(f.trade,f.value,provider)).state,"confirmed");
  malformed="invalid";await assert.rejects(observeBitcoinDispute(f.trade,f.value,provider),/observation is incomplete/);
 }finally{f.close();}
});
for(const mode of ["unpublished ancestor","status unavailable","known ancestor outspends unavailable"] as const)
test(`Bitcoin observation preserves pending ancestry without treating errors as absence: ${mode}`,async()=>{
 const f=await bitcoinDisputeFixture();let unknownSpendReads=0;
 try{
  const missing=()=>Object.assign(Error("not found"),{status:404});
  const provider={...arkOnly,async getTxStatus(id:string){
   if(id===f.parent.id||id===f.child.id)throw missing();
   if(id===f.root.id){
    if(mode==="status unavailable")throw Object.assign(Error("status unavailable"),{status:503});
    if(mode==="unpublished ancestor")throw missing();
   }
   return {confirmed:true as const,blockHeight:100,blockTime:1};
  },async getTxOutspends(id:string){
   if(id===f.root.id||id===f.parent.id){unknownSpendReads++;throw Object.assign(Error("outspends unavailable"),{status:500});}
   return [{spent:false}];
  }};
  if(mode==="unpublished ancestor"){
   const result=await observeBitcoinDispute(f.trade,f.value,provider);
   assert.equal(result.state,"pending");assert.equal(result.parentPresent,false);assert.equal(result.childPresent,false);assert.equal(unknownSpendReads,0);
  }else await assert.rejects(observeBitcoinDispute(f.trade,f.value,provider),/unavailable/);
 }finally{f.close();}
});
async function outcomeReplicas(t:TestContext,key:Uint8Array){
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url],key);
 t.after(async()=>{replicas.close();await a.close();await b.close();});
 return replicas;
}
test("a fresh executor restores the signed award without erasing uncertain financial reservations",async t=>{
 let fixture:Awaited<ReturnType<typeof bitcoinDisputeFixture>>|undefined=await bitcoinDisputeFixture("buyer","seller");
 const writer=await outcomeReplicas(t,fixture.seller.recovery);
 const trade=structuredClone(fixture.trade),phrase=fixture.phrases.seller,
  original=structuredClone(fixture.value),request=withholdCheckpoints(fixture.approved),payment={destination:"owned Bitcoin recovery",
   member:fixture.sellerMember,snapshot:checkpointTrade(trade),pendingProof:fixture.approved.pendingProof,checkpointTxs:fixture.approved.checkpointTxs};
 const entity=`bitcoin-outcome:${trade.id}:${recoveryDigest(original)}`;
 await checkpointBitcoinOutcome({keys:fixture.seller,replicas:writer,current:()=>{}},trade,original);
 writer.close();fixture.close();fixture=undefined;
 const previousDB=indexedDB;globalThis.indexedDB=new IDBFactory();
 const restored=deriveKeys(phrase),replicas=new RecoveryReplicas(writer.relays,restored.recovery);try{
  assert.equal((await localRecovery(restored.accountID)).length,0);
  const financial=`financial:${financialPSBT(request.signedArkTx).id}:submit`;
  await queueRecovery(restored.accountID,restored.recovery,financial,{stage:"submit",protocol:"arket.market.v1",request,payment});
  const before=await localFinancialReservations(restored.accountID,restored.recovery);assert.equal(before.length,1);
  const heads=await replicas.restore();
  const outcome=heads.get(entity)!;
  assert.deepEqual(outcome.record.payload.package,original);
  await verifyBitcoinDispute(trade,outcome.record.payload.package as typeof original);
  await saveRecovery(restored.accountID,{entity,event:outcome.event,parts:outcome.parts,digest:recoveryDigest(outcome.record.payload),pending:1,background:1});
  await checkpointBitcoinOutcome({keys:restored,replicas,current:()=>{}},trade,original);
  const saved=(await recoveryRecord(restored.accountID,entity))!;
  assert.equal(saved.event.id,outcome.event.id,"retry preserves exact recovery bytes");
  assert.equal(saved.pending,0);assert.equal(saved.background,1);
  assert.deepEqual(await localFinancialReservations(restored.accountID,restored.recovery),before);
 }finally{replicas.close();globalThis.indexedDB=previousDB;restored.recovery.fill(0);restored.coordination.fill(0);restored.lifecycles.fill(0);}
});
test("independent checkpoints of the same award coalesce without becoming financial terminal receipts",async t=>{
 const f=await bitcoinDisputeFixture(),replicas=await outcomeReplicas(t,f.buyer.recovery),previous=indexedDB;try{
  const entity=`bitcoin-outcome:${f.trade.id}:${recoveryDigest(f.value)}`;
  const checkpoint=async()=>{
   await checkpointBitcoinOutcome({keys:f.buyer,replicas,current:()=>{}},f.trade,f.value);
   return (await recoveryRecord(f.buyer.accountID,entity))!;
  };
  const first=await checkpoint();
  globalThis.indexedDB=new IDBFactory();const second=await checkpoint();
  assert.notEqual(first.event.id,second.event.id);
  const heads=recoveryHeads(f.buyer.recovery,[first.event,...first.parts??[],second.event,...second.parts??[]]);
  assert.equal(heads.size,1);const head=heads.get(first.entity)!;
  assert.deepEqual(head.record.payload.package,f.value);assert.equal(terminalRecoveryRecord(head.record),false);
  const altered:RecoveryRecord={...head.record,payload:{...head.record.payload,package:{...f.value,feeSats:f.value.feeSats+1}}};
  const bad=recoveryBundle(f.buyer.recovery,altered);
  assert.throws(()=>recoveryHeads(f.buyer.recovery,[first.event,...first.parts??[],bad.event,...bad.parts??[]]),/fork|conflict/i);
 }finally{globalThis.indexedDB=previous;f.close();}
});
test("a stale session or failed local store cannot publish a Bitcoin outcome",async t=>{
 const f=await bitcoinDisputeFixture(),replicas=await outcomeReplicas(t,f.buyer.recovery);try{
  const checkpoint=(current:()=>void)=>checkpointBitcoinOutcome({keys:f.buyer,replicas,current},f.trade,f.value);
  await assert.rejects(checkpoint(()=>{throw new Error("stale session");}),/stale session/);
  assert.equal((await localRecovery(f.buyer.accountID)).length,0);
  const open=t.mock.method(indexedDB,"open",()=>{throw new Error("storage unavailable");});
  await assert.rejects(checkpoint(()=>{}),/storage unavailable/);
  open.mock.restore();
  assert.equal((await localRecovery(f.buyer.accountID)).length,0);
  assert.equal((await replicas.read()).size,0);
 }finally{f.close();}
});
test("large signed ancestry is checkpointed in authenticated parts without truncation",async t=>{
 const f=await bitcoinDisputeFixture("seller","seller",contributionRoles.map(role=>({role,buyerBps:3333,sellerBps:3333,arbiterBps:3334})),1200);try{
  const replicas=await outcomeReplicas(t,f.seller.recovery);
  assert.ok(new TextEncoder().encode(JSON.stringify(f.value)).length>200000);
  await checkpointBitcoinOutcome({keys:f.seller,replicas,current:()=>{}},f.trade,f.value);
  const saved=(await recoveryRecord(f.seller.accountID,`bitcoin-outcome:${f.trade.id}:${recoveryDigest(f.value)}`))!;
  assert.ok(saved.parts&&saved.parts.length>1);
  assert.deepEqual(decodeRecovery(f.seller.recovery,saved.event,saved.parts).payload.package,f.value);
  assert.deepEqual((await replicas.read()).get(saved.entity)?.record.payload.package,f.value);
  assert.throws(()=>decodeRecovery(f.seller.recovery,saved.event,saved.parts!.slice(1)));
 }finally{f.close();}
});
test("single-recipient ruling conserves the pool and omits zero awards",async()=>{
 const f=await bitcoinDisputeFixture("seller","buyer",contributionRoles.map(role=>({role,buyerBps:0,sellerBps:0,arbiterBps:10000})));try{
  const summary=await verifyBitcoinDispute(f.trade,f.value);
  assert.deepEqual(summary.awards,[{owner:"arbiter",sats:110000}]);
  assert.equal(summary.poolSats,110000);
 }finally{f.close();}
});
test("checkpointed signed fee children reserve sponsor inputs and cannot be replaced through another graph",async()=>{
 const f=await bitcoinDisputeFixture(),a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url],f.buyer.recovery);
 try{
  await checkpointBitcoinOutcome({keys:f.buyer,replicas,current:()=>{}},f.trade,f.value);
  const feeWallet=await OnchainWallet.create(f.buyer.bitcoin,"mutinynet",arkOnly);
  let extra=false;
  const coin=new Transaction();coin.addInput({txid:"04".repeat(32),index:0});coin.addOutput({script:feeWallet.onchainP2TR.script!,amount:10000n});
  feeWallet.getCoins=async()=>[f.coin,...extra?[coin]:[]].map(tx=>({txid:tx.id,vout:0,value:10000,status:{confirmed:true}}));
  const source=await escrowExitFixture(),material=await prepareEscrowExit(source.wallet,source.request,source.reader,feeWallet.address),step=readExitPackage(material).steps[0];
  if(step.kind!=="bump")throw new Error("expected signed SDK ancestor");
  const provider={...arkOnly,async getTxOutspends(){return Array.from({length:10},()=>({spent:false}));},
   async getRawTransaction(id:string){if(id===coin.id)return Uint8Array.from(Buffer.from(coin.hex,"hex"));throw new Error("unexpected prevout");}};
  const options={account:f.buyer.accountID,key:f.buyer.recovery,replicas,material,feeWallet,provider,abort:new AbortController(),feeRate:1,maxFee:10000,
   current:()=>{},authority:async()=>{},progress:()=>{}};
  await assert.rejects(feeChild(options,f.value.parent),/already retains a fee child/);
  await assert.rejects(feeChild(options,step.parentHex),/Insufficient funds/);
  extra=true;const prepared=await feeChild(options,step.parentHex),child=Transaction.fromRaw(Uint8Array.from(Buffer.from(prepared.child,"hex")));
  assert.equal(Buffer.from(child.getInput(1).txid!).toString("hex"),coin.id,"unrelated fee funds remain selectable");
  assert.equal((await localRecovery(f.buyer.accountID)).filter(saved=>saved.entity.startsWith("bitcoin-outcome:")).length,1);
 }finally{replicas.close();await a.close();await b.close();f.close();}
});
test("a maximum-range maker bond participates in the exact whole-pool Bitcoin award",async()=>{
 const f=await bitcoinDisputeFixture("seller","buyer",undefined,0,undefined,200000);try{
  const result=await verifyBitcoinDispute(f.trade,f.value);
  assert.equal(result.poolSats,115000);assert.deepEqual(result.awards,[{owner:"buyer",sats:69000},{owner:"seller",sats:34500},{owner:"arbiter",sats:11500}]);
 }finally{f.close();}
});
test("individually valid escrow graphs cannot combine conflicting ancestor spends",async()=>{
 const f=await bitcoinDisputeFixture("buyer","buyer",undefined,0,undefined,100000,true);try{
  await assert.rejects(verifyBitcoinDispute(f.trade,f.value),/conflicting input spends/);
 }finally{f.close();}
});
test("a valid other-peer Bitcoin leaf cannot replace the designated settlement signer",async()=>{
 const f=await bitcoinDisputeFixture(),secret=escrowKey(f.seller,f.trade.id,f.data.generation);try{
  const original=bitcoinDisputeTemplate(f.trade),tx=new Transaction({version:3,lockTime:0}),leaf=CSVMultisigTapscript.encode({pubkeys:[Uint8Array.from(Buffer.from(participant(f.trade,"seller").key,"hex")),await f.arbiter.xOnlyPublicKey()],timelock:{type:"seconds",value:2048n}});
  for(const [i,lock]of f.data.locks.entries())tx.addInput({txid:lock.txid,index:lock.vout,sequence:original.getInput(i).sequence,
   witnessUtxo:original.getInput(i).witnessUtxo,tapLeafScript:[escrowContract(binding(f.trade,lock.role)).findLeaf(hex(leaf.script))]});
  for(let i=0;i<original.outputsLength;i++)tx.addOutput(original.getOutput(i));
  const signed=await f.arbiter.sign(await SingleKey.fromPrivateKey(secret).sign(tx));signed.finalize();
  await verifyBitcoinRoot(signed.hex,{[f.root.id]:f.root.hex},f.value.feeAddress);
  const changed={...f.value,parent:signed.hex,feeConsent:{...f.value.feeConsent}};
  changed.feeConsent.signature=signTrade(bitcoinDisputeFeeBytes(changed),f.buyer,f.trade.id);
  await assert.rejects(verifyBitcoinDispute(f.trade,changed),/designated buyer/);
 }finally{secret.fill(0);f.close();}
});
test("signed old policy terms and unrelated archive fields cannot acquire current Bitcoin authority",async()=>{
 const f=await bitcoinDisputeFixture();try{
  await assert.rejects(verifyBitcoinDispute(f.trade,{...f.value,history:["unrelated checkpoint"]} as typeof f.value),/unrelated data/);
  const command={...f.data.makerConsent.command,payload:JSON.stringify({...JSON.parse(f.data.makerConsent.command.payload),policy:"unsupported-policy"})};
  f.data.makerConsent={command,signature:signTrade(tradeCommandBytes(command),f.buyer,f.trade.id)};
  f.trade.details=JSON.stringify(f.data);
  await assert.rejects(verifyBitcoinDispute(f.trade,f.value),/signed settlement policy/);
 }finally{f.close();}
});
test("an outcome checkpointed during SDK fee selection stops conflicting disclosure",async()=>{
 const f=await bitcoinDisputeFixture(),a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url],f.buyer.recovery);try{
  const feeWallet=await OnchainWallet.create(f.buyer.bitcoin,"mutinynet",arkOnly);
  feeWallet.getCoins=async()=>{await checkpointBitcoinOutcome({keys:f.buyer,replicas,current:()=>{}},f.trade,f.value);return [{txid:f.coin.id,vout:0,value:10000,status:{confirmed:true}}];};
  const source=await escrowExitFixture(),material=await prepareEscrowExit(source.wallet,source.request,source.reader,feeWallet.address),step=readExitPackage(material).steps[0];
  if(step.kind!=="bump")throw new Error("expected signed SDK ancestor");
  const provider={...arkOnly,async getTxOutspends(){return Array.from({length:10},()=>({spent:false}));},
   async getRawTransaction(id:string){assert.equal(id,f.coin.id);return Uint8Array.from(Buffer.from(f.coin.hex,"hex"));}};
  await assert.rejects(feeChild({account:f.buyer.accountID,key:f.buyer.recovery,replicas,material,feeWallet,provider,abort:new AbortController(),feeRate:1,maxFee:10000,
   current:()=>{},authority:async()=>{},progress:()=>{}},step.parentHex),/reserved by another retained transaction/);
  assert.equal((await localRecovery(f.buyer.accountID)).filter(saved=>saved.entity.startsWith("bitcoin:")).length,0,"no conflicting attempt is retained or disclosed");
 }finally{replicas.close();await a.close();await b.close();f.close();}
});
