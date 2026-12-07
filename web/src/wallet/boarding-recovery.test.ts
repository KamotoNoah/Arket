import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {ExecutorContractHandler,DefaultVtxo,HDDescriptorProvider,InMemoryWalletRepository,DescriptorIdentity,OnchainWallet,SingleKey,Transaction,Intent,identityDescriptor,timelockToSequence,type Contract,type OnchainProvider} from "@arkade-os/sdk";
import {newPhrase,deriveKeys} from "./keys";
import {arkOnly} from "./ark";
import {boardingRecoveryInputs,knownBoardingInputs,prepareBoardingRecovery} from "./boarding-recovery";
import type {RecoveryRecord} from "./recovery";
import {bitcoinRecoveryPackages,executeSavedExit} from "./bitcoin-recovery";
import {verifyExitGraph,readExitPackage} from "./exit";
import {RecoveryReplicas} from "./recovery";
import {queueRecovery} from "./recovery-store";
import {relayFixture} from "../../test/relay-fixture";
import {hex} from "../protocol";

await import(new URL("../../public/wasm_exec.js",import.meta.url).href);
const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
const go=new runtime.Go();void go.run((await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);

async function fixture(baseline=false,executor=false){
 const phrase=newPhrase(),keys=deriveKeys(phrase),descriptors=await HDDescriptorProvider.create(keys.bitcoin,new InMemoryWalletRepository());
 const descriptor=baseline?await identityDescriptor(keys.bitcoin):descriptors.materializeDescriptorAt(7),identity=new DescriptorIdentity({descriptor,signer:descriptors,base:keys.bitcoin});
 const executorParams=executor?ExecutorContractHandler.serializeParams({template:"boarding",owner:Uint8Array.from([2,...await identity.xOnlyPublicKey()]),operatorPubKey:await SingleKey.fromRandomBytes().compressedPublicKey(),batchCosignerPubKey:await SingleKey.fromRandomBytes().compressedPublicKey(),maxFee:1000,renewalWindow:1800,exitDelay:4194312,boardingExitDelay:4194312}):undefined;
 const script=executorParams?ExecutorContractHandler.createScript(executorParams):new DefaultVtxo.Script({pubKey:await identity.xOnlyPublicKey(),serverPubKey:await SingleKey.fromRandomBytes().xOnlyPublicKey(),csvTimelock:{type:"seconds",value:4096n}});
 const root=new Transaction({version:2});root.addInput({txid:"01".repeat(32),index:0});root.addOutput({script:script.pkScript,amount:42000n});
 const raw=new Map([[root.id,root]]),spent=new Map<string,string>(),broadcasts:string[]=[];
 let lose=false,time=8192;
 const provider:OnchainProvider={...arkOnly,
  async getRawTransaction(id){return Uint8Array.from(Buffer.from(raw.get(id)!.hex,"hex"));},
  async getTxOutspends(id){return Array.from({length:raw.get(id)!.outputsLength},(_,i)=>({spent:spent.has(`${id}:${i}`),txid:spent.get(`${id}:${i}`)}));},
  async getTxStatus(id){if(!raw.has(id))throw Object.assign(new Error("not found"),{status:404});return {confirmed:true,blockHeight:100,blockTime:1};},
  async getChainTip(){return {height:200,time,hash:"03".repeat(32)};},
  async broadcastTransaction(value){broadcasts.push(value);const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(value,"hex")));raw.set(tx.id,tx);
   const input=tx.getInput(0);spent.set(`${hex(input.txid!)}:${input.index}`,tx.id);if(lose){lose=false;throw new Error("accepted reply lost");}return tx.id;},
 };
 const feeWallet=await OnchainWallet.create(keys.bitcoin,"mutinynet",provider);
 const input={txid:root.id,vout:0,value:42000,script:hex(script.pkScript),tapTree:hex(script.encode()),signingDescriptor:descriptor};
 return {phrase,keys,feeWallet,executorParams,input,provider,script,signer:identity,spent,broadcasts,lose:()=>{lose=true;},time:(value:number)=>{time=value;},
  prepare:()=>prepareBoardingRecovery(input,keys.bitcoin,feeWallet,provider,2),close:()=>{keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}};
}

