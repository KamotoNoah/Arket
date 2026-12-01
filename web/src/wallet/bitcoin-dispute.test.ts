import {contributionRoles} from "../trade/terms";
import "fake-indexeddb/auto";
import {IDBFactory} from "fake-indexeddb";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {OnchainWallet,Transaction,SingleKey,CSVMultisigTapscript} from "@arkade-os/sdk";
import {bitcoinDisputeFixture} from "../../test/bitcoin-dispute-fixture";
import {verifyBitcoinDispute,sealBitcoinDispute,openBitcoinDispute,observeBitcoinDispute,retainBitcoinDispute,bitcoinDisputeFeeBytes,bitcoinDisputeTemplate,DisputeDeliveryStorageError} from "./bitcoin-dispute";
import {deriveKeys,newPhrase,signTrade,escrowKey} from "./keys";
import {localRecovery,queueRecovery,recoveryRecord,saveRecovery,recoveryDigest} from "./recovery-store";
import {decodeRecovery,recoveryHeads,terminalRecoveryRecord,type RecoveryRecord} from "./recovery";
import {financialPSBT,localFinancialReservations} from "./financial";
import {withholdCheckpoints} from "./payment";
import {checkpointTrade,ownedPayouts,binding,participant} from "../trade/model";
import {escrowContract} from "./contracts";
import {feeChild,executeSavedExit,executeBitcoinDispute} from "./bitcoin-recovery";
import {RecoveryReplicas} from "./recovery";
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
  assert.equal(f.parent.inputsLength,3);assert.equal(f.parent.outputsLength,4);
  assert.equal(Object.keys(f.data.rulingConsents!).length,1,"absent recipient need not consent or sign");
  const delivery=await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,executor==="buyer"?"seller":"buyer");
  const recipient=executor==="buyer"?"seller":"buyer",restored=deriveKeys(f.phrases[recipient]);
  try{assert.deepEqual((await openBitcoinDispute(f.trade,delivery,restored)).value,f.value);}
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
   (v:typeof f.value)=>{v.materials[2].roots={};},
   (v:typeof f.value)=>{const tx=f.parent.clone();tx.updateOutput(0,{amount:1n},true);v.parent=tx.hex;},
   (v:typeof f.value)=>{const tx=f.parent.clone(),witness=tx.getInput(2).finalScriptWitness!;witness[0][0]^=1;tx.updateInput(2,{finalScriptWitness:witness},true);v.parent=tx.hex;},
   (v:typeof f.value)=>{v.feeRoots={};},
  ]){const changed=structuredClone(f.value);mutate(changed);
   changed.feeConsent.signature=signTrade(bitcoinDisputeFeeBytes(changed),f.buyer,f.trade.id);
   await assert.rejects(verifyBitcoinDispute(f.trade,changed));}
 }finally{f.close();}
});
test("authenticated Bitcoin delivery rejects wrong recipient, altered parts and changed ruling",async()=>{
 const f=await bitcoinDisputeFixture();try{
  const delivery=await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"seller");
  await assert.rejects(openBitcoinDispute(f.trade,delivery,f.buyer),/authentication|recipient/);
  const stranger=deriveKeys(newPhrase());try{await assert.rejects(openBitcoinDispute(f.trade,delivery,stranger));}finally{stranger.lifecycles.fill(0);stranger.recovery.fill(0);stranger.coordination.fill(0);}
  for(const change of [{recipient:f.buyerMember.actor},{digest:"00".repeat(32)},{signature:"00".repeat(64)},{ciphers:[...delivery.ciphers,"extra"]}])
   await assert.rejects(openBitcoinDispute(f.trade,{...delivery,...change},f.seller));
  await assert.rejects(openBitcoinDispute({...f.trade,details:JSON.stringify({...f.data,generation:crypto.randomUUID()})},delivery,f.seller));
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
test("fresh recipient storage and signer restore a delivered award without erasing uncertain financial reservations",async()=>{
 let fixture:Awaited<ReturnType<typeof bitcoinDisputeFixture>>|undefined=await bitcoinDisputeFixture();
 const delivery=await sealBitcoinDispute(fixture.trade,fixture.value,fixture.arbiterSecret,"seller"),trade=structuredClone(fixture.trade),phrase=fixture.phrases.seller,
  original=structuredClone(fixture.value),request=withholdCheckpoints(fixture.approved),payment={destination:"owned Bitcoin recovery",owned:ownedPayouts(trade,"seller"),
   trade:{member:fixture.sellerMember,snapshot:checkpointTrade(trade),pendingProof:fixture.approved.pendingProof,checkpointTxs:fixture.approved.checkpointTxs}};
 await retainBitcoinDispute(trade,delivery,fixture.seller,()=>{});
 fixture.close();fixture=undefined; // No original signer/storage may make restoration pass.
 const previousDB=indexedDB;globalThis.indexedDB=new IDBFactory();
 const restored=deriveKeys(phrase);try{
  assert.equal((await localRecovery(restored.accountID)).length,0);
  const entity=`financial:${financialPSBT(request.signedArkTx).id}:submit`;
  await queueRecovery(restored.accountID,restored.recovery,entity,{stage:"submit",protocol:"arket.market.v1",request,payment});
  const before=await localFinancialReservations(restored.accountID,restored.recovery);assert.equal(before.length,1);
  await retainBitcoinDispute(trade,delivery,restored,()=>{});
  const saved=(await localRecovery(restored.accountID)).find(row=>row.entity.startsWith("bitcoin-outcome:"))!;
  assert.equal(saved.background,1);
  const record=decodeRecovery(restored.recovery,saved.event,saved.parts);
  assert.deepEqual(record.payload.package,original);await verifyBitcoinDispute(trade,record.payload.package as typeof original);
  await retainBitcoinDispute(trade,delivery,restored,()=>{});
  assert.equal((await recoveryRecord(restored.accountID,saved.entity))!.event.id,saved.event.id,"retry preserves exact recovery bytes");
  const after=await localFinancialReservations(restored.accountID,restored.recovery);assert.deepEqual(after,before);
  // Restore only the exported encrypted record into yet another empty profile.
  globalThis.indexedDB=new IDBFactory();await saveRecovery(restored.accountID,saved);
  const next=deriveKeys(phrase);try{
   const recovered=decodeRecovery(next.recovery,(await localRecovery(next.accountID))[0].event,saved.parts);
   assert.deepEqual(recovered.payload.package,original);await verifyBitcoinDispute(trade,recovered.payload.package as typeof original);
  }finally{next.recovery.fill(0);next.coordination.fill(0);next.lifecycles.fill(0);}
 }finally{globalThis.indexedDB=previousDB;restored.recovery.fill(0);restored.coordination.fill(0);restored.lifecycles.fill(0);}
});
test("independent imports of the same award coalesce without becoming financial terminal receipts",async()=>{
 const f=await bitcoinDisputeFixture(),previous=indexedDB;try{
  const a=await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"seller"),b=await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"seller");
  assert.notDeepEqual(a.ciphers,b.ciphers);assert.equal(a.digest,b.digest);
  await retainBitcoinDispute(f.trade,a,f.seller,()=>{});const first=(await localRecovery(f.seller.accountID))[0];
  globalThis.indexedDB=new IDBFactory();await retainBitcoinDispute(f.trade,b,f.seller,()=>{});const second=(await localRecovery(f.seller.accountID))[0];
  assert.notEqual(first.event.id,second.event.id);
  const heads=recoveryHeads(f.seller.recovery,[first.event,...first.parts??[],second.event,...second.parts??[]]);
  assert.equal(heads.size,1);const head=heads.get(first.entity)!;
  assert.deepEqual(head.record.payload.package,f.value);assert.equal(terminalRecoveryRecord(head.record),false);
  const altered:RecoveryRecord={...head.record,payload:{...head.record.payload,package:{...f.value,feeSats:f.value.feeSats+1}}};
  const {recoveryBundle}=await import("./recovery"),bad=recoveryBundle(f.seller.recovery,altered);
  assert.throws(()=>recoveryHeads(f.seller.recovery,[first.event,...first.parts??[],bad.event,...bad.parts??[]]),/fork|conflict/i);
 }finally{globalThis.indexedDB=previous;f.close();}
});
test("stale sessions and failed local storage cannot admit a Bitcoin delivery",async()=>{
 const f=await bitcoinDisputeFixture();try{
  const delivery=await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"seller");
  await assert.rejects(retainBitcoinDispute(f.trade,delivery,f.seller,()=>{throw new Error("stale session");}),/stale session/);
  assert.equal((await localRecovery(f.seller.accountID)).length,0);
  const previous=indexedDB.open;indexedDB.open=()=>{throw new Error("storage unavailable");};
  try{
   await assert.rejects(retainBitcoinDispute(f.trade,delivery,f.seller,()=>{}),
    error=>error instanceof DisputeDeliveryStorageError&&error.cause instanceof Error&&error.cause.message==="storage unavailable");
  }finally{indexedDB.open=previous;}
 }finally{f.close();}
});
test("large signed ancestry is delivered in authenticated parts without truncation",async(t)=>{
 const f=await bitcoinDisputeFixture("seller","seller",contributionRoles.map(role=>({role,buyerBps:3333,sellerBps:3333,arbiterBps:3334})),800);try{
  assert.ok(new TextEncoder().encode(JSON.stringify(f.value)).length>200000);
  const delivery=await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"buyer");assert.ok(delivery.ciphers.length>1);
  assert.deepEqual((await openBitcoinDispute(f.trade,delivery,f.buyer)).value,f.value);
  await retainBitcoinDispute(f.trade,delivery,f.buyer,()=>{});
  const saved=(await localRecovery(f.buyer.accountID))[0],record=decodeRecovery(f.buyer.recovery,saved.event,saved.parts);
  assert.deepEqual(record.payload.package,f.value);
  t.diagnostic(JSON.stringify({fixture:"800 unrelated outputs in shared root",packageBytes:new TextEncoder().encode(JSON.stringify(f.value)).length,
   deliveryBytes:new TextEncoder().encode(JSON.stringify(delivery)).length,recoveryEventBytes:new TextEncoder().encode(JSON.stringify([saved.event,...saved.parts??[]])).length,
   deliveryParts:delivery.ciphers.length,recoveryParts:saved.parts?.length??0,liveNetwork:false}));
  await assert.rejects(openBitcoinDispute(f.trade,{...delivery,ciphers:delivery.ciphers.slice(1)},f.buyer));
 }finally{f.close();}
});
test("a 100% arbitration award preserves the whole pool and needs no zero-award recipient signature",async()=>{
 const f=await bitcoinDisputeFixture("seller","buyer",contributionRoles.map(role=>({role,buyerBps:0,sellerBps:0,arbiterBps:10000})));try{
  assert.deepEqual((await verifyBitcoinDispute(f.trade,f.value)).awards,[{owner:"arbiter",sats:110000}]);
  const delivery=await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"seller");assert.equal((await openBitcoinDispute(f.trade,delivery,f.seller)).summary.poolSats,110000);
 }finally{f.close();}
});
test("delivered signed fee children reserve sponsor inputs and cannot be replaced through another graph",async()=>{
 const f=await bitcoinDisputeFixture(),a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
 try{
  const delivery=await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"buyer");await retainBitcoinDispute(f.trade,delivery,f.buyer,()=>{});
  const feeWallet=await OnchainWallet.create(f.buyer.bitcoin,"mutinynet",arkOnly);
  let extra=false;
  const coin=new Transaction();coin.addInput({txid:"04".repeat(32),index:0});coin.addOutput({script:feeWallet.onchainP2TR.script!,amount:10000n});
  feeWallet.getCoins=async()=>[f.coin,...extra?[coin]:[]].map(tx=>({txid:tx.id,vout:0,value:10000,status:{confirmed:true}}));
  const source=await escrowExitFixture(),material=await prepareEscrowExit(source.wallet,source.request,source.reader,feeWallet.address),step=readExitPackage(material).steps[0];
  if(step.kind!=="bump")throw new Error("expected signed SDK ancestor");
  const provider={...arkOnly,async getTxOutspends(){return Array.from({length:10},()=>({spent:false}));},
   async getRawTransaction(id:string){if(id===coin.id)return Uint8Array.from(Buffer.from(coin.hex,"hex"));throw new Error("unexpected prevout");}};
  const options={account:f.buyer.accountID,key:f.buyer.recovery,replicas,material,feeWallet,provider,abort:new AbortController(),feeRate:1,maxFee:10000,
   authority:async()=>{},progress:()=>{}};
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
  f.data.makerConsent={command,signature:signTrade((await import("../trade/model")).tradeCommandBytes(command),f.buyer,f.trade.id)};
  f.trade.details=JSON.stringify(f.data);
  await assert.rejects(verifyBitcoinDispute(f.trade,f.value),/signed settlement policy/);
 }finally{f.close();}
});
test("a delivery admitted during SDK fee selection stops conflicting disclosure",async()=>{
 const f=await bitcoinDisputeFixture(),a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);try{
  const delivery=await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"buyer"),feeWallet=await OnchainWallet.create(f.buyer.bitcoin,"mutinynet",arkOnly);
  feeWallet.getCoins=async()=>{await retainBitcoinDispute(f.trade,delivery,f.buyer,()=>{});return [{txid:f.coin.id,vout:0,value:10000,status:{confirmed:true}}];};
  const source=await escrowExitFixture(),material=await prepareEscrowExit(source.wallet,source.request,source.reader,feeWallet.address),step=readExitPackage(material).steps[0];
  if(step.kind!=="bump")throw new Error("expected signed SDK ancestor");
  const provider={...arkOnly,async getTxOutspends(){return Array.from({length:10},()=>({spent:false}));},
   async getRawTransaction(id:string){assert.equal(id,f.coin.id);return Uint8Array.from(Buffer.from(f.coin.hex,"hex"));}};
  await assert.rejects(feeChild({account:f.buyer.accountID,key:f.buyer.recovery,replicas,material,feeWallet,provider,abort:new AbortController(),feeRate:1,maxFee:10000,
   authority:async()=>{},progress:()=>{}},step.parentHex),/reserved by another retained transaction/);
  assert.equal((await localRecovery(f.buyer.accountID)).filter(saved=>saved.entity.startsWith("bitcoin:")).length,0,"no conflicting attempt is retained or disclosed");
 }finally{replicas.close();await a.close();await b.close();f.close();}
});

