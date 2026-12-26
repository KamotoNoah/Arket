import "fake-indexeddb/auto";
import {IDBDatabase,IDBFactory} from "fake-indexeddb";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {OnchainWallet,SingleKey,Transaction,CSVMultisigTapscript,DefaultContractHandler,InMemoryBatchRegistrationRepository} from "@arkade-os/sdk";
import {bitcoinDisputeFixture} from "../../test/bitcoin-dispute-fixture";
import {relayFixture} from "../../test/relay-fixture";
import {prepareBitcoinDispute,approveBitcoinDispute,checkpointBitcoinOutcome,handoffBitcoinDispute} from "./bitcoin-dispute-execution";
import {bitcoinDisputeTemplate,bitcoinExitTotal} from "./bitcoin-dispute";
import {feeRecords,packageIDFor,type BitcoinDisputePreparation} from "./bitcoin-recovery";
import {bitcoinJournalEntity} from "./bitcoin-journal";
import {recoveryDigest,RecoveryReplicas,decodeRecovery} from "./recovery";
import {queueRecovery,recoveryRecord,localRecovery,saveRecovery} from "./recovery-store";
import {financialPSBT, parseSubmit, psbtString, withholdCheckpoints} from "./psbt";
import {EscrowReservations} from "./escrow-reservations";
import {FinancialJournal,localFinancialReservations} from "./financial";
import {InputExclusions} from "./input-exclusions";
import {signPayout} from "./trade";
import {tradeCommands} from "./trade-runtime";
import {checkpointTrade,details, tradeCommandBytes,tradeCommandSlot, type TradeCommand} from "../trade/model";
import {writeMember} from "../trade/storage";
import {NETWORK,COORDINATOR,hex,type Trade} from "../protocol";
import {sha256} from "@noble/hashes/sha2.js";
import {signTrade} from "./keys";
import {arkOnly} from "./ark";