test("public SDK prepares an HD boarding sweep offline; exact input, destination, fee and CSV verify with btcd",async t=>{
 const f=await fixture();try{
  const started=performance.now(),material=await f.prepare(),pkg=await verifyExitGraph(material),sweep=pkg.steps[0];
  assert.equal(pkg.steps.length,1);assert.equal(sweep.kind,"sweep");if(sweep.kind!=="sweep")throw new Error("missing sweep");
  assert.equal(sweep.vtxo,`${f.input.txid}:0`);assert.deepEqual(sweep.delay,{type:"seconds",value:4096});assert.equal(pkg.sweepAddress,f.feeWallet.address);
  const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(sweep.hex,"hex"))),fee=42000-Number(tx.getOutput(0).amount);
  assert.ok(fee>=2*tx.vsize);assert.equal(f.broadcasts.length,0);
  t.diagnostic(JSON.stringify({fixture:"HD boarding CSV preparation",ms:+(performance.now()-started).toFixed(2),fee,packageBytes:new TextEncoder().encode(material.package).length,arkRequests:0,coordinatorRequests:0,liveNetwork:false}));
 }finally{f.close();}
});
test("boarding recovery rejects missing/foreign HD locators, changed scripts/amounts, spent inputs and retained batches",async()=>{
 const f=await fixture(),other=deriveKeys(newPhrase());try{
  const prepare=(input:typeof f.input & {blocked?:string})=>prepareBoardingRecovery(input,f.keys.bitcoin,f.feeWallet,f.provider,2);
  await assert.rejects(prepare({...f.input,signingDescriptor:""}),/locator/);
  await assert.rejects(prepareBoardingRecovery(f.input,other.bitcoin,f.feeWallet,f.provider,2),/not owned/);
  await assert.rejects(prepare({...f.input,value:42001}),/prevout differs/);
  await assert.rejects(prepare({...f.input,script:"5120"+"aa".repeat(32)}),/script does not match/);
  await assert.rejects(prepare({...f.input,blocked:"retained batch"}),/retained batch/);
  f.spent.set(`${f.input.txid}:0`,"ff".repeat(32));await assert.rejects(f.prepare(),/already spent/);assert.equal(f.broadcasts.length,0);
 }finally{f.close();other.recovery.fill(0);other.coordination.fill(0);other.lifecycles.fill(0);}
});
test("SDK baseline boarding descriptor signs the same exact verified CSV path as rotated descriptors",async()=>{
 const f=await fixture(true);try{await verifyExitGraph(await f.prepare());}finally{f.close();}
});
test("cancelled rounds retain old missing locators, reuse exact known bindings, and any uncancelled round blocks the input",async()=>{
 const f=await fixture(),records=new Map<string,{record:RecoveryRecord}>();try{
  const coin={txid:Uint8Array.from(Buffer.from(f.input.txid,"hex")),index:0,witnessUtxo:{script:f.script.pkScript,amount:42000n},tapLeafScript:[f.script.forfeit()]};
  const psbt=(tx:Transaction)=>Buffer.from(tx.toPSBT()).toString("base64");
  const deletion={type:"delete" as const,expire_at:0},cancel={kind:"boarding-abort",intent:{message:deletion,proof:psbt(await f.signer.sign(Intent.create(deletion,[coin]),[1]))}};
  async function add(valid_at:number,locator?:string,cancelled=true){
   const message={type:"register" as const,onchain_output_indexes:[],cosigners_public_keys:[hex(await SingleKey.fromRandomBytes().xOnlyPublicKey())],valid_at,expire_at:0};
   const proof=await f.signer.sign(Intent.create(message,[coin],[{script:f.script.pkScript,amount:42000n}]),[1]);
   const entity=`financial:${proof.id}:boarding`,payload={stage:"boarding",request:{kind:"boarding-register",intent:{message,proof:psbt(proof)}},cancel,
    deposits:[{tapTree:f.input.tapTree,...(locator?{signingDescriptor:locator}:{})}],destination:f.feeWallet.address};
   const record:RecoveryRecord={domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload};records.set(entity,{record});
   if(cancelled){const terminal=`financial:${proof.id}:boarding-aborted`;records.set(terminal,{record:{...record,entity:terminal,payload:{stage:"boarding-aborted",arkTxid:proof.id}}});}
   return record;
  }
  const old=await add(0);
  // Public locator metadata cannot replace the signed intent's input binding.
  Object.assign((old.payload.deposits as Record<string,unknown>[])[0],{txid:"ff".repeat(32),vout:2,value:1});
  const before=JSON.stringify(old);
  assert.match([...boardingRecoveryInputs(records,f.feeWallet.address).values()][0].blocked!,/no saved HD/);
  assert.equal([...boardingRecoveryInputs(records,f.feeWallet.address,[f.input]).values()][0].blocked,undefined);
  assert.throws(()=>boardingRecoveryInputs(records,f.feeWallet.address,[{...f.input,value:42001}]),/discovery differs/);
  await add(1,f.input.signingDescriptor);
  const known=[...boardingRecoveryInputs(records,f.feeWallet.address).values()];assert.equal(known.length,1);assert.equal(known[0].blocked,undefined);assert.equal(known[0].signingDescriptor,f.input.signingDescriptor);
  assert.equal(known[0].txid,f.input.txid);assert.equal(known[0].vout,0);assert.equal(known[0].value,42000);
  assert.equal(JSON.stringify(old),before);
  await add(2,f.input.signingDescriptor,false);
  assert.match([...boardingRecoveryInputs(records,f.feeWallet.address).values()][0].blocked!,/retained boarding operation/);
  assert.match([...boardingRecoveryInputs(records,f.feeWallet.address,[f.input],true).values()][0].blocked!,/retained boarding operation/);
 }finally{f.close();}
});
test("a restored escrow registration protects only its exact boarding outpoint from a Bitcoin sweep",async()=>{
 const f=await fixture();
 try{
  const coin={txid:Uint8Array.from(Buffer.from(f.input.txid,"hex")),index:0,
   witnessUtxo:{script:f.script.pkScript,amount:42000n},tapLeafScript:[f.script.forfeit()]};
  const message={type:"register" as const,onchain_output_indexes:[],cosigners_public_keys:[],valid_at:0,expire_at:0};
  const proof=await f.signer.sign(Intent.create(message,[coin],[{script:f.script.pkScript,amount:41900n}]),[1]);
  const record:RecoveryRecord={domain:"arket.recovery.v2",network:"mutinynet",entity:`eb:${crypto.randomUUID()}:${proof.id}:submit`,revision:1,parent:null,
   payload:{kind:"escrow-boarding-phase",generation:crypto.randomUUID(),
    request:{kind:"escrow-boarding-register",intent:{proof:Buffer.from(proof.toPSBT()).toString("base64"),message}}}};
  const records=new Map([[record.entity,{record}]]),other={...f.input,txid:"cc".repeat(32)};
  const prepared=boardingRecoveryInputs(records,f.feeWallet.address,[f.input,other],true);
  assert.match(prepared.get(`${f.input.txid}:0`)!.blocked!,/retained boarding operation/);
  assert.equal(prepared.get(`${other.txid}:0`)!.blocked,undefined);
  const material=await f.prepare();
  const review=await bitcoinRecoveryPackages([material],records,f.keys.bitcoin,[],new Map());
  assert.match(review.packages[0].blocked!,/exact escrow registration/);
  const selection=review.selections.get(material.outpoint)!;
  assert.deepEqual([...selection.targets],[`${f.input.txid}:0`]);
  assert.throws(()=>selection.checkRecords([]),/exact escrow registration/);

  const laterRecords=new Map<string,{record:RecoveryRecord}>();
  const beforeReservation=await bitcoinRecoveryPackages([material],laterRecords,f.keys.bitcoin,[],new Map());
  const reviewed=beforeReservation.selections.get(material.outpoint)!;
  assert.equal(beforeReservation.packages[0].blocked,undefined);
  assert.doesNotThrow(()=>reviewed.checkRecords([]));
  laterRecords.set(record.entity,{record});
  assert.throws(()=>reviewed.checkRecords([]),/exact escrow registration/);
 }finally{f.close();}
});
const contractFor=(script:DefaultVtxo.Script,descriptor?:string):Contract=>({type:"boarding",script:hex(script.pkScript),address:"",state:"active",createdAt:1,
 params:{pubKey:hex(script.options.pubKey),serverPubKey:hex(script.options.serverPubKey),csvTimelock:String(timelockToSequence(script.options.csvTimelock))},metadata:descriptor?{signingDescriptor:descriptor}:undefined});