for(const mode of ["missing record","wrong peer","backup failure","immature","changed fee","changed root","conflicting spend","provider outage","session changed","SDK lock","SDK read failure","overlapping Ark"] as const)
test(`disabled Bitcoin dispute executor withholds disclosure: ${mode}`,async()=>{
 const f=await bitcoinDisputeFixture(),a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
 let broadcasts=0,current=true;
 const keys=mode==="wrong peer"?f.seller:f.buyer;
 const roots=new Map([[f.root.id,f.root.hex],[f.coin.id,f.coin.hex]]);
 const provider={...arkOnly,
  async getFeeRate(){if(mode==="session changed")current=false;return mode==="changed fee"?2:1;},
  async getChainTip(){return {height:1000,time:mode==="immature"?100:1000000,hash:"aa".repeat(32)};},
  async getTxStatus(id:string){
   if(mode==="provider outage"&&roots.has(id))throw Error("Bitcoin observation unavailable");
   if(!roots.has(id))throw Object.assign(Error("missing"),{status:404});
   return {confirmed:true as const,blockHeight:100,blockTime:1};
  },
  async getRawTransaction(id:string){assert.ok(roots.has(id));return Uint8Array.from(Buffer.from(roots.get(id)!+(mode==="changed root"?"00":""),"hex"));},
  async getTxOutspends(id:string){if(!roots.has(id))throw Object.assign(Error("missing"),{status:404});return Array.from({length:Transaction.fromRaw(Uint8Array.from(Buffer.from(roots.get(id)!,"hex"))).outputsLength},()=>
   mode==="conflicting spend"?{spent:true,txid:"ff".repeat(32)}:{spent:false});},
  async broadcastTransaction(){broadcasts++;throw Error("Unexpected disclosure");},
 };
 try{
  if(mode!=="missing record")await retainBitcoinDispute(f.trade,await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,mode==="wrong peer"?"seller":"buyer"),keys,()=>{});
  if(mode==="overlapping Ark")await queueRecovery(keys.accountID,keys.recovery,`financial:${financialPSBT(f.approved.signedArkTx).id}:submit`,{stage:"submit",request:f.approved});
  if(mode==="backup failure")b.rejectWrites=true;
  const failure={"missing record":/Restore the exact/,"wrong peer":/designated trader/,"backup failure":/replica|relay|backup|unavailable/i,
   immature:/maturity wait interrupted/,"changed fee":/fresh review/,"changed root":/root differs/,"conflicting spend":/conflicting transaction/,"provider outage":/observation unavailable/,"session changed":/session changed/,
   "SDK lock":/reserved by another saved SDK or Ark/,"SDK read failure":/SDK reservations unavailable/,"overlapping Ark":/reserved by another saved SDK or Ark/}[mode];
  const intents={getLockedVtxoOutpoints:async()=>{if(mode==="SDK read failure")throw Error("SDK reservations unavailable");return mode==="SDK lock"?[{txid:f.root.id,vout:0}]:[];}};
  const abort=new AbortController();
  await assert.rejects(executeBitcoinDispute({keys,trade:f.trade,packageID:recoveryDigest(f.value),replicas,intents,provider,abort,
   current:()=>{if(!current)throw Error("Wallet session changed");},progress:event=>{if(mode==="immature"&&event.status==="waiting_csv")abort.abort(Error("maturity wait interrupted"));}}),failure);
  assert.equal(broadcasts,0);
  assert.equal((await localRecovery(keys.accountID)).length,mode==="missing record"?0:mode==="overlapping Ark"?2:1,"failed admission preserves the existing records without another journal");
 }finally{replicas.close();await a.close();await b.close();f.close();}
});