await import(new URL("../../public/wasm_exec.js",import.meta.url).href);
const go=new (globalThis as any).Go();void go.run((await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);

const raw=(value:string)=>Transaction.fromRaw(Uint8Array.from(Buffer.from(value,"hex")));
async function fixture(ancestors:boolean|"shared"=false,executor:"buyer"|"seller"="buyer"){
 const arbiterSecret=crypto.getRandomValues(new Uint8Array(32));
 const operator=SingleKey.fromRandomBytes(),arbiter=SingleKey.fromPrivateKey(arbiterSecret),forfeit=SingleKey.fromRandomBytes();
 const info=ancestors===true?{operator:hex(await operator.xOnlyPublicKey()),operatorIdentity:operator,
  feeAddress:DefaultContractHandler.createScript(DefaultContractHandler.serializeParams({pubKey:await arbiter.xOnlyPublicKey(),serverPubKey:await operator.xOnlyPublicKey(),csvTimelock:{type:"seconds",value:2048n}})).address("tark",await operator.xOnlyPublicKey()).encode(),
  checkpointScript:hex(CSVMultisigTapscript.encode({pubkeys:[await forfeit.xOnlyPublicKey()],timelock:{type:"seconds",value:4096n}}).script)}:undefined;
 const f=await bitcoinDisputeFixture(executor,executor,undefined,0,arbiterSecret,100000,ancestors==="shared"?"shared":false,info,info?async outputs=>{
  const tx=new Transaction({version:3});tx.addInput({txid:hex(crypto.getRandomValues(new Uint8Array(32))),index:0});for(const output of outputs)tx.addOutput(output);return tx;
 }:undefined),keys=f[executor],a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url],keys.recovery);
 let rate=1,commands=0,fail=false,current=true,locked:{txid:string;vout:number}[]=[];
 const known=new Map(f.value.materials.flatMap(material=>Object.entries(material.roots))),spends=new Map<string,string>(),mempool=new Set<string>(),broadcasts:string[][]=[];
 const missing=()=>Object.assign(Error("missing"),{status:404});
 const provider={...arkOnly,async getFeeRate(){return rate;},async getChainTip(){return {height:1000,time:1000000,hash:"aa".repeat(32)};},
  async getTxStatus(id:string){if(!known.has(id))throw missing();return {confirmed:!mempool.has(id),blockHeight:100,blockTime:1};},
  async getTxOutspends(id:string){if(!known.has(id))throw missing();return Array.from({length:raw(known.get(id)!).outputsLength},(_,i)=>spends.has(`${id}:${i}`)?{spent:true,txid:spends.get(`${id}:${i}`)}:{spent:false});},
  async getRawTransaction(id:string){if(!known.has(id))throw missing();return Uint8Array.from(Buffer.from(known.get(id)!,"hex"));},
  async broadcastTransaction(...transactions:string[]){broadcasts.push(transactions);for(const encoded of transactions)accept(encoded);return raw(transactions[0]).id;}};
 const accept=(encoded:string)=>{const tx=raw(encoded);known.set(tx.id,encoded);for(let i=0;i<tx.inputsLength;i++){const input=tx.getInput(i);spends.set(`${hex(input.txid!)}:${input.index}`,tx.id);}};
 const feeWallet=await OnchainWallet.create(keys.bitcoin,"mutinynet",provider);
 const fund=ancestors?new Transaction({version:3}):f.coin;
 if(ancestors){fund.addInput({txid:"ab".repeat(32),index:0});for(let i=0;i<4;i++)fund.addOutput({amount:10000n,script:feeWallet.onchainP2TR.script!});}
 known.set(fund.id,fund.hex);feeWallet.getCoins=async()=>Array.from({length:fund.outputsLength},(_,vout)=>({txid:fund.id,vout,value:10000,status:{confirmed:true}}));
 const guard=()=>{if(!current)throw Error("session changed");};
 const records=new Map();for(const material of f.value.materials){const saved=await queueRecovery(keys.accountID,keys.recovery,`exit:${material.outpoint}`,material);records.set(saved.entity,{...saved,record:decodeRecovery(keys.recovery,saved.event,saved.parts)});}
 const o={keys,trade:f.trade,materials:f.value.materials,feeWallet,provider,intents:{getLockedVtxoOutpoints:async()=>locked},replicas,records,abort:new AbortController(),current:guard};
 const transport={async post(trade:Trade,_action:string,payload:any){
  commands++;if(fail)throw Error("signing reply lost");
  const incoming=payload.bitcoin,parent=await f.arbiter.sign(financialPSBT(incoming.parent)),d=details(trade);
  const command:TradeCommand={command_id:crypto.randomUUID(),actor:f[`${executor}Member`].actor,trade_id:trade.id,expected_revision:trade.revision,network:NETWORK,coordinator:COORDINATOR,action:"bitcoin",payload:JSON.stringify(payload)};
  const consent={command,signature:signTrade(tradeCommandBytes(command),keys,trade.id)};
  const bitcoin={...incoming,parent:psbtString(parent),operation:parent.id,digest:hex(sha256(tradeCommandBytes(command))),preparation:command.command_id,consent};
  return {...trade,revision:String(Number(trade.revision)+1),state:"adjudicating" as const,details:JSON.stringify({...d,bitcoin})};
 }} as unknown as ReturnType<typeof tradeCommands>;
 return {f,a,b,o,transport,known,spends,mempool,broadcasts,accept,get commands(){return commands;},rate(value:number){rate=value;},fail(value:boolean){fail=value;},stale(){current=false;},locked(value:typeof locked){locked=value;},
  async close(){replicas.close();await a.close();await b.close();f.close();}};
}
async function expectReview(options:Parameters<typeof prepareBitcoinDispute>[0]){
 const result=await prepareBitcoinDispute(options);
 assert.ok(!("funding" in result),"expected a complete fee review");
 return result;
}
async function expectFunding(options:Parameters<typeof prepareBitcoinDispute>[0]){
 const result=await prepareBitcoinDispute(options);
 assert.ok("funding" in result,"expected a funding step");
 assert.equal(result.funding.address,options.feeWallet.address);
 return result.funding;
}
function feeDeposits(f:Awaited<ReturnType<typeof fixture>>){
 const coins:Awaited<ReturnType<typeof f.o.feeWallet.getCoins>>=[];
 f.o.feeWallet.getCoins=async()=>coins;
 let index=0;
 function deposit(value:number,confirmed=true){
  const tx=new Transaction({version:3});
  tx.addInput({txid:"bc".repeat(32),index:index++});
  tx.addOutput({amount:BigInt(value),script:f.o.feeWallet.onchainP2TR.script!});
  f.known.set(tx.id,tx.hex);
  if(!confirmed)f.mempool.add(tx.id);
  const coin={txid:tx.id,vout:0,value,status:{confirmed}};
  coins.push(coin);
  return coin;
 }
 return {coins,deposit};
}
test("one deposit funds all escrow fees and the payout at the exact quoted total",async t=>{
 const f=await fixture(true),{coins,deposit}=feeDeposits(f);
 try{
  const before=await localRecovery(f.o.keys.accountID);
  const walletSign=t.mock.method(f.o.keys.bitcoin,"sign"),tradeSign=t.mock.method(SingleKey.prototype,"sign");
  f.rate(2.5);
  const empty=await expectFunding(f.o);
  assert.equal(empty.feeRate,2.5);
  assert.ok(empty.totalFeeSats>0);
  assert.equal(empty.topUp,empty.totalFeeSats+546,"only the last change output needs to remain funded");
  assert.equal(empty.confirmed+empty.pending+empty.reserved,0);
  deposit(empty.topUp-1);
  const short=await expectFunding(f.o);
  assert.equal(short.confirmed,empty.topUp-1);
  assert.ok(short.topUp>=330,"a new Taproot deposit must clear dust");
  coins.pop();
  const coin=deposit(empty.topUp,false);
  const pending=await expectFunding(f.o);
  assert.equal(pending.pending,coin.value);assert.equal(pending.confirmed,0);
  coin.status.confirmed=true;f.mempool.delete(coin.txid);
  f.locked([coin]);
  const locked=await expectFunding(f.o);
  assert.equal(locked.topUp,empty.topUp);assert.equal(locked.reserved,coin.value);
  assert.equal(locked.confirmed+locked.pending,0);
  assert.equal(walletSign.mock.callCount(),0);
  assert.equal(tradeSign.mock.callCount(),0);
  assert.deepEqual(await localRecovery(f.o.keys.accountID),before);
  assert.equal(f.a.writes.length+f.b.writes.length,0);
  f.locked([]);
  const review=await expectReview(f.o);
  assert.equal(review.feeAddress,empty.address);
  assert.equal(review.feeRate,empty.feeRate);
  assert.ok(review.ancestorFeeSats>0);
  assert.equal(review.feeSats+review.ancestorFeeSats,empty.totalFeeSats);
  assert.equal(review.totalFeeSats,empty.totalFeeSats);
  const fees=await feeRecords(f.o.keys.accountID,f.o.keys.recovery,review.feeAddress);
  assert.ok(fees.length>1);
  let previous=coin.txid,amount=coin.value;
  for(let index=0;index<fees.length;index++){
   const fee=fees.find(value=>hex(raw(value.child).getInput(1).txid!)===previous);
   assert.ok(fee,"each fee child must spend the preceding change");
   const child=raw(fee.child);
   assert.equal(child.inputsLength,2);assert.equal(child.getInput(1).index,0);
   assert.equal(child.outputsLength,1);
   assert.equal(hex(child.getOutput(0).script!),hex(f.o.feeWallet.onchainP2TR.script!));
   amount-=fee.fee;
   assert.equal(child.getOutput(0).amount,BigInt(amount));
   previous=child.id;
   if(index===fees.length-1)assert.equal(raw(fee.parent).id,f.f.parent.id,"the payout spends the last change");
  }
  assert.equal(amount,546);
  assert.deepEqual(await expectReview(f.o),review);
  assert.equal(f.commands,0);assert.equal(f.broadcasts.length,0);
 }finally{await f.close();}
});
test("a shared fee parent is quoted once per review and survives reversed escrow discovery",async t=>{
 const f=await fixture("shared"),{deposit}=feeDeposits(f);
 try{
  const {keys,materials,provider,replicas}=f.o;
  const reversed={...f.o,materials:[...materials].reverse()};
  const parent=f.f.data.locks[0].txid,status=t.mock.method(provider,"getTxStatus");
  const reads=()=>status.mock.calls.map(call=>call.arguments[0]).sort();
  const funding=await expectFunding(f.o);
  assert.deepEqual(reads(),[f.f.root.id,parent].sort());
  status.mock.resetCalls();
  assert.deepEqual(await expectFunding(reversed),funding);
  assert.deepEqual(reads(),[f.f.root.id,parent].sort());
  await assert.rejects(prepareBitcoinDispute({...f.o,materials:[materials[0],materials[0]]}),/original escrow/);
  const coin=deposit(funding.topUp);
  const sign=t.mock.method(keys.bitcoin,"sign");
  const checkpoint=replicas.checkpoint.bind(replicas);
  replicas.checkpoint=async()=>{throw new Error("Interrupted shared fee backup");};
  await assert.rejects(prepareBitcoinDispute(reversed),/Interrupted shared fee backup/);
  const saved=await feeRecords(keys.accountID,keys.recovery,funding.address);
  assert.equal(saved.length,1);
  const ancestor=raw(saved[0].child);
  assert.equal(raw(saved[0].parent).id,parent);
  assert.equal(saved[0].packageID,packageIDFor(materials[0]));
  assert.equal(hex(ancestor.getInput(1).txid!),coin.txid);
  assert.equal(sign.mock.callCount(),1);

  replicas.checkpoint=checkpoint;
  deposit(coin.value*2);
  const review=await expectReview(f.o);
  assert.equal(review.totalFeeSats,funding.totalFeeSats);
  const resumed=await feeRecords(keys.accountID,keys.recovery,funding.address);
  assert.equal(resumed.length,2);
  assert.deepEqual(resumed.find(fee=>fee.budget),saved[0]);
  const payout=raw(resumed.find(fee=>!fee.budget)!.child);
  assert.equal(hex(payout.getInput(1).txid!),ancestor.id);
  assert.equal(payout.getInput(1).index,0);
  assert.equal(payout.getOutput(0).amount,546n);
  assert.deepEqual(await expectReview(reversed),review);
  assert.equal(sign.mock.callCount(),2,"only the payout needed a new signature");
  assert.equal(f.commands,0);assert.equal(f.broadcasts.length,0);
 }finally{await f.close();}
});
test("restoring a shared ancestor keeps its original package and exact payout without signing again",async t=>{
 const f=await fixture("shared"),db=indexedDB;
 try{
  const review=await expectReview(f.o),{accountID,recovery}=f.o.keys;
  const base=(await recoveryRecord(accountID,`bitcoin-preparation:${f.o.trade.id}`))!;
  const fees=await feeRecords(accountID,recovery,review.feeAddress);
  const ancestor=fees.find(fee=>fee.budget)!,payout=fees.find(fee=>!fee.budget)!;
  // Simulate a wallet that discovered a different escrow package first.
  const original=f.o.materials.find(material=>packageIDFor(material)!==ancestor.packageID)!;
  const retained={...ancestor,packageID:packageIDFor(original),outpoint:original.outpoint};
  const entity=bitcoinJournalEntity(retained.packageID,raw(ancestor.parent).id);
  const sign=t.mock.method(f.o.keys.bitcoin,"sign"),coins=t.mock.method(f.o.feeWallet,"getCoins");
  // Another output of that same transaction cannot stand in for the owner.
  globalThis.indexedDB=new IDBFactory();
  await queueRecovery(accountID,recovery,entity,{...retained,outpoint:ancestor.outpoint});
  await saveRecovery(accountID,base);
  await assert.rejects(prepareBitcoinDispute(f.o),/Restore the original fee review/);
  globalThis.indexedDB=new IDBFactory();
  const journal=await queueRecovery(accountID,recovery,entity,retained);
  await saveRecovery(accountID,base);
  assert.deepEqual(await expectReview(f.o),review);
  assert.equal((await recoveryRecord(accountID,entity))?.event.id,journal.event.id);
  const restored=await feeRecords(accountID,recovery,review.feeAddress);
  assert.equal(restored.length,2);
  assert.deepEqual(restored.find(fee=>fee.budget),retained);
  assert.deepEqual(restored.find(fee=>!fee.budget),payout);
  assert.equal(coins.mock.callCount(),0,"all inputs were already funded");
  assert.equal(sign.mock.callCount(),0);assert.equal(f.commands,0);assert.equal(f.broadcasts.length,0);
 }finally{globalThis.indexedDB=db;await f.close();}
});
test("a failed second fee backup resumes from the same signed children and one deposit",async t=>{
 const f=await fixture(true),{deposit}=feeDeposits(f);
 try{
  const funding=await expectFunding(f.o),source=deposit(funding.topUp);
  const {accountID,recovery}=f.o.keys;
  const signed=t.mock.method(f.o.keys.bitcoin,"sign");
  const checkpoint=f.o.replicas.checkpoint.bind(f.o.replicas);
  let children=0;
  f.o.replicas.checkpoint=async(event,parts,options)=>{
   const {payload}=decodeRecovery(recovery,event,parts);
   if(payload.kind==="bitcoin-broadcast"&&++children===2)f.b.rejectWrites=true;
   await checkpoint(event,parts,options);
  };
  await assert.rejects(prepareBitcoinDispute(f.o),/acknowledge/);
  const saved=(await localRecovery(accountID)).filter(row=>row.entity.startsWith("bitcoin:"));
  assert.equal(saved.length,2);
  assert.equal(signed.mock.callCount(),2);
  assert.equal(saved.filter(row=>row.pending===0).length,1);
  const interrupted=saved.find(row=>row.pending===1);
  assert.ok(interrupted);
  assert.ok(f.a.records.has(interrupted.event.id));
  assert.equal(f.b.records.has(interrupted.event.id),false);
  assert.equal(await recoveryRecord(accountID,`bitcoin-preparation:${f.o.trade.id}`),undefined);
  assert.equal(f.commands,0);assert.equal(f.broadcasts.length,0);

  f.b.rejectWrites=false;
  f.o.replicas.wake();
  const unrelated=deposit(funding.topUp*2);
  const review=await expectReview(f.o);
  assert.equal(review.totalFeeSats,funding.totalFeeSats);
  const fees=await feeRecords(accountID,recovery,funding.address);
  assert.equal(signed.mock.callCount(),fees.length,"each child was signed exactly once");
  assert.equal(fees.filter(fee=>hex(raw(fee.child).getInput(1).txid!)===source.txid).length,1);
  assert.ok(fees.every(fee=>hex(raw(fee.child).getInput(1).txid!)!==unrelated.txid));
  for(const row of saved){
   const resumed=await recoveryRecord(accountID,row.entity);
   assert.equal(resumed?.event.id,row.event.id);
   assert.equal(resumed?.pending,0);
   const {payload}=decodeRecovery(recovery,row.event,row.parts);
   assert.ok(fees.some(fee=>fee.child===payload.child));
   for(const relay of [f.a,f.b])assert.equal(relay.records.get(row.event.id)?.sig,row.event.sig);
  }
  assert.equal(f.commands,0);assert.equal(f.broadcasts.length,0);
 }finally{await f.close();}
});
test("an incomplete restore cannot replace the original fee chain or request another deposit",async t=>{
 const f=await fixture(true),db=indexedDB;
 try{
  const review=await expectReview(f.o),{accountID}=f.o.keys;
  const entity=`bitcoin-preparation:${f.o.trade.id}`;
  const rows=await localRecovery(accountID);
  const base=rows.find(row=>row.entity===entity)!;
  assert.deepEqual(rows.filter(row=>row.entity.startsWith(entity)),[base]);
  const journals=rows.filter(row=>row.entity.startsWith("bitcoin:"));
  assert.equal(journals.length,2);
  const children=journals.map(row=>raw(decodeRecovery(f.o.keys.recovery,row.event,row.parts).payload.child as string));
  const later=journals.find((_,i)=>children.some(tx=>tx.id===hex(children[i].getInput(1).txid!)));
  assert.ok(later);
  const sign=t.mock.method(f.o.keys.bitcoin,"sign");
  for(const subset of [[base],[base,journals[0]],[base,journals[1]],[later]]){
   globalThis.indexedDB=new IDBFactory();
   for(const row of subset)await saveRecovery(accountID,row);
   await assert.rejects(prepareBitcoinDispute(f.o),/Restore|requires the saved/);
   assert.equal((await localRecovery(accountID)).length,subset.length);
  }
  globalThis.indexedDB=new IDBFactory();
  for(const row of [base,...journals])await saveRecovery(accountID,row);
  assert.deepEqual(await expectReview(f.o),review);
  assert.equal(sign.mock.callCount(),0);assert.equal(f.commands,0);assert.equal(f.broadcasts.length,0);
 }finally{globalThis.indexedDB=db;await f.close();}
});
test("a partial balance and one top-up cover the exact two-input fee",async()=>{
 const f=await fixture(),{coins,deposit}=feeDeposits(f);
 try{
  f.rate(2.5);
  const empty=await expectFunding(f.o);
  deposit(450);
  const partial=await expectFunding(f.o);
  assert.equal(partial.confirmed,450);assert.ok(partial.topUp<empty.topUp&&partial.topUp>330);
  deposit(partial.topUp-1);
  assert.equal((await expectFunding(f.o)).topUp,330);
  coins.pop();deposit(partial.topUp);
  const review=await expectReview(f.o);
  assert.equal(review.feeSats,partial.topUp+450-546);
  assert.equal(review.totalFeeSats,partial.totalFeeSats);
  assert.ok(review.totalFeeSats>empty.totalFeeSats,"the second input raises the fee");
  assert.equal(f.commands,0);assert.equal(f.broadcasts.length,0);
 }finally{await f.close();}
});
test("Bitcoin exit fees cap the payout and all ancestor fees together",()=>{
 assert.equal(bitcoinExitTotal(10_000,90_000),100_000);
 assert.equal(bitcoinExitTotal(100_000,0),100_000);
 for(const [payout,ancestors] of [[10_001,90_000],[0,1],[1,-1],[1,0.5],[1,Number.MAX_SAFE_INTEGER]])
  assert.throws(()=>bitcoinExitTotal(payout,ancestors),/exit limit/);
});
for(const excess of ["payout","total"] as const)test(`restored Bitcoin fees enforce the ${excess} limit before approval`,async()=>{
 const f=await fixture();
 try{
  const {child,feeSats,feeAddress,feeRate,feeRoots,materials}=f.f.value;
  const p:BitcoinDisputePreparation={trade:checkpointTrade(f.o.trade),
   parent:psbtString(bitcoinDisputeTemplate(f.o.trade)),child,feeSats:excess==="total"?feeSats:100_001,feeRate,feeAddress,feeRoots,materials,
   ancestors:{feeSats:excess==="total"?100_001-feeSats:0,children:[],budget:{id:"ab".repeat(32),limit:feeSats-1}},standaloneRoots:[]};
  const id=recoveryDigest(p),entity=`bitcoin-preparation:${f.o.trade.id}`,{accountID,recovery}=f.o.keys;
  await queueRecovery(accountID,recovery,entity,{kind:"bitcoin-dispute-preparation",id,preparation:p});
  await assert.rejects(prepareBitcoinDispute(f.o),/exit limit/);
  await assert.rejects(approveBitcoinDispute({...f.o,id,commands:f.transport}),/exit limit/);
  assert.equal(f.commands,0);assert.equal(f.broadcasts.length,0);
 }finally{await f.close();}
});
test("an interrupted review retries the same complete plan before approval",async t=>{
 const f=await fixture(),{accountID,recovery}=f.o.keys;
 try{
  const sign=t.mock.method(f.o.keys.bitcoin,"sign");
  const interruption=t.mock.method(f.o.replicas,"checkpoint",async()=>{throw Error("interrupted backup");});
  await assert.rejects(prepareBitcoinDispute(f.o),/interrupted backup/);
  const entity=`bitcoin-preparation:${f.o.trade.id}`,saved=(await recoveryRecord(accountID,entity))!;
  assert.equal(saved.pending,1);
  const {payload}=decodeRecovery(recovery,saved.event,saved.parts);
  assert.equal(payload.id,recoveryDigest(payload.preparation as BitcoinDisputePreparation));
  interruption.mock.restore();
  const review=await expectReview(f.o);
  assert.equal(review.id,payload.id);
  assert.equal(sign.mock.callCount(),1);assert.equal(f.commands,0);assert.equal(f.broadcasts.length,0);
  const resumed=(await recoveryRecord(accountID,entity))!;
  assert.equal(resumed.event.id,saved.event.id);assert.equal(resumed.pending,0);
  for(const relay of [f.a,f.b])assert.equal(relay.records.get(saved.event.id)?.sig,saved.event.sig);
 }finally{await f.close();}
});
test("a retained signature alone cannot trigger replacement preparation",async()=>{
 const f=await fixture(),{accountID,recovery}=f.o.keys;
 try{
  await queueRecovery(accountID,recovery,`bitcoin-preparation:${f.o.trade.id}:signed`,
    {kind:"bitcoin-dispute-signature",preparation:"ab".repeat(32),peer:"missing plan"});
  await assert.rejects(prepareBitcoinDispute(f.o),/Restore the exact saved Bitcoin preparation/);
  assert.equal(f.commands,0);assert.equal(f.broadcasts.length,0);
 }finally{await f.close();}
});
test("provider failures during fee review do not ask the trader to add funds",async()=>{
 const f=await fixture();
 try{
  f.o.feeWallet.getCoins=async()=>{throw new Error("fee service offline");};
  await assert.rejects(prepareBitcoinDispute(f.o),/fee service offline/);
  f.o.provider.getTxStatus=async()=>{throw Object.assign(new Error("status unavailable"),{status:503});};
  await assert.rejects(prepareBitcoinDispute(f.o),/status unavailable/);
  assert.equal(f.commands,0);assert.equal(f.broadcasts.length,0);
 }finally{await f.close();}
});
test("an accepted Bitcoin payment without its preparation cannot create replacement signatures",async(t)=>{
 const f=await fixture(),previous=indexedDB;
 try{
  const review=await expectReview(f.o),accepted=await approveBitcoinDispute({...f.o,id:review.id,commands:f.transport});
  const exact=accepted.trade.details;
  globalThis.indexedDB=new IDBFactory();
  const sign=t.mock.method(SingleKey.prototype,"sign",async()=>{throw new Error("replacement signature");});
  await assert.rejects(prepareBitcoinDispute({...f.o,trade:accepted.trade}),/Restore the exact saved Bitcoin preparation/);
  assert.equal(sign.mock.callCount(),0);assert.equal(f.commands,1);assert.equal(f.broadcasts.length,0);assert.equal(accepted.trade.details,exact);
 }finally{globalThis.indexedDB=previous;await f.close();}
});
for(const boundary of ["initial save","peer save","relay checkpoint","changed fees","session","input exclusion","late reservation","exit binding"] as const)test(`Bitcoin exact approval withholds disclosure at ${boundary}`,async()=>{
 const f=await fixture(),originalTransaction=IDBDatabase.prototype.transaction,originalSign=SingleKey.prototype.sign;let failWrite=false;
 const setFailure=()=>{IDBDatabase.prototype.transaction=function(...args:Parameters<typeof originalTransaction>){if(failWrite&&args[1]==="readwrite"){failWrite=false;throw Error("strict storage interrupted");}return originalTransaction.apply(this,args);};};
 try{
  if(boundary==="initial save"){setFailure();failWrite=true;await assert.rejects(prepareBitcoinDispute(f.o),/storage interrupted/);assert.equal(await recoveryRecord(f.f.buyer.accountID,`bitcoin-preparation:${f.f.trade.id}`),undefined);return;}
  if(boundary==="exit binding"){
   const materials=structuredClone(f.o.materials);materials[0].escrow.generation=crypto.randomUUID();
   await assert.rejects(prepareBitcoinDispute({...f.o,materials}),/original escrow/);assert.equal(f.commands,0);return;
  }
  const review=await expectReview(f.o);assert.equal(review.ancestorFeeSats,0);
  if(boundary==="peer save"){
   setFailure();SingleKey.prototype.sign=async function(...args:Parameters<typeof originalSign>){const signed=await originalSign.apply(this,args);failWrite=true;return signed;};
  }
  if(boundary==="relay checkpoint")f.b.rejectWrites=true;
  if(boundary==="changed fees")f.rate(2);
  if(boundary==="session")f.stale();
  if(boundary==="input exclusion")f.locked([{txid:f.f.coin.id,vout:0}]);
  if(boundary==="late reservation"){
   const checkpoint=f.o.replicas.checkpoint.bind(f.o.replicas);
   f.o.replicas.checkpoint=async(event,parts)=>{await checkpoint(event,parts);if(decodeRecovery(f.f.buyer.recovery,event,parts).payload.kind==="bitcoin-dispute-signature")f.locked([{txid:f.f.coin.id,vout:0}]);};
  }
  await assert.rejects(approveBitcoinDispute({...f.o,id:review.id,commands:f.transport}));assert.equal(f.commands,0);
  const saved=(await recoveryRecord(f.f.buyer.accountID,`bitcoin-preparation:${f.f.trade.id}`))!;
  assert.ok(saved);if(boundary==="peer save")assert.equal((decodeRecovery(f.f.buyer.recovery,saved.event,saved.parts).payload.preparation as any).peer,undefined);
  assert.equal((await localRecovery(f.f.buyer.accountID)).some(row=>row.entity.startsWith("bitcoin-outcome:")),false);
 }finally{IDBDatabase.prototype.transaction=originalTransaction;SingleKey.prototype.sign=originalSign;await f.close();}
});
for(const boundary of ["recipient-only","unmarked","finalized","finalized during native read","other generation","other locks"] as const)
test(`Bitcoin ruling retains and scopes the earlier recipient approval: ${boundary}`,async()=>{
 const f=await fixture();
 try{
  const d=details(f.f.trade),snapshot={...f.f.trade,state:"funded" as const,details:JSON.stringify({...d,outcome:undefined,ruling:undefined,rulingConsents:undefined})};
  const member={...f.f.buyerMember},payout=await signPayout(f.f.wallet,f.f.buyer,member,snapshot);
  const request=withholdCheckpoints(payout);
  const id=financialPSBT(request.signedArkTx).id;
  if(boundary==="other generation")member.generation=crypto.randomUUID();
  if(boundary==="other locks")snapshot.details=JSON.stringify({...details(snapshot),locks:d.locks.map((lock,i)=>i?lock:{...lock,txid:"ab".repeat(32)})});
  await queueRecovery(f.f.buyer.accountID,f.f.buyer.recovery,`financial:${id}:submit`,{stage:"submit",protocol:"arket.market.v1",request,
   payment:{destination:f.o.feeWallet.address,member,snapshot,pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs,...(boundary!=="unmarked"?{purpose:"recipient-approval"}:{})}});
  const finalize=()=>queueRecovery(f.f.buyer.accountID,f.f.buyer.recovery,`financial:${id}:finalize`,{stage:"finalize",protocol:"arket.market.v1",
   request:{arkTxid:id,finalCheckpointTxs:request.checkpointTxs},response:{arkTxid:id,finalArkTx:request.signedArkTx,signedCheckpointTxs:request.checkpointTxs}});
  if(boundary==="finalized")await finalize();
  const review=await expectReview(f.o);
  if(boundary==="finalized during native read")f.o.intents.getLockedVtxoOutpoints=async()=>{await finalize();return [];};
  if(boundary==="recipient-only"){
   await approveBitcoinDispute({...f.o,id:review.id,commands:f.transport});assert.equal(f.commands,1);
  }else{await assert.rejects(approveBitcoinDispute({...f.o,id:review.id,commands:f.transport}),/reserved/);assert.equal(f.commands,0);}
  assert.ok(await recoveryRecord(f.f.buyer.accountID,`financial:${id}:submit`));
  assert.equal(await recoveryRecord(f.f.buyer.accountID,`financial:${id}:superseded`),undefined);
 }finally{await f.close();}
});
test("a seller exit replays its saved pairing checkpoint while a separate SDK claim still blocks approval and handoff",async()=>{
 const f=await fixture(true,"seller"),native=new InMemoryBatchRegistrationRepository();
 try{
  const {keys}=f.o,{accountID,recovery}=keys,{sellerPairing,sellerMember,data}=f.f;
  assert.ok(sellerPairing);
  const {trade:matched,payout}=sellerPairing,{generation,locks}=details(matched);
  const payload={generation,locks,payout,securePrincipal:matched.principal_sats,pairingConsent:data.pairingConsent};
  const packed=JSON.stringify(payload),slot=tradeCommandSlot({trade_id:matched.id,action:"pair_bond",expected_revision:matched.revision,payload:packed});
  await writeMember(sellerMember);
  const journal=new FinancialJournal(accountID,recovery);
  const owner=tradeCommands(keys,"01".repeat(32),{journal});
  await owner.saveCommand(matched,"pair_bond",payload,packed,slot);

  const {txid,vout,checkpoint}=parseSubmit(payout).inputs[1],point={txid,vout};
  const consent=data.pairingConsent!,operation=financialPSBT(payout.signedArkTx).id;
  const ancestors=new Set([operation,checkpoint.id]);
  assert.deepEqual(journal.reservations.inputsForExit({consent,ancestors}),[]);
  for(const missing of [operation,checkpoint.id]){
   const partial=new Set(ancestors);partial.delete(missing);
   assert.deepEqual(journal.reservations.inputsForExit({consent,ancestors:partial}),[point]);
  }
  assert.deepEqual(journal.reservations.inputsForExit({consent:{...consent,signature:"00".repeat(64)},ancestors}),[point]);
  const reopen=async()=>{
   const restored=new FinancialJournal(accountID,recovery,await localFinancialReservations(accountID,recovery),
    undefined,await EscrowReservations.open(accountID,recovery));
   const repo=new InputExclusions(()=>restored).share(native);
   assert.deepEqual(await repo.getLockedVtxoOutpoints(),[point]);
   return {...f.o,intents:{getLockedVtxoOutpoints:repo.financialLocks}};
  };
  const review=await expectReview(await reopen());
  const claim=()=>native.saveBatchRegistration({proofTxId:checkpoint.id,proofInputs:[point],state:"waiting_for_batch",
    registerProof:"proof",registerProofMessage:"register",deleteProof:"delete",deleteProofMessage:"delete",
    createdAt:1,updatedAt:1,partialForfeits:[]});
  const initial=await reopen();
  // A separate registration can arrive while a slow relay is still reading
  // back the signed approval. No proposal can leave before both checks finish.
  let claimed=false;
  f.b.beforeRead=async filter=>{
   const signature=await recoveryRecord(accountID,`bitcoin-preparation:${matched.id}:signed`);
   if(signature&&filter.ids?.includes(signature.event.id)){
    await claim();
    claimed=true;
   }
  };
  await assert.rejects(approveBitcoinDispute({...initial,id:review.id,commands:f.transport}),/reserved/);
  assert.ok(claimed);
  assert.equal(f.commands,0);
  f.b.beforeRead=undefined;
  await native.clear();
  const resumed=await reopen();
  assert.deepEqual(await expectReview(resumed),review);
  const {trade,value}=await approveBitcoinDispute({...resumed,id:review.id,commands:f.transport});
  assert.equal(f.commands,1);

  let handoffs=0;
  const commands={post:async(current:Trade,action:string,payload:{bitcoinHandoff:{groups:{parent:string}[]}})=>{
   handoffs++;assert.equal(action,"handoff_bitcoin");
   assert.ok(payload.bitcoinHandoff.groups.some(group=>raw(group.parent).id===checkpoint.id));
   const d=details(current);d.bitcoin!.handoff="aa".repeat(32);return {...current,details:JSON.stringify(d)};
  }} as unknown as typeof f.transport;
  const handoff={...await reopen(),trade,value,commands};
  await claim();
  await assert.rejects(handoffBitcoinDispute(handoff),/overlap/);
  assert.equal(handoffs,0);
  await native.clear();
  assert.ok(details(await handoffBitcoinDispute(handoff)).bitcoin?.handoff);
  assert.equal(handoffs,1);
  assert.deepEqual(await resumed.intents.getLockedVtxoOutpoints(),[point]);
  assert.equal(f.broadcasts.length,0);

  // A second saved command with an unreadable receipt still owns its claim
  // after reopening, even though the first command matches the exit exactly.
  const other={...payload,pairingConsent:{...consent,command:{...consent.command,payload:"{"}}};
  const encoded=JSON.stringify(other);
  await owner.saveCommand(matched,"pair_bond",other,encoded,tradeCommandSlot({...consent.command,payload:encoded}));
  const restored=await EscrowReservations.open(accountID,recovery);
  assert.deepEqual(restored.inputsForExit({consent,ancestors}),[point]);
 }finally{await native[Symbol.asyncDispose]();await f.close();}
});
test("retained peer share and exact fee plan survive a lost signing reply without replacement",async()=>{
 const f=await fixture(),original=SingleKey.prototype.sign;let peerSigns=0;
 try{
  const review=await expectReview(f.o);
  SingleKey.prototype.sign=async function(...args:Parameters<typeof original>){peerSigns++;return original.apply(this,args);};
  f.fail(true);await assert.rejects(approveBitcoinDispute({...f.o,id:review.id,commands:f.transport}),/signing reply lost/);
  const saved=(await recoveryRecord(f.f.buyer.accountID,`bitcoin-preparation:${f.f.trade.id}`))!,p=decodeRecovery(f.f.buyer.recovery,saved.event,saved.parts).payload.preparation as any;
  const signature=(await recoveryRecord(f.f.buyer.accountID,`bitcoin-preparation:${f.f.trade.id}:signed`))!,peer=decodeRecovery(f.f.buyer.recovery,signature.event,signature.parts).payload.peer as string;
  assert.ok(peer);assert.equal(peerSigns,1);f.fail(false);
  const result=await approveBitcoinDispute({...f.o,id:review.id,commands:f.transport});
  assert.equal(peerSigns,2,"second invocation adds the fixture arbiter share only");
  assert.equal(result.value.child,p.child);assert.equal(financialPSBT(peer).id,Transaction.fromRaw(Uint8Array.from(Buffer.from(result.value.parent,"hex"))).id);
  assert.equal(result.id,recoveryDigest(result.value));assert.equal(f.commands,2);
 }finally{SingleKey.prototype.sign=original;await f.close();}
});
test("resuming a signed payout verifies its original backup and trade context before sending",async()=>{
 const f=await fixture();
 try{
  const review=await expectReview(f.o);
  const {trade,value,id}=await approveBitcoinDispute({...f.o,id:review.id,commands:f.transport});
  const entities=[`bitcoin-outcome:${trade.id}:${id}`,`trade-context:${trade.id}`];
  const before=await Promise.all(entities.map(entity=>recoveryRecord(f.o.keys.accountID,entity)));
  for(const saved of before){assert.ok(saved);f.b.records.delete(saved.event.id);}
  f.b.rejectWrites=true;
  await assert.rejects(checkpointBitcoinOutcome(f.o,trade,value),/acknowledge/);
  f.b.rejectWrites=false;
  await checkpointBitcoinOutcome(f.o,trade,value);
  for(const saved of before){
   assert.ok(saved);
   assert.equal(f.b.records.get(saved.event.id)?.sig,saved.event.sig);
   assert.equal((await recoveryRecord(f.o.keys.accountID,saved.entity))?.event.id,saved.event.id);
  }
  assert.equal(f.commands,1);
  assert.equal(f.broadcasts.length,0);
 }finally{await f.close();}
});
test("Bitcoin preparation survives merging its local pending head with the relay archive",async()=>{
 const f=await fixture();try{
  const review=await expectReview(f.o),local=await localRecovery(f.f.buyer.accountID);
  const heads=await f.o.replicas.read(local.flatMap(saved=>[saved.event,...saved.parts??[]]));
  for(const [entity,head]of heads)if(entity.startsWith("bitcoin"))await saveRecovery(f.f.buyer.accountID,{entity,event:head.event,parts:head.parts,digest:recoveryDigest(head.record.payload),pending:0,background:1});
  f.rate(2);await assert.rejects(approveBitcoinDispute({...f.o,id:review.id,commands:f.transport}),/Bitcoin fees changed/);assert.equal(f.commands,0);
 }finally{await f.close();}
});