test("known SDK boarding contracts use bounded Bitcoin reads offline and exclude ordinary/escrow contracts",async()=>{
 const f=await fixture();try{
  const contracts:Contract[]=[],coins=new Map<string,{txid:string;vout:number;value:number;status:{confirmed:true}}[]>();
  for(let i=0;i<5;i++){
   const script=new DefaultVtxo.Script({...f.script.options,serverPubKey:await SingleKey.fromRandomBytes().xOnlyPublicKey()});
   const root=new Transaction({version:2});root.addInput({txid:"01".repeat(32),index:i});root.addOutput({script:script.pkScript,amount:42000n});
   contracts.push(contractFor(script,f.input.signingDescriptor));coins.set(script.onchainAddress(f.feeWallet.network),[{txid:root.id,vout:0,value:42000,status:{confirmed:true}}]);
  }
  let started!:()=>void,release!:()=>void,active=0,maximum=0,reads=0;
  const entered=new Promise<void>(resolve=>{started=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
  const reading=knownBoardingInputs([...contracts,{...contracts[0],type:"default",params:{}},{...contracts[0],type:"escrow",params:{}}],f.keys.bitcoin,{async getCoins(address){
   active++;reads++;maximum=Math.max(maximum,active);if(active===4)started();await gate;active--;return coins.get(address)!;
  }},f.feeWallet.network);
  await entered;assert.equal(maximum,4);release();const found=await reading;
  assert.equal(reads,5);assert.equal(found.length,5);assert.ok(found.every(value=>value.signingDescriptor===f.input.signingDescriptor));
 }finally{f.close();}
});
test("unjournaled input preparation needs complete history; an exact saved boarding sweep retains its barrier after restore",async()=>{
 const f=await fixture(),records=new Map<string,{record:RecoveryRecord}>();try{
  assert.match([...boardingRecoveryInputs(records,f.feeWallet.address,[f.input]).values()][0].blocked!,/Verify both recovery backups/);
  assert.equal([...boardingRecoveryInputs(records,f.feeWallet.address,[f.input],true).values()][0].blocked,undefined);
  const material=await f.prepare();assert.equal(material.source,"boarding");
  const entity=`exit:${material.outpoint}`;records.set(entity,{record:{domain:"arket.recovery.v2",network:"mutinynet",revision:1,parent:null,entity,payload:material}});
  assert.equal([...boardingRecoveryInputs(records,f.feeWallet.address,[f.input]).values()][0].blocked,undefined);
  assert.throws(()=>readExitPackage({...material,kind:"escrow"}),/source differs/);
 }finally{f.close();}
});
test("backed-up boarding sweep resumes exact bytes after phrase restore and lost accepted broadcast with no Ark/coordinator",async()=>{
 const f=await fixture(),a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
 try{
  const material=await f.prepare(),saved=await queueRecovery(f.keys.accountID,f.keys.recovery,`exit:${material.outpoint}`,material);
  await replicas.checkpoint(saved.event,saved.parts);
  const restored=deriveKeys(f.phrase),records=await replicas.read(restored.recovery),exact=records.get(saved.entity)!;
  assert.equal(exact.event.id,saved.event.id);assert.equal(exact.record.payload.package,material.package);
  const wallet=await OnchainWallet.create(restored.bitcoin,"mutinynet",f.provider),run=()=>executeSavedExit({account:restored.accountID,key:restored.recovery,replicas,records,material:exact.record.payload as typeof material,feeWallet:wallet,provider:f.provider,abort:new AbortController(),feeRate:2,maxFee:0,authority:async()=>{},progress:()=>{}});
  b.records.delete(saved.event.id);b.rejectWrites=true;
  await assert.rejects(run());assert.equal(f.broadcasts.length,0);assert.equal(b.records.has(saved.event.id),false);
  b.rejectWrites=false;f.lose();await assert.rejects(run(),/accepted reply lost/);assert.equal(f.broadcasts.length,1);assert.deepEqual(b.records.get(saved.event.id),saved.event);await run();assert.equal(f.broadcasts.length,1);
  assert.equal(f.broadcasts[0],readExitPackage(material).steps[0].kind==="sweep"?(readExitPackage(material).steps[0] as {hex:string}).hex:"");
  restored.recovery.fill(0);restored.coordination.fill(0);restored.lifecycles.fill(0);
 }finally{f.close();replicas.close();await a.close();await b.close();}
});

test("executor boarding deposit is discovered and its exact owner sweep verifies",async()=>{
 const f=await fixture(false,true);
 try{
  const address=f.script.onchainAddress(f.feeWallet.network);
  const contract={...contractFor(f.script,f.input.signingDescriptor),type:"executor",params:f.executorParams!};
  const [found]=await knownBoardingInputs([contract],f.keys.bitcoin,{async getCoins(value){
   assert.equal(value,address);
   return [{txid:f.input.txid,vout:0,value:f.input.value,status:{confirmed:true}}];
  }},f.feeWallet.network);
  assert.equal(found.script,f.input.script);
  const sweep=await prepareBoardingRecovery(found,f.keys.bitcoin,f.feeWallet,f.provider,2);
  assert.equal((await verifyExitGraph(sweep)).sweepAddress,f.feeWallet.address);
  assert.equal(f.broadcasts.length,0);
 }finally{f.close();}
});