test("a conflicting signed fee learned during an asynchronous read blocks dispute disclosure",async()=>{
 const f=await bitcoinDisputeFixture(),a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);let submissions=0;
 try{
  await retainBitcoinDispute(f.trade,await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"buyer"),f.buyer,()=>{});
  const wallet=await OnchainWallet.create(f.buyer.bitcoin,"mutinynet",arkOnly);
  wallet.getCoins=async()=>[{txid:f.coin.id,vout:0,value:10000,status:{confirmed:true}}];
  const [,child]=await wallet.bumpAnchor(f.value.parent,2),conflict={...f.value,child,feeRate:2,feeSats:10000-Number(Transaction.fromRaw(Uint8Array.from(Buffer.from(child,"hex"))).getOutput(0).amount),feeConsent:{...f.value.feeConsent}};
  conflict.feeConsent.signature=signTrade(bitcoinDisputeFeeBytes(conflict),f.buyer,f.trade.id);await verifyBitcoinDispute(f.trade,conflict);
  const roots=new Map([[f.root.id,f.root.hex],[f.coin.id,f.coin.hex]]);
  const provider={...arkOnly,async getFeeRate(){return 1;},async getChainTip(){return {height:1000,time:1000000,hash:"aa".repeat(32)};},
   async getTxStatus(id:string){if(!roots.has(id))throw Object.assign(Error("missing"),{status:404});return {confirmed:true as const,blockHeight:100,blockTime:1};},
   async getRawTransaction(id:string){return Uint8Array.from(Buffer.from(roots.get(id)!,"hex"));},
   async getTxOutspends(id:string){if(!roots.has(id))throw Object.assign(Error("missing"),{status:404});return Array.from({length:Transaction.fromRaw(Uint8Array.from(Buffer.from(roots.get(id)!,"hex"))).outputsLength},()=>({spent:false}));},async broadcastTransaction(){submissions++;throw Error("Unexpected disclosure");},
  };
  const intents={getLockedVtxoOutpoints:async()=>{
   // A valid conflicting backup arrives during the last SDK reservation read.
   await queueRecovery(f.buyer.accountID,f.buyer.recovery,`bitcoin-outcome:${f.trade.id}:${recoveryDigest(conflict)}`,{kind:"bitcoin-dispute-delivery",package:conflict},false);return [];
  }};
  await assert.rejects(executeBitcoinDispute({keys:f.buyer,trade:f.trade,packageID:recoveryDigest(f.value),replicas,intents,provider,abort:new AbortController(),current:()=>{},progress:()=>{}}),/reserved by another retained transaction/);
  assert.equal(submissions,0);assert.equal((await localRecovery(f.buyer.accountID)).length,2,"both signed records remain available");
 }finally{replicas.close();await a.close();await b.close();f.close();}
});

