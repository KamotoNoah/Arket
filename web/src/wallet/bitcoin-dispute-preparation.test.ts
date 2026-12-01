import "fake-indexeddb/auto";
import {IDBDatabase,IDBFactory} from "fake-indexeddb";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {OnchainWallet,SingleKey,Transaction,CSVMultisigTapscript,DefaultContractHandler} from "@arkade-os/sdk";
import {bitcoinDisputeFixture} from "../../test/bitcoin-dispute-fixture";
import {relayFixture} from "../../test/relay-fixture";
import {prepareBitcoinDispute,approveBitcoinDispute,executeBitcoinDispute} from "./bitcoin-recovery";
import {RecoveryReplicas,decodeRecovery} from "./recovery";
import {queueRecovery,recoveryRecord,localRecovery,recoveryDigest,saveRecovery} from "./recovery-store";
import {financialPSBT} from "./financial";
import {details,tradeCommandBytes,type TradeCommand} from "../trade/model";
import {NETWORK,COORDINATOR,hex,type Trade} from "../protocol";
import {sha256} from "@noble/hashes/sha2.js";
import {signTrade} from "./keys";
import {psbtString,payoutTemplate} from "./trade";
import {arkOnly} from "./ark";

await import(new URL("../../public/wasm_exec.js",import.meta.url).href);
const go=new (globalThis as any).Go();void go.run((await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);

const raw=(value:string)=>Transaction.fromRaw(Uint8Array.from(Buffer.from(value,"hex")));
async function fixture(ancestors=false){
 const operator=SingleKey.fromRandomBytes(),arbiter=SingleKey.fromRandomBytes(),forfeit=SingleKey.fromRandomBytes();
 const info=ancestors?{operator:hex(await operator.xOnlyPublicKey()),operatorIdentity:operator,
  feeAddress:DefaultContractHandler.createScript(DefaultContractHandler.serializeParams({pubKey:await arbiter.xOnlyPublicKey(),serverPubKey:await operator.xOnlyPublicKey(),csvTimelock:{type:"seconds",value:2048n}})).address("tark",await operator.xOnlyPublicKey()).encode(),
  checkpointScript:hex(CSVMultisigTapscript.encode({pubkeys:[await forfeit.xOnlyPublicKey()],timelock:{type:"seconds",value:4096n}}).script)}:undefined;
 const f=await bitcoinDisputeFixture("buyer","buyer",undefined,0,undefined,100000,false,info,ancestors?async outputs=>{
  const tx=new Transaction({version:3});tx.addInput({txid:hex(crypto.getRandomValues(new Uint8Array(32))),index:0});for(const output of outputs)tx.addOutput(output);return tx;
 }:undefined),a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
 let rate=1,commands=0,fail=false,current=true,locked:{txid:string;vout:number}[]=[];
 const known=new Map(f.value.materials.flatMap(material=>Object.entries(material.roots))),spends=new Map<string,string>(),mempool=new Set<string>(),broadcasts:string[][]=[];
 const missing=()=>Object.assign(Error("missing"),{status:404});
 const provider={...arkOnly,async getFeeRate(){return rate;},async getChainTip(){return {height:1000,time:1000000,hash:"aa".repeat(32)};},
  async getTxStatus(id:string){if(!known.has(id))throw missing();return {confirmed:!mempool.has(id),blockHeight:100,blockTime:1};},
  async getTxOutspends(id:string){if(!known.has(id))throw missing();return Array.from({length:raw(known.get(id)!).outputsLength},(_,i)=>spends.has(`${id}:${i}`)?{spent:true,txid:spends.get(`${id}:${i}`)}:{spent:false});},
  async getRawTransaction(id:string){if(!known.has(id))throw missing();return Uint8Array.from(Buffer.from(known.get(id)!,"hex"));},
  async broadcastTransaction(...transactions:string[]){broadcasts.push(transactions);for(const encoded of transactions)accept(encoded);return raw(transactions[0]).id;}};
 const accept=(encoded:string)=>{const tx=raw(encoded);known.set(tx.id,encoded);for(let i=0;i<tx.inputsLength;i++){const input=tx.getInput(i);spends.set(`${hex(input.txid!)}:${input.index}`,tx.id);}};
 const feeWallet=await OnchainWallet.create(f.buyer.bitcoin,"mutinynet",provider);
 const fund=ancestors?new Transaction({version:3}):f.coin;
 if(ancestors){fund.addInput({txid:"ab".repeat(32),index:0});for(let i=0;i<4;i++)fund.addOutput({amount:10000n,script:feeWallet.onchainP2TR.script!});}
 known.set(fund.id,fund.hex);feeWallet.getCoins=async()=>Array.from({length:fund.outputsLength},(_,vout)=>({txid:fund.id,vout,value:10000,status:{confirmed:true}}));
 const guard=()=>{if(!current)throw Error("session changed");};
 const records=new Map();for(const material of f.value.materials){const saved=await queueRecovery(f.buyer.accountID,f.buyer.recovery,`exit:${material.outpoint}`,material);records.set(saved.entity,{...saved,record:decodeRecovery(f.buyer.recovery,saved.event,saved.parts)});}
 const o={keys:f.buyer,trade:f.trade,materials:f.value.materials,feeWallet,provider,intents:{getLockedVtxoOutpoints:async()=>locked},replicas,records,abort:new AbortController(),current:guard};
 const transport={async post(trade:Trade,_action:string,payload:any){
  commands++;if(fail)throw Error("signing reply lost");
  const incoming=payload.bitcoin,parent=await f.arbiter.sign(financialPSBT(incoming.parent)),d=details(trade);
  const command:TradeCommand={command_id:crypto.randomUUID(),actor:f.buyerMember.actor,trade_id:trade.id,expected_revision:trade.revision,network:NETWORK,coordinator:COORDINATOR,action:"bitcoin",payload:JSON.stringify(payload)};
  const consent={command,signature:signTrade(tradeCommandBytes(command),f.buyer,trade.id)};
  const bitcoin={...incoming,parent:psbtString(parent),operation:parent.id,digest:hex(sha256(tradeCommandBytes(command))),preparation:command.command_id,wallet:f.buyer.coordinationPublicKey,consent};
  return {...trade,revision:String(Number(trade.revision)+1),state:"adjudicating" as const,details:JSON.stringify({...d,bitcoin})};
 }} as unknown as ReturnType<typeof import("./trade-runtime").tradeCommands>;
 return {f,a,b,o,transport,known,spends,mempool,broadcasts,accept,get commands(){return commands;},rate(value:number){rate=value;},fail(value:boolean){fail=value;},stale(){current=false;},locked(value:typeof locked){locked=value;},
  async close(){replicas.close();await a.close();await b.close();f.close();}};
}
test("an accepted Bitcoin payment without its preparation cannot create replacement signatures",async(t)=>{
 const f=await fixture(),previous=indexedDB;
 try{
  const review=await prepareBitcoinDispute(f.o),accepted=await approveBitcoinDispute({...f.o,id:review.id,commands:f.transport});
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
  const review=await prepareBitcoinDispute(f.o);assert.equal(review.ancestorFeeSats,0);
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
test(`Bitcoin ruling retains and scopes the old recipient approval: ${boundary}`,async()=>{
 const f=await fixture();
 try{
  const d=details(f.f.trade),snapshot={...f.f.trade,state:"funded" as const,details:JSON.stringify({...d,outcome:undefined,ruling:undefined,rulingConsents:undefined})};
  const template=payoutTemplate(f.f.wallet,snapshot),request={signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString)},id=template.arkTx.id;
  const member={...f.f.buyerMember};
  if(boundary==="other generation")member.generation=crypto.randomUUID();
  if(boundary==="other locks")snapshot.details=JSON.stringify({...details(snapshot),locks:d.locks.map((lock,i)=>i?lock:{...lock,txid:"ab".repeat(32)})});
  await queueRecovery(f.f.buyer.accountID,f.f.buyer.recovery,`financial:${id}:submit`,{stage:"submit",protocol:"arket.market.v1",request,
   payment:{destination:f.o.feeWallet.address,owned:[],trade:{member,snapshot,...(boundary!=="unmarked"?{purpose:"recipient-approval"}:{})}}});
  const finalize=()=>queueRecovery(f.f.buyer.accountID,f.f.buyer.recovery,`financial:${id}:finalize`,{stage:"finalize",protocol:"arket.market.v1",
   request:{arkTxid:id,finalCheckpointTxs:request.checkpointTxs},response:{arkTxid:id,finalArkTx:request.signedArkTx,signedCheckpointTxs:request.checkpointTxs}});
  if(boundary==="finalized")await finalize();
  const review=await prepareBitcoinDispute(f.o);
  if(boundary==="finalized during native read")f.o.intents.getLockedVtxoOutpoints=async()=>{await finalize();return [];};
  if(boundary==="recipient-only"){
   await approveBitcoinDispute({...f.o,id:review.id,commands:f.transport});assert.equal(f.commands,1);
  }else{await assert.rejects(approveBitcoinDispute({...f.o,id:review.id,commands:f.transport}),/reserved/);assert.equal(f.commands,0);}
  assert.ok(await recoveryRecord(f.f.buyer.accountID,`financial:${id}:submit`));
  assert.equal(await recoveryRecord(f.f.buyer.accountID,`financial:${id}:superseded`),undefined);
 }finally{await f.close();}
});
test("retained peer share and exact fee plan survive a lost signing reply without replacement",async()=>{
 const f=await fixture(),original=SingleKey.prototype.sign;let peerSigns=0;
 try{
  const review=await prepareBitcoinDispute(f.o);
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
test("Bitcoin preparation survives merging its local pending head with the relay archive",async()=>{
 const f=await fixture();try{
  const review=await prepareBitcoinDispute(f.o),local=await localRecovery(f.f.buyer.accountID);
  const heads=await f.o.replicas.read(f.f.buyer.recovery,local.flatMap(saved=>[saved.event,...saved.parts??[]]));
  for(const [entity,head]of heads)if(entity.startsWith("bitcoin"))await saveRecovery(f.f.buyer.accountID,{entity,event:head.event,parts:head.parts,digest:recoveryDigest(head.record.payload),pending:0,background:1});
  f.rate(2);await assert.rejects(approveBitcoinDispute({...f.o,id:review.id,commands:f.transport}),/Bitcoin fees changed/);assert.equal(f.commands,0);
 }finally{await f.close();}
});
for(const mode of ["confirmed","mempool","missing child","reserved child fee","conflicting escrow","conflicting sponsor","missing payout bytes"] as const)test(`exact payout reconciliation before ancestor recovery: ${mode}`,{timeout:30000},async()=>{
 const f=await fixture();const original=SingleKey.prototype.sign;let signatures=0;
 try{
  const review=await prepareBitcoinDispute(f.o),approved=await approveBitcoinDispute({...f.o,id:review.id,commands:f.transport});
  const parent=raw(approved.value.parent),child=raw(approved.value.child);
  f.accept(approved.value.parent);if(mode!=="missing child"&&mode!=="reserved child fee")f.accept(approved.value.child);
  if(mode==="reserved child fee"){const input=child.getInput(1);f.locked([{txid:hex(input.txid!),vout:input.index!}]);}
  if(mode==="mempool"){f.mempool.add(parent.id);f.mempool.add(child.id);}
  if(mode==="conflicting escrow"){const input=parent.getInput(0);f.spends.set(`${hex(input.txid!)}:${input.index}`,"ff".repeat(32));}
  if(mode==="conflicting sponsor"){const input=child.getInput(1);f.spends.set(`${hex(input.txid!)}:${input.index}`,"ff".repeat(32));}
  if(mode==="missing payout bytes"){f.known.delete(parent.id);f.known.delete(child.id);}
  SingleKey.prototype.sign=async function(...args:Parameters<typeof original>){signatures++;return original.apply(this,args);};
  const run=executeBitcoinDispute({...f.o,trade:approved.trade,packageID:approved.id,progress:()=>{},ancestors:{feeWallet:f.o.feeWallet,records:f.o.records}});
  if(mode.startsWith("conflicting"))await assert.rejects(run,/conflicting transaction/);
  else if(mode==="reserved child fee")await assert.rejects(run,/reserved/);
  else if(mode==="missing payout bytes")await assert.rejects(run,/exact bytes are unavailable/);
  else{
   if(mode==="mempool"){
    // Observe the accepted transaction through the SDK wait, then confirm it.
    let observed!:()=>void;const seen=new Promise<void>(resolve=>observed=resolve),status=f.o.provider.getTxStatus;
    f.o.provider.getTxStatus=async id=>{const result=await status(id);if(id===parent.id&&!result.confirmed)observed();return result;};
    await seen;assert.equal(f.broadcasts.length,0);f.mempool.clear();
   }
   assert.equal((await run).observation.state,"confirmed");
  }
  assert.equal(signatures,0);assert.deepEqual(f.broadcasts,mode==="missing child"?[[approved.value.child]]:[]);
 }finally{SingleKey.prototype.sign=original;await f.close();}
});
for(const late of [false,true])test(`ancestor fee sponsors use fresh dispatch reservations${late?" after awaited spend reads":""}`,async()=>{
 const f=await fixture(true);try{
  const review=await prepareBitcoinDispute(f.o),approved=await approveBitcoinDispute({...f.o,id:review.id,commands:f.transport});
  const points=(await localRecovery(f.f.buyer.accountID)).filter(row=>row.entity.startsWith("bitcoin:")).flatMap(saved=>{
   const child=raw(decodeRecovery(f.f.buyer.recovery,saved.event,saved.parts).payload.child as string);
   return Array.from({length:child.inputsLength-1},(_,i)=>{const input=child.getInput(i+1);return {txid:hex(input.txid!),vout:input.index!};});
  });assert.equal(points.length,2);
  if(late){
   const read=f.o.provider.getTxOutspends;
   f.o.provider.getTxOutspends=async id=>{const result=await read(id);if(points.some(point=>point.txid===id))f.locked(points);return result;};
  }else f.locked(points);
  await assert.rejects(executeBitcoinDispute({...f.o,trade:approved.trade,packageID:approved.id,progress:()=>{},ancestors:{feeWallet:f.o.feeWallet,records:f.o.records}}),/reserved/);
  assert.equal(f.broadcasts.length,0);
 }finally{await f.close();}
});