test("handoff contains the exact approved ancestor packages and rejects a reserved fee input",async()=>{
 const f=await fixture(true),{deposit}=feeDeposits(f);
 try{
  const funding=await expectFunding(f.o),source=deposit(funding.topUp);
  const activity:string[]=[];
  const review=await expectReview({...f.o,onStage:message=>activity.push(message)});
  assert.ok(activity.includes(`Preparing fees for transaction ${review.steps} of ${review.steps}…`));
  assert.equal(activity.at(-1),"Backing up your fee plan…");
  assert.equal(f.broadcasts.length,0);
  const approved=await approveBitcoinDispute({...f.o,id:review.id,commands:f.transport});
  const trade=approved.trade,value=approved.value,expected=details(trade).bitcoin!.ancestors.children;
  const commands={post:async(_trade:Trade,action:string,payload:{bitcoinHandoff:{operation:string;groups:{parent:string;child:string}[]}})=>{
   assert.equal(action,"handoff_bitcoin");const plan=payload.bitcoinHandoff;
   assert.equal(plan.operation,raw(value.parent).id);
   assert.equal(funding.steps,plan.groups.length);
   assert.equal(review.steps,plan.groups.length);
   assert.deepEqual(plan.groups.at(-1),{parent:value.parent,child:value.child});
   assert.deepEqual(plan.groups.slice(0,-1).map(g=>raw(g.child).id),expected);
   const d=details(trade);d.bitcoin!.handoff="aa".repeat(32);return {...trade,details:JSON.stringify(d)};
  }} as unknown as typeof f.transport;
  assert.ok(details(await handoffBitcoinDispute({...f.o,trade,value,commands})).bitcoin?.handoff);
  f.locked([source]);
  await assert.rejects(handoffBitcoinDispute({...f.o,trade,value,commands}),/overlap/);
  const coin=raw(value.child).getInput(1);f.locked([{txid:hex(coin.txid!),vout:coin.index!}]);
  await assert.rejects(handoffBitcoinDispute({...f.o,trade,value,commands}),/overlap/);
  assert.equal(f.broadcasts.length,0);
 }finally{await f.close();}
});