test("a confirmed dispute parent cannot hide its missing fee child; retry observes the exact child",async()=>{
 const f=await bitcoinDisputeFixture(),a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
 const known=new Map([[f.root.id,f.root.hex],[f.coin.id,f.coin.hex],[f.parent.id,f.value.parent]]);let submissions=0;
 const provider={...arkOnly,async getFeeRate(){return 1;},async getChainTip(){return {height:1000,time:1000000,hash:"aa".repeat(32)};},
  async getTxStatus(id:string){if(!known.has(id))throw Object.assign(Error("missing"),{status:404});return {confirmed:true as const,blockHeight:100,blockTime:1};},
  async getRawTransaction(id:string){assert.ok(known.has(id));return Uint8Array.from(Buffer.from(known.get(id)!,"hex"));},
  async getTxOutspends(id:string){return Array.from({length:Transaction.fromRaw(Uint8Array.from(Buffer.from(known.get(id)!,"hex"))).outputsLength},(_,index)=>{
   const txid=id===f.root.id?f.parent.id:known.has(f.child.id)&&(id===f.coin.id||id===f.parent.id&&index===3)?f.child.id:undefined;
   return txid?{spent:true,txid}:{spent:false};
  });},
  async broadcastTransaction(...transactions:string[]){submissions++;assert.deepEqual(transactions,[f.value.child]);known.set(f.child.id,f.value.child);throw Error("fee reply lost");},
 };
 try{
  await retainBitcoinDispute(f.trade,await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"buyer"),f.buyer,()=>{});
  const options={keys:f.buyer,trade:f.trade,packageID:recoveryDigest(f.value),replicas,
   intents:{getLockedVtxoOutpoints:async()=>[{txid:"ee".repeat(32),vout:0}]},provider,abort:new AbortController(),current:()=>{},progress:()=>{}};
  await assert.rejects(executeBitcoinDispute(options),/fee reply lost/);
  const result=await executeBitcoinDispute(options);
  assert.equal(result.observation.state,"confirmed");assert.equal(submissions,1);
  assert.equal((await localRecovery(f.buyer.accountID)).length,1);
 }finally{replicas.close();await a.close();await b.close();f.close();}
});

for(const role of ["buyer","seller"] as const)test(`fixture-only SDK award recovery: fresh ${role} signer, durable delivery and lost Bitcoin reply`,async t=>{
 const {Wallet,RestArkProvider,RestIndexerProvider,InMemoryWalletRepository,InMemoryContractRepository,InMemoryIntentRepository,
   DefaultContractHandler,identityDescriptor,UnilateralExit,collectContracts,ChainTxType}=await import("@arkade-os/sdk");
 const {installTradeMember}=await import("./trade");
 const {arkFixtureInfo}=await import("../../test/ark-fixture");
 const f=await bitcoinDisputeFixture(),previousDB=indexedDB;
 const trade=structuredClone(f.trade),delivery=await sealBitcoinDispute(trade,f.value,f.arbiterSecret,role),phrase=f.phrases[role],source=structuredClone(f.value);
 const person=participant(trade,role),operator=f.data.operator;
 f.close();globalThis.indexedDB=new IDBFactory();
 const restored=deriveKeys(phrase);let wallet:import("@arkade-os/sdk").Wallet|undefined;
 try{
  await retainBitcoinDispute(trade,delivery,restored,()=>{});
  const [record]=await localRecovery(restored.accountID),retained=decodeRecovery(restored.recovery,record.event,record.parts);
  const value=retained.payload.package as typeof source;assert.deepEqual(value,source);assert.equal(terminalRecoveryRecord(retained),false);
  const parent=Transaction.fromRaw(Uint8Array.from(Buffer.from(value.parent,"hex"))),summary=await verifyBitcoinDispute(trade,value);
  const index=summary.awards.findIndex(out=>out.owner===role),output=parent.getOutput(index);
  const params=DefaultContractHandler.serializeParams({pubKey:await restored.bitcoin.xOnlyPublicKey(),serverPubKey:Uint8Array.from(Buffer.from(operator,"hex")),csvTimelock:{type:"seconds",value:2048n}});
  const script=DefaultContractHandler.createScript(params);assert.equal(hex(script.pkScript),hex(output.script!));
  const coin={txid:parent.id,vout:index,value:Number(output.amount),script:hex(output.script!),createdAt:new Date(),status:{confirmed:true},isSpent:false,isSwept:false,isPreconfirmed:false,isUnrolled:true,commitmentTxIds:[parent.id]};
  const info={...arkFixtureInfo(),signerPubkey:"02"+operator,unilateralExitDelay:2048n} as unknown as Awaited<ReturnType<import("@arkade-os/sdk").RestArkProvider["getInfo"]>>;
  const ark=new class extends RestArkProvider{override async getInfo(){return info;}}("https://fixture.invalid");
  const indexer=new class extends RestIndexerProvider{
   override async getVtxos(filter?:{scripts?:string[];outpoints?:{txid:string;vout:number}[]}){return {vtxos:!filter||filter.scripts?.includes(coin.script)||filter.outpoints?.some(point=>point.txid===coin.txid&&point.vout===coin.vout)?[coin]:[]};}
   override async getVtxoChain(){return {chain:[{txid:parent.id,type:ChainTxType.COMMITMENT,expiresAt:String(Math.floor(Date.now()/1000)+86400),spends:[]}]};}
   override async subscribeForScripts(){return "fixture";}override async unsubscribeForScripts(){}override async *getSubscription(){}
  }("https://fixture.invalid");
  const broadcasts:string[][]=[],known=new Map([[parent.id,value.parent]]),spent=new Map<string,string>();
  const provider={...arkOnly,async getCoins(){return [];},async getFeeRate(){return 1;},async getChainTip(){return {height:1000,time:1000000,hash:"aa".repeat(32)};},
   async getTxStatus(id:string){if(!known.has(id))throw Object.assign(new Error("fixture missing transaction"),{status:404});return {confirmed:true as const,blockHeight:100,blockTime:1};},
   async getRawTransaction(id:string){const raw=known.get(id);assert.ok(raw);return Uint8Array.from(Buffer.from(raw,"hex"));},
   async getTxOutspends(id:string){const raw=known.get(id);assert.ok(raw);const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(raw,"hex")));return Array.from({length:tx.outputsLength},(_,index)=>{const txid=spent.get(`${id}:${index}`);return txid?{spent:true,txid,vin:0,status:{confirmed:true}}:{spent:false};});},
   async broadcastTransaction(...raws:string[]){broadcasts.push(raws);for(const raw of raws){const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(raw,"hex")));known.set(tx.id,raw);for(let i=0;i<tx.inputsLength;i++){const input=tx.getInput(i);spent.set(`${hex(input.txid!)}:${input.index}`,tx.id);}}throw new Error("fixture accepted Bitcoin response lost");}};
  wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:restored.bitcoin,walletMode:"hd",settlementConfig:false,arkProvider:ark,indexerProvider:indexer,onchainProvider:provider,
   storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryIntentRepository()}});
  await installTradeMember(wallet,restored,{protocol:"arket.market.v1",coordinator:{network:"mutinynet",authority:JSON.parse(trade.details!).arbiter},id:trade.id,generation:value.generation,
    actor:person.actor,address:person.address!,params,descriptor:await identityDescriptor(restored.bitcoin)});
  const registered=await collectContracts(wallet.contractRepository,{script:coin.script});assert.equal(registered.length,1);
  const feeWallet=await OnchainWallet.create(restored.bitcoin,"mutinynet",provider);
  const plan=await UnilateralExit.prepare({wallet,onchainWallet:feeWallet,networkName:"mutinynet",mode:"graph",vtxos:[{txid:coin.txid,vout:coin.vout}],sweepAddress:feeWallet.address,feeRate:1});
  assert.equal(plan.steps.length,1);const sweep=plan.steps[0];assert.equal(sweep.kind,"sweep");if(sweep.kind!=="sweep")throw new Error("SDK must prepare one owned sweep");
  await verifyBitcoinRoot(sweep.hex,{[parent.id]:value.parent},feeWallet.address);
  assert.equal(broadcasts.length,0,"SDK preparation cannot broadcast or fund a splitter");
  // Retain exact SDK output recovery bytes before the fixture permits disclosure.
  const entity=`exit:${coin.txid}:${coin.vout}`;
  const material={kind:"exit" as const,outpoint:`${coin.txid}:${coin.vout}`,script:coin.script,value:coin.value,package:JSON.stringify(plan),roots:{[parent.id]:value.parent}};
  await queueRecovery(restored.accountID,restored.recovery,entity,material,false);
  const saved=await recoveryRecord(restored.accountID,entity);assert.ok(saved);
  const options={account:restored.accountID,key:restored.recovery,replicas:new RecoveryReplicas(["ws://127.0.0.1:1","ws://127.0.0.1:2"]),feeWallet,provider,feeRate:1,maxFee:0,authority:async()=>{},progress:()=>{}};
  await assert.rejects(executeSavedExit({...options,material,abort:new AbortController()}),/response lost/);assert.equal(broadcasts.length,1);
  // Restore through the same encrypted recovery path; the existing SDK executor
  // and shared reservation guard resume without signing or replacement fees.
  const exact=decodeRecovery(restored.recovery,saved.event,saved.parts).payload as typeof material;
  await executeSavedExit({...options,material:exact,abort:new AbortController()});
  assert.equal(broadcasts.length,1,"accepted lost reply is observed instead of repeated");assert.equal(broadcasts[0][0],sweep.hex);
  assert.equal((await recoveryRecord(restored.accountID,entity))!.event.id,saved.event.id);
  assert.equal(terminalRecoveryRecord(retained),false,"an observed SDK sweep is not marketplace completion");
  t.diagnostic(JSON.stringify({fixture:"fresh recipient SDK Bitcoin award recovery",role,ownedAwardSats:coin.value,reviewedRecoveryFeeSats:plan.totals.totalFeeSats,bitcoinSubmissions:1,repeatSubmissions:0,live:false,productionDisputeExecution:false}));
 }finally{await wallet?.dispose();globalThis.indexedDB=previousDB;restored.recovery.fill(0);restored.coordination.fill(0);restored.lifecycles.fill(0);}
});
